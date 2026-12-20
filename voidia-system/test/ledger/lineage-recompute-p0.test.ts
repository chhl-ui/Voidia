/**
 * P0-1 · 隔离重算的异步与收口：
 * - 长命令执行期间事件循环保持可响应（不再 cpSync + spawnSync 整段卡死）；
 * - 可注入命令执行器（运行时接 OS 沙箱），命令里的主工作区路径改写为副本，敏感 env 不下传；
 * - 超时走异步杀进程并如实报 timedOut；
 * - 保留分支数超上限时清理最旧分支，且不误删没有分支标记的目录。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { sha256hex } from '../../src/chain/index.ts'
import { createSandboxedLineageRunner } from '../../src/runtime/native/lineage-command-runner.ts'
import {
  LINEAGE_BRANCH_MARKER,
  buildLineageDag,
  recomputeLineageArtifactIsolated,
  type EvidenceRecord,
  type IsolatedCommandOptions,
  type IsolatedCommandRunner,
  type ReproCapsule,
  type TaskId,
} from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

function put(path: string, text: string): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text, 'utf8')
  return sha256hex(Buffer.from(text, 'utf8'))
}

function setup(t: ReturnType<typeof makeTmp>, scriptText: string) {
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const inputPath = join(ws, 'input.json')
  const scriptPath = join(ws, 'script.js')
  const resultPath = join(ws, 'out', 'result.json')
  const inputSha = put(inputPath, '{"x":2}\n')
  const scriptSha = put(scriptPath, scriptText)
  const oldSha = put(resultPath, '{"value":6}')
  const repro: ReproCapsule = {
    command: 'node script.js',
    codeSha256: scriptSha,
    codePath: 'script.js',
    inputSha256s: { 'input.json': inputSha },
    envFingerprint: 'node',
    seed: 1,
    tolerance: 1e-9,
    stage: 'chart',
    params: { factor: 3 },
  }
  const record: EvidenceRecord = {
    taskId: 'task-p0' as TaskId,
    artifactPath: resultPath,
    sha256: oldSha,
    producedBy: 'sim',
    recordedAt: 1,
    repro,
  }
  return { ws, resultPath, oldSha, dag: buildLineageDag([record]) }
}

test('P0-1a 隔离重算不阻塞事件循环：长命令执行期间定时器照常触发', async () => {
  const t = makeTmp('voidia-p0-lineage-async-')
  try {
    const { ws, dag, resultPath } = setup(t, [
      "const fs = require('node:fs');",
      "setTimeout(() => { fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/result.json', JSON.stringify({ value: 12 })); }, 600);",
      '',
    ].join('\n'))
    let ticks = 0
    const ticker = setInterval(() => { ticks += 1 }, 25)
    let res: Awaited<ReturnType<typeof recomputeLineageArtifactIsolated>>
    try {
      res = await recomputeLineageArtifactIsolated({
        workspaceRoot: ws,
        dag,
        target: resultPath,
        command: 'node script.js',
        timeoutMs: 30_000,
        branchId: 'async-run',
      })
    } finally {
      clearInterval(ticker)
    }
    assert.equal(res.ok, true, res.error ?? '')
    assert.equal(res.changed, true)
    assert.ok(ticks >= 8, `重算期间事件循环被阻塞：25ms 定时器只触发 ${ticks} 次`)
  } finally {
    t.cleanup()
  }
})

test('P0-1b 可注入命令执行器：隔离 cwd、路径改写、敏感 env 不下传', async () => {
  const t = makeTmp('voidia-p0-lineage-inject-')
  const previousKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_API_KEY = 'sk-test-must-not-leak'
  try {
    const { ws, dag, resultPath } = setup(t, 'console.log(1)\n')
    const calls: IsolatedCommandOptions[] = []
    const runCommand: IsolatedCommandRunner = async (opts) => {
      calls.push(opts)
      writeFileSync(join(opts.cwd, 'out', 'result.json'), JSON.stringify({ value: 9 }), 'utf8')
      return { exitCode: 0, timedOut: false, stdout: 'fake-ok', stderr: '', error: null }
    }
    const res = await recomputeLineageArtifactIsolated({
      workspaceRoot: ws,
      dag,
      target: resultPath,
      command: `node script.js ${ws}`,
      timeoutMs: 12_345,
      branchId: 'inject-1',
      runCommand,
    })
    assert.equal(res.ok, true, res.error ?? '')
    assert.equal(calls.length, 1)
    const call = calls[0]!
    const isolatedDir = join(ws, '.voidia-lineage', 'inject-1')
    assert.equal(call.cwd, isolatedDir)
    assert.equal(call.timeoutMs, 12_345)
    assert.equal(call.command, `node script.js ${isolatedDir}`, '命令里的主工作区路径必须改写为隔离副本')
    assert.equal(call.env.DEEPSEEK_API_KEY, undefined, 'API Key 不得泄漏给重算命令')
    assert.equal(res.stdoutTail, 'fake-ok')
    assert.deepEqual(
      res.numericDiffs.map((d) => [d.path, d.oldValue, d.newValue]),
      [['$.value', 6, 9]],
    )
  } finally {
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousKey
    t.cleanup()
  }
})

test('P0-1c 超时走异步终止并如实报 timedOut', async () => {
  const t = makeTmp('voidia-p0-lineage-timeout-')
  try {
    const { ws, dag, resultPath } = setup(t, 'console.log(1)\n')
    const started = Date.now()
    const res = await recomputeLineageArtifactIsolated({
      workspaceRoot: ws,
      dag,
      target: resultPath,
      command: 'node -e "setTimeout(() => {}, 5000)"',
      timeoutMs: 400,
      branchId: 'timeout-1',
      keepIsolated: false,
    })
    assert.equal(res.ok, false)
    assert.equal(res.timedOut, true)
    assert.equal(res.exitCode, null)
    assert.match(res.error ?? '', /timed out after 400ms/)
    assert.ok(Date.now() - started < 4000, '超时后应及时释放调用方')
    assert.equal(existsSync(join(ws, '.voidia-lineage', 'timeout-1')), false)
  } finally {
    t.cleanup()
  }
})

test('P0-1d 分支保留上限：清理最旧分支，不误删无标记目录', async () => {
  const t = makeTmp('voidia-p0-lineage-retain-')
  try {
    const { ws, dag, resultPath } = setup(t, 'console.log(1)\n')
    const runCommand: IsolatedCommandRunner = async (opts) => {
      writeFileSync(join(opts.cwd, 'out', 'result.json'), JSON.stringify({ value: 7 }), 'utf8')
      return { exitCode: 0, timedOut: false, stdout: '', stderr: '', error: null }
    }
    const branchRoot = join(ws, '.voidia-lineage')
    mkdirSync(join(branchRoot, 'owner-manual-dir'), { recursive: true })
    writeFileSync(join(branchRoot, 'owner-manual-dir', 'keep.txt'), 'keep', 'utf8')
    for (const id of ['b1', 'b2', 'b3', 'b4']) {
      const res = await recomputeLineageArtifactIsolated({
        workspaceRoot: ws,
        dag,
        target: resultPath,
        command: 'node script.js',
        branchId: id,
        keepBranches: 2,
        runCommand,
      })
      assert.equal(res.ok, true, res.error ?? '')
      assert.equal(existsSync(join(branchRoot, id, LINEAGE_BRANCH_MARKER)), true)
    }
    const left = readdirSync(branchRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
    assert.equal(left.includes('b4'), true, '当前分支必须保留')
    assert.equal(left.includes('b1'), false, '最旧分支应被清理')
    assert.equal(left.filter((n) => /^b[1-4]$/.test(n)).length, 2)
    assert.equal(left.includes('owner-manual-dir'), true, '无分支标记的目录不得被清理')
  } finally {
    t.cleanup()
  }
})

test('P0-1e 运行时沙箱执行器：在隔离 cwd 里执行 node 命令并回传退出码', { skip: process.platform !== 'win32' }, async () => {
  const t = makeTmp('voidia-p0-lineage-sandbox-')
  try {
    const dir = join(t.dir, 'iso')
    mkdirSync(dir, { recursive: true })
    const run = createSandboxedLineageRunner({ backend: 'local' })
    const res = await run({
      command: `node -e "require('node:fs').writeFileSync('probe.txt','sandbox-ok')"`,
      cwd: dir,
      timeoutMs: 30_000,
      env: {},
    })
    assert.equal(res.timedOut, false)
    assert.equal(res.exitCode, 0, res.error ?? res.stderr)
    assert.equal(readFileSync(join(dir, 'probe.txt'), 'utf8'), 'sandbox-ok')
  } finally {
    t.cleanup()
  }
})

test('P0-1f VOIDIA_CONTROL_TOKEN 大小写不敏感剥离 & rewritePaths 不二次改写 isolatedDir', async () => {
  const t = makeTmp('voidia-p0-lineage-rewrite-')
  const prevToken = process.env.voidia_control_token
  process.env.voidia_control_token = 'tok-mixed-case-secret'
  try {
    const { ws, dag, resultPath } = setup(t, 'console.log(1)\n')
    const isolatedDir = join(ws, '.voidia-lineage', 'rw-1')
    const wsSlash = ws.replace(/\\/g, '/')
    const isoSlash = isolatedDir.replace(/\\/g, '/')
    const calls: IsolatedCommandOptions[] = []
    const runCommand: IsolatedCommandRunner = async (opts) => {
      calls.push(opts)
      writeFileSync(join(opts.cwd, 'out', 'result.json'), JSON.stringify({ value: 42 }), 'utf8')
      return { exitCode: 0, timedOut: false, stdout: '', stderr: '', error: null }
    }
    const res = await recomputeLineageArtifactIsolated({
      workspaceRoot: ws,
      dag,
      target: resultPath,
      command: `node script.js "${wsSlash}/in.txt" "${isoSlash}/already.txt" "${isolatedDir}\\keep.txt"`,
      branchId: 'rw-1',
      runCommand,
    })
    assert.equal(res.ok, true, res.error ?? '')
    assert.equal(calls[0]!.env.voidia_control_token, undefined, 'case-insensitive control token must be stripped')
    assert.equal(
      calls[0]!.command,
      `node script.js "${isolatedDir}/in.txt" "${isoSlash}/already.txt" "${isolatedDir}\\keep.txt"`,
      'workspaceRoot must be rewritten while existing isolatedDir paths must not be double-rewritten',
    )
  } finally {
    if (prevToken === undefined) delete process.env.voidia_control_token
    else process.env.voidia_control_token = prevToken
    t.cleanup()
  }
})
