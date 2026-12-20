/**
 * M3-1 · 语义驱动注意力接力引擎（TaskCheckpoint + Epoch Relay）回归套件（ER1–ER5）：
 * - ER1: K1 账本 TaskCheckpoint 哈希链投影、重放一致性、model 禁写与初始硬约束不可篡改
 * - ER2: 4 阶段跨 60+ 步长任务自动接力，每棒全新 sessionId 且初始 5 约束全程零丢失
 * - ER3: 四类触发源覆盖（compaction-pressure / loop-poisoned / branch-falsified / subgoal-verified）
 * - ER4: L0 进度闸——连续 2 棒无进展强制停机并标 blocked(relay-stagnant)，重复 loop-poisoned 不可骗过进度闸
 * - ER5: L0 父预算闸熔断 + 验收闸自动核验 checks（首棒未过回写失败项，次棒达标自动 done）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Ledger, computeCheckpointProgressSignature } from '../../src/ledger/index.ts'
import { createBackgroundActorPool } from '../../src/runtime/workers/background-actors.ts'
import { renderRelayHandoffPrompt, type RelayEpochAssessment } from '../../src/runtime/workers/epoch-relay.ts'
import { makeTmp } from '../support/tmp.ts'
import { createScriptedAgents, OWNER, setupCore } from '../support/epoch-relay-fixture.ts'
test('ER1: K1 账本 TaskCheckpoint 哈希链投影、重放一致性、model 禁写与初始硬约束不可篡改', () => {
  const t = makeTmp('voidia-er1-')
  const { ledger, authority, store } = setupCore(t)
  try {
    const draft = ledger.create(OWNER, {
      title: '长程科研接力',
      objective: '完成四阶段仿真并输出报告',
      acceptance: { kind: 'owner-confirm' },
    })
    const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })

    const fiveConstraints = [
      'C1: 波长固定 532nm',
      'C2: 严禁修改原始实验数据',
      'C3: 输出单位统一 mm',
      'C4: 误差上限 0.01',
      'C5: 保留复现脚本与随机种子',
    ]

    // model actor 严禁直接写 checkpoint
    assert.throws(
      () => ledger.saveCheckpoint({ kind: 'model', sessionId: 'main-s' }, task.id, {
        trigger: 'subgoal-verified',
        hardConstraints: fiveConstraints,
        completedMilestones: ['stage-1'],
        nextAction: 'stage-2',
      }),
      (err: unknown) => (err as { code?: string })?.code === 'FORBIDDEN',
    )

    // 系统 relay 写第 1 棒检查点
    const cp1 = ledger.saveRelayCheckpoint(task.id, {
      trigger: 'subgoal-verified',
      sourceSessionId: 'subtask-relay-job1-e1',
      hardConstraints: fiveConstraints,
      completedMilestones: ['stage-1'],
      artifacts: [{ path: 'C:/tmp/stage1.json', sha256: 'a'.repeat(64), label: 'stage1' }],
      tombstones: [{
        id: 'tomb-1',
        angle: 'naive-grid',
        falsificationCriterion: 'RMS > 0.05',
        summary: 'line1\nline2\nline3\nline4\nline5\nline6-should-be-trimmed',
        recordedAt: 1000,
      }],
      nextAction: '进入 stage-2 灵敏度分析',
    })

    assert.equal(cp1.epoch, 1)
    assert.equal(cp1.parentCheckpointId, undefined)
    assert.deepEqual(cp1.hardConstraints, fiveConstraints)
    // 墓碑自动硬限 <= 5 行
    assert.ok(cp1.tombstones[0]!.summary.split('\n').length <= 5)

    // 系统 relay 不得丢弃或改写初始硬约束
    assert.throws(
      () => ledger.saveRelayCheckpoint(task.id, {
        trigger: 'subgoal-verified',
        sourceSessionId: 'subtask-relay-job1-e2',
        hardConstraints: fiveConstraints.slice(0, 3),
        completedMilestones: ['stage-1', 'stage-2'],
        nextAction: 'stage-3',
      }),
      (err: unknown) => (err as { code?: string })?.code === 'FORBIDDEN',
    )

    // 保留全部初始硬约束时正常递增 epoch 与父子链
    const cp2 = ledger.saveRelayCheckpoint(task.id, {
      trigger: 'branch-falsified',
      sourceSessionId: 'subtask-relay-job1-e2',
      hardConstraints: fiveConstraints,
      completedMilestones: ['stage-1', 'stage-2'],
      artifacts: [{ path: 'C:/tmp/stage1.json', sha256: 'a'.repeat(64), label: 'stage1' }],
      nextAction: '进入 stage-3',
    })
    assert.equal(cp2.epoch, 2)
    assert.equal(cp2.parentCheckpointId, cp1.checkpointId)
    assert.notEqual(cp2.progressSignature, cp1.progressSignature)

    // owner 显式 allowConstraintOverride 可以修订约束
    const cp3 = ledger.saveCheckpoint(OWNER, task.id, {
      trigger: 'owner-manual',
      hardConstraints: [...fiveConstraints.slice(0, 4), 'C5-revised: 随机种子固定 42'],
      completedMilestones: ['stage-1', 'stage-2'],
      nextAction: '按修订后 C5 继续',
      allowConstraintOverride: true,
    })
    assert.equal(cp3.epoch, 3)
    assert.equal(cp3.hardConstraints[4], 'C5-revised: 随机种子固定 42')

    // 哈希链与重建投影一致性 + 导出导入一致性
    assert.equal(ledger.verifyChain().ok, true)
    const beforeList = ledger.listCheckpoints(task.id)
    assert.equal(beforeList.length, 3)
    ledger.rebuildProjections()
    const afterList = ledger.listCheckpoints(task.id)
    assert.deepEqual(afterList, beforeList)

    const imported = Ledger.importDoc(t.db('imported.sqlite'), ledger.exportDoc())
    try {
      assert.deepEqual(imported.listCheckpoints(task.id), beforeList)
      assert.equal(imported.verifyChain().ok, true)
    } finally {
      imported.close()
    }

    // 渲染交接提示固定置顶硬约束
    const prompt = renderRelayHandoffPrompt(cp1, '完成四阶段仿真')
    for (const c of fiveConstraints) {
      assert.ok(prompt.includes(c), `prompt missing constraint: ${c}`)
    }
    assert.ok(prompt.includes('naive-grid'))
    assert.ok(prompt.includes('进入 stage-2 灵敏度分析'))
  } finally {
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('ER2: 4 阶段跨 60+ 步长任务自动接力，每棒全新 sessionId 且初始 5 约束全程零丢失', async () => {
  const t = makeTmp('voidia-er2-')
  const { workspace, dataRoot, ledger, authority, store } = setupCore(t)
  const fiveConstraints = [
    '约束1: 口令 ALPHA-991',
    '约束2: 温度上限 350K',
    '约束3: 输出 JSON 严格 UTF-8',
    '约束4: 禁止覆盖 baseline.csv',
    '约束5: 每阶段写独立产物',
  ]

  const draft = ledger.create(OWNER, {
    title: '60+ 步四阶段长程仿真',
    objective: '按四阶段推进并完成交付',
    acceptance: { kind: 'owner-confirm' },
  })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })

  const seenScopesAtStart: boolean[] = []
  let epochCounter = 0

  const { calls, ctx } = createScriptedAgents(async (call, ctrl) => {
    epochCounter += 1
    // 验证当前子会话有独立作用域，且所有前序棒次均已彻底 dispose + releaseSession
    seenScopesAtStart.push(authority.hasSessionScope(call.sessionId))
    for (let i = 0; i < calls.length - 1; i++) {
      assert.equal(calls[i]!.disposed, true, `previous epoch ${i + 1} handle must be disposed`)
      assert.equal(authority.hasSessionScope(calls[i]!.sessionId), false, `previous epoch ${i + 1} session scope must be released`)
    }

    // 验证每棒提示中初始 5 条约束零丢失
    for (const c of fiveConstraints) {
      assert.ok(call.prompt.includes(c), `epoch ${epochCounter} prompt lost constraint: ${c}`)
    }

    // 模拟每棒在账本中推进 16 步（4 棒累计 64 步 > 60 步）
    const baseStep = (epochCounter - 1) * 16
    for (let s = 1; s <= 16; s++) {
      const stepNo = baseStep + s
      const res = ledger.beginStep({ kind: 'model', sessionId: call.sessionId }, task.id, {
        stepNo,
        name: `stage${epochCounter}-step${s}`,
        idempotent: true,
      })
      assert.equal(res.kind, 'run')
      ledger.endStep({ kind: 'model', sessionId: call.sessionId }, task.id, stepNo, {
        status: 'succeeded',
        outputRef: `ok-${stepNo}`,
      })
    }

    const artifactFile = join(workspace, `stage-${epochCounter}.txt`)
    writeFileSync(artifactFile, `stage ${epochCounter} result`, 'utf8')
    ctrl.setLastTurn({ status: 'completed', text: `阶段 ${epochCounter} 完成，产物 ${artifactFile}` })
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
    timeoutMs: 3_000,
  })

  try {
    const job = pool.submitRelay({
      jobId: 'relay-64steps',
      taskId: task.id,
      parentSessionId: 'main-s',
      prompt: '执行四阶段 64 步计算',
      hardConstraints: fiveConstraints,
      initialNextAction: '执行阶段 1（步骤 1-16）',
      maxEpochs: 6,
      evaluateEpoch: ({ epoch }): RelayEpochAssessment => ({
        done: epoch >= 4,
        trigger: 'subgoal-verified',
        completedMilestones: [`stage-${epoch}-verified`],
        artifacts: [{
          path: join(workspace, `stage-${epoch}.txt`),
          sha256: String(epoch).repeat(64).slice(0, 64),
          label: `stage-${epoch}`,
        }],
        nextAction: epoch < 4 ? `执行阶段 ${epoch + 1}（步骤 ${epoch * 16 + 1}-${(epoch + 1) * 16}）` : '全部阶段完成',
      }),
    })

    const done = await pool.waitFor(job.jobId)
    assert.equal(done.status, 'completed')
    assert.equal(calls.length, 4)
    assert.equal(new Set(calls.map((c) => c.sessionId)).size, 4)
    assert.deepEqual(seenScopesAtStart, [true, true, true, true])
    // 全部结束后最后一棒也已释放
    assert.equal(calls[3]!.disposed, true)
    assert.equal(authority.hasSessionScope(calls[3]!.sessionId), false)

    // 账本累计 64 步 + 4 个连续检查点 + 初始 5 约束全程零漂移
    assert.equal(ledger.steps(task.id).length, 64)
    const cps = ledger.listCheckpoints(task.id)
    assert.equal(cps.length, 4)
    assert.deepEqual(cps.map((c) => c.epoch), [1, 2, 3, 4])
    for (const cp of cps) {
      assert.deepEqual(cp.hardConstraints, fiveConstraints)
    }
    assert.equal(ledger.verifyChain().ok, true)
  } finally {
    await pool.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('ER3: 四类触发源覆盖（compaction-pressure / loop-poisoned / branch-falsified / subgoal-verified）', async () => {
  const t = makeTmp('voidia-er3-')
  const { workspace, dataRoot, ledger, authority, store } = setupCore(t)
  const draft = ledger.create(OWNER, {
    title: '四类触发源接力验证',
    objective: '测试压缩压力、循环投毒、分支证伪与子目标收敛四类换棒',
    acceptance: { kind: 'owner-confirm' },
  })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })

  let pool!: ReturnType<typeof createBackgroundActorPool>
  let epochIdx = 0

  const { calls, ctx } = createScriptedAgents(async (call, ctrl) => {
    epochIdx += 1
    if (epochIdx === 1) {
      // 第 1 棒：产出一个阶段进展后，遭遇真实 NativeCompactor 压缩压力信号
      await new Promise((r) => setTimeout(r, 15))
      const handled = pool.handleCompactionPressure({
        sessionId: call.sessionId,
        usedTokens: 420_000,
        contextWindow: 512_000,
        reason: 'threshold exceeded',
      })
      assert.equal(handled, true)
      return
    }
    if (epochIdx === 2) {
      // 第 2 棒：验证收到第 1 棒压缩换棒后的交接提示，随后遭遇 ToolLoopGuard 投毒
      assert.ok(call.prompt.includes('compaction-pressure') || call.prompt.includes('milestone-from-e1'))
      await new Promise((r) => setTimeout(r, 15))
      const handled = pool.handleLoopSuspected({
        kind: 'tool.loop.suspected',
        sessionId: call.sessionId,
        tool: 'pwsh',
        fingerprint: 'fp-deadloop',
        count: 4,
      })
      assert.equal(handled, true)
      return
    }
    if (epochIdx === 3) {
      // 第 3 棒：收到第 2 棒生成的循环失败墓碑，随后尝试路径被证伪（branch-falsified）
      assert.ok(call.prompt.includes('pwsh'), 'epoch 3 prompt must include loop tombstone')
      ctrl.setLastTurn({ status: 'completed', text: '方向 A 证伪：系数矩阵奇异' })
      ctrl.setStatus('idle')
      return
    }
    // 第 4 棒：收到方向 A 失败墓碑后，走方向 B 收敛
    assert.ok(call.prompt.includes('方向A-奇异矩阵'), 'epoch 4 prompt must include falsified tombstone')
    ctrl.setLastTurn({ status: 'completed', text: '方向 B 成功收敛' })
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
  })

  try {
    const job = pool.submitRelay({
      jobId: 'relay-4triggers',
      taskId: task.id,
      parentSessionId: 'main-s',
      prompt: '执行多触发源接力',
      hardConstraints: ['C1: 绝不放弃原始指标'],
      maxEpochs: 6,
      evaluateEpoch: ({ epoch, trigger }): RelayEpochAssessment => {
        if (epoch === 1) {
          return {
            completedMilestones: ['milestone-from-e1'],
            nextAction: '在干净窗口继续',
          }
        }
        if (epoch === 2) {
          assert.equal(trigger, 'loop-poisoned')
          return {
            nextAction: '换用方向 A 避开 pwsh 循环',
          }
        }
        if (epoch === 3) {
          return {
            trigger: 'branch-falsified',
            tombstone: {
              angle: '方向A-奇异矩阵',
              falsificationCriterion: 'cond(A) > 1e12',
              summary: '系数矩阵病态导致迭代发散，不可继续沿此轴微调',
            },
            nextAction: '改用正则化方向 B',
          }
        }
        return {
          done: true,
          trigger: 'subgoal-verified',
          completedMilestones: ['direction-B-converged'],
          nextAction: '完成',
        }
      },
    })

    const done = await pool.waitFor(job.jobId)
    assert.equal(done.status, 'completed')
    assert.equal(calls.length, 4)

    const cps = ledger.listCheckpoints(task.id)
    assert.deepEqual(
      cps.map((c) => c.trigger),
      ['compaction-pressure', 'loop-poisoned', 'branch-falsified', 'subgoal-verified'],
    )
    assert.ok(cps[3]!.tombstones.some((tb) => tb.angle === '方向A-奇异矩阵'))
  } finally {
    await pool.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('ER4: L0 进度闸——连续 2 棒无进展强制停机并标 blocked(relay-stagnant)，重复 loop-poisoned 不可骗过进度闸', async () => {
  const t = makeTmp('voidia-er4-')
  const { workspace, dataRoot, ledger, authority, store } = setupCore(t)
  const draft = ledger.create(OWNER, {
    title: '停滞熔断验证',
    objective: '模拟连续停滞与重复循环',
    acceptance: { kind: 'owner-confirm' },
  })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })

  // 先核查 progressSignature 纯函数：loop 失败墓碑与顺序差异不应伪造新进展
  const sigA = computeCheckpointProgressSignature({
    completedMilestones: ['m1'],
    artifacts: [],
    tombstones: [],
  })
  const sigB = computeCheckpointProgressSignature({
    completedMilestones: ['m1'],
    artifacts: [],
    tombstones: [{
      id: 'loop-1',
      angle: 'loop-poisoned:pwsh',
      falsificationCriterion: 'tool-loop-guard',
      summary: 'tool loop',
      recordedAt: 1,
    }],
  })
  assert.equal(sigA, sigB, 'loop-poisoned tombstone must not forge forward progress')

  let pool!: ReturnType<typeof createBackgroundActorPool>
  const { calls, ctx } = createScriptedAgents(async (call, ctrl) => {
    // 每棒都卡在同一个循环或无新产出
    await new Promise((r) => setTimeout(r, 15))
    pool.handleLoopSuspected({
      kind: 'tool.loop.suspected',
      sessionId: call.sessionId,
      tool: 'pwsh',
      fingerprint: 'same-loop',
      count: 4,
    })
    void ctrl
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
  })

  try {
    const job = pool.submitRelay({
      jobId: 'relay-stagnant',
      taskId: task.id,
      parentSessionId: 'main-s',
      prompt: '尝试停滞任务',
      hardConstraints: ['C1: 必须产生实质进展'],
      maxEpochs: 8,
      maxStagnantEpochs: 2,
      evaluateEpoch: () => ({
        done: false,
        nextAction: '再次尝试同一方向',
      }),
    })

    const stopped = await pool.waitFor(job.jobId)
    assert.equal(stopped.status, 'blocked')
    assert.match(stopped.error ?? '', /relay-stagnant/)
    // 严格在连续 2 棒无进展后停机（第 1 棒建立基准或计 1 棒无进展，最多跑 2 棒即熔断，绝不跑到 maxEpochs=8）
    assert.ok(calls.length <= 2, `expected <=2 stagnant epochs before halt, got ${calls.length}`)

    const taskSnap = ledger.get(task.id)
    assert.equal(taskSnap.phase, 'blocked')
    assert.equal(taskSnap.blockedReason?.code, 'relay-stagnant')
    assert.equal(taskSnap.blockedReason?.by, 'system')
  } finally {
    await pool.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})

test('ER5: L0 父预算闸熔断 + 验收闸自动核验 checks（首棒未过回写失败项，次棒达标自动 done）', async () => {
  const t = makeTmp('voidia-er5-')
  const { workspace, dataRoot, ledger, authority, store } = setupCore(t)

  // 子场景 A：验收闸（checks 未过 → 下一棒收到失败项 → 生成产物后 verify 通过转 done）
  const expectedFile = join(workspace, 'deliverable.txt')
  const draftA = ledger.create(OWNER, {
    title: '自动核验接力',
    objective: '生成 deliverable.txt 并通过校验',
    acceptance: { kind: 'checks', checks: [{ kind: 'file-exists', path: expectedFile }] },
  })
  const taskA = ledger.activate(OWNER, { id: draftA.id, revision: draftA.revision })

  let runIdx = 0
  const { calls: callsA, ctx: ctxA } = createScriptedAgents(async (call, ctrl) => {
    runIdx += 1
    if (runIdx === 1) {
      // 第 1 棒尚未写出目标文件就 claimDone
      const snap = ledger.get(taskA.id)
      ledger.claimDone({ kind: 'model', sessionId: call.sessionId }, { id: snap.id, revision: snap.revision })
      ctrl.setLastTurn({ status: 'completed', text: '我以为完成了' })
      ctrl.setStatus('idle')
      return
    }
    // 第 2 棒应收到验收闸回写的失败详情
    assert.ok(call.prompt.includes('file-exists') || call.prompt.includes('deliverable.txt'))
    writeFileSync(expectedFile, 'verified content', 'utf8')
    const snap = ledger.get(taskA.id)
    ledger.claimDone({ kind: 'model', sessionId: call.sessionId }, { id: snap.id, revision: snap.revision })
    ctrl.setLastTurn({ status: 'completed', text: '已生成 deliverable.txt' })
    ctrl.setStatus('idle')
  })

  const poolA = createBackgroundActorPool({
    ctx: ctxA,
    authority,
    ledger,
    store,
    workspace,
    dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    timeoutMs: 3_000,
  })

  try {
    const jobA = poolA.submitRelay({
      jobId: 'relay-verify-gate',
      taskId: taskA.id,
      parentSessionId: 'main-s',
      prompt: '产出交付文件',
      hardConstraints: ['C1: 必须生成 deliverable.txt'],
      maxEpochs: 4,
      evaluateEpoch: ({ epoch }) => ({
        done: false,
        completedMilestones: [`attempt-${epoch}`],
        nextAction: '检查验收条件',
      }),
    })

    const resA = await poolA.waitFor(jobA.jobId)
    assert.equal(resA.status, 'completed')
    assert.equal(callsA.length, 2)
    assert.equal(ledger.get(taskA.id).phase, 'done')

    // 子场景 B：父预算闸触顶熔断
    const draftB = ledger.create(OWNER, {
      title: '预算超限接力',
      objective: '验证预算超限后绝不启第二棒',
      acceptance: { kind: 'owner-confirm' },
      budget: { maxCostUsd: 0.01 },
    })
    const taskB = ledger.activate(OWNER, { id: draftB.id, revision: draftB.revision })
    const { calls: callsB, ctx: ctxB } = createScriptedAgents(async (_call, ctrl) => {
      // 第 1 棒期间扣费超预算
      ledger.chargeUsage(taskB.id, { costUsd: 0.05, rounds: 1, ms: 100 })
      ctrl.setLastTurn({ status: 'completed', text: '阶段 1 完成但超预算' })
      ctrl.setStatus('idle')
    })

    const poolB = createBackgroundActorPool({
      ctx: ctxB,
      authority,
      ledger,
      store,
      workspace,
      dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      timeoutMs: 3_000,
    })
    try {
      const jobB = poolB.submitRelay({
        jobId: 'relay-budget-gate',
        taskId: taskB.id,
        parentSessionId: 'main-s',
        prompt: '预算门验证',
        hardConstraints: ['C1: 严守预算'],
        maxEpochs: 5,
        evaluateEpoch: () => ({
          done: false,
          completedMilestones: ['m1'],
          nextAction: '尝试启第 2 棒',
        }),
      })
      const resB = await poolB.waitFor(jobB.jobId)
      assert.equal(callsB.length, 1, 'must not spawn epoch 2 once parent budget exceeded')
      assert.equal(resB.status, 'blocked')
      assert.equal(ledger.get(taskB.id).phase, 'blocked')
      assert.equal(ledger.get(taskB.id).blockedReason?.code, 'budget-exceeded')
    } finally {
      await poolB.dispose()
    }
  } finally {
    await poolA.dispose()
    store.close()
    t.cleanup(ledger, authority)
  }
})
