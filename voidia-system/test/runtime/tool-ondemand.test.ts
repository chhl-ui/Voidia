/**
 * 系统层 P1 · 按需工具展示实验模式（`VOIDIA_TOOL_PROFILE=ondemand`）确定性单测（OD1–OD6）。
 *
 * 守卫不变量：
 * - 默认 `adaptive` 模式零变更（不注册 `tool_search`、不注入目录、45 个 `voidia_*` 零漂移）；
 * - `ondemand` 模式守住 45 工具注册回执、`adaptive` 前置门控、单调只增（addition-only）、
 *   全局固定工具序、静态目录不抖动与 Worker / Subagent 白名单隔离。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import {
  DEFERRED_TOOL_GROUPS,
  ON_DEMAND_TOOL_NAME,
  createOnDemandController,
  deferredGroupForTool,
  isDeferredToolInOnDemand,
  isToolVisibleInProfile,
  resolveToolProfileMode,
  type SessionToolProfileState,
} from '../../src/runtime/execution/tool-profile.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'

function fullTaskState(overrides: Partial<SessionToolProfileState> = {}): SessionToolProfileState {
  return {
    harnessTier: 'guided',
    hasBoundTask: true,
    taskPhase: 'active',
    hasRetryableSteps: false,
    hasExplorationRun: false,
    isExplorationSession: false,
    isSubagent: false,
    hasKbDocuments: true,
    hasCandidateSkills: true,
    hasActiveSkills: true,
    hasRetiredSkills: true,
    ...overrides,
  }
}

test('OD1 resolveToolProfileMode 支持 ondemand，Core/Deferred 分层与豁免边界精确', () => {
  assert.equal(resolveToolProfileMode(undefined), 'adaptive')
  assert.equal(resolveToolProfileMode('adaptive'), 'adaptive')
  assert.equal(resolveToolProfileMode('full'), 'full')
  assert.equal(resolveToolProfileMode('ondemand'), 'ondemand')
  assert.equal(resolveToolProfileMode(' ONDEMAND '), 'ondemand')
  assert.equal(resolveToolProfileMode('unknown-mode'), 'adaptive')

  assert.equal(ON_DEMAND_TOOL_NAME, 'tool_search')
  assert.deepEqual(
    DEFERRED_TOOL_GROUPS.map((g) => g.id),
    ['kb', 'skills', 'explore', 'research', 'delegation', 'inspection', 'continuity'],
  )

  // Core 必留工具绝不进入 deferred 集
  for (const core of [
    'voidia_memory_recall',
    'voidia_task_create',
    'voidia_task_list',
    'voidia_task_get',
    'voidia_task_claim_done',
    'voidia_task_block',
    'voidia_task_add_evidence',
    'voidia_task_step_begin',
    'voidia_task_step_end',
    'voidia_task_unblock',
    'voidia_task_resume',
    'voidia_task_step_retry',
  ]) {
    assert.equal(isDeferredToolInOnDemand(core), false, `核心工具 ${core} 不得被延迟`)
  }

  // 7 个延迟组代表工具均归属明确分组
  assert.equal(deferredGroupForTool('voidia_kb_search'), 'kb')
  assert.equal(deferredGroupForTool('voidia_skill_evaluate'), 'skills')
  assert.equal(deferredGroupForTool('voidia_explore_start'), 'explore')
  assert.equal(deferredGroupForTool('voidia_academic_search'), 'research')
  assert.equal(deferredGroupForTool('voidia_fanout'), 'delegation')
  assert.equal(deferredGroupForTool('voidia_artifact_check'), 'inspection')
  assert.equal(deferredGroupForTool('voidia_session_recall'), 'continuity')

  // ondemand 未激活时隐藏延迟工具，但保留核心；子会话/探索分支豁免延迟
  const task = fullTaskState()
  assert.equal(isToolVisibleInProfile('voidia_task_block', task, { mode: 'ondemand' }), true)
  assert.equal(isToolVisibleInProfile('voidia_kb_search', task, { mode: 'ondemand' }), false)
  assert.equal(
    isToolVisibleInProfile('voidia_kb_search', task, { mode: 'ondemand', unlockedTools: new Set(['voidia_kb_search']) }),
    true,
  )
  assert.equal(
    isToolVisibleInProfile('voidia_doc_inspect', fullTaskState({ isSubagent: true }), { mode: 'ondemand' }),
    true,
    '子会话应豁免按需延迟，交由 Worker 白名单收窄',
  )
  assert.equal(
    isToolVisibleInProfile('voidia_board_post', fullTaskState({ isExplorationSession: true }), { mode: 'ondemand' }),
    true,
    '探索分支应豁免按需延迟',
  )
})

test('OD2 单调控制器：按组批量解锁、中英文检索、单调只增、跨会话隔离与销毁清理', () => {
  const ctrl = createOnDemandController({
    stateForSession: (sid) => (sid === 'sess-empty'
      ? fullTaskState({ hasBoundTask: false, hasKbDocuments: false, hasCandidateSkills: false, hasActiveSkills: false, hasRetiredSkills: false })
      : fullTaskState()),
  })
  ctrl.recordToolMetadata('voidia_kb_search', '检索本地知识库文档', ['query', 'limit'])
  ctrl.recordToolMetadata('voidia_kb_read_chunk', '按块读取知识库原文', ['chunkId'])
  ctrl.recordToolMetadata('voidia_artifact_check', '结构自检 xlsx/docx/pdf/png 产物', ['path'])
  ctrl.recordToolMetadata('voidia_doc_inspect', '只读文档结构探针', ['path'])
  ctrl.recordToolMetadata('voidia_explore_start', '启动多分支探索', ['goal'])

  // 1) 批量按组加载
  const r1 = ctrl.activate('sess-a', { groups: ['kb', 'inspection'] })
  assert.deepEqual(
    [...r1.newlyUnlocked].sort(),
    ['voidia_artifact_check', 'voidia_doc_inspect', 'voidia_kb_read_chunk', 'voidia_kb_search'],
  )
  assert.equal(ctrl.unlockedFor('sess-a')?.has('voidia_kb_search'), true)
  // 跨会话隔离
  assert.equal(ctrl.unlockedFor('sess-b')?.has('voidia_kb_search') ?? false, false)

  // 2) 重复加载幂等（单调不退回）
  const r2 = ctrl.activate('sess-a', { groups: ['kb'] })
  assert.deepEqual(r2.newlyUnlocked, [])
  assert.ok(r2.alreadyUnlocked.includes('voidia_kb_search'))
  assert.equal(ctrl.unlockedFor('sess-a')?.has('voidia_artifact_check'), true)

  // 3) 关键词检索（中英文）
  const r3 = ctrl.activate('sess-b', { query: 'xlsx 产物自检' })
  assert.ok(r3.newlyUnlocked.includes('voidia_artifact_check'))

  // 4) 空库/未绑定任务不得绕过 adaptive 前置门控（OD3）
  const rEmpty = ctrl.activate('sess-empty', { groups: ['kb', 'explore'] })
  assert.deepEqual(rEmpty.newlyUnlocked, [])
  assert.deepEqual(rEmpty.alreadyUnlocked, [])

  // 5) 目录渲染跳过空组
  const dirEmpty = ctrl.renderDirectory('sess-empty')
  assert.ok(!dirEmpty.includes('- kb：'), '空 KB 不得列出 kb 分组')
  assert.ok(!dirEmpty.includes('- explore：'), '未绑定任务不得列出 explore 分组')
  const dirFull = ctrl.renderDirectory('sess-a')
  assert.ok(dirFull.includes('- kb：'))
  assert.ok(dirFull.includes('- explore：'))

  // 6) 销毁清理
  ctrl.clearSession('sess-a')
  assert.equal(ctrl.unlockedFor('sess-a'), undefined)
})

test('OD4–OD6 真实 startRuntime：ondemand 45 工具零漂移、显著减重、单调解锁、默认无污染与 Worker 隔离', { skip: !WIN, timeout: 180000 }, async () => {
  const priorProfile = process.env.VOIDIA_TOOL_PROFILE
  const priorTier = process.env.VOIDIA_HARNESS_TIER
  delete process.env.VOIDIA_HARNESS_TIER

  // ---------- Part A: 默认 adaptive 零污染（OD5） ----------
  {
    const t = makeTmp('voidia-od-default-')
    const dataRoot = join(t.dir, 'data')
    const ws = join(t.dir, 'ws')
    mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'test-key', 'utf8')
    delete process.env.VOIDIA_TOOL_PROFILE
    const app = await startRuntime({
      dataRoot,
      workspace: ws,
      mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    try {
      const toolsSvc = app.ctx.get('tools') as unknown as { list(): string[] }
      assert.equal(toolsSvc.list().includes(ON_DEMAND_TOOL_NAME), false, '默认 adaptive 下不得注册 tool_search')
      const sp = app.ctx.get('systemPrompt') as unknown as { render(ctx?: unknown): Promise<string> }
      const rendered = await sp.render({ agent: { session: { id: 'sess-default' } } })
      assert.equal(rendered.includes('【按需工具目录】'), false, '默认 adaptive 下不得注入按需目录')
    } finally {
      await app.dispose()
      t.cleanup()
    }
  }

  // ---------- Part B: ondemand 模式全流程与 Worker 隔离（OD4 + OD6） ----------
  {
    const t = makeTmp('voidia-od-active-')
    const dataRoot = join(t.dir, 'data')
    const ws = join(t.dir, 'ws')
    mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'test-key', 'utf8')
    process.env.VOIDIA_TOOL_PROFILE = 'ondemand'
    const app = await startRuntime({
      dataRoot,
      workspace: ws,
      mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    try {
      // 45 工具契约零漂移
      const voidiaRegistered = app.toolNames.filter((n) => n.startsWith('voidia_'))
      assert.equal(voidiaRegistered.length, 45, 'ondemand 模式下 toolNames 仍须为 45 个 voidia_*')
      assert.equal(app.toolNames.includes(ON_DEMAND_TOOL_NAME), false, 'tool_search 不得混入 voidia_* 清单')

      const sid = 'sess-od-main'
      // 灌满 KB + 全态技能 + 绑定 active Task
      app.kb!.ingest({ uri: 'local://od-doc', title: 'OD 文档', content: '测试内容', sourceTrust: 'owner' })
      const sk1 = app.skills!.propose({ kind: 'model', sessionId: sid }, { title: '候', trigger: 't', steps: ['s'] })
      const sk2 = app.skills!.propose({ kind: 'model', sessionId: sid }, { title: '活', trigger: 't', steps: ['s'] })
      const sk2e = app.skills!.evaluate({ kind: 'model', sessionId: sid }, { id: sk2, revision: app.skills!.get(sk2)!.revision }, { verdict: 'adopt', basis: 'ok' })
      app.skills!.adopt({ kind: 'model', sessionId: sid }, { id: sk2e.id, revision: sk2e.revision })
      void sk1

      const owner = { kind: 'owner' as const }
      const created = app.ledger.create(owner, { title: 'OD 任务', objective: '测试按需展示', acceptance: { kind: 'owner-confirm' } })
      const bound = app.ledger.bindSession(owner, { id: created.id, revision: created.revision }, sid)
      app.ledger.activate(owner, { id: bound.id, revision: bound.revision })

      const toolsSvc = app.ctx.get('tools') as unknown as {
        resolve(ctx: unknown): Promise<{ names: ReadonlySet<string>; dispose(): void }>
        schemas(scope?: unknown, toolSet?: unknown): Array<{ name: string; description?: string; parameters?: unknown }>
        executeTool(
          session: { id: string; cwd: string; header: { cwd: string } },
          agent: unknown,
          call: { callId: string; name: string; arguments: Record<string, unknown> },
        ): Promise<{ content: string; isError: boolean }>
      }
      const sp = app.ctx.get('systemPrompt') as unknown as { render(ctx?: unknown): Promise<string> }

      const fakeAgent = { session: { id: sid } }
      const activation = { agent: fakeAgent, modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' }, signal: new AbortController().signal }

      const resolveSnap = async () => {
        const ts = await toolsSvc.resolve(activation)
        try {
          const all = toolsSvc.schemas(fakeAgent, ts)
          const bytes = all.reduce((n, s) => n + Buffer.byteLength(JSON.stringify(s), 'utf8'), 0)
          return { names: all.map((s) => s.name), bytes }
        } finally {
          ts.dispose()
        }
      }

      // 初始满库 Task active：仅核心 9 个 voidia_* + 8 内置 + 1 tool_search = 18 个，总字节大幅瘦身
      const before = await resolveSnap()
      const beforeVoidia = before.names.filter((n) => n.startsWith('voidia_'))
      assert.equal(beforeVoidia.length, 9, `满库 active Task 初始应可见 9 个核心 voidia_*，实得 ${beforeVoidia.length}: ${beforeVoidia.join(', ')}`)
      assert.ok(before.names.includes(ON_DEMAND_TOOL_NAME), '主会话应可见 tool_search')
      assert.ok(before.names.includes('voidia_task_block'), '诚实停工红线必须常驻可见')
      assert.ok(!before.names.includes('voidia_kb_search'), 'KB 工具初始应延迟')
      assert.ok(!before.names.includes('voidia_artifact_check'), '探针工具初始应延迟')
      assert.ok(before.bytes < 14_000, `初始总 schema 字节应 < 14,000，实得 ${before.bytes}`)

      const sysBefore = await sp.render({ session: { id: sid }, agent: fakeAgent })
      assert.ok(sysBefore.includes('【按需工具目录】'))
      assert.ok(sysBefore.includes('- kb：'))

      // 通过真实 executeTool 调 tool_search 批量加载 kb + inspection
      const execRes = await toolsSvc.executeTool(
        { id: sid, cwd: ws, header: { cwd: ws } },
        fakeAgent,
        { callId: 'call-od-1', name: ON_DEMAND_TOOL_NAME, arguments: { groups: ['kb', 'inspection'] } },
      )
      assert.equal(execRes.isError, false, execRes.content)
      assert.ok(execRes.content.includes('voidia_kb_search'))
      assert.ok(execRes.content.includes('voidia_artifact_check'))

      const after = await resolveSnap()
      assert.ok(after.names.includes('voidia_kb_search'))
      assert.ok(after.names.includes('voidia_kb_read_chunk'))
      assert.ok(after.names.includes('voidia_artifact_check'))
      assert.ok(after.names.includes('voidia_doc_inspect'))
      // 全局注册顺序守恒（原可见工具相对次序不变）
      const preserved = after.names.filter((n) => before.names.includes(n))
      assert.deepEqual(preserved, before.names, '解锁后既有工具的相对顺序不得漂移')

      // systemPrompt 保持严格静态不变，避免破坏前缀缓存
      const sysAfter = await sp.render({ session: { id: sid }, agent: fakeAgent })
      assert.equal(sysAfter, sysBefore, '解锁后 systemPrompt 静态目录不得抖动')

      // OD6: Worker / Subagent 隔离：子会话不可见且不可调用 tool_search
      const agents = app.ctx.get('agents') as {
        create(opts: unknown): Promise<{ agent: { session: { id: string } }; dispose(): Promise<void> }>
      }
      const child = await agents.create({
        sessionId: 'subtask-od-worker',
        meta: { origin: 'subagent', parentSession: sid, delegationDepth: 1, cwd: ws },
        setup: (scope: { get(n: string): unknown }) => {
          const localTools = scope.get('tools') as { restrict(f: { allow: string[] }): void }
          localTools.restrict({ allow: ['read'] })
        },
      })
      try {
        const wTs = await toolsSvc.resolve({
          agent: child.agent,
          modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
          signal: new AbortController().signal,
        })
        try {
          const wNames = toolsSvc.schemas(child.agent, wTs).map((s) => s.name)
          assert.deepEqual(wNames, ['read'], '子会话工具面不得包含 tool_search 或越权工具')
        } finally {
          wTs.dispose()
        }
        const wExec = await toolsSvc.executeTool(
          { id: 'subtask-od-worker', cwd: ws, header: { cwd: ws } },
          child.agent,
          { callId: 'call-od-worker', name: ON_DEMAND_TOOL_NAME, arguments: { groups: ['kb'] } },
        )
        assert.equal(wExec.isError, true, '子会话直接调用 tool_search 必须被拒')
      } finally {
        await child.dispose()
      }
    } finally {
      await app.dispose()
      t.cleanup()
    }
  }

  if (priorProfile === undefined) delete process.env.VOIDIA_TOOL_PROFILE
  else process.env.VOIDIA_TOOL_PROFILE = priorProfile
  if (priorTier === undefined) delete process.env.VOIDIA_HARNESS_TIER
  else process.env.VOIDIA_HARNESS_TIER = priorTier
})
