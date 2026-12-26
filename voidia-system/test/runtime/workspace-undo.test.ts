/**
 * M3-3 · 全局工作区「后悔药」（Snapshot & Undo）回归套件（WU1–WU7）：
 * - WU1: Git 仓 Shadow Git Tree 双引擎快照与回退（修改/新建/删除多文件精准还原、零污染用户 .git/stash/index、绕开 .git 只读保护）
 * - WU2: 非 Git 目录轻量文件 CAS 快照与回退（单文件 partial-paths 级联多步回退 + 全工作区 full-workspace 回退）
 * - WU3: promote 晋升前自动快照钩子（onBeforePromoteWrite）与一键回退恢复覆盖前版本
 * - WU4: 含外部不可逆动作（net / 非只读 MCP / 外部设备写入）步骤物理拒绝静默回滚，工作区字节零改动并返回完整不可撤清单
 * - WU5: 回退前自动拍摄 pre-undo 保护快照（防误撤可再撤）、活跃并发修改硬拒绝（DBOS rewindableStatus 原则）
 * - WU6: K1 账本与 K4 审计（undo.performed）双只追加哈希链验证通过、rebuildProjections 与 backup/restore 一致性、模型无权调用
 * - WU7: 所有者入口端到端——CLI `/undo` 列表与回退、Owner API `query(what='snapshots')` + `owner/mutate(op='workspace.undo')`、自动 ledger-wiring 写前快照
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { createEncryptedBackup, restoreEncryptedBackup } from '../../src/archive/backup.ts'
import { runChat } from '../../src/cli/chat.ts'
import { ExplorationStore, promoteBranchArtifact } from '../../src/exploration/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import {
  createWorkspaceUndoService,
  type WorkspaceUndoService,
} from '../../src/runtime/execution/workspace-undo.ts'
import { detectIrreversibleToolCall } from '../../src/runtime/execution/workspace-undo-targets.ts'
import { attachLedgerHooks } from '../../src/runtime/guards/ledger-wiring.ts'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { createStepAllocator } from '../../src/runtime/tools/task-tools.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function setupUndoEnv(t: ReturnType<typeof makeTmp>, opts?: { initGit?: boolean }) {
  const workspace = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(join(workspace, 'keep.txt'), 'original-keep\n', 'utf8')
  writeFileSync(join(workspace, 'target.txt'), 'v0-original\n', 'utf8')
  if (opts?.initGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: workspace, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.email', 'test@prts.local'], { cwd: workspace, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.name', 'Voidia Test'], { cwd: workspace, stdio: 'pipe' })
    execFileSync('git', ['add', '.'], { cwd: workspace, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, stdio: 'pipe' })
  }
  const ledger = Ledger.open(join(dataRoot, 'core.sqlite'))
  const authority = Authority.open(join(dataRoot, 'audit.sqlite'), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
  })
  const draft = ledger.create(OWNER, {
    title: '全局撤销测试任务',
    objective: '测试工作区快照与撤销',
    acceptance: { kind: 'owner-confirm' },
  })
  let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
  task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'main-s')
  return { workspace, dataRoot, ledger, authority, task }
}

test('WU1: Git 仓 Shadow Git Tree 整树快照与回退（修改/新建/删除全还原且零污染用户 .git/stash）', () => {
  const t = makeTmp('voidia-wu1-')
  const env = setupUndoEnv(t, { initGit: true })
  const undo = createWorkspaceUndoService({
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    ledger: env.ledger,
    authority: env.authority,
  })

  try {
    const userHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.workspace, encoding: 'utf8' }).trim()
    const userStashBefore = execFileSync('git', ['stash', 'list'], { cwd: env.workspace, encoding: 'utf8' }).trim()

    // 拍全工作区 Shadow Git 快照（模拟 pwsh 写前锚点）
    const snap = undo.capturePreStepSnapshot({
      taskId: env.task.id,
      stepNo: 1,
      toolName: 'pwsh',
      args: { command: 'rm keep.txt; echo changed > target.txt; echo extra > created.txt' },
    })!
    assert.ok(snap)
    assert.equal(snap.backend, 'shadow-git')

    // 模拟 pwsh 批量修改、删除、新建文件（并放一个 .voidia-subtask 文件应不受影响）
    writeFileSync(join(env.workspace, 'target.txt'), 'v1-broken-by-pwsh\n', 'utf8')
    unlinkSync(join(env.workspace, 'keep.txt'))
    mkdirSync(join(env.workspace, 'nested'), { recursive: true })
    writeFileSync(join(env.workspace, 'nested', 'created.txt'), 'new junk file\n', 'utf8')
    mkdirSync(join(env.workspace, '.voidia-subtask', 'sub1'), { recursive: true })
    writeFileSync(join(env.workspace, '.voidia-subtask', 'sub1', 'log.txt'), 'keep subtask dir', 'utf8')

    // 执行回退到 step 1 之前
    const res = undo.performUndo(OWNER, { taskId: env.task.id, stepNo: 1, reason: '撤销 pwsh 误删' })
    assert.equal(res.ok, true)
    assert.equal(readFileSync(join(env.workspace, 'target.txt'), 'utf8'), 'v0-original\n')
    assert.equal(readFileSync(join(env.workspace, 'keep.txt'), 'utf8'), 'original-keep\n')
    assert.equal(existsSync(join(env.workspace, 'nested', 'created.txt')), false, 'newly created file must be removed')
    assert.equal(existsSync(join(env.workspace, '.voidia-subtask', 'sub1', 'log.txt')), true, '.voidia-subtask must be untouched')

    // 用户 .git HEAD 与 stash 零污染
    const userHeadAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.workspace, encoding: 'utf8' }).trim()
    const userStashAfter = execFileSync('git', ['stash', 'list'], { cwd: env.workspace, encoding: 'utf8' }).trim()
    assert.equal(userHeadAfter, userHeadBefore)
    assert.equal(userStashAfter, userStashBefore)
  } finally {
    t.cleanup(env.ledger, env.authority)
  }
})

test('WU2: 非 Git 目录轻量文件 CAS 快照（单文件快路径级联多步回退 + 全工作区回退）', () => {
  const t = makeTmp('voidia-wu2-')
  const env = setupUndoEnv(t, { initGit: false })
  const undo = createWorkspaceUndoService({
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    ledger: env.ledger,
    authority: env.authority,
  })

  try {
    // Step 1: write 修改 target.txt（走 file-cas partial-paths 快路径）
    const s1 = undo.capturePreStepSnapshot({
      taskId: env.task.id,
      stepNo: 1,
      toolName: 'edit',
      args: { path: join(env.workspace, 'target.txt') },
    })!
    assert.equal(s1.backend, 'file-cas')
    writeFileSync(join(env.workspace, 'target.txt'), 'v1-edited\n', 'utf8')

    // Step 2: write 新建 fresh.txt（走 file-cas partial-paths）
    const s2 = undo.capturePreStepSnapshot({
      taskId: env.task.id,
      stepNo: 2,
      toolName: 'write',
      args: { path: join(env.workspace, 'fresh.txt') },
    })!
    assert.equal(s2.backend, 'file-cas')
    writeFileSync(join(env.workspace, 'fresh.txt'), 'brand new\n', 'utf8')

    // Step 3: 非 Git 目录下的 pwsh 走 file-cas full-workspace 兜底，删除 keep.txt
    const s3 = undo.capturePreStepSnapshot({
      taskId: env.task.id,
      stepNo: 3,
      toolName: 'pwsh',
      args: { command: 'rm keep.txt' },
    })!
    assert.equal(s3.backend, 'file-cas')
    unlinkSync(join(env.workspace, 'keep.txt'))
    writeFileSync(join(env.workspace, 'pwsh-added.txt'), 'from pwsh\n', 'utf8')

    // 一次 /undo 1 级联回到 Step 1 之前：target 恢复 v0，keep 恢复，fresh 和 pwsh-added 全部清理！
    const res = undo.performUndo(OWNER, { taskId: env.task.id, stepNo: 1 })
    assert.equal(res.ok, true)
    assert.equal(readFileSync(join(env.workspace, 'target.txt'), 'utf8'), 'v0-original\n')
    assert.equal(readFileSync(join(env.workspace, 'keep.txt'), 'utf8'), 'original-keep\n')
    assert.equal(existsSync(join(env.workspace, 'fresh.txt')), false)
    assert.equal(existsSync(join(env.workspace, 'pwsh-added.txt')), false)
  } finally {
    t.cleanup(env.ledger, env.authority)
  }
})

test('WU3: promote 晋升前自动快照钩子（onBeforePromoteWrite）支持一键撤销覆盖', () => {
  const t = makeTmp('voidia-wu3-')
  const env = setupUndoEnv(t, { initGit: false })
  const store = ExplorationStore.open(join(env.dataRoot, 'exploration.sqlite'))
  const undo = createWorkspaceUndoService({
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    ledger: env.ledger,
    authority: env.authority,
  })

  try {
    mkdirSync(join(env.workspace, 'out'), { recursive: true })
    writeFileSync(join(env.workspace, 'out', 'report.json'), JSON.stringify({ version: 1 }), 'utf8')

    const branchDir = join(env.workspace, '.voidia-subtask', 'run1-b1')
    mkdirSync(branchDir, { recursive: true })
    const src = join(branchDir, 'report.json')
    writeFileSync(src, JSON.stringify({ version: 2 }), 'utf8')

    const now = Date.now()
    store.upsertRun({
      runId: 'run1',
      taskId: env.task.id,
      parentSessionId: 'main-s',
      goal: '测试晋升快照',
      phase: 'converge',
      budget: { maxBranches: 2, maxConcurrent: 1, maxRoundsPerBranch: 4, maxTotalCostUsd: 1, maxWallMs: 60_000 },
      spentUsd: 0,
      createdAtMs: now,
      updatedAtMs: now,
    })
    store.upsertBranch({
      branchId: 'b1',
      runId: 'run1',
      role: 'deep',
      sessionId: 'subtask-run1-b1',
      workDir: branchDir,
      angle: '方案2',
      falsificationCriterion: '校验失败即证伪',
      prompt: '生成 v2',
      status: 'completed',
      createdAtMs: now,
      updatedAtMs: now,
    })

    promoteBranchArtifact(
      {
        store,
        ledger: env.ledger,
        authority: env.authority,
        workspace: env.workspace,
        onBeforePromoteWrite: (info) => {
          undo.capturePromoteSnapshot({
            taskId: info.taskId,
            destAbs: info.destAbs,
            runId: info.runId,
            branchId: info.branchId,
          })
        },
      },
      {
        runId: 'run1',
        branchId: 'b1',
        sourcePath: src,
        destRelPath: 'out/report.json',
        actor: OWNER,
        requireVerification: false,
        overwrite: true,
      },
    )
    assert.equal(JSON.parse(readFileSync(join(env.workspace, 'out', 'report.json'), 'utf8')).version, 2)

    const snaps = env.ledger.listWorkspaceSnapshots(env.task.id)
    assert.equal(snaps.length, 1)
    assert.equal(snaps[0]!.kind, 'pre-promote')

    const undone = undo.performUndo(OWNER, { taskId: env.task.id, snapshotId: snaps[0]!.snapshotId })
    assert.equal(undone.ok, true)
    assert.equal(JSON.parse(readFileSync(join(env.workspace, 'out', 'report.json'), 'utf8')).version, 1)
  } finally {
    store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('WU4: 含外部不可逆动作的步骤物理拒绝静默回滚，零改动磁盘并返回完整不可撤清单', () => {
  const t = makeTmp('voidia-wu4-')
  const env = setupUndoEnv(t, { initGit: false })
  const undo = createWorkspaceUndoService({
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    ledger: env.ledger,
    authority: env.authority,
  })

  try {
    const s1 = undo.capturePreStepSnapshot({
      taskId: env.task.id,
      stepNo: 1,
      toolName: 'write',
      args: { path: join(env.workspace, 'target.txt') },
    })!
    writeFileSync(join(env.workspace, 'target.txt'), 'v1-before-email\n', 'utf8')

    // Step 2 执行了外部不可逆动作（例如发邮件/外部 MCP 写入）
    env.ledger.markStepIrreversible(env.task.id, {
      stepNo: 2,
      toolName: 'mcp__mail__send',
      actionSummary: '发送确认邮件给 reviewer@lab.org',
      capabilities: ['net:mail.lab.org', 'tool:mcp__mail__send'],
    })

    // Step 3 再次修改文件（在不可逆动作之后）
    const s3 = undo.capturePreStepSnapshot({
      taskId: env.task.id,
      stepNo: 3,
      toolName: 'write',
      args: { path: join(env.workspace, 'target.txt') },
    })!
    writeFileSync(join(env.workspace, 'target.txt'), 'v2-after-email\n', 'utf8')

    // 尝试回滚到 Step 1（跨越 Step 2 不可逆动作）→ 必须物理拒绝，磁盘一字节不改！
    const blocked = undo.performUndo(OWNER, { taskId: env.task.id, snapshotId: s1.snapshotId })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.blockedByIrreversible, true)
    assert.equal(blocked.irreversibleActions?.length, 1)
    assert.equal(blocked.irreversibleActions?.[0]?.toolName, 'mcp__mail__send')
    assert.equal(readFileSync(join(env.workspace, 'target.txt'), 'utf8'), 'v2-after-email\n', 'blocked undo must not mutate disk')

    // 回滚到 Step 3（在 Step 2 不可逆动作之后，未跨越它）→ 合法放行！
    const allowed = undo.performUndo(OWNER, { taskId: env.task.id, snapshotId: s3.snapshotId })
    assert.equal(allowed.ok, true)
    assert.equal(readFileSync(join(env.workspace, 'target.txt'), 'utf8'), 'v1-before-email\n')
  } finally {
    t.cleanup(env.ledger, env.authority)
  }
})

test('WU5 & WU6: pre-undo 保护快照、活跃修改拒撤、模型禁调、K1/K4 双只追加哈希链与备份一致性', () => {
  const t = makeTmp('voidia-wu56-')
  const env = setupUndoEnv(t, { initGit: false })
  let activeMutating = true
  const undo = createWorkspaceUndoService({
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    ledger: env.ledger,
    authority: env.authority,
    hasActiveWorkspaceMutation: () => activeMutating,
  })

  try {
    const s1 = undo.capturePreStepSnapshot({
      taskId: env.task.id,
      stepNo: 1,
      toolName: 'write',
      args: { path: join(env.workspace, 'target.txt') },
    })!
    writeFileSync(join(env.workspace, 'target.txt'), 'v1-good\n', 'utf8')

    // 模型 actor 严禁执行撤销
    assert.throws(
      () => undo.performUndo({ kind: 'model', sessionId: 'main-s' } as never, { taskId: env.task.id, stepNo: 1 }),
      /FORBIDDEN/,
    )

    // 存在活跃写作业时拒绝回滚（DBOS rewindableStatus 原则）
    const busyRes = undo.performUndo(OWNER, { taskId: env.task.id, stepNo: 1 })
    assert.equal(busyRes.ok, false)
    assert.equal(busyRes.code, 'ACTIVE_WORK_RUNNING')
    assert.equal(readFileSync(join(env.workspace, 'target.txt'), 'utf8'), 'v1-good\n')

    // 停稳后回退，并验证自动生成 pre-undo 保护快照（可再撤销回到 v1-good！）
    activeMutating = false
    const res1 = undo.performUndo(OWNER, { taskId: env.task.id, snapshotId: s1.snapshotId })
    assert.equal(res1.ok, true)
    assert.ok(res1.preUndoSnapshotId)
    assert.equal(readFileSync(join(env.workspace, 'target.txt'), 'utf8'), 'v0-original\n')

    // 对 pre-undo 快照再次撤销 → 恢复误撤的 v1-good！
    const redo = undo.performUndo(OWNER, { taskId: env.task.id, snapshotId: res1.preUndoSnapshotId })
    assert.equal(redo.ok, true)
    assert.equal(readFileSync(join(env.workspace, 'target.txt'), 'utf8'), 'v1-good\n')

    // K1 与 K4 双只追加哈希链验证通过（绝不篡改历史事件）
    assert.equal(env.ledger.verifyChain().ok, true)
    assert.equal(env.authority.auditLog.verifyChain().ok, true)
    const auditUndos = env.authority.auditLog.exportDoc().events.filter((e) => e.kind === 'undo.performed')
    assert.equal(auditUndos.length, 2)

    // rebuildProjections 重放一致性 + backup/restore 覆盖 task_snapshots & task_irreversible_actions
    const snapsBefore = env.ledger.listWorkspaceSnapshots(env.task.id)
    env.ledger.rebuildProjections()
    assert.deepEqual(env.ledger.listWorkspaceSnapshots(env.task.id), snapsBefore)

    const backupRoot = join(t.dir, 'backups')
    const restoreDir = join(t.dir, 'restored')
    const bk = createEncryptedBackup({
      dataRoot: env.dataRoot,
      backupRoot,
      passphrase: 'wu6-passphrase-1234',
    })
    assert.ok((bk.manifest.counts['task_snapshots'] ?? 0) >= 3)
    const rs = restoreEncryptedBackup({
      backupRoot,
      snapshotId: bk.snapshotId,
      targetDataRoot: restoreDir,
      passphrase: 'wu6-passphrase-1234',
    })
    assert.equal(rs.counts['task_snapshots'], bk.manifest.counts['task_snapshots'])

    // M3 复检修复：恢复后不仅行数在，workspace-snapshots 载荷也必须可用，
    // 且能真正执行一次 /undo（旧实现恢复后会报 SNAPSHOT_MISSING）。
    const restoredLedger = Ledger.open(join(restoreDir, 'core.sqlite'))
    const restoredAuthority = Authority.open(join(restoreDir, 'audit.sqlite'), {
      workspaceRoots: [env.workspace],
      protectedRoots: [restoreDir],
    })
    try {
      const restoredUndo = createWorkspaceUndoService({
        workspace: env.workspace,
        dataRoot: restoreDir,
        ledger: restoredLedger,
        authority: restoredAuthority,
      })
      const restoredSnaps = restoredLedger.listWorkspaceSnapshots(env.task.id)
      const target = restoredSnaps.find((s) => s.snapshotId === s1.snapshotId)
      assert.ok(target, '恢复后的账本仍应保留目标快照行')
      const restoredRes = restoredUndo.performUndo(OWNER, { taskId: env.task.id, snapshotId: target.snapshotId })
      assert.equal(restoredRes.ok, true, restoredRes.message)
      assert.equal(readFileSync(join(env.workspace, 'target.txt'), 'utf8'), 'v0-original\n')
    } finally {
      restoredLedger.close()
      restoredAuthority.close()
    }
  } finally {
    t.cleanup(env.ledger, env.authority)
  }
})

test('WU7: 自动 ledger-wiring 写前快照 + Owner API (snapshots / workspace.undo) + CLI /undo 端到端', async () => {
  const t = makeTmp('voidia-wu7-')
  const env = setupUndoEnv(t, { initGit: false })
  const undo: WorkspaceUndoService = createWorkspaceUndoService({
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    ledger: env.ledger,
    authority: env.authority,
  })

  const emitter = new EventEmitter()
  let executeMw: ((exec: unknown, next: () => unknown) => unknown) | undefined
  const fakeCtx = {
    on: (name: string, fn: (exec: unknown, next: () => unknown) => unknown) => {
      if (name === 'tools/execute') executeMw = fn
      return () => { if (name === 'tools/execute') executeMw = undefined }
    },
    get: () => undefined,
  }

  const hooks = attachLedgerHooks({
    ctx: fakeCtx,
    events: { on: (n, fn) => { emitter.on(n, fn); return () => emitter.off(n, fn) } },
    ledger: env.ledger,
    stepAllocator: createStepAllocator(env.ledger),
    authority: env.authority,
    costPrice: { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 },
    workspaceUndo: undo,
  })

  try {
    const filePath = join(env.workspace, 'target.txt')
    // 模拟工具执行链：tools/execute 自动在写前拍快照，再落盘写入
    const execObj = {
      callId: 'c-write-1',
      name: 'write',
      arguments: { path: filePath, content: 'v1-via-tool\n' },
      agent: { session: { id: 'main-s' } },
    }
    await executeMw!(execObj, async () => {
      writeFileSync(filePath, 'v1-via-tool\n', 'utf8')
      return { isError: false, content: [{ type: 'text', text: 'ok' }] }
    })
    emitter.emit('tools/result', execObj, { isError: false })
    assert.equal(readFileSync(filePath, 'utf8'), 'v1-via-tool\n')

    // 1) Owner API 只读查询 what='snapshots'
    const handleQuery = createOwnerQuery({
      ledger: env.ledger,
      sessionsRoot: join(env.dataRoot, 'dsh-home', 'sessions'),
      currentSessionId: () => 'main-s',
      workspaceUndo: undo,
    })
    const qRes = await handleQuery({ type: 'query', id: 'q1', what: 'snapshots' })
    assert.equal(qRes.type, 'query.result')
    assert.equal(qRes.ok, true)
    const qData = qRes.data as { snapshots: Array<{ snapshotId: string; stepNo: number }>; irreversibleActions: unknown[] }
    assert.equal(qData.snapshots.length, 1)
    assert.equal(qData.snapshots[0]!.stepNo, 1)

    // 2) Owner API 确定性直操 op='workspace.undo'
    const patches: unknown[] = []
    const handleMutate = createOwnerMutate({
      ledger: env.ledger,
      authority: env.authority,
      auditLog: env.authority.auditLog,
      workspaceUndo: undo,
      workspace: env.workspace,
      dataRoot: env.dataRoot,
      currentSessionId: () => 'main-s',
      onPatch: (p) => patches.push(p),
    })
    const mRes = await handleMutate({
      type: 'owner/mutate',
      id: 'm1',
      op: 'workspace.undo',
      args: { stepNo: 1, reason: '桌面端一键撤销' },
    })
    assert.equal(mRes.type, 'owner/mutate.result')
    assert.equal(mRes.ok, true)
    assert.equal(readFileSync(filePath, 'utf8'), 'v0-original\n')
    assert.equal(patches.length, 1)

    // 3) 再次写入后走 CLI `/undo` 列表 + `/undo <stepNo>` 撤销
    const execObj2 = {
      callId: 'c-write-2',
      name: 'write',
      arguments: { path: filePath, content: 'v2-cli-test\n' },
      agent: { session: { id: 'main-s' } },
    }
    await executeMw!(execObj2, async () => {
      writeFileSync(filePath, 'v2-cli-test\n', 'utf8')
      return { isError: false, content: [{ type: 'text', text: 'ok' }] }
    })
    emitter.emit('tools/result', execObj2, { isError: false })
    assert.equal(readFileSync(filePath, 'utf8'), 'v2-cli-test\n')

    const outputs: string[] = []
    async function* cmdLines() {
      yield '/undo'
      yield '/undo 2'
      yield '/exit'
    }
    await runChat({
      ctx: {
        get: (n: string) => (n === 'agents' ? {
          create: async () => ({
            agent: { status: 'idle', followup: () => {}, cancel: () => {} },
            dispose: async () => {},
          }),
        } : undefined),
        on: () => () => {},
      },
      lines: cmdLines(),
      out: (s: string) => outputs.push(s),
      cwd: env.workspace,
      dataRoot: env.dataRoot,
      sessionId: 'main-s',
      ledger: env.ledger,
      authority: env.authority,
      workspaceUndo: undo,
    })
    const joined = outputs.join('')
    assert.match(joined, /快照|snapshot/i)
    assert.match(joined, /已回退|回滚完成|撤销完成/)
    assert.equal(readFileSync(filePath, 'utf8'), 'v0-original\n')
  } finally {
    hooks.dispose()
    t.cleanup(env.ledger, env.authority)
  }
})

test('WU8: 全量快照不再按 2000 文件截断，回退不会误删未入快照的旧文件（file-cas + shadow-git）', () => {
  for (const initGit of [false, true]) {
    const t = makeTmp(`voidia-wu8-${initGit ? 'git' : 'cas'}-`)
    const env = setupUndoEnv(t, { initGit })
    const undo = createWorkspaceUndoService({
      workspace: env.workspace,
      dataRoot: env.dataRoot,
      ledger: env.ledger,
      authority: env.authority,
    })
    try {
      const box = join(env.workspace, 'box')
      mkdirSync(box, { recursive: true })
      for (let d = 0; d < 21; d += 1) {
        const dir = join(box, `d${String(d).padStart(2, '0')}`)
        mkdirSync(dir, { recursive: true })
        for (let f = 0; f < 100; f += 1) {
          writeFileSync(join(dir, `f${String(f).padStart(3, '0')}.txt`), `d${d}-f${f}\n`, 'utf8')
        }
      }
      if (initGit) {
        execFileSync('git', ['add', '.'], { cwd: env.workspace, stdio: 'pipe' })
        execFileSync('git', ['commit', '-m', 'add box'], { cwd: env.workspace, stdio: 'pipe' })
      }
      const countBox = (): number => readdirSync(box, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile()).length
      const victim = join(box, 'd20', 'f000.txt')
      const snap = undo.captureManualSnapshot(env.task.id, 'before-box-edit')
      unlinkSync(victim)
      const res = undo.performUndo(OWNER, { taskId: env.task.id, snapshotId: snap.snapshotId })
      assert.equal(res.ok, true, res.message)
      assert.equal(countBox(), 2100, `${initGit ? 'shadow-git' : 'file-cas'} 回退后不得丢失任何旧文件`)
      assert.equal(existsSync(victim), true, '被删的已入快照文件必须恢复')
    } finally {
      t.cleanup(env.ledger, env.authority)
    }
  }
})

test('WU9: 快照时 >5 MiB、之后缩小到 ≤5 MiB 的文件不被回退误删，并如实报告 omitted', () => {
  const t = makeTmp('voidia-wu9-')
  const env = setupUndoEnv(t, { initGit: false })
  const undo = createWorkspaceUndoService({
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    ledger: env.ledger,
    authority: env.authority,
    forceBackend: 'file-cas',
  })
  try {
    const big = join(env.workspace, 'big.bin')
    writeFileSync(big, Buffer.alloc(6 * 1024 * 1024, 1))
    const snap = undo.captureManualSnapshot(env.task.id, 'before-big-shrink')
    writeFileSync(big, Buffer.alloc(1024 * 1024, 2))
    const res = undo.performUndo(OWNER, { taskId: env.task.id, snapshotId: snap.snapshotId })
    assert.equal(res.ok, true, res.message)
    assert.equal(existsSync(big), true, '>5 MiB 文件虽不还原内容，但绝不能被当作新增文件删除')
    assert.equal(res.omittedCount, 1)
    assert.match(res.message, /5 MiB/)
  } finally {
    t.cleanup(env.ledger, env.authority)
  }
})

test('WU10: 不可逆动作探测覆盖 shell 远程写入，并优先使用所有者 MCP 只读白名单', () => {
  assert.equal(detectIrreversibleToolCall('pwsh', { command: 'git push origin main' })?.irreversible, true)
  assert.equal(detectIrreversibleToolCall('pwsh', { command: 'curl -X POST https://example.test/hook' })?.irreversible, true)
  assert.equal(detectIrreversibleToolCall('pwsh', { command: 'Get-ChildItem .\\src' }), undefined)
  assert.equal(detectIrreversibleToolCall('mcp__filesystem__read_and_delete_file', {})?.irreversible, true)
  assert.equal(detectIrreversibleToolCall('mcp__db__query', {})?.irreversible, true)
  assert.equal(
    detectIrreversibleToolCall('mcp__db__query', {}, { isReadOnlyMcpTool: (n) => n === 'mcp__db__query' }),
    undefined,
  )
})

test('WU11: apply_patch 改/删/增前自动落写前快照并可回退', async () => {
  const t = makeTmp('voidia-wu11-')
  const env = setupUndoEnv(t, { initGit: false })
  const undo: WorkspaceUndoService = createWorkspaceUndoService({
    workspace: env.workspace,
    dataRoot: env.dataRoot,
    ledger: env.ledger,
    authority: env.authority,
  })
  const emitter = new EventEmitter()
  let executeMw: ((exec: unknown, next: () => unknown) => unknown) | undefined
  const fakeCtx = {
    on: (name: string, fn: (exec: unknown, next: () => unknown) => unknown) => {
      if (name === 'tools/execute') executeMw = fn
      return () => { if (name === 'tools/execute') executeMw = undefined }
    },
  }
  const hooks = attachLedgerHooks({
    ctx: fakeCtx,
    events: { on: (n, fn) => { emitter.on(n, fn); return () => emitter.off(n, fn) } },
    ledger: env.ledger,
    stepAllocator: createStepAllocator(env.ledger),
    authority: env.authority,
    costPrice: { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 },
    workspaceUndo: undo,
  })
  try {
    const modPath = join(env.workspace, 'mod.txt')
    const delPath = join(env.workspace, 'del.txt')
    const addPath = join(env.workspace, 'added.txt')
    writeFileSync(modPath, 'mod-original\n', 'utf8')
    writeFileSync(delPath, 'del-original\n', 'utf8')
    const patch = [
      '*** Begin Patch',
      '*** Update File: mod.txt',
      '@@',
      '-mod-original',
      '+mod-changed',
      '*** Delete File: del.txt',
      '*** Add File: added.txt',
      '+new file',
      '*** End Patch',
    ].join('\n')
    const execObj = {
      callId: 'c-patch-1',
      name: 'apply_patch',
      arguments: { input: patch },
      agent: { session: { id: 'main-s' } },
    }
    await executeMw!(execObj, async () => {
      writeFileSync(modPath, 'mod-changed\n', 'utf8')
      unlinkSync(delPath)
      writeFileSync(addPath, 'new file\n', 'utf8')
      return { isError: false, content: [{ type: 'text', text: 'ok' }] }
    })
    emitter.emit('tools/result', execObj, { isError: false })
    const snaps = env.ledger.listWorkspaceSnapshots(env.task.id)
    assert.equal(snaps.length, 1)
    assert.equal(snaps[0]!.toolName, 'apply_patch')
    assert.equal(snaps[0]!.kind, 'pre-write')
    for (const rel of ['mod.txt', 'del.txt', 'added.txt']) {
      assert.ok(snaps[0]!.affectedPaths.includes(rel), `快照应覆盖 ${rel}：${snaps[0]!.affectedPaths.join(',')}`)
    }
    const outputs: string[] = []
    async function* cmdLines() {
      yield '/undo 1'
      yield '/exit'
    }
    await runChat({
      ctx: {
        get: (n: string) => (n === 'agents' ? {
          create: async () => ({
            agent: { status: 'idle', followup: () => {}, cancel: () => {} },
            dispose: async () => {},
          }),
        } : undefined),
        on: () => () => {},
      },
      lines: cmdLines(),
      out: (s: string) => outputs.push(s),
      cwd: env.workspace,
      dataRoot: env.dataRoot,
      sessionId: 'main-s',
      ledger: env.ledger,
      authority: env.authority,
      workspaceUndo: undo,
    })
    assert.match(outputs.join(''), /已回退|回滚完成|撤销完成/)
    assert.equal(readFileSync(modPath, 'utf8'), 'mod-original\n')
    assert.equal(readFileSync(delPath, 'utf8'), 'del-original\n')
    assert.equal(existsSync(addPath), false)
  } finally {
    hooks.dispose()
    t.cleanup(env.ledger, env.authority)
  }
})
