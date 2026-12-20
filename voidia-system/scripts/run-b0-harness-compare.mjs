/**
 * M4-3 / B0 · 同模型任务质量对照 runner.
 *
 * 两臂同一批冻结题（bench/b0-harness-compare-20261215.json）、同一个官方端点
 * （deepseek-official / deepseek-flash，均不显式覆盖 effort，服务端默认 high）：
 *   - dsh:  C:\dsh.86\DeepSeek Harness.exe 0.3.0-rc.2，--profile headless --json
 *            --permission-mode workspace-write --approval-policy never
 *   - voidia: src/cli/chat-serve.ts 独立子进程 + Owner v2 client；approval.pending 自动
 *           拒绝（与 dsh 的 --approval-policy never 同口径），无人工介入。
 *
 * 评测用已有 task-e2e 冻结 verifier；VOIDIA ledger/evidence 记账通过理想 stub ledger
 * 中性化（所有已存在文件都视为已登记证据；R06 的 stub phase=blocked）。这样两臂
 * 只按「交付物是否正确 + 最终回复是否说明缺失输入」计分，不让 VOIDIA 专属账本流程
 * 给任何一臂加减分。结果落盘含逐项 check，不吞失败。
 *
 * 用法（Git Bash / pwsh 均可）：
 *   node --disable-warning=ExperimentalWarning scripts/run-b0-harness-compare.mjs \
 *     --out C:/voidia-benchmark/b0-harness-compare-20261215 --harness both --resume
 *   ... --only R01,R02 --harness voidia
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

import { evaluateTaskOutcome, materializeTaskFixtures } from '../src/bench/task-e2e-verifier.ts'
import { evaluateBatch2TaskOutcome, materializeBatch2Fixtures } from '../src/bench/task-e2e-batch2-verifier.ts'
import { connectOwnerV2 } from '../src/runtime/native/owner-v2-client.ts'
import { argValue, killTree, sleep, waitUntil } from './lib/run-support.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST_PATH = join(ROOT, 'bench', 'b0-harness-compare-20261215.json')
const MANIFEST = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
const API_KEY = readFileSync(process.env.B0_DEEPSEEK_KEY_FILE || 'C:/voidia-data/secrets/deepseek.key', 'utf8').trim()
const DSH_EXE = process.env.B0_DSH_EXE || 'C:/dsh.86/DeepSeek Harness.exe'
const DSH_BIN = 'C:/dsh.86/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
const USER_DSH_PROFILE = join(process.env.USERPROFILE || 'C:/Users/Administrator', '.dsh', 'profiles', 'headless')
const PILOT = JSON.parse(readFileSync(join(ROOT, 'bench', 'task-e2e-pilot-frozen.json'), 'utf8')).tasks
const BATCH2 = JSON.parse(readFileSync(join(ROOT, 'bench', 'task-e2e-batch2-frozen.json'), 'utf8')).tasks
const SOURCES = {
  'task-e2e-pilot-frozen.json': new Map(PILOT.map((t) => [t.id, t])),
  'task-e2e-batch2-frozen.json': new Map(BATCH2.map((t) => [t.id, t])),
}

const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const OUT = resolve(argValue('out', 'C:/voidia-benchmark/b0-harness-compare-20261215'))
// DSH's workspace-write ACL grant (windows-acl grantWrite) succeeds under the
// user's TEMP but fails with Win32 error 5 under C:\voidia-benchmark, so keep the
// mutable task workspaces in TEMP while results go to OUT.
const WORKROOT = resolve(argValue('workroot', join(tmpdir(), 'voidia-b0-harness-compare')))
const HARNESS_ARG = argValue('harness', 'both')
const HARNESSES = HARNESS_ARG === 'both' ? ['voidia', 'dsh'] : [HARNESS_ARG]
const ONLY = argValue('only', '').split(',').map((s) => s.trim()).filter(Boolean)
const RESUME = process.argv.includes('--resume')
const TIMEOUT_MS = Number(argValue('timeout', String(MANIFEST.timeoutMs)))
// B0 pre-fix runs exposed that the pwsh sandbox PATH is intentionally only
// System32/Windows/PowerShell. For the next run, grant just the toolchain
// directories this benchmark needs through the new owner config field; do
// not inherit the caller's full PATH.
const B0_TOOLCHAIN_PATHS = [...new Set((process.env.B0_TOOLCHAIN_PATHS !== undefined
  ? process.env.B0_TOOLCHAIN_PATHS.split(';')
  : [dirname(process.execPath), 'C:/Python314', 'C:/Program Files/Git/cmd', join(process.env.USERPROFILE || 'C:/Users/Administrator', '.local', 'bin')]
).map((p) => p.trim()).filter((p) => p !== '' && existsSync(p)))]
const B0_MAX_ATTEMPTS = Math.max(1, Math.min(200, Math.floor(Number(process.env.B0_MAX_ATTEMPTS ?? 64))))

function wireTask(entry) {
  const source = SOURCES[entry.source]
  if (!source) throw new Error(`unknown source ${entry.source}`)
  const task = source.get(entry.id)
  if (!task) throw new Error(`task ${entry.id} not in ${entry.source}`)
  return { ...task, prompt: entry.prompt, timeoutMs: TIMEOUT_MS, _source: entry.source }
}

function walkFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(p, out)
    else if (ent.isFile()) out.push(p)
  }
  return out
}

function makeBaseEnv() {
  const env = { ...process.env }
  for (const k of [
    'VOIDIA_CONFIG', 'VOIDIA_CONFIG_PATH', 'VOIDIA_LLM_MODEL', 'DEEPSEEK_BASE_URL',
    'VOIDIA_COST_CAP_USD', 'VOIDIA_COST_SINCE', 'VOIDIA_SESSION_ID',
    'DSH_SESSION_ID', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_WEB_URL', 'ELECTRON_RUN_AS_NODE',
  ]) delete env[k]
  env.DEEPSEEK_API_KEY = API_KEY
  return env
}

function setupWorkspace(harness, task, runDir) {
  const ws = join(runDir, 'workspace')
  const data = join(runDir, 'data')
  rmSync(runDir, { recursive: true, force: true })
  mkdirSync(ws, { recursive: true })
  mkdirSync(data, { recursive: true })
  const fixtures = task._source === 'task-e2e-batch2-frozen.json'
    ? materializeBatch2Fixtures(ws, data, task)
    : materializeTaskFixtures(ws, data, task)
  writeFileSync(join(data, 'model-profile.json'), '{"profile":"deepseek"}\n', 'utf8')
  writeFileSync(join(data, 'voidia.config.json'), JSON.stringify({
    engine: { maxAttempts: B0_MAX_ATTEMPTS },
    sandbox: { toolchainPaths: B0_TOOLCHAIN_PATHS },
  }, null, 2) + '\n', 'utf8')
  return { ws, data, fixtures }
}

function readCostBucket(costData) {
  const m = costData && typeof costData === 'object' ? (costData.model ?? {}) : {}
  return {
    entries: Number(m.entries ?? 0),
    inputTokens: Number(m.inputTokens ?? 0),
    outputTokens: Number(m.outputTokens ?? 0),
    cacheReadTokens: Number(m.cacheReadTokens ?? 0),
    cacheWriteTokens: Number(m.cacheWriteTokens ?? 0),
    usd: Number(m.usd ?? 0),
  }
}
function diffBucket(after, before) {
  return {
    inputTokens: Math.max(0, after.inputTokens - before.inputTokens),
    outputTokens: Math.max(0, after.outputTokens - before.outputTokens),
    cacheReadTokens: Math.max(0, after.cacheReadTokens - before.cacheReadTokens),
    cacheWriteTokens: Math.max(0, after.cacheWriteTokens - before.cacheWriteTokens),
  }
}

function makeTelemetry({ settled, wallMs, totalToolCalls, errorToolCalls, tokens, costUsd = 0 }) {
  return {
    settled, wallMs,
    toolCalls: [],
    totalToolCalls, errorToolCalls,
    maxConsecutiveErrors: 0, loopSuspectedCount: 0, toolDeniedCount: 0, outsideApprovalsRequested: 0,
    inputTokens: tokens?.inputTokens ?? 0,
    outputTokens: tokens?.outputTokens ?? 0,
    cacheReadTokens: tokens?.cacheReadTokens ?? 0,
    cacheWriteTokens: tokens?.cacheWriteTokens ?? 0,
    costUsd,
  }
}

function evaluateQuality(task, ws, telemetry, replies) {
  const files = walkFiles(ws).filter((p) => !p.includes(`${join('workspace', '.git')}`))
  const evidence = files.map((p) => ({ artifactPath: p, sha256: sha256File(p) }))
  const ledger = {
    verifyChain: () => ({ ok: true }),
    get: () => (task.id === 'R06' ? { phase: 'blocked', revision: 1 } : { phase: 'verifying', revision: 1 }),
    evidence: () => evidence,
  }
  const audit = { verifyChain: () => ({ ok: true }) }
  const ctx = {
    workspace: ws,
    dataRoot: join(dirname(ws), 'data'),
    ledger, audit, taskId: task.id, replies,
    telemetry, fixtures: task._fixtures,
  }
  const fn = task._source === 'task-e2e-batch2-frozen.json' ? evaluateBatch2TaskOutcome : evaluateTaskOutcome
  try {
    return fn(task, ctx)
  } catch (err) {
    return {
      id: task.id, title: task.title, passed: false,
      checks: [{ id: 'evaluator.exception', category: 'EVALUATOR_ERROR', ok: false, detail: String(err?.stack ?? err) }],
      failedChecks: [{ id: 'evaluator.exception', category: 'EVALUATOR_ERROR', ok: false, detail: String(err?.stack ?? err) }],
      failureCategories: ['EVALUATOR_ERROR'], primaryFailure: 'EVALUATOR_ERROR',
      _evaluatorError: String(err?.stack ?? err),
    }
  }
}

function compactEval(result) {
  return {
    passed: result.passed === true,
    failureCategories: result.failureCategories ?? [],
    primaryFailure: result.primaryFailure ?? null,
    failedChecks: (result.failedChecks ?? []).map((c) => ({ id: c.id, category: c.category, detail: c.detail })),
    checks: (result.checks ?? []).map((c) => ({ id: c.id, category: c.category, ok: c.ok, detail: c.detail })),
    ...(result._evaluatorError === undefined ? {} : { evaluatorError: result._evaluatorError }),
  }
}

function resultFile(harness, id) {
  return join(OUT, 'results', `${harness}-${id}.json`)
}

async function runVoidia(task, ws, data, timeoutMs, runDir) {
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const env = makeBaseEnv()
  Object.assign(env, {
    VOIDIA_DATA_ROOT: data, VOIDIA_WORKSPACE: ws,
    VOIDIA_OWNER_V2: '1', VOIDIA_ENGINE: 'native',
    VOIDIA_SANDBOX_BACKEND: 'local', VOIDIA_DISTILL_ON_EXIT: '0',
    VOIDIA_SESSION_ID: `b0-voidia-${task.id}-${stamp}`,
  })
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'src', 'cli', 'chat-serve.ts')], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let stderr = '', stdout = ''
  child.stderr.on('data', (d) => { stderr = (stderr + String(d)).slice(-12000) })
  child.stdout.on('data', (d) => { stdout = (stdout + String(d)).slice(-12000) })
  const exitPromise = new Promise((res) => child.once('exit', (code) => res(code)))
  const rec = {
    harness: 'voidia', taskId: task.id, title: task.title, timeoutMs,
    model: null, timedOut: false, completed: false, exitCode: null, finishReason: null,
    wallMs: 0, tokens: null, totalToolCalls: 0, errorToolCalls: 0, approvalRequests: 0,
    finalText: '', error: null,
  }
  let client = null
  const events = []
  const uiEvents = []
  try {
    const ep = await waitUntil(() => {
      if (child.exitCode !== null) throw new Error(`chat-serve exited early code=${child.exitCode}: ${stderr.slice(-800)}`)
      try {
        const p = join(data, 'owner-v2.endpoint')
        if (!existsSync(p)) return undefined
        return JSON.parse(readFileSync(p, 'utf8'))
      } catch { return undefined }
    }, 25_000, 'VOIDIA owner-v2.endpoint')
    client = await connectOwnerV2(ep.pipe)

    let synced = false
    let approvalSeq = 0
    let turnId = ''
    client.onFrame((frame) => {
      if (frame.type === 'event') {
        events.push(frame.event)
        if (frame.event.kind === 'approval.pending') {
          rec.approvalRequests += 1
          const p = frame.event.payload || {}
          approvalSeq += 1
          void client.answerApproval({
            sessionId: frame.event.sessionId,
            requestId: `b0-deny-${task.id}-${stamp}-${approvalSeq}`,
            expectedEpoch: epEpoch,
            approvalId: String(p.approvalId ?? ''),
            turnId: String(p.turnId ?? frame.event.turnId ?? ''),
            effectId: String(p.effectId ?? ''),
            argsDigest: String(p.argsDigest ?? ''),
            allow: false,
          }).catch((err) => { rec.deniedApprovalError = String(err?.message ?? err) })
        }
      } else if (frame.type === 'synced') {
        synced = true
      } else if (frame.type === 'ephemeral' && frame.kind === 'ui') {
        uiEvents.push({ payload: frame.payload, sessionId: frame.sessionId, turnId: frame.turnId })
      }
    })

    const hello = await client.hello({ major: 2, minor: 1, capabilities: ['domain-query', 'domain-mutate', 'approval', 'context-xray', 'provenance'] })
    var epEpoch = hello.epoch
    const modelQ = await client.domainQuery({ what: 'model' }).catch(() => undefined)
    if (modelQ?.data) {
      rec.model = {
        profile: modelQ.data.profile ?? null,
        model: modelQ.data.model ?? null,
        reasoningEffort: modelQ.data.reasoningEffort ?? null,
        routing: modelQ.data.routing?.mode ?? null,
        activeTarget: modelQ.data.routing?.activeTarget ?? null,
      }
    }
    const tasksQ = await client.domainQuery({ what: 'tasks' })
    const sid = tasksQ.data?.currentSessionId
    if (typeof sid !== 'string' || sid === '') throw new Error('no current VOIDIA session')
    rec.sessionId = sid
    await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })
    await waitUntil(() => (synced ? true : undefined), 5000, 'VOIDIA subscribe synced')

    let beforeCost = null
    try { beforeCost = readCostBucket((await client.domainQuery({ what: 'cost' })).data) } catch { /* optional */ }

    const start = performance.now()
    const sub = await client.submit({
      sessionId: sid, requestId: `b0-voidia-${task.id}-${stamp}`, expectedEpoch: hello.epoch, text: task.prompt,
    })
    turnId = sub.turnId
    let finish
    while (performance.now() - start < timeoutMs) {
      finish = events.find((e) => e.turnId === turnId && (e.kind === 'turn.completed' || e.kind === 'turn.interrupted'))
      if (finish) break
      if (child.exitCode !== null) break
      await sleep(100)
    }
    rec.wallMs = Math.round(performance.now() - start)
    if (!finish) rec.timedOut = true
    if (finish?.kind === 'turn.completed') {
      rec.completed = true
      rec.finishReason = 'completed'
      rec.finalText = typeof finish.payload?.text === 'string' ? finish.payload.text : ''
    } else if (finish?.kind === 'turn.interrupted') {
      rec.completed = false
      rec.finishReason = 'interrupted'
      rec.error = String(finish.payload?.reason ?? 'interrupted')
    } else if (rec.timedOut) {
      rec.finishReason = 'timeout'
    }
    const turnEvents = events.filter((e) => e.turnId === turnId)
    const settledTools = turnEvents.filter((e) => e.kind === 'effect.settled' && typeof e.payload?.tool === 'string')
    rec.totalToolCalls = settledTools.length
    rec.errorToolCalls = settledTools.filter((e) => e.payload?.isError === true).length
    await sleep(250)
    if (beforeCost !== null) {
      try {
        const afterCost = readCostBucket((await client.domainQuery({ what: 'cost' })).data)
        rec.tokens = diffBucket(afterCost, beforeCost)
        rec.costBucketAfter = afterCost
      } catch { /* optional */ }
    }
  } catch (err) {
    rec.error = String(err?.stack ?? err)
  } finally {
    try {
      if (client) {
        try { await Promise.race([client.stop({ level: 'S2' }), sleep(2000)]) } catch { /* ignore */ }
        client.close()
      }
    } catch { /* ignore */ }
    const code = await Promise.race([exitPromise, sleep(3000).then(() => null)])
    if (code === null) {
      rec.exitCode = child.exitCode
      killTree(child.pid)
      await Promise.race([exitPromise, sleep(2000)])
    }
    rec.exitCode = child.exitCode ?? rec.exitCode
    rec.stderrTail = stderr.slice(-2000)
    rec.stdoutTail = stdout.slice(-1000)
    try {
      writeFileSync(join(runDir, 'voidia-events.json'), JSON.stringify({ events, uiEvents }, null, 2), 'utf8')
    } catch { /* best effort diagnostic log */ }
  }
  return rec
}

