/**
 * M3-1 · Epoch Relay 边界与生产入口回归套件（ER6–ER9 + 桌面长程接力）：
 * - ER6: 不可逆审批闸禁止自动换棒绕过；跨棒继承 local-only 隐私锁且不继承前棒临时 grant
 * - ER7: 崩溃重启 fail-closed（interrupted 不重放）→ resumeRelay 从 K1 最新 TaskCheckpoint 干净续跑 + backup 覆盖
 * - ER8: 生产级边界加固——嵌套 VOIDIA_RELAY_JSON、预算超限保检查点、resume() 委派、跨重启 local-only/taint 与续接既有检查点
 * - ER9: 生产分支证伪入口 handleBranchFalsified 打断在跑 relay 并以 branch-falsified 换棒
 * - 桌面长程接力：显式建任务、隔离会话、拒绝重入、检查点停靠与补充指示续跑
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { createEncryptedBackup, restoreEncryptedBackup } from '../../src/archive/backup.ts'
import { ExplorationStore } from '../../src/exploration/index.ts'
import { createBackgroundActorPool, type BackgroundActionCard } from '../../src/runtime/workers/background-actors.ts'
import { mergeTombstones, parseRelayOutputDirectives } from '../../src/runtime/workers/epoch-relay.ts'
import { makeTmp } from '../support/tmp.ts'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { createScriptedAgents, OWNER, setupCore } from '../support/epoch-relay-fixture.ts'
test('ER6: 不可逆审批闸禁止自动换棒绕过；跨棒继承 local-only 隐私锁且不继承前棒临时 grant', async () => {
  const t = makeTmp('voidia-er6-')
  const { workspace, dataRoot, ledger, authority, store } = setupCore(t)

  const draft = ledger.create(OWNER, {
    title: '隐私锁与审批闸接力',
    objective: '验证审批挂起与跨棒隔离',
    acceptance: { kind: 'owner-confirm' },
  })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
  authority.markTaskLocalOnly(OWNER, task.id)

  const cards: BackgroundActionCard[] = []
  let pool!: ReturnType<typeof createBackgroundActorPool>
  let stepCount = 0
  let epoch1Session = ''
  let epoch2Session = ''
  let epoch2HadGrant = false
  let epoch2LocalOnly = false

  const { calls, ctx } = createScriptedAgents(async (call, ctrl) => {
    stepCount += 1
    if (stepCount === 1) {
      epoch1Session = call.sessionId
      // 第 1 棒触发未授权写操作 → 必须挂起推卡，不得自动换第 2 棒绕过！
      await new Promise((r) => setTimeout(r, 15))
      pool.handleUnauthorized({
        sessionId: call.sessionId,
        callId: 'call-write-1',
        tool: 'write',
        capabilities: [`fs.write:${join(workspace, 'out.txt')}`],
        reason: '需要博士审批外部写盘',
        decisionKind: 'ask',
      })
      return
    }
    if (stepCount === 2) {
      // resumeRelay 批准后先继续第 1 棒（获得临时 grant）并收敛进入第 2 棒
      assert.equal(call.sessionId, epoch1Session)
      assert.equal(authority.isSessionLocalOnly(call.sessionId), true)
      ctrl.setLastTurn({ status: 'completed', text: '第 1 棒获批完成' })
      ctrl.setStatus('idle')
      return
    }
    // 第 2 棒（全新 sessionId）：必须继承 local-only，但严禁继承第 1 棒签发的 fs.write grant！
    epoch2Session = call.sessionId
    assert.notEqual(epoch2Session, epoch1Session)
    epoch2LocalOnly = authority.isSessionLocalOnly(call.sessionId)
    const decision = authority.guard({
      callId: 'call-write-epoch2',
      sessionId: call.sessionId,
      tool: 'write',
      capabilities: [`fs.write:${join(workspace, 'out.txt')}`],
    })
    epoch2HadGrant = decision === undefined
    ctrl.setLastTurn({ status: 'completed', text: '第 2 棒干净收官' })
    ctrl.setStatus('idle')
  })

  pool = createBackgroundActorPool({
    ctx,
    authority,
    ledger,
    store,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    timeoutMs: 3_000,
    onActionCard: (c) => cards.push(c),
  })

  try {
    const job = pool.submitRelay({
      jobId: 'relay-approval-privacy',
      taskId: task.id,
      parentSessionId: 'main-s',
      prompt: '审批与隐私接力',
      hardConstraints: ['C1: 涉密仅本地'],
      maxEpochs: 4,
      evaluateEpoch: ({ epoch }) => ({
        done: epoch >= 2,
        completedMilestones: [`epoch-${epoch}-ok`],
        nextAction: epoch < 2 ? '继续第 2 棒' : '完结',
      }),
    })

    const blocked = await pool.waitFor(job.jobId)
    assert.equal(blocked.status, 'blocked')
    assert.equal(cards.length, 1)
    assert.equal(calls.length, 1, 'approval block must halt relay without auto-spawning epoch 2')
    assert.equal(authority.hasSessionScope(epoch1Session), true, 'blocked relay epoch must retain session scope for approval')

    ledger.bindSession(OWNER, ledger.get(task.id), 'main-s')
    const mutate = createOwnerMutate({ ledger, backgroundActors:pool, currentSessionId: () => 'main-s' })
    const resume = (cardId:string) => mutate({ type:'owner/mutate', id:'r', op:'bg.resume',
      args:{ sessionId:'main-s', jobId:job.jobId, approveActionCard:true, cardId, prompt:'批准本次写入，请继续接力' } })
    assert.equal((await resume('old-card')).ok,false)
    assert.equal(pool.get(job.jobId)?.status,'blocked')
    assert.ok((await resume(cards[0]!.cardId)).ok)
    const completed = await pool.waitFor(job.jobId)
    assert.equal(completed.status, 'completed')
    assert.equal(epoch2LocalOnly, true, 'epoch 2 must inherit task local-only lock')
    assert.equal(epoch2HadGrant, false, 'epoch 2 must NOT inherit temporary grant from epoch 1')
  } finally {
    await pool.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('ER7: 崩溃重启 fail-closed（interrupted 不重放）→ resumeRelay 从 K1 最新 TaskCheckpoint 干净续跑 + backup 覆盖', async () => {
  const t = makeTmp('voidia-er7-')
  const { workspace, dataRoot, ledger, authority, store } = setupCore(t)
  const dbPath = join(dataRoot, 'exploration.sqlite')

  const draft = ledger.create(OWNER, {
    title: '重启续跑接力',
    objective: '验证崩溃后从检查点无损接力',
    acceptance: { kind: 'owner-confirm' },
  })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })

  const constraints = ['C1: 保持编号 VOIDIA-777', 'C2: 不重复跑已完成阶段']
  let firstPoolRuns = 0

  const scripted1 = createScriptedAgents(async (_call, ctrl) => {
    firstPoolRuns += 1
    if (firstPoolRuns === 1) {
      ctrl.setLastTurn({ status: 'completed', text: '阶段 1 已落地' })
      ctrl.setStatus('idle')
      return
    }
    // 第 2 棒模拟进程挂死在运行中，直到收到 cancelSignal
    await new Promise<void>((resolve) => {
      if (ctrl.cancelSignal.aborted) { resolve(); return }
      ctrl.cancelSignal.addEventListener('abort', () => resolve(), { once: true })
    })
  })

  const pool1 = createBackgroundActorPool({
    ctx: scripted1.ctx,
    authority,
    ledger,
    store,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    timeoutMs: 10_000,
    log: () => {},
  })

  const job = pool1.submitRelay({
    jobId: 'relay-crash-resume',
    taskId: task.id,
    parentSessionId: 'main-s',
    prompt: '两阶段崩溃测试',
    hardConstraints: constraints,
    maxEpochs: 5,
    evaluateEpoch: ({ epoch }) => ({
      done: epoch >= 2,
      completedMilestones: [`stage-${epoch}-done`],
      nextAction: epoch === 1 ? '从阶段 2 继续收官' : '全部完成',
    }),
  })

  // 等待第 1 棒写入 checkpoint 并启动第 2 棒进入 running
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline && (ledger.listCheckpoints(task.id).length < 1 || scripted1.calls.length < 2)) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(ledger.listCheckpoints(task.id).length, 1)
  assert.equal(scripted1.calls.length, 2)

  // 模拟进程突然崩溃（不调 dispose 避免把 status 改写为 cancelled，直接关 store 后新开进程实例）
  store.close()
  const store2 = ExplorationStore.open(dbPath)

  let resumedPrompt = ''
  let resumedSessionId = ''
  const scripted2 = createScriptedAgents(async (call, ctrl) => {
    resumedPrompt = call.prompt
    resumedSessionId = call.sessionId
    ctrl.setLastTurn({ status: 'completed', text: '重启后从检查点顺利收官' })
    ctrl.setStatus('idle')
  })

  const pool2 = createBackgroundActorPool({
    ctx: scripted2.ctx,
    authority,
    ledger,
    store: store2,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    timeoutMs: 3_000,
  })

  try {
    // 刚重启时必须是 interrupted，且绝没有静默重放
    const afterRestart = pool2.get(job.jobId)
    assert.equal(afterRestart?.status, 'interrupted')
    assert.equal(scripted2.calls.length, 0)

    // 显式调用 resumeRelay 从 K1 最新 TaskCheckpoint 干净起新棒
    pool2.resumeRelay(job.jobId, {
      evaluateEpoch: () => ({
        done: true,
        completedMilestones: ['stage-2-recovered-done'],
        nextAction: '已完结',
      }),
    })

    const finished = await pool2.waitFor(job.jobId)
    assert.equal(finished.status, 'completed')
    assert.equal(scripted2.calls.length, 1)
    assert.ok(resumedPrompt.includes('VOIDIA-777'), 'resumed prompt must preserve immutable constraint from K1 checkpoint')
    assert.ok(resumedPrompt.includes('stage-1-done'), 'resumed prompt must include checkpoint milestone')
    assert.ok(resumedPrompt.includes('从阶段 2 继续收官'), 'resumed prompt must include checkpoint nextAction')
    assert.notEqual(resumedSessionId, scripted1.calls[0]!.sessionId)
    assert.notEqual(resumedSessionId, scripted1.calls[1]!.sessionId, 'resumed epoch must allocate fresh sessionId without colliding crashed audit_sessions PK')

    const allCps = ledger.listCheckpoints(task.id)
    assert.equal(allCps.length, 2)
    assert.equal(allCps[1]!.parentCheckpointId, allCps[0]!.checkpointId)

    // 验证 backup / restore 涵盖 task_checkpoints
    const backupRoot = join(t.dir, 'backups')
    const restoreDir = join(t.dir, 'restored')
    const snap = createEncryptedBackup({
      dataRoot,
      backupRoot,
      passphrase: 'test-passphrase-1234',
    })
    assert.ok(
      (snap.manifest.counts['task_checkpoints'] ?? 0) >= 2,
      `backup manifest must track task_checkpoints, got ${JSON.stringify(snap.manifest.counts)}`,
    )
    const restored = restoreEncryptedBackup({
      backupRoot,
      snapshotId: snap.snapshotId,
      targetDataRoot: restoreDir,
      passphrase: 'test-passphrase-1234',
    })
    assert.equal(restored.counts['task_checkpoints'], snap.manifest.counts['task_checkpoints'])
  } finally {
    await pool1.dispose()
    await pool2.dispose()
    store2.close()
    t.cleanup(ledger, authority)
  }
})

test('ER8: 生产级边界加固——嵌套 VOIDIA_RELAY_JSON、预算超限保检查点、resume() 委派、跨重启 local-only/taint 与续接既有检查点', async () => {
  // 1) 嵌套 JSON 与字符串大括号解析 + 脏类型防御
  const parsed = parseRelayOutputDirectives(
    '已完成阶段 A。\nVOIDIA_RELAY_JSON: {"done":false,"trigger":"branch-falsified","completedMilestones":["m1"],"artifacts":[{"path":"C:/tmp/a.json","sha256":"' + 'b'.repeat(64) + '"}],"tombstone":{"angle":"axis-1","falsificationCriterion":"err > 0.1","summary":"发散 {not_json}"},"nextAction":"修正 {foo} 参数"}',
  )
  assert.ok(parsed !== undefined)
  assert.equal(parsed.done, false)
  assert.equal(parsed.trigger, 'branch-falsified')
  assert.equal(parsed.artifacts?.length, 1)
  assert.equal(parsed.tombstone?.angle, 'axis-1')
  assert.equal(parsed.nextAction, '修正 {foo} 参数')

  const malformed = parseRelayOutputDirectives('VOIDIA_RELAY_JSON: {"completedMilestones":"oops","trigger":"evil"}')
  assert.deepEqual(malformed, {})

  // 2) mergeTombstones：去重且循环墓碑绝不驱逐真实证伪墓碑
  const realTbs = Array.from({ length: 10 }, (_, i) => ({
    id: `r-${i}`,
    angle: `real-${i}`,
    falsificationCriterion: `crit-${i}`,
    summary: `failed ${i}`,
    recordedAt: i,
  }))
  const loopTbs = Array.from({ length: 8 }, (_, i) => ({
    id: `l-${i}`,
    angle: `loop-${i}`,
    falsificationCriterion: 'tool-loop-guard',
    summary: `loop ${i}`,
    recordedAt: 100 + i,
  }))
  const mergedTbs = mergeTombstones(realTbs, loopTbs)
  assert.equal(mergedTbs.filter((t) => t.falsificationCriterion !== 'tool-loop-guard').length, 10)
  assert.equal(mergedTbs.filter((t) => t.falsificationCriterion === 'tool-loop-guard').length, 4)

  // 3) 预算超限优雅停靠保检查点 + pool.resume() 委派 + 跨重启 local-only/taint 持久化与 requestedRoute='local'
  const t = makeTmp('voidia-er8-')
  const { workspace, dataRoot, ledger, authority, store } = setupCore(t)
  const auditPath = join(dataRoot, 'audit.sqlite')
  const expPath = join(dataRoot, 'exploration.sqlite')

  const draft = ledger.create(OWNER, {
    title: '预算与涉密重启接力',
    objective: '验证预算保检查点与跨重启隐私锁',
    acceptance: { kind: 'owner-confirm' },
    budget: { maxCostUsd: 0.01 },
  })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
  authority.markTaskLocalOnly(OWNER, task.id)

  let pool1!: ReturnType<typeof createBackgroundActorPool>
  const requestedRoutes1: Array<string | undefined> = []

  const s1 = createScriptedAgents(async (call, ctrl) => {
    authority.markSessionTainted(call.sessionId, { source: 'external-web', note: 'test taint' })
    await new Promise((r) => setTimeout(r, 15))
    // 模拟真实 ledger-wiring 扣费超限并通知 handleTaskBudgetExceeded
    ledger.chargeUsage(task.id, { costUsd: 0.05, rounds: 1, ms: 50 })
    const halted = pool1.handleTaskBudgetExceeded(task.id, 'task budget exceeded')
    assert.equal(halted, 1)
    void ctrl
  })

  pool1 = createBackgroundActorPool({
    ctx: s1.ctx,
    authority,
    ledger,
    store,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    resolveWorkerRoute: (req) => {
      requestedRoutes1.push(req.requestedRoute)
      return {
        target: 'local',
        provider: 'deepseek-official',
        model: 'local-strata',
        isLocal: true,
        reason: 'test-route',
      }
    },
    timeoutMs: 3_000,
  })

  const job = pool1.submitRelay({
    jobId: 'relay-budget-privacy',
    taskId: task.id,
    parentSessionId: 'main-s',
    prompt: '执行涉密受预算约束任务',
    hardConstraints: ['C1: 涉密绝不出境'],
    maxEpochs: 4,
    evaluateEpoch: () => ({
      done: false,
      completedMilestones: ['before-budget-hit'],
      nextAction: '提额后继续完成',
    }),
  })

  const parked = await pool1.waitFor(job.jobId)
  assert.equal(parked.status, 'blocked')
  assert.equal(requestedRoutes1[0], 'local', 'local-only task must request local worker route')
  assert.equal(ledger.listCheckpoints(task.id).length, 1, 'budget exceed must preserve epoch 1 checkpoint instead of terminal cancel')
  assert.throws(() => pool1.resume(job.jobId), /预算/)
  assert.equal(pool1.get(job.jobId)?.status, 'blocked')

  // 模拟进程重启（新建 Authority 实例，内存 localOnlyTasks 已空！）
  await pool1.dispose()
  store.close()
  authority.close()

  const authority2 = Authority.open(auditPath, {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
  })
  const store2 = ExplorationStore.open(expPath)
  // 博士提额后，经通用 pool.resume()（而非只调 resumeRelay）恢复！
  const curSnap = ledger.get(task.id)
  ledger.setBudget({ id: curSnap.id, revision: curSnap.revision }, { maxCostUsd: 5.0 })

  const requestedRoutes2: Array<string | undefined> = []
  let epoch2LocalOnly = false
  let epoch2Tainted = false
  const s2 = createScriptedAgents(async (call, ctrl) => {
    epoch2LocalOnly = authority2.isSessionLocalOnly(call.sessionId)
    epoch2Tainted = authority2.isSessionTainted(call.sessionId)
    ctrl.setLastTurn({ status: 'completed', text: '提额后顺利完成' })
    ctrl.setStatus('idle')
  })

  const pool2 = createBackgroundActorPool({
    ctx: s2.ctx,
    authority: authority2,
    ledger,
    store: store2,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    resolveWorkerRoute: (req) => {
      requestedRoutes2.push(req.requestedRoute)
      return {
        target: 'local',
        provider: 'deepseek-official',
        model: 'local-strata',
        isLocal: true,
        reason: 'test-route',
      }
    },
    timeoutMs: 3_000,
  })

  try {
    // 验证通用 pool.resume() 自动委派至 resumeRelay，并完整保留跨重启 local-only 与污点锁
    pool2.resume(job.jobId, { prompt: '预算已提升，请收官' })
    const completed = await pool2.waitFor(job.jobId)
    assert.equal(completed.status, 'completed')
    assert.equal(requestedRoutes2[0], 'local', 'persisted localOnly must force local route even after restart')
    assert.equal(epoch2LocalOnly, true, 'persisted localOnly must be restored on epoch 2 after restart')
    assert.equal(epoch2Tainted, true, 'persisted external taint must remain monotonic across epochs & restart')

    // 4) 在已有 K1 检查点的活跃任务上二次 submitRelay，不得抹除既有里程碑
    const job2 = pool2.submitRelay({
      jobId: 'relay-followon',
      taskId: task.id,
      parentSessionId: 'main-s',
      prompt: '追加二次接力',
      hardConstraints: ['C1: 涉密绝不出境'],
      evaluateEpoch: () => ({
        done: true,
        completedMilestones: ['followon-milestone'],
        nextAction: '全部完成',
      }),
    })
    const done2 = await pool2.waitFor(job2.jobId)
    assert.equal(done2.status, 'completed')
    assert.match(s2.calls.at(-1)!.prompt, /追加二次接力/)
    const latest = ledger.latestCheckpoint(task.id)!
    assert.ok(latest.completedMilestones.includes('before-budget-hit'), 'second submitRelay must retain prior K1 milestones')
    assert.ok(latest.completedMilestones.includes('followon-milestone'))
  } finally {
    await pool2.dispose()
    store2.close()
    t.cleanup(ledger, authority2)
  }
})

test('桌面长程接力：显式建任务、隔离会话、拒绝重入、检查点停靠与补充指示续跑', async () => {
  const t = makeTmp('voidia-relay-owner-')
  const core = setupCore(t)
  let sid = 'owner'
  const script = createScriptedAgents((_call, ctrl) => {
    ctrl.setLastTurn({ status: 'completed', text: script.calls.length === 1
      ? 'VOIDIA_RELAY_JSON: {"done":false,"completedMilestones":["对齐表头"],"nextAction":"检查样本"}'
      : '已核对' })
    ctrl.setStatus('idle')
  })
  const pool = createBackgroundActorPool({ ...core, ctx: script.ctx, provider:'script', model:'test' })
  const deps = { currentSessionId: () => sid, ledger: core.ledger, backgroundActors: pool }
  const query = createOwnerQuery({ ...deps, sessionsRoot: '' })
  const read = () => query({ type:'query', id:'q', what:'background', args:{sessionId:sid} })
  const mutate = createOwnerMutate(deps)
  const start = (args: Record<string,unknown>) => mutate({ type:'owner/mutate', op:'bg.relay', id:'r',
    args: { sessionId:'owner', prompt:'核对实验表格', hardConstraints:['保留原件'], maxEpochs:1, ...args } })
  try {
    for (const maxEpochs of [0, 2.5, '4', 33]) assert.equal((await start({createTask:true,maxEpochs})).ok,false)
    assert.equal((await start({createTask:true,sessionId:'old'})).ok,false)
    assert.equal(core.ledger.list().length,0)
    const result = await start({createTask:true})
    assert.ok(result.ok, JSON.stringify(result))
    const taskId = core.ledger.taskForSession(sid)!.id
    assert.equal((await start({createTask:true})).ok,false)
    assert.equal((await start({taskId})).ok,false)
    assert.equal(core.ledger.list().length,1)
    const jobId = pool.list()[0]!.jobId
    const parked = await pool.waitFor(jobId)
    assert.equal(parked.status,'blocked')
    assert.match(parked.error!, /relay-max-epochs/)
    const snap = await read()
    assert.ok(snap.ok)
    const data = snap.data as {boundTask:{id:string}, jobs:{relay:{hardConstraints:string[],lastCheckpointId:string}}[]}
    assert.equal(data.boundTask.id,taskId)
    assert.deepEqual(data.jobs[0]!.relay.hardConstraints,['核对实验表格','保留原件'])
    assert.equal(data.jobs[0]!.relay.lastCheckpointId,core.ledger.latestCheckpoint(taskId)!.checkpointId)
    sid = 'other'
    const other = await read()
    assert.ok(other.ok)
    assert.deepEqual((other.data as {jobs: unknown[]}).jobs,[])
    for (const op of ['bg.resume','bg.cancel'] as const) {
      for (const sessionId of ['other','owner']) {
        assert.equal((await mutate({ type:'owner/mutate',op,id:'m',args:{jobId,sessionId} })).ok,false)
      }
    }
    sid = 'owner'
    assert.ok((await mutate({ type:'owner/mutate',op:'bg.resume',id:'m',
      args:{jobId,sessionId:sid,prompt:'对照第二组'} })).ok)
    assert.equal((await pool.waitFor(jobId)).status,'completed')
    assert.match(script.calls[1]!.prompt,/对齐表头[\s\S]*对照第二组/)
    assert.ok((await start({taskId,prompt:'添加宇宙线校正',hardConstraints:['使用原始数据']})).ok)
    assert.equal((await pool.waitFor(pool.list()[1]!.jobId)).status,'completed')
    assert.match(script.calls[2]!.prompt,/保留原件[\s\S]*使用原始数据[\s\S]*添加宇宙线校正/)
  } finally {
    await pool.dispose()
    core.store.close()
    t.cleanup(core.ledger,core.authority)
  }
})

test('ER9: 生产分支证伪入口 handleBranchFalsified 打断在跑 relay 并以 branch-falsified 换棒', async () => {
  const t = makeTmp('voidia-er8-')
  const { workspace, dataRoot, ledger, authority, store } = setupCore(t)
  const draft = ledger.create(OWNER, {
    title: '生产分支证伪接力',
    objective: '验证 branch-falsified 生产入口',
    acceptance: { kind: 'owner-confirm' },
  })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
  let epoch = 0
  const { calls, ctx } = createScriptedAgents(async (_call, ctrl) => {
    epoch += 1
    if (epoch === 1) {
      // 第 1 棒保持 running，等待外部真实分支证伪信号打断。
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5_000)
      })
      return
    }
    ctrl.setLastTurn({ status: 'completed', text: '收到证伪墓碑后换棒完成' })
    ctrl.setStatus('idle')
  })
  const pool = createBackgroundActorPool({
    ctx,
    authority,
    ledger,
    store,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    timeoutMs: 8_000,
  })
  try {
    const job = pool.submitRelay({
      jobId: 'relay-er8',
      taskId: task.id,
      parentSessionId: 'main-s',
      prompt: '长任务接力',
      hardConstraints: ['C1: 涉密绝不出境'],
      evaluateEpoch: ({ epoch: n }) => ({
        done: n >= 2,
        completedMilestones: [`epoch-${n}-done`],
        nextAction: '继续',
      }),
    })
    for (let i = 0; i < 200 && calls.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(calls.length, 1, '第 1 棒应已启动')
    const interrupted = pool.handleBranchFalsified({
      taskId: task.id,
      runId: 'run-er8',
      branchId: 'br-er8',
      angle: '方向A-奇异矩阵',
      outcome: 'dead_end',
    })
    assert.equal(interrupted, 1, '应打断当前 running relay')
    const done = await pool.waitFor(job.jobId)
    assert.equal(done.status, 'completed')
    assert.ok(calls.length >= 2, '证伪后应换到新棒')
    assert.match(calls[1]!.prompt, /trigger=branch-falsified/, '新棒 prompt 应带 branch-falsified 触发原因')
    assert.equal(ledger.listCheckpoints(task.id)[0]?.trigger, 'branch-falsified')
  } finally {
    await pool.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})
