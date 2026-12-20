/**
 * Stage 3 · Workspace fingerprint, readonly-think / worktree-isolation K2a guard,
 * Git worktree quota/cleanup, non-Git file-cas drift resolution, and M3-3 undo refusal.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Authority } from '../../src/authority/index.ts'
import { CANVAS_LAYOUT_DB_FILE, CanvasLayoutStore } from '../../src/canvas/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import {
  WORKSPACE_FINGERPRINT_EXCLUDED_DIRS,
  WORKSPACE_FINGERPRINT_MAX_HASH_BYTES,
  computePinnedArtifactDigest,
  computeWorkspaceFingerprint,
} from '../../src/runtime/execution/workspace-fingerprint.ts'
import { createWorkspaceUndoService } from '../../src/runtime/execution/workspace-undo.ts'
import { attachAuthorityGuard, type BranchRuntimePolicy } from '../../src/runtime/guards/authority-wiring.ts'
import {
  cleanupBranchWorktreeAction,
  createWorkspaceDriftStateTracker,
  evaluateSharedBranchDrift,
  resolveBranchDriftAction,
} from '../../src/runtime/native/owner-v2-stage3.ts'

const OWNER = { kind: 'owner' } as const

function makeTempDir(tag: string): string {
  return mkdtempSync(join(tmpdir(), `voidia-s3-${tag}-`))
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@voidia.local'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'VOIDIA Test'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' })
}

function makeFakeToolsAndCtx(sandboxMode = 'workspace-write') {
  let guardFn: ((exec: unknown) => string | undefined) | undefined
  let preExecFn: ((exec: unknown, next: () => unknown) => unknown) | undefined
  const ctx = {
    sandboxPolicy: {
      resolve: () => ({ mode: sandboxMode }),
    },
    on(name: string, fn: (exec: unknown, next: () => unknown) => unknown) {
      if (name === 'tools/pre-execute') preExecFn = fn
      return () => {}
    },
  }
  const tools = {
    guard(fn: (exec: unknown) => string | undefined) {
      guardFn = fn
      return () => {}
    },
  }
  return {
    ctx,
    tools,
    runGuard: (exec: unknown) => guardFn?.(exec),
    runPreExec: (exec: unknown) => preExecFn?.(exec, () => ({ kind: 'next' })),
  }
}

function setupEnv(opts: { initGit: boolean; bindTask: boolean; tag: string }) {
  const root = makeTempDir(opts.tag)
  const workspace = join(root, 'ws')
  const dataRoot = join(root, 'data')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(join(workspace, 'a.txt'), 'alpha-v0\n', 'utf8')
  writeFileSync(join(workspace, 'b.txt'), 'beta-v0\n', 'utf8')
  if (opts.initGit) initGitRepo(workspace)

  const ledger = Ledger.open(join(dataRoot, 'core.sqlite'))
  const authority = Authority.open(join(dataRoot, 'audit.sqlite'), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
  })
  const canvasStore = CanvasLayoutStore.open(join(dataRoot, CANVAS_LAYOUT_DB_FILE))
  const undo = createWorkspaceUndoService({ workspace, dataRoot, ledger, authority })
  let taskId: string | null = null
  if (opts.bindTask) {
    const draft = ledger.create(OWNER, {
      title: 'Stage 3 drift task',
      objective: 'Verify drift guard and undo',
      acceptance: { kind: 'owner-confirm' },
    })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'sid-1')
    taskId = task.id
  }
  return {
    root,
    workspace,
    dataRoot,
    ledger,
    authority,
    canvasStore,
    undo,
    taskId,
    close() {
      canvasStore.close()
      authority.close()
      ledger.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('S3-1 computeWorkspaceFingerprint is deterministic, excludes ignored dirs, and stat-only hashes >5 MiB', () => {
  const root = makeTempDir('fp')
  try {
    mkdirSync(join(root, '.git'), { recursive: true })
    mkdirSync(join(root, '.voidia-subtask'), { recursive: true })
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    mkdirSync(join(root, '.voidia-cache'), { recursive: true })
    mkdirSync(join(root, '.voidia-lineage'), { recursive: true })
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    writeFileSync(join(root, '.voidia-subtask', 'temp.txt'), 'ignored', 'utf8')
    writeFileSync(join(root, 'node_modules', 'pkg.js'), 'ignored', 'utf8')
    writeFileSync(join(root, '.voidia-cache', 'c.bin'), 'ignored', 'utf8')
    writeFileSync(join(root, '.voidia-lineage', 'l.json'), 'ignored', 'utf8')
    writeFileSync(join(root, 'data.txt'), 'hello', 'utf8')

    for (const d of ['.git', '.voidia-subtask', 'node_modules', '.voidia-cache', '.voidia-lineage']) {
      assert.ok(WORKSPACE_FINGERPRINT_EXCLUDED_DIRS.has(d))
    }
    const fp1 = computeWorkspaceFingerprint(root)
    const fp2 = computeWorkspaceFingerprint(root)
    assert.equal(fp1.hash, fp2.hash)
    assert.equal(fp1.fileCount, 1)
    assert.equal(fp1.hashedFiles, 1)
    assert.equal(fp1.statOnlyFiles, 0)

    // Ignored dir mutation does not change fingerprint.
    writeFileSync(join(root, '.voidia-lineage', 'extra.json'), 'still-ignored', 'utf8')
    assert.equal(computeWorkspaceFingerprint(root).hash, fp1.hash)

    // Large file >5 MiB switches to stat-only digest.
    const bigPath = join(root, 'big.bin')
    writeFileSync(bigPath, Buffer.alloc(WORKSPACE_FINGERPRINT_MAX_HASH_BYTES + 1024, 7))
    const fpBig = computeWorkspaceFingerprint(root)
    assert.equal(fpBig.fileCount, 2)
    assert.equal(fpBig.hashedFiles, 1)
    assert.equal(fpBig.statOnlyFiles, 1)
    assert.match(computePinnedArtifactDigest(bigPath), /^stat:\d+:\d+$/)

    // Small file mutation changes fingerprint.
    writeFileSync(join(root, 'data.txt'), 'hello-v2', 'utf8')
    assert.notEqual(computeWorkspaceFingerprint(root).hash, fpBig.hash)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('S3-2 K2a guard enforces readonly-think, allows reads, permits main workspace-write, and isolates worktree writes', async () => {
  const env = setupEnv({ initGit: false, bindTask: true, tag: 'k2a' })
  try {
    const wtDir = join(env.workspace, '.voidia-subtask', 'wt-demo')
    mkdirSync(join(wtDir, '.git'), { recursive: true })
    const policies = new Map<string, BranchRuntimePolicy>([
      ['main', { branchId: 'main', forkMode: 'workspace-write', worktreePath: null, baseWorkspaceFingerprint: null }],
      ['think-1', { branchId: 'think-1', forkMode: 'readonly-think', worktreePath: null, baseWorkspaceFingerprint: null }],
      ['wt-1', { branchId: 'wt-1', forkMode: 'workspace-write', worktreePath: wtDir, baseWorkspaceFingerprint: null }],
    ])
    const fake = makeFakeToolsAndCtx('workspace-write')
    const wiring = attachAuthorityGuard(fake.ctx, fake.tools, env.authority, {
      defaultCwd: env.workspace,
      resolveBranchPolicy: (_sid, b) => policies.get(b) ?? null,
    })

    const mkExec = (branch: string, name: string, args: unknown) => ({
      callId: `c-${branch}-${name}`,
      name,
      arguments: args,
      agent: { session: { id: 'sid-1', activeBranch: branch, cwd: branch === 'wt-1' ? wtDir : env.workspace } },
    })

    // readonly-think blocks write, pwsh, voidia_explore_promote; skips pre-execute approval.
    for (const [name, args] of [
      ['write', { file_path: join(env.workspace, 'a.txt'), content: 'x' }],
      ['pwsh', { command: 'echo hi' }],
      ['voidia_explore_promote', { runId: 'r1', branchId: 'b1', sourcePath: 'x' }],
    ] as const) {
      const denial = fake.runGuard(mkExec('think-1', name, args))
      assert.ok(denial && denial.startsWith('[readonly-think]'), `expected [readonly-think] for ${name}, got ${denial}`)
    }
    const preReadonly = await fake.runPreExec(mkExec('think-1', 'write', { file_path: join(env.workspace, 'a.txt'), content: 'x' }))
    assert.deepEqual(preReadonly, { kind: 'next' })

    // readonly-think allows read-only tools.
    assert.equal(fake.runGuard(mkExec('think-1', 'read', { file_path: join(env.workspace, 'a.txt') })), undefined)
    assert.equal(fake.runGuard(mkExec('think-1', 'glob', { pattern: '*.txt' })), undefined)

    // main defaults to workspace-write and allows in-workspace write (unless authority denies).
    const mainWrite = fake.runGuard(mkExec('main', 'write', { file_path: join(env.workspace, 'a.txt'), content: 'x' }))
    assert.ok(!mainWrite?.startsWith('[readonly-think]'))

    // worktree branch blocks writes outside worktree and into worktree/.git.
    const escDenial = fake.runGuard(mkExec('wt-1', 'write', { file_path: join(env.workspace, 'a.txt'), content: 'escape' }))
    assert.ok(escDenial?.startsWith('[worktree-isolation]'), `expected [worktree-isolation], got ${escDenial}`)
    const gitDenial = fake.runGuard(mkExec('wt-1', 'write', { file_path: join(wtDir, '.git', 'config'), content: 'bad' }))
    assert.ok(gitDenial?.startsWith('[worktree-isolation]'), `expected [worktree-isolation] for .git, got ${gitDenial}`)

    wiring.dispose()
  } finally {
    env.close()
  }
})

test('S3-3 Git workspace drift -> spawn-worktree with snapshot materialization, quota 4, and diff-preserving cleanup', async () => {
  const env = setupEnv({ initGit: true, bindTask: true, tag: 'git-drift' })
  try {
    const tracker = createWorkspaceDriftStateTracker()
    const baseSnap = env.undo.captureManualSnapshot(env.taskId as never, 'fork:wf-a')
    // Make an uncommitted change AFTER base snapshot so we prove worktree materializes baseSnap, not drifted main!
    const baseFp = computeWorkspaceFingerprint(env.workspace).hash
    env.canvasStore.upsertBranchMeta({
      sessionId: 'sid-1',
      branchId: 'wf-a',
      anchorNodeId: null,
      forkMode: 'workspace-write',
      baseSnapshotId: baseSnap.snapshotId,
      baseWorkspaceFingerprint: baseFp,
      worktreePath: null,
    })

    // Main drifts disk.
    writeFileSync(join(env.workspace, 'a.txt'), 'alpha-drifted-on-main\n', 'utf8')
    tracker.setLastSharedWriter(env.workspace, 'main')

    const drift = evaluateSharedBranchDrift({
      sessionId: 'sid-1',
      branchId: 'wf-a',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
      taskId: env.taskId as never,
      lastSharedWriterBranch: tracker.getLastSharedWriter(env.workspace),
    })
    assert.equal(drift.drifted, true)
    assert.equal(drift.details?.isGitRepo, true)
    assert.equal(drift.details?.availableActions.spawnWorktree.available, true)
    assert.equal(drift.details?.availableActions.undoToBase.available, true)

    // Spawn isolated worktree; main must stay drifted while worktree has baseSnap content.
    const spawnRes = await resolveBranchDriftAction({
      req: { type: 'branch.drift.resolve', rpcId: 'r1', sessionId: 'sid-1', branchId: 'wf-a', action: 'spawn-worktree' },
      sessionId: 'sid-1',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
      workspaceUndo: env.undo,
      ledger: env.ledger,
      tracker,
    })
    assert.equal(spawnRes.ok, true)
    assert.ok(spawnRes.worktreePath && existsSync(spawnRes.worktreePath))
    assert.equal(readFileSync(join(spawnRes.worktreePath, 'a.txt'), 'utf8'), 'alpha-v0\n')
    assert.equal(readFileSync(join(env.workspace, 'a.txt'), 'utf8'), 'alpha-drifted-on-main\n')

    // Modify inside worktree so cleanup captures diff.
    writeFileSync(join(spawnRes.worktreePath, 'b.txt'), 'beta-in-worktree\n', 'utf8')

    // Enforce quota cap of 4 active write worktrees.
    for (const extra of ['wf-b', 'wf-c', 'wf-d']) {
      const r = await resolveBranchDriftAction({
        req: { type: 'branch.drift.resolve', rpcId: extra, sessionId: 'sid-1', branchId: extra, action: 'spawn-worktree' },
        sessionId: 'sid-1',
        workspace: env.workspace,
        canvasStore: env.canvasStore,
        workspaceUndo: env.undo,
        ledger: env.ledger,
        tracker,
      })
      assert.equal(r.ok, true, `${extra} should succeed under quota 4: ${r.message}`)
    }
    const fifth = await resolveBranchDriftAction({
      req: { type: 'branch.drift.resolve', rpcId: 'wf-e', sessionId: 'sid-1', branchId: 'wf-e', action: 'spawn-worktree' },
      sessionId: 'sid-1',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
      workspaceUndo: env.undo,
      ledger: env.ledger,
      tracker,
    })
    assert.equal(fifth.ok, false)
    assert.equal(fifth.code, 'conflict')

    // Cleanup wf-a preserves diff summary and removes worktree directory.
    const clean = cleanupBranchWorktreeAction({
      sessionId: 'sid-1',
      branchId: 'wf-a',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
    })
    assert.equal(clean.removed, true)
    assert.ok(clean.diff?.changedFiles.includes('b.txt'))
    assert.ok(clean.diff?.diffSummary.includes('beta-in-worktree'))
    assert.equal(existsSync(spawnRes.worktreePath), false)
    assert.equal(env.canvasStore.getBranchMeta('sid-1', 'wf-a')?.worktreePath, null)

    // Clean remaining test worktrees so temp dir removes cleanly.
    for (const extra of ['wf-b', 'wf-c', 'wf-d']) {
      cleanupBranchWorktreeAction({ sessionId: 'sid-1', branchId: extra, workspace: env.workspace, canvasStore: env.canvasStore })
    }
  } finally {
    env.close()
  }
})

test('S3-4 Non-Git drift disables spawn-worktree, supports adopt-current & undo-to-base, and keeps IRREVERSIBLE_BLOCKED', async () => {
  const env = setupEnv({ initGit: false, bindTask: true, tag: 'nongit' })
  try {
    const tracker = createWorkspaceDriftStateTracker()
    const baseSnap = env.undo.captureManualSnapshot(env.taskId as never, 'fork:ng-1')
    const baseFp = computeWorkspaceFingerprint(env.workspace).hash
    env.canvasStore.upsertBranchMeta({
      sessionId: 'sid-1',
      branchId: 'ng-1',
      anchorNodeId: null,
      forkMode: 'workspace-write',
      baseSnapshotId: baseSnap.snapshotId,
      baseWorkspaceFingerprint: baseFp,
      worktreePath: null,
    })

    // Drift disk on main.
    writeFileSync(join(env.workspace, 'a.txt'), 'alpha-nongit-drifted\n', 'utf8')
    tracker.setLastSharedWriter(env.workspace, 'main')

    const drift = evaluateSharedBranchDrift({
      sessionId: 'sid-1',
      branchId: 'ng-1',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
      taskId: env.taskId as never,
      lastSharedWriterBranch: 'main',
    })
    assert.equal(drift.drifted, true)
    assert.equal(drift.details?.isGitRepo, false)
    assert.equal(drift.details?.availableActions.spawnWorktree.available, false)
    assert.equal(drift.details?.availableActions.undoToBase.available, true)

    // undo-to-base restores a.txt via file-cas.
    const undoRes = await resolveBranchDriftAction({
      req: { type: 'branch.drift.resolve', rpcId: 'u1', sessionId: 'sid-1', branchId: 'ng-1', action: 'undo-to-base' },
      sessionId: 'sid-1',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
      workspaceUndo: env.undo,
      ledger: env.ledger,
      tracker,
    })
    assert.equal(undoRes.ok, true)
    assert.equal(readFileSync(join(env.workspace, 'a.txt'), 'utf8'), 'alpha-v0\n')

    // Record irreversible action AFTER base snapshot and verify hard refusal.
    const snap2 = env.undo.captureManualSnapshot(env.taskId as never, 'fork:ng-2')
    const fp2 = computeWorkspaceFingerprint(env.workspace).hash
    env.canvasStore.upsertBranchMeta({
      sessionId: 'sid-1',
      branchId: 'ng-2',
      anchorNodeId: null,
      forkMode: 'workspace-write',
      baseSnapshotId: snap2.snapshotId,
      baseWorkspaceFingerprint: fp2,
      worktreePath: null,
    })
    env.ledger.markStepIrreversible(env.taskId as never, {
      stepNo: 1,
      toolName: 'web_fetch',
      actionSummary: 'POST https://example.com/hook',
      capabilities: ['net:https://example.com/hook'],
    })
    writeFileSync(join(env.workspace, 'a.txt'), 'alpha-after-irrev\n', 'utf8')
    const blocked = await resolveBranchDriftAction({
      req: { type: 'branch.drift.resolve', rpcId: 'u2', sessionId: 'sid-1', branchId: 'ng-2', action: 'undo-to-base' },
      sessionId: 'sid-1',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
      workspaceUndo: env.undo,
      ledger: env.ledger,
      tracker,
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'IRREVERSIBLE_BLOCKED')
    assert.equal(blocked.blockedByIrreversible, true)
    assert.equal(readFileSync(join(env.workspace, 'a.txt'), 'utf8'), 'alpha-after-irrev\n')

    // adopt-current refreshes baseline and unblocks drift.
    const adopt = await resolveBranchDriftAction({
      req: { type: 'branch.drift.resolve', rpcId: 'a1', sessionId: 'sid-1', branchId: 'ng-2', action: 'adopt-current' },
      sessionId: 'sid-1',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
      workspaceUndo: env.undo,
      ledger: env.ledger,
      tracker,
    })
    assert.equal(adopt.ok, true)
    const afterAdopt = evaluateSharedBranchDrift({
      sessionId: 'sid-1',
      branchId: 'ng-2',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
      taskId: env.taskId as never,
      lastSharedWriterBranch: 'main',
    })
    assert.equal(afterAdopt.drifted, false)
  } finally {
    env.close()
  }
})

test('S3-5 Unbound session still detects drift and marks undoToBase unavailable', () => {
  const env = setupEnv({ initGit: false, bindTask: false, tag: 'unbound' })
  try {
    const baseFp = computeWorkspaceFingerprint(env.workspace).hash
    env.canvasStore.upsertBranchMeta({
      sessionId: 'sid-1',
      branchId: 'ub-1',
      anchorNodeId: null,
      forkMode: 'workspace-write',
      baseSnapshotId: null,
      baseWorkspaceFingerprint: baseFp,
      worktreePath: null,
    })
    writeFileSync(join(env.workspace, 'a.txt'), 'drifted-unbound\n', 'utf8')
    const drift = evaluateSharedBranchDrift({
      sessionId: 'sid-1',
      branchId: 'ub-1',
      workspace: env.workspace,
      canvasStore: env.canvasStore,
      taskId: null,
      lastSharedWriterBranch: 'main',
    })
    assert.equal(drift.drifted, true)
    assert.equal(drift.details?.availableActions.undoToBase.available, false)
    assert.equal(drift.details?.availableActions.adoptCurrent.available, true)
  } finally {
    env.close()
  }
})