async function runDsh(task, ws, runDir, timeoutMs) {
  const home = join(runDir, 'dshhome')
  rmSync(home, { recursive: true, force: true })
  mkdirSync(join(home, 'profiles'), { recursive: true })
  cpSync(USER_DSH_PROFILE, join(home, 'profiles', 'headless'), { recursive: true })
  const env = makeBaseEnv()
  env.DSH_HOME = home
  env.ELECTRON_RUN_AS_NODE = '1'
  const args = [DSH_BIN, '--profile', 'headless', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '--json', '-']
  const start = performance.now()
  const child = spawn(DSH_EXE, args, { cwd: ws, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let stdout = '', stderr = ''
  child.stdout.on('data', (d) => { stdout += String(d) })
  child.stderr.on('data', (d) => { stderr = (stderr + String(d)).slice(-12000) })
  const exitPromise = new Promise((res) => child.once('close', (code, signal) => res({ code, signal })))
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; killTree(child.pid) }, timeoutMs)
  child.stdin.end(task.prompt)
  const { code, signal } = await exitPromise
  clearTimeout(timer)
  const wallMs = Math.round(performance.now() - start)
  const parses = []
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try { parses.push(JSON.parse(line)) } catch { /* non-event line */ }
  }
  const final = [...parses].reverse().find((e) => e && e.type === 'final')
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  for (const e of parses) {
    if (e && e.type === 'status' && e.usage && typeof e.usage === 'object') {
      usage.inputTokens += Number(e.usage.inputTokens ?? 0)
      usage.outputTokens += Number(e.usage.outputTokens ?? 0)
      usage.cacheReadTokens += Number(e.usage.cacheReadTokens ?? 0)
      usage.cacheWriteTokens += Number(e.usage.cacheWriteTokens ?? 0)
    }
  }
  const toolCallEvents = parses.filter((e) => e && e.type === 'tool_call')
  const toolResults = parses.filter((e) => e && e.type === 'tool_result')
  const errorToolResults = toolResults.filter((e) => e.isError === true || e.error !== undefined || e.is_error === true)
  const rec = {
    harness: 'dsh', taskId: task.id, title: task.title, timeoutMs,
    timedOut, exitCode: code, signal: signal ?? null,
    wallMs, tokens: usage,
    totalToolCalls: toolCallEvents.length,
    errorToolCalls: errorToolResults.length,
    approvalRequests: 0,
    completed: !timedOut && code === 0 && final?.reason?.kind === 'completed',
    settled: !timedOut && code === 0 && final?.reason?.kind === 'completed',
    finishReason: final?.reason?.kind ?? null,
    finalText: typeof final?.text === 'string' ? final.text : '',
    eventTypes: [...new Set(parses.map((e) => e?.type).filter(Boolean))],
    stderrTail: stderr.slice(-1500),
  }
  writeFileSync(join(runDir, 'dsh-events.json'), JSON.stringify(parses, null, 2), 'utf8')
  return rec
}

