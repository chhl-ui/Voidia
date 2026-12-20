/**
 * 执行控制面切片测试（EC10–EC17）：
 * - EC10/EC11: wait 快照黑板条目与终态分支交接；
 * - EC12/EC12b: 高置信黑板证据可复核（工作区文件绝对路径与 kb:// 分片引用）；
 * - EC13/EC16/EC17: wait 快照整合清单、预算感知收尾契约与 adjudicate 并行盲验降级。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { realpathBestEffort } from '../../src/authority/index.ts'
import { adjudicateExplorationRun, createExplorationRunner, createExplorationTools } from '../../src/exploration/index.ts'
import { makeTmp } from '../support/tmp.ts'
import { setupBase } from '../support/exploration-fixture.ts'

const OWNER = { kind: 'owner' } as const

function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
test('EC10 wait 快照携带黑板条目：waitTimedOut 部分快照也可直接整合', async () => {
  const t = makeTmp('voidia-ec10-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
      },
    },
    store,
    blackboard,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'wait board snapshot', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec10',
      goal: 'wait snapshot board entries',
      branches: [
        { branchId: 'b-board-wait', role: 'scout', angle: 'board-wait-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: { maxBranches: 1, maxConcurrent: 1, maxRoundsPerBranch: 3, maxTotalCostUsd: 1, maxWallMs: 60_000, branchTimeoutMs: 30_000 },
    })
    const branch = branches[0]!
    for (let i = 0; i < 30; i += 1) {
      if (store.getBranch(branch.branchId)?.status === 'running') break
      await tick(5)
    }
    for (let i = 1; i <= 13; i += 1) {
      blackboard.post({
        runId: run.runId,
        branchId: branch.branchId,
        sessionId: branch.sessionId,
        kind: 'dead_end',
        title: `部分结论 ${i}`,
        content: i === 2 ? 'wait snapshot must include me' : `entry ${i}`,
        evidenceRefs: [`data/input-${i}.json`],
      })
    }

    const snap = await runner.waitForRun(run.runId, { timeoutMs: 30 })
    assert.equal(snap.waitTimedOut, true)
    assert.equal(snap.boardCount, 13)
    assert.equal(snap.boardEntries?.length, 12)
    assert.equal(snap.boardEntries?.[0]?.title, '部分结论 2')
    assert.equal(snap.boardEntries?.[11]?.title, '部分结论 13')
    assert.equal(snap.boardEntries?.[0]?.content, 'wait snapshot must include me')
    assert.deepEqual(snap.boardEntries?.[0]?.evidenceRefs, ['data/input-2.json'])
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC11 终态分支不得静默：runner 为零黑板终态分支确定性生成交接条目', async () => {
  const t = makeTmp('voidia-ec11-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
      },
    },
    store,
    blackboard,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    timeoutMs: 120,
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'terminal handoff', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec11',
      goal: 'terminal branches must not be silent',
      runId: 'exp-ec11',
      branches: [
        { branchId: 'b-silent', role: 'deep', angle: 'silent-artifact-axis', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'b-has-board', role: 'deep', angle: 'manual-board-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 2,
        maxConcurrent: 2,
        maxRoundsPerBranch: 3,
        maxTotalCostUsd: 1,
        maxWallMs: 10_000,
      },
    })
    const silent = branches.find((b) => b.branchId === 'b-silent')!
    const hasBoard = branches.find((b) => b.branchId === 'b-has-board')!
    writeFileSync(join(silent.workDir, 'tmm_compute.py'), 'print("partial")\n', 'utf8')
    blackboard.post({
      runId: run.runId,
      branchId: hasBoard.branchId,
      sessionId: hasBoard.sessionId,
      kind: 'dead_end',
      title: '分支自行交接',
      content: 'branch wrote its own terminal note',
    })

    const snap = await runner.waitForRun(run.runId, { timeoutMs: 2_000 })
    for (const branch of snap.branches) {
      assert.equal(branch.status, 'failed')
      assert.equal(branch.errorCode, 'branch-timeout')
    }

    const systemEntries = snap.boardEntries.filter((entry) => entry.title.startsWith('系统终态交接'))
    assert.equal(systemEntries.length, 1, '只有零黑板分支应由 runner 补写终态交接')
    const handoff = systemEntries[0]!
    assert.equal(handoff.branchId, silent.branchId)
    assert.equal(handoff.kind, 'artifact_candidate')
    assert.match(handoff.content, /runner 代写/)
    assert.match(handoff.content, /branch-timeout/)
    assert.match(handoff.content, /未验证/)
    assert.equal(handoff.evidenceRefs.length, 1)
    assert.equal(isAbsolute(handoff.evidenceRefs[0]!), true, `evidenceRefs 必须用绝对路径避免 branch/workdir 二次解析漂移: ${handoff.evidenceRefs[0]}`)
    assert.equal(
      realpathBestEffort(handoff.evidenceRefs[0]!),
      realpathBestEffort(join(silent.workDir, 'tmm_compute.py')),
    )
    assert.equal(snap.boardEntries.some((entry) => entry.branchId === hasBoard.branchId && entry.title.startsWith('系统终态交接')), false)
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC12 高置信黑板证据必须可复核：finding/artifact_candidate 只接受工作区内已存在文件绝对路径', async () => {
  const t = makeTmp('voidia-ec12-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
      },
    },
    store,
    blackboard,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    summaryWaitMs: 0,
  })
  const registry = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
  const tools = createExplorationTools({
    register(def: unknown) {
      const d = def as { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }
      registry.set(d.name, d)
      return () => { registry.delete(d.name) }
    },
  } as never, { runner, blackboard, store, ledger, authority, workspace })

  try {
    authority.registerPrimarySession('lead-ec12')
    const draft = ledger.create(OWNER, { title: 'evidence refs', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-ec12')
    const started = await registry.get('voidia_explore_start')!.execute({
      goal: 'evidence validation',
      wait: true,
      waitTimeoutMs: 30,
      branches: [
        { branchId: 'b-evidence', role: 'deep', angle: 'evidence-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 1,
        maxConcurrent: 1,
        maxRoundsPerBranch: 2,
        maxTotalCostUsd: 1,
        maxWallMs: 10_000,
      },
    }, { agent: { session: { id: 'lead-ec12' } } }) as { branches: Array<{ sessionId: string; workDir: string }> }
    const branch = started.branches[0]!
    const exec = { agent: { session: { id: branch.sessionId } } }
    const artifact = join(branch.workDir, 'result.json')
    writeFileSync(artifact, '{"ok":true}\n', 'utf8')
    const post = (args: unknown) => registry.get('voidia_board_post')!.execute(args, exec)

    await assert.rejects(
      post({ kind: 'finding', title: 'missing', content: 'missing output', evidenceRefs: [join(branch.workDir, 'missing.json')] }),
      /evidenceRefs[\s\S]*已存在/,
    )
    await assert.rejects(
      post({ kind: 'artifact_candidate', title: 'relative', content: 'relative ref', evidenceRefs: ['result.json'] }),
      /evidenceRefs[\s\S]*绝对路径/,
    )
    await assert.rejects(
      post({ kind: 'finding', title: 'empty', content: 'no refs' }),
      /evidenceRefs[\s\S]*至少/,
    )
    await assert.rejects(
      post({ kind: 'finding', title: 'outside', content: 'outside workspace', evidenceRefs: [join(dataRoot, 'secret.txt')] }),
      /工作区内|受保护目录/,
    )

    const entry = await post({
      kind: 'finding',
      title: 'verified artifact exists',
      content: 'result file exists',
      evidenceRefs: [artifact],
    }) as { kind: string; evidenceRefs: string[] }
    assert.equal(entry.kind, 'finding')
    assert.deepEqual(entry.evidenceRefs, [artifact])

    const deadEnd = await post({ kind: 'dead_end', title: 'blocked', content: 'could not execute python' }) as { kind: string }
    assert.equal(deadEnd.kind, 'dead_end')
  } finally {
    tools.dispose()
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC12b 纯 KB 探索 finding 允许已核实 kb:// 分片引用，禁止伪造分片与 artifact_candidate 混用', async () => {
  const { KbStore } = await import('../../src/kb/index.ts')
  const t = makeTmp('voidia-ec12b-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const kb = KbStore.open(join(dataRoot, 'kb.sqlite'))
  kb.ingest({
    uri: 'kb://optics/spec-2026.md',
    title: 'Optics Spec',
    content: 'Design wavelength is 587.6 nm.',
    tags: ['optics'],
  })
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
      },
    },
    store,
    blackboard,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    timeoutMs: 10_000,
    summaryWaitMs: 0,
  })
  const registry = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
  const tools = createExplorationTools(
    {
      register(def: { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }) {
        registry.set(def.name, def)
        return () => { registry.delete(def.name) }
      },
    },
    { runner, blackboard, store, ledger, authority, workspace, kb },
  )
  try {
    authority.registerPrimarySession('lead-ec12b')
    const draft = ledger.create(OWNER, { title: 'ec12b', objective: 'o', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'lead-ec12b')

    const started = await registry.get('voidia_explore_start')!.execute({
      goal: 'kb scout evidence',
      phase: 'scout',
      branches: [{ role: 'scout', angle: 'kb-a', falsificationCriterion: 'missing', prompt: 'p' }],
      budget: { maxBranches: 1, maxConcurrent: 1, maxRoundsPerBranch: 2, maxTotalCostUsd: 1, maxWallMs: 10_000 },
    }, { agent: { session: { id: 'lead-ec12b' } } }) as { branches: Array<{ sessionId: string }> }
    const exec = { agent: { session: { id: started.branches[0]!.sessionId } } }
    const post = (args: unknown) => registry.get('voidia_board_post')!.execute(args, exec)

    // 1) 真实存在的 KB chunk 引用（带括号与裸 URI 均放行）
    const ok1 = await post({
      kind: 'finding',
      title: 'wavelength found',
      content: '587.6 nm',
      evidenceRefs: ['[kb:kb://optics/spec-2026.md#chunk-0]'],
    }) as { kind: string; evidenceRefs: string[] }
    assert.equal(ok1.kind, 'finding')
    assert.deepEqual(ok1.evidenceRefs, ['[kb:kb://optics/spec-2026.md#chunk-0]'])

    const ok2 = await post({
      kind: 'finding',
      title: 'wavelength bare',
      content: '587.6 nm',
      evidenceRefs: ['kb://optics/spec-2026.md#chunk-0'],
    }) as { kind: string; evidenceRefs: string[] }
    assert.equal(ok2.kind, 'finding')

    // 2) 不存在的 KB 分片必须被拒（禁伪造引用）
    await assert.rejects(
      post({ kind: 'finding', title: 'fake', content: 'fake', evidenceRefs: ['[kb:kb://optics/nonexistent.md#chunk-0]'] }),
      /KB 分片不存在/,
    )
    await assert.rejects(
      post({ kind: 'finding', title: 'fake-idx', content: 'fake', evidenceRefs: ['kb://optics/spec-2026.md#chunk-99'] }),
      /KB 分片不存在/,
    )

    // 3) artifact_candidate 仍只允许工作区文件绝对路径，拒绝 KB 引用
    await assert.rejects(
      post({ kind: 'artifact_candidate', title: 'bad-kind', content: 'bad', evidenceRefs: ['[kb:kb://optics/spec-2026.md#chunk-0]'] }),
      /绝对路径/,
    )
  } finally {
    tools.dispose()
    await runner.dispose()
    kb.close()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC13 wait 快照提供整合清单：产物 manifest、终态禁 prune 与证据/收尾契约', async () => {
  const t = makeTmp('voidia-ec13-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (o: unknown) => {
          const sessionId = String((o as { sessionId?: unknown })?.sessionId ?? '')
          const agent = {
            status: 'running',
            followup: () => {
              if (sessionId.includes('b-done')) {
                setTimeout(() => { agent.status = 'idle' }, 5)
              }
            },
            cancel: () => { agent.status = 'idle' },
          }
          return { agent, dispose: async () => {} }
        },
      },
    },
    store,
    blackboard,
    authority,
    ledger,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'integration snapshot', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id,
      parentSessionId: 'lead-ec13',
      goal: 'parent integration guide',
      branches: [
        { branchId: 'b-done', role: 'deep', angle: 'done-axis', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'b-active', role: 'deep', angle: 'active-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: {
        maxBranches: 2,
        maxConcurrent: 2,
        maxRoundsPerBranch: 3,
        maxTotalCostUsd: 1,
        maxWallMs: 60_000,
        branchTimeoutMs: 30_000,
      },
    })
    const done = branches.find((b) => b.branchId === 'b-done')!
    const active = branches.find((b) => b.branchId === 'b-active')!
    mkdirSync(done.workDir, { recursive: true })
    mkdirSync(active.workDir, { recursive: true })
    mkdirSync(join(workspace, 'data'), { recursive: true })
    const activeArtifact = join(active.workDir, 'partial-result.json')
    writeFileSync(activeArtifact, '{"partial":"M3"}\n', 'utf8')
    const helperScript = join(done.workDir, 'calc.py')
    const artifact = join(done.workDir, 'result.json')
    const inputEvidence = join(workspace, 'data', 'input.json')
    writeFileSync(helperScript, 'print("partial")\n', 'utf8')
    writeFileSync(artifact, '{"winner":"M3"}\n', 'utf8')
    writeFileSync(inputEvidence, '{"input":true}\n', 'utf8')
    blackboard.post({
      runId: run.runId,
      branchId: done.branchId,
      sessionId: done.sessionId,
      kind: 'finding',
      title: 'decisive numeric result',
      content: 'M3 passes threshold',
      evidenceRefs: [helperScript, artifact],
    })
    blackboard.post({
      runId: run.runId,
      branchId: done.branchId,
      sessionId: done.sessionId,
      kind: 'dead_end',
      title: 'input-only reconnaissance note',
      content: 'input was inspected but no candidate artifact was produced',
      evidenceRefs: [inputEvidence],
    })

    for (let i = 0; i < 100; i += 1) {
      const st = store.getBranch(done.branchId)?.status
      if (st === 'completed' || st === 'failed' || st === 'pruned') break
      await tick(5)
    }
    assert.equal(store.getBranch(done.branchId)?.status, 'completed')

    const snap = await runner.waitForRun(run.runId, { timeoutMs: 30 })
    assert.equal(snap.waitTimedOut, true)
    const integration = (snap as unknown as { integration?: any }).integration
    assert.ok(integration, 'wait 快照必须携带 integration 整合清单')
    assert.equal(integration.state, 'partial-active')
    assert.deepEqual(integration.activeBranchIds, [active.branchId])
    assert.deepEqual(integration.terminalBranchIds, [done.branchId])
    assert.deepEqual(integration.prunableBranchIds, [active.branchId])
    assert.deepEqual(integration.doNotPruneBranchIds, [done.branchId])
    assert.match(integration.prunePolicy, /终态/)
    assert.match(integration.prunePolicy, /不要重复 prune|不得重复 prune/)

    const item = integration.artifactManifest.find((x: any) => x.branchId === done.branchId)
    assert.ok(item, 'manifest 必须包含黑板 evidenceRefs 指向的产物')
    assert.equal(isAbsolute(item.path), true)
    assert.equal(realpathBestEffort(item.path), realpathBestEffort(artifact))
    assert.equal(item.boardKind, 'finding')
    assert.equal(item.sourceTrust, 'local')
    assert.equal(item.provenance, 'model-board-evidence')
    assert.equal(item.verification, 'unverified')
    assert.ok(item.sizeBytes > 0)
    assert.equal(
      integration.artifactManifest.some((x: any) => realpathBestEffort(x.path) === realpathBestEffort(inputEvidence)),
      false,
      'artifactManifest 只列分支候选产物/最终输出，不把输入数据伪装成产物',
    )
    const activeItem = integration.artifactManifest.find((x: any) => x.branchId === active.branchId)
    assert.ok(activeItem, '活跃分支已落盘但尚未写黑板的候选产物也必须进入 manifest')
    assert.equal(realpathBestEffort(activeItem.path), realpathBestEffort(activeArtifact))
    assert.equal(activeItem.provenance, 'runner-workdir-scan')
    assert.equal(activeItem.verification, 'unverified')

    assert.equal(integration.finishContract.taskId, task.id)
    assert.equal(integration.finishContract.taskPhase, 'active')
    assert.equal(integration.finishContract.registeredEvidenceCount, 0)
    assert.match(integration.finishContract.requiredOrder.join('\n'), /voidia_explore_promote/)
    const actions = integration.recommendedNextActions.join('\n')
    assert.match(actions, /voidia_explore_promote/)
    assert.match(actions, /voidia_task_add_evidence/)
    assert.match(actions, /voidia_task_claim_done/)
    assert.match(actions, /不要重复 prune|不得重复 prune/)
    assert.match(actions, /Start-Sleep|空等|轮询/)
    assert.match(actions, /先.*主工作区.*out/)
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC16 整合快照预算感知：budgetOutlook 实测成本证据 + 收尾契约定 adjudicate 为独立复核指定路径并禁止整合期重算', async () => {
  const t = makeTmp('voidia-ec16-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async (o: unknown) => {
          const sessionId = String((o as { sessionId?: unknown })?.sessionId ?? '')
          const agent = {
            status: 'running',
            followup: () => {
              if (sessionId.includes('b-done')) {
                setTimeout(() => { agent.status = 'idle' }, 5)
              }
            },
            cancel: () => { agent.status = 'idle' },
          }
          return { agent, dispose: async () => {} }
        },
      },
    },
    store, blackboard, authority, ledger, workspace, dataRoot,
    provider: 'deepseek-official', model: 'deepseek-flash', summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'budget outlook', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id, parentSessionId: 'lead-ec16', goal: 'budget aware integration',
      branches: [
        { branchId: 'b-done', role: 'deep', angle: 'done-axis', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'b-active', role: 'deep', angle: 'active-axis', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: { maxBranches: 2, maxConcurrent: 2, maxRoundsPerBranch: 3, maxTotalCostUsd: 1, maxWallMs: 180_000, branchTimeoutMs: 30_000 },
    })
    const done = branches.find((b) => b.branchId === 'b-done')!
    mkdirSync(done.workDir, { recursive: true })
    const artifact = join(done.workDir, 'result.json')
    writeFileSync(artifact, '{"winner":"M3"}\n', 'utf8')
    blackboard.post({
      runId: run.runId, branchId: done.branchId, sessionId: done.sessionId,
      kind: 'finding', title: 'decisive numeric result', content: 'M3 passes', evidenceRefs: [artifact],
    })
    for (let i = 0; i < 100; i += 1) {
      const st = store.getBranch(done.branchId)?.status
      if (st === 'completed' || st === 'failed' || st === 'pruned') break
      await tick(5)
    }
    assert.equal(store.getBranch(done.branchId)?.status, 'completed')
    // 注入实测执行成本（模拟真实分支 38–51s 量级的重数值执行）。
    const cur = store.getBranch(done.branchId)!
    store.upsertBranch({ ...cur, executionMs: 47_000 })

    const snap = await runner.waitForRun(run.runId, { timeoutMs: 30 })
    const integration = (snap as unknown as { integration?: any }).integration
    const outlook = integration.budgetOutlook
    assert.ok(outlook, 'integration 必须携带 budgetOutlook 预算感知性决策输入')
    assert.equal(typeof outlook.runElapsedMs, 'number')
    assert.ok(outlook.runElapsedMs >= 0, `runElapsedMs 必须非负，实际 ${outlook.runElapsedMs}`)
    assert.equal(typeof outlook.runRemainingWallMs, 'number')
    assert.ok(outlook.runRemainingWallMs <= 180_000, `runRemainingWallMs 不得超 maxWallMs，实际 ${outlook.runRemainingWallMs}`)
    assert.ok(
      Math.abs((outlook.runElapsedMs + outlook.runRemainingWallMs) - 180_000) < 5_000,
      `elapsed+remaining 应与 maxWallMs 一致，实际 ${outlook.runElapsedMs}+${outlook.runRemainingWallMs}`,
    )
    assert.equal(
      outlook.recomputeCostFloorMs,
      47_000,
      `recomputeCostFloorMs 必须取终态分支实测 executionMs 最大值作为全量重算成本下限证据，实际 ${outlook.recomputeCostFloorMs}`,
    )
    assert.ok(
      Array.isArray(outlook.branchExecutionEvidence)
        && outlook.branchExecutionEvidence.some((x: any) => x.branchId === done.branchId && x.executionMs === 47_000),
      'branchExecutionEvidence 必须逐分支列出实测执行成本',
    )
    assert.match(String(outlook.decisionLine ?? ''), /重算|adjudicate/i, 'decisionLine 必须给出重算 vs adjudicate 的决策表述')

    const order = integration.finishContract.requiredOrder.join('\n')
    assert.match(order, /voidia_explore_adjudicate/, '收尾契约必须包含 adjudicate')
    assert.match(order, /独立复核/, '收尾契约必须把 adjudicate 表述为独立复核路径')
    assert.match(order, /单一候选|单候选|多候选冲突.*不|不只/, '契约必须明确 adjudicate 不只用于多候选冲突，单一候选依赖同样适用')
    assert.match(order, /禁止|严禁/, '契约必须含禁止性条款')
    assert.match(order, /重算/, '禁止性条款必须针对整合期全量重算')
    assert.match(order, /schema|量级|不变量/, '契约必须枚举轻量核对项（schema/量级/不变量抽查）')
    assert.match(order, /inconclusive/i, '契约必须覆盖 adjudicate inconclusive 的降级路径')
    const warningText = `${integration.finishContract.warning}\n${order}`
    assert.match(warningText, /不是重算许可|不得转为重算|降级/, 'inconclusive 必须明确不等于重算许可证')
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('EC17 adjudicate 并行盲验与降级：候选并发执行、verifier 异常降级 inconclusive 不毁矩阵、超时有界', async () => {
  const t = makeTmp('voidia-ec17-')
  const { workspace, dataRoot, ledger, authority, store, blackboard } = setupBase(t)
  const runner = createExplorationRunner({
    ctx: {
      get: (n: string) => n !== 'agents' ? undefined : {
        create: async () => ({
          agent: { status: 'running', followup: () => {}, cancel: () => {} },
          dispose: async () => {},
        }),
      },
    },
    store, blackboard, authority, ledger, workspace, dataRoot,
    provider: 'deepseek-official', model: 'deepseek-flash', summaryWaitMs: 0,
  })

  try {
    const draft = ledger.create(OWNER, { title: 'parallel adjudicate', objective: 'obj', acceptance: { kind: 'owner-confirm' } })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    const { run, branches } = runner.startRun({
      taskId: task.id, parentSessionId: 'lead-ec17', goal: 'parallel verification',
      branches: [
        { branchId: 'br-a', role: 'deep', angle: 'axis-a', falsificationCriterion: 'f', prompt: 'p' },
        { branchId: 'br-b', role: 'deep', angle: 'axis-b', falsificationCriterion: 'f', prompt: 'p' },
      ],
      budget: { maxBranches: 2, maxConcurrent: 2, maxRoundsPerBranch: 3, maxTotalCostUsd: 1, maxWallMs: 60_000, branchTimeoutMs: 30_000 },
    })
    const brA = branches[0]!
    const brB = branches[1]!
    mkdirSync(brA.workDir, { recursive: true })
    mkdirSync(brB.workDir, { recursive: true })
    const artA = join(brA.workDir, 'result.txt')
    const artB = join(brB.workDir, 'result.txt')
    writeFileSync(artA, 'winner=A\n', 'utf8')
    writeFileSync(artB, 'winner=B\n', 'utf8')
    blackboard.post({
      runId: run.runId, branchId: brA.branchId, sessionId: brA.sessionId,
      kind: 'artifact_candidate', title: 'a result', content: 'ready', evidenceRefs: [artA],
    })
    blackboard.post({
      runId: run.runId, branchId: brB.branchId, sessionId: brB.sessionId,
      kind: 'artifact_candidate', title: 'b result', content: 'ready', evidenceRefs: [artB],
    })

    // 1) 并行：两候选各阻塞 120ms，区间必须重叠；同时记录 verifyFn 收到的 timeoutMs。
    const spans: Array<{ key: string; start: number; end: number }> = []
    const seenTimeoutMs: number[] = []
    const slowVerify = async (d: any, spec: any) => {
      if (typeof d?.timeoutMs === 'number') seenTimeoutMs.push(d.timeoutMs)
      const key = String(spec.artifactPaths[0]).includes('br-a') ? 'br-a' : 'br-b'
      const start = Date.now()
      await new Promise((r) => setTimeout(r, 120))
      const end = Date.now()
      spans.push({ key, start, end })
      return {
        sessionId: spec.verifierJobId, workDir: workspace, verdict: 'pass' as const,
        summary: 'VERDICT: PASS', brief: '', evidenceCount: 0, reproVerified: false,
      }
    }
    await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined }, store, blackboard, authority, ledger, workspace, dataRoot,
        provider: 'deepseek-official', model: 'deepseek-flash',
        verifyFn: slowVerify as any,
      },
      { runId: run.runId, problemSpec: 'check both candidates', postToBoard: false },
    )
    const spanA = spans.find((s) => s.key === 'br-a')!
    const spanB = spans.find((s) => s.key === 'br-b')!
    assert.ok(spanA && spanB, '两个候选都必须被盲验')
    assert.ok(
      spanA.start < spanB.end && spanB.start < spanA.end,
      '两候选盲验必须并行重叠执行（A ' + spanA.start + '-' + spanA.end + ', B ' + spanB.start + '-' + spanB.end + '）',
    )
    assert.equal(seenTimeoutMs.length, 2, 'verifyFn 必须收到显式 timeoutMs')
    for (const ms of seenTimeoutMs) {
      assert.ok(ms <= 90_000, 'verifier 超时必须有界（<=90s）而非继承整回合超时，实际 ' + ms)
    }

    // 2) 超时覆盖：显式 verifierTimeoutMs 必须透传。
    const overrideSeen: number[] = []
    await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined }, store, blackboard, authority, ledger, workspace, dataRoot,
        provider: 'deepseek-official', model: 'deepseek-flash',
        verifierTimeoutMs: 33_000,
        verifyFn: (async (d: any, spec: any) => {
          if (typeof d?.timeoutMs === 'number') overrideSeen.push(d.timeoutMs)
          return {
            sessionId: spec.verifierJobId, workDir: workspace, verdict: 'pass' as const,
            summary: 'VERDICT: PASS', brief: '', evidenceCount: 0, reproVerified: false,
          }
        }) as any,
      },
      { runId: run.runId, problemSpec: 'check timeout override', postToBoard: false },
    )
    assert.ok(overrideSeen.length > 0 && overrideSeen.every((ms) => ms === 33_000), '显式 verifierTimeoutMs 必须透传，实际 ' + overrideSeen.join(','))

    // 3) 降级：br-b verifier 抛错（如超时未收敛）不得毁矩阵，该行降级 inconclusive，br-a 仍正常推荐。
    const mixedVerify = async (_d: any, spec: any) => {
      if (String(spec.artifactPaths[0]).includes('br-b')) {
        throw new Error('clean-room verifier: 子会话未在时限内收敛')
      }
      return {
        sessionId: spec.verifierJobId, workDir: workspace, verdict: 'pass' as const,
        summary: 'VERDICT: PASS', brief: '', evidenceCount: 0, reproVerified: false,
      }
    }
    const matrix = await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined }, store, blackboard, authority, ledger, workspace, dataRoot,
        provider: 'deepseek-official', model: 'deepseek-flash',
        verifyFn: mixedVerify as any,
      },
      { runId: run.runId, problemSpec: 'degradation check', postToBoard: false },
    )
    assert.equal(matrix.rows.length, 2, '单候选 verifier 异常不得丢弃整行')
    const rowB = matrix.rows.find((r) => r.branchId === 'br-b')!
    assert.equal(rowB.cleanRoomVerdict, 'inconclusive', 'verifier 异常必须降级为 inconclusive 而非 throw 毁矩阵')
    assert.match(rowB.cleanRoomSummary, /未在时限内收敛|verifier|错误|异常/i, '降级行摘要必须保留 verifier 失败原因供归因')
    const rowA = matrix.rows.find((r) => r.branchId === 'br-a')!
    assert.equal(rowA.cleanRoomVerdict, 'pass')
    assert.equal(matrix.recommendedBranchId, 'br-a', '健康候选的推荐不得被异常候选连坐')
  } finally {
    await runner.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})
