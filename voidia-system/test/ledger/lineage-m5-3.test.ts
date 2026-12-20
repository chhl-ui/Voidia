/**
 * M5-3 · 科研血缘图（Lineage DAG）第二阶段：阶段化 + 失效传播 + 隔离重算数值 diff。
 *
 * 覆盖：
 * - M53-L1: raw → check → chart → report 的阶段/代码/参数元数据与 DAG 链路；
 * - M53-L2: 上游输入文件、参数、种子或脚本变化 → 仅受影响的下游 stale（unverified 不误报）；
 * - M53-L3: JSON 数值 diff（changed/added/removed、嵌套路径、非数值不误收）；
 * - M53-L4: 隔离副本分支重算 → 主工作区旧产物不变、输出新旧数值 diff；失败退出如实返回。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { sha256hex } from '../../src/chain/index.ts'
import {
  Ledger,
  buildLineageDag,
  diffNumericJson,
  evaluateLineageImpact,
  recomputeLineageArtifactIsolated,
  type EvidenceRecord,
  type ReproCapsule,
  type TaskId,
} from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const
const MODEL = { kind: 'model', sessionId: 's-m53' } as const

function put(path: string, text: string): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text, 'utf8')
  return sha256hex(Buffer.from(text, 'utf8'))
}

function repro(over: Partial<ReproCapsule>): ReproCapsule {
  return {
    command: 'python script.py',
    codeSha256: '1'.repeat(64),
    inputSha256s: { input: '2'.repeat(64) },
    envFingerprint: 'win32-py314',
    seed: 1,
    tolerance: 1e-9,
    ...over,
  }
}

test('M53-L1 阶段化血缘：raw/check/chart/report 节点、脚本路径、参数与独立校验元数据进 DAG', () => {
  const t = makeTmp('voidia-m53-l1-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const rawPath = join(ws, 'raw.csv')
  const checkPath = join(ws, 'check.json')
  const chartPath = join(ws, 'chart.json')
  const reportPath = join(ws, 'report.md')
  const scriptPath = join(ws, 'script.py')
  const rawSha = put(rawPath, 'x,y\n1,2\n')
  const scriptSha = put(scriptPath, 'print("check")\n')
  const checkSha = put(checkPath, '{"passed":true}\n')
  const chartSha = put(chartPath, '{"chart":"line"}\n')
  const reportSha = put(reportPath, '# Report\n')
  const ledger = Ledger.open(join(t.dir, 'core.sqlite'))
  try {
    const t0 = ledger.create(OWNER, { title: 'm53 pipeline', objective: 'stage lineage', acceptance: { kind: 'owner-confirm' } })
    let cur = ledger.activate(OWNER, { id: t0.id, revision: t0.revision })
    cur = ledger.addEvidence(OWNER, { id: cur.id, revision: cur.revision }, {
      artifactPath: rawPath, producedBy: 'owner-raw',
      repro: repro({ stage: 'raw', command: 'raw captured', codeSha256: scriptSha, codePath: 'script.py', inputSha256s: { 'raw-source': 'a'.repeat(64) } }),
    })
    cur = ledger.addEvidence(OWNER, { id: cur.id, revision: cur.revision }, {
      artifactPath: checkPath, producedBy: 'worker-check',
      repro: repro({
        stage: 'check', independent: true, command: 'python script.py --check', codeSha256: scriptSha, codePath: 'script.py',
        inputSha256s: { 'raw.csv': rawSha }, params: { alpha: 0.5, iterations: 3, strict: true }, seed: 7,
      }),
    })
    cur = ledger.addEvidence(OWNER, { id: cur.id, revision: cur.revision }, {
      artifactPath: chartPath, producedBy: 'worker-chart',
      repro: repro({
        stage: 'chart', codeSha256: scriptSha, codePath: 'script.py', inputSha256s: { check: checkSha },
        params: { alpha: 0.5 }, seed: 7,
      }),
    })
    cur = ledger.addEvidence(OWNER, { id: cur.id, revision: cur.revision }, {
      artifactPath: reportPath, producedBy: 'worker-report',
      repro: repro({
        stage: 'report', codeSha256: scriptSha, codePath: 'script.py', inputSha256s: { chart: chartSha },
        params: { alpha: 0.5 }, seed: 7,
      }),
    })
    const dag = ledger.lineageGraph()
    assert.equal(dag.hasCycle, false)
    assert.equal(dag.incompleteEvidence.length, 0)
    const node = (p: string) => dag.nodeBySha(p)
    assert.equal(node(rawSha)?.stage, 'raw')
    assert.equal(node(checkSha)?.stage, 'check')
    assert.equal(node(checkSha)?.repro?.independent, true)
    assert.equal(node(chartSha)?.stage, 'chart')
    assert.equal(node(reportSha)?.stage, 'report')
    assert.deepEqual(node(checkSha)?.repro?.params, { alpha: 0.5, iterations: 3, strict: true })
    assert.equal(node(checkSha)?.repro?.seed, 7)
    const codeNode = node(scriptSha)
    assert.ok(codeNode)
    assert.equal(codeNode.kind, 'code')
    assert.equal(codeNode.stage, 'script')
    assert.ok(codeNode.paths.includes('script.py'), 'codePath 必须进入 code 节点路径，供脚本变更检查')
    const ancestors = dag.ancestorsOf(reportSha).map((n) => n.sha256)
    for (const sha of [rawSha, checkSha, chartSha, scriptSha]) assert.ok(ancestors.includes(sha), `report 祖先缺少 ${sha.slice(0, 8)}`)

    // 新字段在导入/导出往返后保持
    const imported = Ledger.importDoc(join(t.dir, 'roundtrip.sqlite'), ledger.exportDoc())
    try {
      const dag2 = imported.lineageGraph()
      assert.equal(dag2.nodeBySha(checkSha)?.repro?.stage, 'check')
      assert.equal(dag2.nodeBySha(scriptSha)?.stage, 'script')
    } finally { imported.close() }

    // 非法 stage / params 非标量必须被 ledger 拒绝
    const fresh = ledger.create(OWNER, { title: 'validate', objective: 'bad repro', acceptance: { kind: 'owner-confirm' } })
    const freshAct = ledger.activate(OWNER, { id: fresh.id, revision: fresh.revision })
    assert.throws(
      () => ledger.addEvidence(OWNER, { id: freshAct.id, revision: freshAct.revision }, { artifactPath: rawPath, producedBy: 'x', repro: { stage: 'bogus' as never } }),
      /stage|INVALID_INPUT/,
    )
    assert.throws(
      () => ledger.addEvidence(OWNER, { id: freshAct.id, revision: freshAct.revision }, {
        artifactPath: rawPath, producedBy: 'x', repro: { params: { nested: { bad: 1 } as never } },
      }),
      /params|INVALID_INPUT/,
    )
    assert.equal(ledger.get(freshAct.id).revision, freshAct.revision, '被拒绝的 addEvidence 不推进 revision')
  } finally {
    ledger.close()
    t.cleanup()
  }
})

test('M53-L2 上游文件/参数/种子/脚本变更 → 受影响下游标 stale，无关分支不受污染；缺失证据只报 unverified', () => {
  const t = makeTmp('voidia-m53-l2-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const dataPath = join(ws, 'data.json')
  const scriptPath = join(ws, 'script.js')
  const chartPath = join(ws, 'chart.json')
  const reportPath = join(ws, 'report.json')
  const otherDataPath = join(ws, 'other-data.json')
  const otherScriptPath = join(ws, 'other-script.js')
  const otherPath = join(ws, 'other.json')
  const data1 = '{"v":1}\n'
  const dataSha = put(dataPath, data1)
  const script1 = 'export const v = 1\n'
  const scriptSha = put(scriptPath, script1)
  const chartText = '{"y":6}\n'
  const chartSha = put(chartPath, chartText)
  const reportText = '{"summary":"ok"}\n'
  const reportSha = put(reportPath, reportText)
  const otherDataText = '{"q":9}\n'
  const otherDataSha = put(otherDataPath, otherDataText)
  const otherScriptSha = put(otherScriptPath, 'export const other = true\n')
  const otherText = '{"z":1}\n'
  const otherSha = put(otherPath, otherText)

  const ledger = Ledger.open(join(t.dir, 'core.sqlite'))
  try {
    const t0 = ledger.create(OWNER, { title: 'impact', objective: 'stale propagation', acceptance: { kind: 'owner-confirm' } })
    let cur = ledger.activate(OWNER, { id: t0.id, revision: t0.revision })
    cur = ledger.addEvidence(OWNER, { id: cur.id, revision: cur.revision }, {
      artifactPath: chartPath, producedBy: 'chart',
      repro: repro({
        stage: 'chart', command: 'node script.js', codeSha256: scriptSha, codePath: 'script.js',
        inputSha256s: { 'data.json': dataSha }, params: { alpha: 0.5 }, seed: 7,
      }),
    })
    cur = ledger.addEvidence(OWNER, { id: cur.id, revision: cur.revision }, {
      artifactPath: reportPath, producedBy: 'report',
      repro: repro({
        stage: 'report', command: 'node script.js', codeSha256: scriptSha, codePath: 'script.js',
        inputSha256s: { chart: chartSha }, params: { alpha: 0.5 }, seed: 7,
      }),
    })
    cur = ledger.addEvidence(OWNER, { id: cur.id, revision: cur.revision }, {
      artifactPath: otherPath, producedBy: 'other',
      repro: repro({
        stage: 'chart', command: 'node other-script.js', codeSha256: otherScriptSha, codePath: 'other-script.js',
        inputSha256s: { 'other-data.json': otherDataSha }, params: { beta: 1 }, seed: 3,
      }),
    })
    const dag = ledger.lineageGraph()
    const base = evaluateLineageImpact(dag, { workspaceRoot: ws })
    assert.equal(ledger.lineageImpact({ workspaceRoot: ws }).stale.length, 0, 'Ledger.lineageImpact 便利入口应与纯函数一致')
    assert.equal(base.stale.length, 0)
    assert.equal(base.directChanges.length, 0)
    for (const sha of [dataSha, scriptSha, chartSha, reportSha, otherSha]) {
      assert.equal(base.states.get(sha)?.freshness, 'fresh', `基线应为 fresh: ${sha.slice(0, 8)}`)
    }

    // 1) 上游输入文件内容变化
    put(dataPath, '{"v":2}\n')
    const byFile = evaluateLineageImpact(dag, { workspaceRoot: ws })
    assert.equal(ledger.lineageImpact({ workspaceRoot: ws }).isStale(reportSha), true)
    assert.equal(byFile.isStale(dataSha), true)
    assert.equal(byFile.isStale(chartSha), true)
    assert.equal(byFile.isStale(reportSha), true)
    assert.equal(byFile.isStale(otherSha), false)
    assert.ok(byFile.directChanges.some((d) => d.sha256 === dataSha && d.kind === 'file-content-changed'))
    assert.equal(byFile.states.get(dataSha)?.freshness, 'stale')
    assert.ok(byFile.states.get(chartSha)?.rootCauses.includes(dataSha))
    assert.ok(byFile.states.get(reportSha)?.rootCauses.includes(dataSha))
    assert.equal(byFile.states.get(otherSha)?.freshness, 'fresh')

    // 恢复输入，再验证参数变化
    put(dataPath, data1)
    const baseAgain = evaluateLineageImpact(dag, { workspaceRoot: ws })
    assert.equal(baseAgain.stale.length, 0, '恢复输入后重新评估应回到干净')

    const byParam = evaluateLineageImpact(dag, {
      workspaceRoot: ws,
      currentParams: { [chartSha]: { params: { alpha: 0.6 }, seed: 7 } },
    })
    assert.equal(byParam.isStale(chartSha), true)
    assert.equal(byParam.isStale(reportSha), true)
    assert.equal(byParam.isStale(dataSha), false)
    assert.equal(byParam.isStale(otherSha), false)
    assert.ok(byParam.directChanges.some((d) => d.sha256 === chartSha && d.kind === 'param-changed'))
    assert.ok(byParam.states.get(reportSha)?.rootCauses.includes(chartSha))

    const bySeed = evaluateLineageImpact(dag, {
      workspaceRoot: ws,
      currentParams: { [chartSha]: { params: { alpha: 0.5 }, seed: 8 } },
    })
    assert.ok(bySeed.directChanges.some((d) => d.sha256 === chartSha && d.kind === 'seed-changed'))
    assert.equal(bySeed.isStale(reportSha), true)

    // 3) 脚本（codePath）变化
    put(scriptPath, 'export const v = 2\n')
    const byCode = evaluateLineageImpact(dag, { workspaceRoot: ws })
    assert.equal(byCode.isStale(scriptSha), true)
    assert.equal(byCode.isStale(chartSha), true)
    assert.equal(byCode.isStale(reportSha), true)
    assert.equal(byCode.isStale(otherSha), false)
    assert.ok(byCode.directChanges.some((d) => d.sha256 === scriptSha && d.kind === 'file-content-changed'))

    // 4) 无 workspaceRoot、相对路径解析不到时只能 unverified，不误报 stale
    const noWs = evaluateLineageImpact(dag, {})
    assert.equal(noWs.isStale(chartSha), false)
    assert.ok(noWs.states.get(chartSha)?.freshness === 'unverified' || noWs.states.get(chartSha)?.freshness === 'fresh')
  } finally {
    ledger.close()
    t.cleanup()
  }
})

test('M53-L3 JSON 数值 diff：changed/added/removed、嵌套路径与忽略非数值', () => {
  const before = {
    a: 1,
    nested: { b: 2, same: 4 },
    list: [1, 2],
    removed: 7,
    text: 'before',
    nestedObj: { x: 1 },
  }
  const after = {
    a: 3,
    nested: { b: 2, same: 4 },
    list: [1, 4, 5],
    text: 'after',
    nestedObj: { y: 2 },
  }
  const diffs = diffNumericJson(before, after)
  const byPath = new Map(diffs.map((d) => [d.path, d]))
  assert.equal(byPath.has('$.a'), true)
  assert.deepEqual(byPath.get('$.a'), {
    path: '$.a', kind: 'changed', oldValue: 1, newValue: 3, delta: 2, relativeDelta: 2,
  })
  assert.equal(byPath.get('$.nested.same'), undefined)
  assert.deepEqual(byPath.get('$.list[1]'), {
    path: '$.list[1]', kind: 'changed', oldValue: 2, newValue: 4, delta: 2, relativeDelta: 1,
  })
  assert.deepEqual(byPath.get('$.list[2]'), {
    path: '$.list[2]', kind: 'added', oldValue: null, newValue: 5, delta: null, relativeDelta: null,
  })
  assert.deepEqual(byPath.get('$.removed'), {
    path: '$.removed', kind: 'removed', oldValue: 7, newValue: null, delta: null, relativeDelta: null,
  })
  assert.equal(byPath.has('$.text'), false, '非数值变化不进数值 diff')
  assert.deepEqual(diffs.map((d) => d.path), [...diffs.map((d) => d.path)].sort())
  assert.equal(diffNumericJson({ a: 0 }, { a: 1 })[0]?.relativeDelta, null, '零基线的相对变化记 null')
})

test('M53-L4 隔离副本分支重算：主工作区旧产物不变、输出新旧数值 diff；失败退出不伪装成功', async () => {
  const t = makeTmp('voidia-m53-l4-')
  const ws = join(t.dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const inputPath = join(ws, 'input.json')
  const scriptPath = join(ws, 'script.js')
  const outDir = join(ws, 'out')
  mkdirSync(outDir, { recursive: true })
  const resultPath = join(outDir, 'result.json')
  const input1 = '{"x":2}\n'
  const inputSha = put(inputPath, input1)
  const scriptText = [
    "const fs = require('node:fs');",
    "const x = JSON.parse(fs.readFileSync('input.json', 'utf8')).x;",
    "fs.mkdirSync('out', { recursive: true });",
    "fs.writeFileSync('out/result.json', JSON.stringify({ value: x * 3, meta: { tag: 'm' } }));",
    '',
  ].join('\n')
  const scriptSha = put(scriptPath, scriptText)
  const oldOut = '{"value":6,"meta":{"tag":"m"}}'
  const oldSha = put(resultPath, oldOut)
  const record: EvidenceRecord = {
    taskId: 'task-m53' as TaskId,
    artifactPath: resultPath,
    sha256: oldSha,
    producedBy: 'sim',
    recordedAt: 1,
    repro: repro({
      stage: 'chart', command: 'node script.js', codeSha256: scriptSha, codePath: 'script.js',
      inputSha256s: { 'input.json': inputSha }, seed: 7, params: { factor: 3 },
    }),
  }
  const dag = buildLineageDag([record])
  assert.equal(evaluateLineageImpact(dag, { workspaceRoot: ws }).stale.length, 0)

  // 上游输入变化后，先在隔离副本里重算：主工作区 result 仍旧值
  put(inputPath, '{"x":4}\n')
  const impact = evaluateLineageImpact(dag, { workspaceRoot: ws })
  assert.equal(impact.isStale(resultPath), true)

  const res = await recomputeLineageArtifactIsolated({ workspaceRoot: ws, dag, target: resultPath, command: 'node script.js', timeoutMs: 30_000 })
  assert.equal(res.ok, true)
  assert.equal(res.exitCode, 0)
  assert.equal(res.changed, true)
  assert.equal(res.oldSha256, oldSha)
  assert.notEqual(res.newSha256, oldSha)
  assert.ok(res.isolatedDir.startsWith(join(ws, '.voidia-lineage')))
  assert.equal(existsSync(join(res.isolatedDir, 'out', 'result.json')), true)
  assert.equal(readFileSync(resultPath, 'utf8'), oldOut, '隔离重算不得改写主工作区旧产物')
  assert.equal(JSON.parse(readFileSync(join(res.isolatedDir, 'out', 'result.json'), 'utf8')).value, 12)
  const valueDiff = res.numericDiffs.find((d) => d.path === '$.value')
  assert.deepEqual(valueDiff, { path: '$.value', kind: 'changed', oldValue: 6, newValue: 12, delta: 6, relativeDelta: 1 })
  assert.equal(res.numericDiffs.some((d) => d.path === '$.meta.tag'), false)

  // 非零退出必须如实 fail，不能把旧产物当新结果
  const bad = await recomputeLineageArtifactIsolated({ workspaceRoot: ws, dag, target: resultPath, command: 'node -e "process.exit(3)"', timeoutMs: 30_000 })
  assert.equal(bad.ok, false)
  assert.equal(bad.exitCode, 3)
  assert.equal(bad.changed, false)
  assert.equal(bad.newSha256, null)
  t.cleanup()
})
