/**
 * Tier 0 动态工具面裁剪（`src/runtime/execution/tool-profile.ts`）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import {
  createProfiledToolRegistry,
  EXPLORATION_ACTIVE_TOOLS,
  EXPLORATION_START_TOOLS,
  isToolVisibleInProfile,
  KB_TOOLS,
  resolveToolProfileMode,
  SKILL_ACTIVE_TOOLS,
  SKILL_CANDIDATE_TOOLS,
  SKILL_RETIRED_TOOLS,
  TASK_EXECUTION_TOOLS,
} from '../../src/runtime/execution/tool-profile.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'

test('TP1 纯策略矩阵：Chat / Task / Exploration 三档工具可见性精确', () => {
  assert.equal(resolveToolProfileMode(undefined), 'adaptive')
  assert.equal(resolveToolProfileMode('adaptive'), 'adaptive')
  assert.equal(resolveToolProfileMode('full'), 'full')
  assert.equal(resolveToolProfileMode('FULL'), 'full')

  // Chat 档：隐藏 11 个任务执行工具 + 9 个探索/黑板工具；保留 create/list/get/memory/kb/skill 等
  const chatState = { hasBoundTask: false, hasExplorationRun: false, isExplorationSession: false, isSubagent: false }
  for (const name of TASK_EXECUTION_TOOLS) {
    assert.equal(isToolVisibleInProfile(name, chatState), false, `Chat 档应隐藏 ${name}`)
  }
  for (const name of [...EXPLORATION_START_TOOLS, ...EXPLORATION_ACTIVE_TOOLS]) {
    assert.equal(isToolVisibleInProfile(name, chatState), false, `Chat 档应隐藏 ${name}`)
  }
  for (const keep of ['voidia_task_create', 'voidia_task_list', 'voidia_task_get', 'voidia_memory_recall', 'voidia_kb_search', 'voidia_doc_inspect']) {
    assert.equal(isToolVisibleInProfile(keep, chatState), true, `Chat 档（缺省数据标志）必须保留 ${keep}`)
  }
  // 空知识库 & 空技能库：隐藏 2 个 KB 工具 + 5 个技能后段管理工具 + voidia_skill_list
  const emptyDataChat = {
    ...chatState,
    hasKbDocuments: false,
    hasCandidateSkills: false,
    hasActiveSkills: false,
    hasRetiredSkills: false,
  }
  for (const name of [...KB_TOOLS, ...SKILL_CANDIDATE_TOOLS, ...SKILL_ACTIVE_TOOLS, ...SKILL_RETIRED_TOOLS, 'voidia_skill_list']) {
    assert.equal(isToolVisibleInProfile(name, emptyDataChat), false, `空库 Chat 档应隐藏 ${name}`)
  }
  assert.equal(isToolVisibleInProfile('voidia_skill_propose', emptyDataChat), true)
  assert.equal(isToolVisibleInProfile('voidia_skill_list', { ...emptyDataChat, hasActiveSkills: true }), true)
  assert.equal(isToolVisibleInProfile('voidia_kb_search', { ...emptyDataChat, hasKbDocuments: true }), true)
  assert.equal(isToolVisibleInProfile('voidia_skill_evaluate', { ...emptyDataChat, hasCandidateSkills: true }), true)
  assert.equal(isToolVisibleInProfile('voidia_skill_retire', { ...emptyDataChat, hasActiveSkills: true }), true)
  assert.equal(isToolVisibleInProfile('voidia_skill_restore', { ...emptyDataChat, hasRetiredSkills: true }), true)

  // Task 档（active、无探索单、无失败步骤）：
  // - 隐藏当前 phase/状态不可用的 voidia_task_unblock / voidia_task_resume / voidia_task_step_retry
  // - 保留核心任务执行工具（含 E8 显式步骤工具）+ voidia_explore_start
  const taskState = {
    hasBoundTask: true,
    taskPhase: 'active' as const,
    hasRetryableSteps: false,
    hasExplorationRun: false,
    isExplorationSession: false,
    isSubagent: false,
  }
  for (const hidden of ['voidia_task_step_retry', 'voidia_task_unblock', 'voidia_task_resume']) {
    assert.equal(isToolVisibleInProfile(hidden, taskState), false, `active Task 档应隐藏 ${hidden}`)
  }
  for (const keep of ['voidia_task_note', 'voidia_task_set_resume', 'voidia_task_step_begin', 'voidia_task_step_end', 'voidia_task_add_evidence', 'voidia_task_claim_done', 'voidia_task_block', 'voidia_task_pause']) {
    assert.equal(isToolVisibleInProfile(keep, taskState), true, `active Task 档应保留 ${keep}`)
  }
  assert.equal(isToolVisibleInProfile('voidia_task_unblock', { ...taskState, taskPhase: 'blocked' }), true, 'blocked 阶段应激活 voidia_task_unblock')
  assert.equal(isToolVisibleInProfile('voidia_task_resume', { ...taskState, taskPhase: 'paused' }), true, 'paused 阶段应激活 voidia_task_resume')
  assert.equal(isToolVisibleInProfile('voidia_task_step_retry', { ...taskState, hasRetryableSteps: true }), true, '有可重试步骤时应激活 voidia_task_step_retry')
  assert.equal(isToolVisibleInProfile('voidia_task_claim_done', { ...taskState, taskPhase: 'verifying' }), false, 'verifying 阶段应隐藏 voidia_task_claim_done')
  assert.equal(isToolVisibleInProfile('voidia_explore_start', taskState), true, 'Task 档应保留 voidia_explore_start')
  for (const name of EXPLORATION_ACTIVE_TOOLS) {
    assert.equal(isToolVisibleInProfile(name, taskState), false, `无探索单时应隐藏 ${name}`)
  }

  // Exploration 档（已有探索单，或探索分支自身）：放开剩余 8 个探索/黑板工具
  const expState = { hasBoundTask: true, hasExplorationRun: true, isExplorationSession: false, isSubagent: false }
  for (const name of EXPLORATION_ACTIVE_TOOLS) {
    assert.equal(isToolVisibleInProfile(name, expState), true, `Exploration 档应激活 ${name}`)
  }
  const branchState = { hasBoundTask: false, hasExplorationRun: false, isExplorationSession: true, isSubagent: true }
  assert.equal(isToolVisibleInProfile('voidia_board_post', branchState), true, '探索分支应可见 voidia_board_post')
  assert.equal(isToolVisibleInProfile('voidia_board_read', branchState), true, '探索分支应可见 voidia_board_read')
  assert.equal(isToolVisibleInProfile('voidia_explore_start', branchState), false, '子会话不得可见 voidia_explore_start')
})

test('TP2 createProfiledToolRegistry 包装行为与 full 逃生开关', () => {
  const registered: Array<{ name: string; hasWhen: boolean; when?: (ctx: unknown) => unknown }> = []
  const base = {
    register(def: unknown, opts?: { when?: (ctx: unknown) => unknown }) {
      const name = String((def as { name?: unknown }).name ?? '')
      registered.push({ name, hasWhen: typeof opts?.when === 'function', ...(opts?.when ? { when: opts.when } : {}) })
      return () => {}
    },
  }

  // full 模式不挂 when
  const fullReg = createProfiledToolRegistry(base, {
    mode: 'full',
    stateForSession: () => ({ hasBoundTask: false, hasExplorationRun: false, isExplorationSession: false, isSubagent: false }),
  })
  fullReg.register({ name: 'voidia_task_add_evidence' })
  assert.equal(registered[0]!.hasWhen, false, 'full 模式不得挂 when')

  // adaptive 模式对受控工具挂 when，对常驻工具不挂 when
  registered.length = 0
  let bound = false
  const adaptiveReg = createProfiledToolRegistry(base, {
    mode: 'adaptive',
    stateForSession: () => ({ hasBoundTask: bound, hasExplorationRun: false, isExplorationSession: false, isSubagent: false }),
  })
  adaptiveReg.register({ name: 'voidia_memory_recall' })
  adaptiveReg.register({ name: 'voidia_task_add_evidence' })
  assert.equal(registered[0]!.hasWhen, false, '常驻工具无需挂 when')
  assert.equal(registered[1]!.hasWhen, true, '任务执行工具应挂 when')
  const fakeCtx = { agent: { session: { id: 'sess-tp2' } } }
  assert.equal(registered[1]!.when!(fakeCtx), false)
  bound = true
  assert.equal(registered[1]!.when!(fakeCtx), true)
  // 缺 sessionId 时 fail-open
  assert.equal(registered[1]!.when!({}), true)
})

test('TP4 并发解析同一上下文仍各取一份快照，读取失败只在本次降级并保留原 when', async () => {
  const gates = new Map<string, (ctx: unknown) => boolean | Promise<boolean>>()
  const base = {
    register(def: unknown, options?: { when?: (ctx: unknown) => boolean | Promise<boolean> }) {
      const { name } = def as { name: string }
      if (options?.when) gates.set(name, options.when)
      return () => { gates.delete(name) }
    },
    async resolve(ctx: unknown) {
      const names: string[] = []
      for (const [name, when] of gates) if (await when(ctx)) names.push(name)
      return names
    },
  }
  const ctx = Object.freeze({ agent: { session: { id: 'sess-tp4' } } })
  let reads = 0
  let bound = true
  let unavailable = false
  let originalCalls = 0
  const tools = createProfiledToolRegistry(base, {
    mode: 'adaptive',
    stateForSession() {
      reads++
      if (unavailable) throw new Error('unavailable')
      return { hasBoundTask: bound, hasExplorationRun: false, isExplorationSession: false, isSubagent: false }
    },
  })
  tools.register({ name: 'voidia_task_note' })
  tools.register({ name: 'voidia_task_pause' })
  tools.register({ name: 'voidia_task_block' }, { when: async (context) => {
    assert.equal(context, ctx)
    originalCalls++
    return false
  } })
  const first = base.resolve(ctx)
  bound = false
  const second = base.resolve(ctx)
  assert.deepEqual(await Promise.all([first, second]), [['voidia_task_note', 'voidia_task_pause'], []])
  assert.equal(reads, 2)
  unavailable = true
  assert.deepEqual(await base.resolve(ctx), ['voidia_task_note', 'voidia_task_pause'])
  unavailable = false
  assert.deepEqual(await base.resolve(ctx), [])
  assert.equal(reads, 4)
  assert.equal(originalCalls, 2)
})

test('TP5 解析异常后异步回调不能读到旧状态，卸载时恢复宿主方法', async () => {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  let later: Promise<boolean> | undefined
  let bound = true
  let detach: (() => void) | undefined
  let when!: (ctx: unknown) => boolean | Promise<boolean>
  const base = {
    register(_def: unknown, options?: { when?: typeof when }) {
      when = options!.when!
      return () => {}
    },
    async resolve(ctx: unknown) {
      assert.equal(await when(ctx), true)
      later = ready.then(() => when(ctx))
      throw new Error('cancelled')
    },
  }
  const original = base.resolve
  const tools = createProfiledToolRegistry(base, {
    mode: 'adaptive',
    stateForSession: () => ({ hasBoundTask: bound, hasExplorationRun: false, isExplorationSession: false, isSubagent: false }),
    onDispose: off => { detach = off },
  })
  tools.register({ name: 'voidia_task_pause' })
  await assert.rejects(base.resolve({ agent: { session: { id: 'sess-tp5' } } }), /cancelled/)
  bound = false
  release()
  assert.equal(await later, false)
  detach!()
  assert.equal(base.resolve, original)
})

test('TP3 每次 tools.resolve() 只读一份状态，Chat→Task→Exploration 动态切换且 toolNames 维持 45', { skip: !WIN, timeout: 180000 }, async (tctx) => {
  const t = makeTmp('voidia-tp3-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'test-key', 'utf8')

  const prior = process.env.VOIDIA_TOOL_PROFILE
  const priorTier = process.env.VOIDIA_HARNESS_TIER
  delete process.env.VOIDIA_TOOL_PROFILE
  delete process.env.VOIDIA_HARNESS_TIER
  let app: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    app = await startRuntime({
      dataRoot,
      workspace: ws,
      mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    assert.equal(app.toolNames.filter((n) => n.startsWith('voidia_')).length, 45, '全局已注册 toolNames 仍须为 45')

    const toolsSvc = app.ctx.get('tools') as {
      resolve(ctx: { agent: unknown; modelSelection: unknown; signal: AbortSignal }): Promise<{ dispose(): void }>
      schemas(scope?: unknown, toolSet?: unknown): Array<{ name: string; description?: string; parameters?: unknown }>
    }
    const sid = 'sess-tp3-main'
    const fakeAgent = { session: { id: sid } }
    // 重用同一上下文、agent 和 signal，解析边界不能由这些对象的生命周期代替。
    const activation = Object.freeze({
      agent: fakeAgent,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
      signal: new AbortController().signal,
    })
    const binding = tctx.mock.method(app.ledger, 'taskForSession')
    const lists = [
      tctx.mock.method(app.ledger, 'steps'),
      tctx.mock.method(app.explorationStore!, 'listRuns'),
      tctx.mock.method(app.kb!, 'listDocuments'),
      tctx.mock.method(app.skills!, 'list'),
    ]
    const resolveVoidia = async () => {
      const before = binding.mock.callCount()
      const listCounts = lists.map(fn => fn.mock.callCount())
      const ts = await toolsSvc.resolve(activation)
      try {
        assert.equal(binding.mock.callCount() - before, 1, '每次解析只读取一次任务绑定')
        assert.deepEqual(lists.map(fn => fn.mock.callCount()), listCounts, '存在性判断不应加载整张列表')
        const list = toolsSvc.schemas(fakeAgent, ts).filter((s) => s.name.startsWith('voidia_'))
        const chars = list.reduce((n, s) => n + JSON.stringify(s).length, 0)
        return { names: list.map((s) => s.name), chars }
      } finally {
        ts.dispose()
      }
    }

    // 1) Chat 档（空 KB + 空技能库）：隐藏 11 任务执行 + 9 探索 + 2 KB + 6 技能管理工具（含空库 skill_list）= 45 → 17（含 2 firecrawl 联网工具）
    const chat = await resolveVoidia()
    assert.equal(chat.names.length, 17, `空库 Chat 档应可见 17 个 voidia_* 工具，实得 ${chat.names.length}: ${chat.names.join(', ')}`)
    assert.ok(chat.names.includes('voidia_academic_search'), 'Chat 档应可直接调用免 Key 学术检索')
    assert.ok(chat.names.includes('voidia_fanout'), 'Chat 档应可直接调用轻量并行扇出 voidia_fanout')
    assert.ok(!chat.names.includes('voidia_task_claim_done'))
    assert.ok(!chat.names.includes('voidia_explore_start'))
    assert.ok(!chat.names.includes('voidia_kb_search'), '空 KB 时应隐藏 voidia_kb_search')
    assert.ok(!chat.names.includes('voidia_skill_list'), '空技能库时应隐藏 voidia_skill_list')
    assert.ok(!chat.names.includes('voidia_skill_evaluate'), '无候选技能时应隐藏 voidia_skill_evaluate')
    assert.ok(!chat.names.includes('voidia_skill_retire'), '无活跃技能时应隐藏 voidia_skill_retire')
    assert.ok(chat.names.includes('voidia_skill_propose'), '空技能库仍须保留 voidia_skill_propose')
    assert.ok(chat.names.includes('voidia_task_create'))

    // 1b) 导入 1 篇 KB 文档 + 提议/采纳/退役技能，验证数据驱动动态解锁
    assert.ok(app.kb !== undefined)
    app.kb.ingest({
      uri: 'local://tp3-test',
      title: 'TP3 测试文档',
      content: '用于验证空库→有文档动态解锁 KB 工具。',
      sourceTrust: 'owner',
    })
    assert.ok(app.skills !== undefined)
    const sk1Id = app.skills.propose({ kind: 'model', sessionId: sid }, {
      title: '候选技能',
      trigger: '测试',
      steps: ['step 1'],
    })
    const sk2Id = app.skills.propose({ kind: 'model', sessionId: sid }, {
      title: '活跃技能',
      trigger: '测试',
      steps: ['step 1'],
    })
    const sk2Snap = app.skills.get(sk2Id)!
    const sk2AfterEval = app.skills.evaluate({ kind: 'model', sessionId: sid }, { id: sk2Snap.id, revision: sk2Snap.revision }, {
      verdict: 'adopt',
      basis: 'ok',
    })
    app.skills.adopt({ kind: 'model', sessionId: sid }, { id: sk2AfterEval.id, revision: sk2AfterEval.revision })
    const sk3Id = app.skills.propose({ kind: 'model', sessionId: sid }, {
      title: '退役技能',
      trigger: '测试',
      steps: ['step 1'],
    })
    const sk3Snap = app.skills.get(sk3Id)!
    const sk3AfterEval = app.skills.evaluate({ kind: 'model', sessionId: sid }, { id: sk3Snap.id, revision: sk3Snap.revision }, {
      verdict: 'adopt',
      basis: 'ok',
    })
    const sk3Active = app.skills.adopt({ kind: 'model', sessionId: sid }, { id: sk3AfterEval.id, revision: sk3AfterEval.revision })
    app.skills.retire({ kind: 'model', sessionId: sid }, { id: sk3Active.id, revision: sk3Active.revision }, '验证退役解锁 restore')
    assert.ok(sk1Id !== '')

    const chatWithData = await resolveVoidia()
    assert.equal(chatWithData.names.length, 25, `KB+全态技能激活后 Chat 档应为 25 个 voidia_* 工具，实得 ${chatWithData.names.length}`)
    assert.ok(chatWithData.names.includes('voidia_kb_search'))
    assert.ok(chatWithData.names.includes('voidia_skill_evaluate'))
    assert.ok(chatWithData.names.includes('voidia_skill_retire'))
    assert.ok(chatWithData.names.includes('voidia_skill_restore'))

    // 2) 绑定任务 → Task 档
    const owner = { kind: 'owner' as const }
    const created = app.ledger.create(owner, {
      title: 'TP3 验证任务',
      objective: '验证工具面动态切换',
      acceptance: { kind: 'owner-confirm' },
    })
    const bound = app.ledger.bindSession(owner, { id: created.id, revision: created.revision }, sid)
    app.ledger.activate(owner, { id: bound.id, revision: bound.revision })

    const task = await resolveVoidia()
    // active Task 档（全库，无探索单、无失败步骤）：隐藏 8 探索中后段 + 3 非当前状态任务工具（step_retry/unblock/resume）= 45 → 34
    assert.equal(task.names.length, 34, `Task 档应可见 34 个 voidia_* 工具，实得 ${task.names.length}: ${task.names.join(', ')}`)
    assert.ok(task.names.includes('voidia_task_claim_done'))
    assert.ok(task.names.includes('voidia_explore_start'))
    assert.ok(!task.names.includes('voidia_task_step_retry'))
    assert.ok(!task.names.includes('voidia_task_unblock'))
    assert.ok(!task.names.includes('voidia_task_resume'))
    assert.ok(!task.names.includes('voidia_explore_adjudicate'))

    // 3) 建探索单 → Exploration 档（active 阶段仍隐藏 3 个非当前状态任务工具 = 42）
    assert.ok(app.explorationStore !== undefined)
    const now = Date.now()
    app.explorationStore.upsertRun({
      runId: 'run-tp3-1',
      taskId: created.id,
      parentSessionId: sid,
      goal: '测试探索单解锁工具',
      phase: 'scout',
      budget: { maxBranches: 2, maxConcurrent: 1, maxRoundsPerBranch: 3, maxTotalCostUsd: 0.1, maxWallMs: 30_000 },
      spentUsd: 0,
      createdAtMs: now,
      updatedAtMs: now,
    })
    const exp = await resolveVoidia()
    assert.equal(exp.names.length, 42, `Exploration 档（active）应可见 42 个 voidia_* 工具，实得 ${exp.names.length}`)
    assert.ok(exp.names.includes('voidia_explore_adjudicate'))

    app.ledger.beginStep(owner, created.id, { stepNo: 1, name: 'probe', idempotent: true })
    assert.ok(!(await resolveVoidia()).names.includes('voidia_task_step_retry'))
    app.ledger.recoverOnStartup()
    assert.ok((await resolveVoidia()).names.includes('voidia_task_step_retry'))
    app.ledger.retryUnknownStep(owner, created.id, 1)
    assert.ok(!(await resolveVoidia()).names.includes('voidia_task_step_retry'))
    app.ledger.endStep(owner, created.id, 1, { status: 'failed' })
    assert.ok((await resolveVoidia()).names.includes('voidia_task_step_retry'))

    // 确认真实 schema 字符减重显著（Chat 档至少比 Exploration 档少 40%）
    assert.ok(
      chat.chars < exp.chars * 0.6,
      `Chat 档 schema 字符 (${chat.chars}) 应比全量 (${exp.chars}) 减少 >40%`,
    )
  } finally {
    await app?.dispose()
    if (prior === undefined) delete process.env.VOIDIA_TOOL_PROFILE
    else process.env.VOIDIA_TOOL_PROFILE = prior
    if (priorTier === undefined) delete process.env.VOIDIA_HARNESS_TIER
    else process.env.VOIDIA_HARNESS_TIER = priorTier
    t.cleanup()
  }
})
