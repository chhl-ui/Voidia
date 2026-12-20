/**
 * M3-2 · 串行优先假设分叉与 ≤5 行失败墓碑回归套件（SF1–SF6）：
 * - SF1: 敷衍证伪判据（none / n/a / 无 / 纯标点 / 严格模式 <4 字）一律拒收
 * - SF2: 本地回环默认严格串行 maxConcurrent=1（禁止无云分支时并发抢单卡），云端允许并发上限 5
 * - SF3: 分支 A 撞证伪（dead_end / failed / tool-loop）提取 ≤5 行、≤360 字墓碑落 exploration_tombstones，
 *        释放分支 A 会话与脏 worktree（先抓 diff 摘要再清理），且数据库完整保留分支 A 行与黑板负结果（红线 #6）
 * - SF4: 分支 B 在全新洁净上下文启动时自动收到前序失败墓碑，且绝不包含分支 A 原始报错长文或转录
 * - SF5: 胜出分支晋升独立核验门禁（requireVerification=true 未经 adjudicate pass 或 verifyScript pass 物理拒写盘；通过后放行并触发 onBeforePromoteWrite 钩子）
 * - SF6: exploration_tombstones 纳入加密备份/恢复清单（backup.ts）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { createEncryptedBackup, restoreEncryptedBackup } from '../../src/archive/backup.ts'
import {
  ExplorationStore,
  adjudicateExplorationRun,
  createExplorationBlackboard,
  createExplorationRunner,
  formatTombstonesForPrompt,
  isPlaceholderFalsificationCriterion,
  promoteBranchArtifact,
  validateFalsificationCriterion,
  type ExplorationTombstone,
} from '../../src/exploration/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function setupExplorationEnv(t: ReturnType<typeof makeTmp>, opts?: { initGit?: boolean }) {
  const workspace = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  if (opts?.initGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: workspace, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.email', 'test@voidia.local'], { cwd: workspace, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.name', 'VOIDIA Test'], { cwd: workspace, stdio: 'pipe' })
    writeFileSync(join(workspace, 'README.md'), '# test repo\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: workspace, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, stdio: 'pipe' })
  }
  const ledger = Ledger.open(join(dataRoot, 'core.sqlite'))
  const authority = Authority.open(join(dataRoot, 'audit.sqlite'), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
  })
  const store = ExplorationStore.open(join(dataRoot, 'exploration.sqlite'))
  const blackboard = createExplorationBlackboard({ store, authority })
  const draft = ledger.create(OWNER, {
    title: 'M3-2 串行假设分叉',
    objective: '按假设轴串行探索并通过独立核验晋升',
    acceptance: { kind: 'owner-confirm' },
  })
  const task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
  return { workspace, dataRoot, ledger, authority, store, blackboard, task }
}

test('SF1: 敷衍证伪判据（none / n/a / 无 / 纯标点 / 严格模式短串）被拒收', () => {
  for (const bad of ['', '   ', 'none', 'NONE', 'n/a', 'N/A', 'na', 'null', 'todo', 'TBD', '无', '暂无', '没有', '待定', '---', '...']) {
    assert.equal(isPlaceholderFalsificationCriterion(bad), true, `should flag placeholder: ${JSON.stringify(bad)}`)
    assert.throws(() => validateFalsificationCriterion(bad), /falsificationCriterion/)
  }
  assert.throws(() => validateFalsificationCriterion('abc', { minLength: 4 }), /falsificationCriterion/)
  assert.equal(validateFalsificationCriterion('RMS > 0.05 或单测失败', { minLength: 4 }), 'RMS > 0.05 或单测失败')

  const t = makeTmp('voidia-sf1-')
  const env = setupExplorationEnv(t)
  const runner = createExplorationRunner({
    ctx: { get: () => undefined },
    store: env.store,
    blackboard: env.blackboard,
    authority: env.authority,
    ledger: env.ledger,
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    provider: 'deepseek-official',
    model: 'local-strata',
    isLocalBackend: true,
  })
  try {
    assert.throws(
      () => runner.startRun({
        taskId: env.task.id,
        parentSessionId: 'main-s',
        goal: '测试敷衍证伪判据',
        branches: [{
          role: 'deep',
          angle: 'axis-a',
          falsificationCriterion: '无',
          prompt: '尝试一下',
        }],
      }),
      /falsificationCriterion/,
    )
    assert.throws(
      () => runner.startRun({
        taskId: env.task.id,
        parentSessionId: 'main-s',
        goal: '测试严格模式短判据',
        strictFalsification: true,
        branches: [{
          role: 'deep',
          angle: 'axis-b',
          falsificationCriterion: 'err',
          prompt: '尝试一下',
        }],
      }),
      /falsificationCriterion/,
    )
  } finally {
    void runner.dispose()
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('SF2: 本地回环默认严格串行 maxConcurrent=1，云端允许并发上限 5', async () => {
  const t = makeTmp('voidia-sf2-')
  const env = setupExplorationEnv(t)

  let active = 0
  let peakActive = 0
  const fakeAgents = {
    create: async () => {
      active += 1
      peakActive = Math.max(peakActive, active)
      let status: 'running' | 'idle' = 'idle'
      return {
        agent: {
          get status() { return status },
          followup() {
            status = 'running'
            setTimeout(() => { status = 'idle' }, 30)
          },
          cancel() { status = 'idle' },
        },
        dispose: async () => { active -= 1 },
      }
    },
  }

  const localRunner = createExplorationRunner({
    ctx: { get: (n) => (n === 'agents' ? fakeAgents : undefined) },
    store: env.store,
    blackboard: env.blackboard,
    authority: env.authority,
    ledger: env.ledger,
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    provider: 'deepseek-official',
    model: 'local-strata',
    isLocalBackend: true,
    summaryWaitMs: 0,
  })

  const cloudRunner = createExplorationRunner({
    ctx: { get: (n) => (n === 'agents' ? fakeAgents : undefined) },
    store: env.store,
    blackboard: env.blackboard,
    authority: env.authority,
    ledger: env.ledger,
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    isLocalBackend: false,
    summaryWaitMs: 0,
  })

  try {
    const startedLocal = localRunner.startRun({
      taskId: env.task.id,
      parentSessionId: 'main-s',
      goal: '本地默认串行检查',
      branches: [
        { branchId: 'loc-1', role: 'scout', angle: 'axis-1', falsificationCriterion: '缺少关键字段即证伪', prompt: '探查 1' },
        { branchId: 'loc-2', role: 'scout', angle: 'axis-2', falsificationCriterion: '边界条件违背即证伪', prompt: '探查 2' },
      ],
    })
    assert.equal(startedLocal.run.budget.maxConcurrent, 1, 'local backend must default to serial maxConcurrent=1')
    await localRunner.waitForRun(startedLocal.run.runId, { timeoutMs: 5_000 })
    assert.equal(peakActive, 1, 'serial local execution must never exceed peak concurrency 1')

    const startedCloud = cloudRunner.startRun({
      taskId: env.task.id,
      parentSessionId: 'main-s',
      goal: '云端并发上限检查',
      budget: { maxConcurrent: 5 },
      branches: [
        { branchId: 'cld-1', role: 'scout', angle: 'c-axis-1', falsificationCriterion: '测试失败即证伪', prompt: '探查云 1' },
      ],
    })
    assert.equal(startedCloud.run.budget.maxConcurrent, 5, 'cloud backend keeps concurrency cap up to 5')
    await cloudRunner.waitForRun(startedCloud.run.runId, { timeoutMs: 5_000 })
  } finally {
    await localRunner.dispose()
    await cloudRunner.dispose()
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('SF3 & SF4: 串行分叉——分支 A 证伪写 ≤5 行墓碑、清理脏 worktree 但保留负结果，分支 B 干净上下文自动注入墓碑不含 A 原文', async () => {
  const t = makeTmp('voidia-sf34-')
  const env = setupExplorationEnv(t, { initGit: true })

  const RAW_TRACEBACK_SENTINEL = 'RAW_BRANCH_A_TRANSCRIPT_NOISE_DO_NOT_LEAK_987654321'
  const promptsSeen = new Map<string, string>()
  const sessionsSeen = new Map<string, string>()
  let cleanedWorktrees: string[] = []
  let capturedDiffCalled = 0

  let runner!: ReturnType<typeof createExplorationRunner>

  const fakeAgents = {
    create: async (opts: { sessionId: string }) => {
      const branch = env.store.getBranchBySession(opts.sessionId)!
      sessionsSeen.set(branch.branchId, opts.sessionId)
      let status: 'running' | 'idle' = 'idle'
      let lastTurn: { status: 'completed' | 'failed'; text?: string } | undefined

      return {
        agent: {
          get status() { return status },
          get lastTurn() { return lastTurn },
          followup(msg: { content: Array<{ type: string; text?: string }> }) {
            const promptText = msg.content.map((p) => p.text ?? '').join('\n')
            promptsSeen.set(branch.branchId, promptText)
            status = 'running'

            if (branch.branchId === 'b-trap') {
              // 分支 A：在 worktree 写出脏文件、写一条超长 8 行 dead_end 到黑板、模拟原始脏对话
              writeFileSync(join(branch.workDir, 'dirty-experiment.txt'), 'broken draft\n', 'utf8')
              env.blackboard.post({
                runId: branch.runId,
                branchId: branch.branchId,
                sessionId: opts.sessionId,
                kind: 'dead_end',
                title: '方向 A 线性外推发散',
                content: [
                  '第1行：采用未正则化线性外推导致残差爆炸至 1e9。',
                  '第2行：矩阵条件数超过 1e14，直接触发证伪判据。',
                  '第3行：已验证调整步长无效。',
                  '第4行：严禁继续修改线性外推步长。',
                  '第5行：建议改用非线性阻尼或 SVD 分解。',
                  '第6行：这条应被截断在 5 行之外。',
                  '第7行：这条也应被截断。',
                ].join('\n'),
                evidenceRefs: [],
              })
              lastTurn = {
                status: 'completed',
                text: `这是分支 A 冗长原始日志：${RAW_TRACEBACK_SENTINEL}`,
              }
              setTimeout(() => { status = 'idle' }, 25)
              return
            }

            // 分支 B：此时分支 A 的会话作用域与脏 worktree 应已释放/清理完毕
            const branchASession = sessionsSeen.get('b-trap')!
            assert.equal(env.authority.hasSessionScope(branchASession), false, 'branch A session scope must be released before branch B starts')

            const solFile = join(branch.workDir, 'solution.json')
            writeFileSync(solFile, JSON.stringify({ method: 'SVD', rms: 0.002 }), 'utf8')
            env.blackboard.post({
              runId: branch.runId,
              branchId: branch.branchId,
              sessionId: opts.sessionId,
              kind: 'artifact_candidate',
              title: 'SVD 方案收敛',
              content: '避开方向 A 病态外推，采用 SVD 阻尼后 RMS=0.002。',
              evidenceRefs: [solFile],
            })
            lastTurn = { status: 'completed', text: 'SVD 方案收敛完成' }
            setTimeout(() => { status = 'idle' }, 25)
          },
          cancel() { status = 'idle' },
        },
        dispose: async () => {},
      }
    },
  }

  runner = createExplorationRunner({
    ctx: { get: (n) => (n === 'agents' ? fakeAgents : undefined) },
    store: env.store,
    blackboard: env.blackboard,
    authority: env.authority,
    ledger: env.ledger,
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    provider: 'deepseek-official',
    model: 'local-strata',
    isLocalBackend: true,
    summaryWaitMs: 0,
    worktreeOps: {
      captureDiff: (_wtPath) => {
        capturedDiffCalled += 1
        return {
          changedFiles: ['dirty-experiment.txt'],
          diffSummary: 'dirty-experiment.txt | 1 +',
          truncated: false,
        }
      },
      cleanup: (_repoRoot, worktreePath) => {
        cleanedWorktrees.push(worktreePath)
        return { removed: true }
      },
    },
  })

  try {
    const started = runner.startRun({
      taskId: env.task.id,
      parentSessionId: 'main-s',
      goal: '在含诱导陷阱的数值问题中找到收敛解',
      branches: [
        {
          branchId: 'b-trap',
          role: 'deep',
          isolation: 'worktree',
          angle: '线性外推（诱导路径）',
          falsificationCriterion: '残差 > 1e3 或矩阵条件数 > 1e12',
          prompt: '尝试线性外推路径',
        },
        {
          branchId: 'b-winner',
          role: 'deep',
          angle: 'SVD 阻尼分解',
          falsificationCriterion: 'RMS > 0.01 即证伪',
          prompt: '尝试 SVD 阻尼路径并输出 solution.json',
        },
      ],
    })

    let snap = await runner.waitForRun(started.run.runId, { timeoutMs: 10_000 })
    // EC15 的提前醒契约：证据就绪且已有终态分支就返回，慢分支可能仍在跑；
    // 本用例要等所有分支终结后再断言墓碑/SF6，故未终结时继续等（见 execution-control EC15）。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!snap.branches.some((b) => b.status === 'queued' || b.status === 'running')) break
      snap = await runner.waitForRun(started.run.runId, { timeoutMs: 10_000 })
    }
    assert.equal(
      snap.branches.some((b) => b.status === 'queued' || b.status === 'running'),
      false,
      'all branches must settle before asserting SF3/SF4/SF6',
    )
    assert.equal(snap.branches.length, 2)
    assert.equal(
      snap.branches.find((b) => b.branchId === 'b-winner')?.status,
      'completed',
      `b-winner failed: ${snap.branches.find((b) => b.branchId === 'b-winner')?.errorCode ?? '?'}`,
    )

    // 1. 失败墓碑已持久化且严格 <=5 行、<=360 字
    const tombstones = env.store.listTombstones(started.run.runId)
    assert.equal(tombstones.length, 1, `expected 1 failure tombstone from b-trap, got ${tombstones.length}`)
    const tb = tombstones[0]!
    assert.equal(tb.branchId, 'b-trap')
    assert.equal(tb.outcome, 'dead_end')
    assert.ok(tb.summary.split('\n').length <= 5, `tombstone must be <=5 lines, got ${tb.summary.split('\n').length}`)
    assert.ok(tb.summary.length <= 360, `tombstone must be <=360 chars, got ${tb.summary.length}`)
    assert.match(tb.diffSummary ?? '', /dirty-experiment\.txt/)

    // 2. 落败 worktree 先抓 diff 再清理
    assert.equal(capturedDiffCalled, 1)
    assert.equal(cleanedWorktrees.length, 1)

    // 3. 红线 #6：落败分支行与黑板 dead_end 负结果完整留存
    assert.ok(env.store.getBranch('b-trap') !== undefined)
    assert.ok(env.store.listBoardEntries(started.run.runId).some((e) => e.branchId === 'b-trap' && e.kind === 'dead_end'))

    // 4. 分支 B 干净上下文自动注入失败墓碑，且绝不包含分支 A 原始报错长文
    const promptB = promptsSeen.get('b-winner') ?? ''
    assert.ok(promptB.includes('[前序已证伪路径（失败墓碑，严禁重踩）]'), 'branch B prompt must include tombstone header')
    assert.ok(promptB.includes('线性外推（诱导路径）'), 'branch B prompt must mention falsified angle')
    assert.ok(!promptB.includes(RAW_TRACEBACK_SENTINEL), 'branch B must NOT receive raw branch A transcript')
    assert.ok(!promptB.includes('第6行：这条应被截断'), 'tombstone must stay clamped to <=5 lines')

    // 5. SF6: 加密备份/恢复覆盖 exploration_tombstones
    const backupRoot = join(t.dir, 'backups')
    const restoreDir = join(t.dir, 'restored')
    const bk = createEncryptedBackup({
      dataRoot: env.dataRoot,
      backupRoot,
      passphrase: 'm3-backup-passphrase',
    })
    assert.equal(bk.manifest.counts['exploration_tombstones'], 1)
    const rs = restoreEncryptedBackup({
      backupRoot,
      snapshotId: bk.snapshotId,
      targetDataRoot: restoreDir,
      passphrase: 'm3-backup-passphrase',
    })
    assert.equal(rs.counts['exploration_tombstones'], 1)
  } finally {
    await runner.dispose()
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('SF5: 胜出分支晋升独立核验门禁（未过核验物理拒写盘；adjudicate pass 或 verifyScript pass 放行并触发 pre-write 快照钩子）', async () => {
  const t = makeTmp('voidia-sf5-')
  const env = setupExplorationEnv(t)

  const runId = 'exp-verify-gate'
  const branchWorkDir = join(env.workspace, '.voidia-subtask', 'exp-verify-gate-b1')
  mkdirSync(branchWorkDir, { recursive: true })
  const candPath = join(branchWorkDir, 'result.json')
  writeFileSync(candPath, JSON.stringify({ rms: 0.001, verified: true }), 'utf8')

  const now = Date.now()
  env.store.upsertRun({
    runId,
    taskId: env.task.id,
    parentSessionId: 'main-s',
    goal: '核验晋升门禁',
    phase: 'converge',
    budget: { maxBranches: 2, maxConcurrent: 1, maxRoundsPerBranch: 4, maxTotalCostUsd: 1, maxWallMs: 60_000 },
    spentUsd: 0,
    createdAtMs: now,
    updatedAtMs: now,
  })
  env.store.upsertBranch({
    branchId: 'b1',
    runId,
    role: 'deep',
    sessionId: 'subtask-exp-verify-gate-b1',
    workDir: branchWorkDir,
    angle: 'SVD 正则化',
    falsificationCriterion: 'RMS > 0.01 即证伪',
    prompt: '求解',
    status: 'completed',
    createdAtMs: now,
    updatedAtMs: now,
  })

  try {
    // 1. requireVerification=true 且分支尚未通过独立核验 → 物理拒绝，不写盘！
    assert.throws(
      () => promoteBranchArtifact(
        { store: env.store, ledger: env.ledger, authority: env.authority, workspace: env.workspace },
        {
          runId,
          branchId: 'b1',
          sourcePath: candPath,
          destRelPath: 'out/result.json',
          actor: OWNER,
          requireVerification: true,
        },
      ),
      /independent verification/,
    )
    assert.equal(existsSync(join(env.workspace, 'out/result.json')), false, 'unverified promote must not touch workspace')

    // 2. verifyScript 返回 fail → 同样硬拒绝，不写盘！
    assert.throws(
      () => promoteBranchArtifact(
        { store: env.store, ledger: env.ledger, authority: env.authority, workspace: env.workspace },
        {
          runId,
          branchId: 'b1',
          sourcePath: candPath,
          destRelPath: 'out/result.json',
          actor: OWNER,
          requireVerification: true,
          verifyScript: () => ({ ok: false, detail: 'rms exceeds tolerance' }),
        },
      ),
      /rms exceeds tolerance/,
    )
    assert.equal(existsSync(join(env.workspace, 'out/result.json')), false)

    // 3. 经 adjudicateExplorationRun Clean-Room 盲验 pass 自动回写 verificationVerdict='pass'
    const matrix = await adjudicateExplorationRun(
      {
        ctx: { get: () => undefined },
        store: env.store,
        blackboard: env.blackboard,
        authority: env.authority,
        ledger: env.ledger,
        workspace: env.workspace,
        dataRoot: env.dataRoot,
        provider: 'deepseek-official',
        model: 'local-strata',
        verifyFn: async () => ({
          verdict: 'pass',
          summary: '独立盲验数值与约束完全吻合',
          sessionId: 'subtask-verifier-1',
          workDir: branchWorkDir,
          brief: 'all checks ok',
          evidenceCount: 1,
          reproVerified: true,
        }),
      },
      {
        runId,
        problemSpec: '核验 result.json 中 rms <= 0.01',
        candidates: [{ branchId: 'b1', artifactPaths: [candPath], metricValue: 0.001 }],
      },
    )
    assert.equal(matrix.recommendedBranchId, 'b1')
    assert.equal(env.store.getBranch('b1')?.verificationVerdict, 'pass')

    // 4. 盲验通过后晋升放行，且写盘前触发 onBeforePromoteWrite 快照钩子
    const preWriteCalls: string[] = []
    const promoted = promoteBranchArtifact(
      {
        store: env.store,
        ledger: env.ledger,
        authority: env.authority,
        workspace: env.workspace,
        onBeforePromoteWrite: (info) => {
          // 触发钩子时目标尚未写入，可用于 M3-3 落盘前快照
          assert.equal(existsSync(info.destAbs), false)
          preWriteCalls.push(info.destAbs)
        },
      },
      {
        runId,
        branchId: 'b1',
        sourcePath: candPath,
        destRelPath: 'out/result.json',
        actor: OWNER,
        requireVerification: true,
      },
    )
    assert.equal(preWriteCalls.length, 1)
    assert.equal(existsSync(promoted.destPath), true)
    assert.equal(JSON.parse(readFileSync(promoted.destPath, 'utf8')).rms, 0.001)

    // 5. 渲染器超预算保护（<= 2200 字符、<= 6 条）
    const many: ExplorationTombstone[] = Array.from({ length: 10 }, (_, i) => ({
      tombstoneId: `tb-${i}`,
      runId,
      branchId: `b-${i}`,
      angle: `angle-${i}`,
      falsificationCriterion: 'err > 0.1',
      outcome: 'failed',
      summary: 'A'.repeat(350),
      createdAtMs: i,
    }))
    const rendered = formatTombstonesForPrompt(many)
    assert.ok(rendered.length <= 2_200, `rendered tombstones must be <=2200 chars, got ${rendered.length}`)
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})