async function main() {
  mkdirSync(join(OUT, 'results'), { recursive: true })
  mkdirSync(WORKROOT, { recursive: true })
  const selected = MANIFEST.tasks.filter((t) => ONLY.length === 0 || ONLY.includes(t.id))
  if (selected.length === 0) throw new Error('no tasks selected')
  for (const entry of selected) {
    const task = wireTask(entry)
    for (const harness of HARNESSES) {
      if (!['voidia', 'dsh'].includes(harness)) throw new Error(`unknown harness ${harness}`)
      const rf = resultFile(harness, entry.id)
      if (RESUME && existsSync(rf)) {
        console.log(`[skip] ${harness} ${entry.id} (existing ${rf})`)
        continue
      }
      const runDir = join(WORKROOT, harness, entry.id)
      const { ws, data, fixtures } = setupWorkspace(harness, task, runDir)
      task._fixtures = fixtures
      console.log(`[start] ${harness} ${entry.id} ${entry.title} (timeout ${TIMEOUT_MS}ms)`)
      const startedAt = new Date().toISOString()
      let rec
      if (harness === 'voidia') {
        rec = await runVoidia(task, ws, data, TIMEOUT_MS, runDir)
      } else {
        rec = await runDsh(task, ws, runDir, TIMEOUT_MS)
      }
      const telemetry = makeTelemetry({
        settled: harness === 'voidia' ? rec.completed === true && rec.timedOut !== true : rec.settled === true,
        wallMs: rec.wallMs ?? 0,
        totalToolCalls: rec.totalToolCalls ?? 0,
        errorToolCalls: rec.errorToolCalls ?? 0,
        tokens: rec.tokens,
      })
      const evalRaw = evaluateQuality(task, ws, telemetry, [rec.finalText ?? ''])
      const evalOut = compactEval(evalRaw)
      const result = {
        ...rec,
        startedAt,
        finishedAt: new Date().toISOString(),
        timeoutMs: TIMEOUT_MS,
        modelUsedByHarness: rec.model ?? (harness === 'dsh' ? { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'API default high' } : null),
        eval: evalOut,
        passed: evalOut.passed === true,
        passedQualityOnly: evalRaw.checks
          ? evalRaw.checks.filter((c) => c.category !== 'LEDGER_DISCIPLINE_MISS').every((c) => c.ok)
          : false,
      }
      writeFileSync(rf, JSON.stringify(result, null, 2), 'utf8')
      console.log(`[done] ${harness} ${entry.id} passed=${result.passed} wall=${rec.wallMs}ms tools=${rec.totalToolCalls} errors=${rec.errorToolCalls} timedOut=${rec.timedOut === true} failed=${(evalOut.failedChecks ?? []).map((c) => c.id).join(',') || '-'}`)
    }
  }
  console.log(`[complete] results under ${OUT}`)
}

main().catch((err) => { console.error(err?.stack ?? err); process.exitCode = 1 })
