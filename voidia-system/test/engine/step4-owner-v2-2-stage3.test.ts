/**
 * Owner Protocol v2.2 Stage 3 end-to-end tests:
 * - capabilities (`workspace-drift`, `lineage-canvas`), frozen `OWNER_V2_MINOR = 2` & 12 event kinds
 * - `session.fork` write-fork fingerprint capture & `turn.submit` `workspace-drift` gate
 * - `branch.drift.resolve` (`upgrade-to-write`, `adopt-current`, `spawn-worktree`, `undo-to-base`) & `branch.worktree.cleanup`
 * - `canvas.layout.patch` server-side `pinnedSha256` auto-hashing & path bounds rejection
 * - `lineage.impact` stale ripple across `canvas_wires` & `lineage.recompute` isolated diff (owner command only)
 * - `owner-query` `runs` includes `tombstones` (<=5 lines)
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CANVAS_LAYOUT_DB_FILE, CanvasLayoutStore } from '../../src/canvas/index.ts'
import type { Driver, Frame } from '../../src/engine/contracts.ts'
import { ExplorationStore } from '../../src/exploration/index.ts'
import { createWorkspaceUndoService } from '../../src/runtime/execution/workspace-undo.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { connectOwnerV2, OwnerV2RpcError } from '../../src/runtime/native/owner-v2-client.ts'
import {
  OWNER_V2_CAPABILITIES,
  OWNER_V2_EVENT_KINDS,
  OWNER_V2_MAJOR,
  OWNER_V2_MINOR,
  decodeOwnerV2Request,
  ownerV2PipeName,
} from '../../src/runtime/native/owner-v2-protocol.ts'
import { createOwnerV2Server } from '../../src/runtime/native/owner-v2-server.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { installTrial, openTrial } from './host.ts'
import { bindHost, waitUntil } from '../support/owner-v2-fixture.ts'

function tempRoot(tag: string): string {
  return mkdtempSync(join(tmpdir(), `voidia-native-s3-${tag}-`))
}

function scriptedDriver(scripts: Array<() => AsyncIterable<Frame>>): Driver {
  let idx = 0
  return {
    stream() {
      const fn = scripts[idx++]
      if (!fn) throw Error('unexpected extra model call')
      return fn()
    },
  }
}

test('V22-S3-1 capabilities, frozen minor/12-event invariant, and strict decoders', () => {
  assert.equal(OWNER_V2_MINOR, 2)
  assert.equal(OWNER_V2_EVENT_KINDS.length, 12)
  assert.ok((OWNER_V2_CAPABILITIES as readonly string[]).includes('workspace-drift'))
  assert.ok((OWNER_V2_CAPABILITIES as readonly string[]).includes('lineage-canvas'))

  const emptyCmd = decodeOwnerV2Request({
    type: 'lineage.recompute',
    rpcId: 'lr-1',
    target: 'metrics.json',
    command: '   ',
  })
  assert.equal(emptyCmd.ok, false)
  if (!emptyCmd.ok) assert.equal(emptyCmd.code, 'bad-request')

  const badActor = decodeOwnerV2Request({
    type: 'branch.drift.resolve',
    rpcId: 'dr-1',
    branchId: 'wf-1',
    action: 'adopt-current',
    actor: { kind: 'model' },
  })
  assert.equal(badActor.ok, false)
  if (!badActor.ok) assert.equal(badActor.code, 'forbidden-field')
})

test('V22-S3-2 artifact pin auto-hash, stale ripple over canvas_wires, and isolated lineage.recompute', async () => {
  const root = tempRoot('lineage')
  installTrial(root)
  const dataRoot = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const inputFile = join(workspace, 'metrics.json')
  writeFileSync(inputFile, JSON.stringify({ loss: 1.5, acc: 0.72 }), 'utf8')
  const initialSha = createHash('sha256').update(readFileSync(inputFile)).digest('hex')

  const host = openTrial(root, { engine: 'native', driver: scriptedDriver([]) })
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const store = CanvasLayoutStore.open(join(dataRoot, CANVAS_LAYOUT_DB_FILE))
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, bindHost(host)]]),
    canvas: {
      store,
      workspace,
      protectedRoots: [dataRoot],
    },
    stage3: { defaultWorkspaceKey: workspace },
  })
  const client = await connectOwnerV2(pipeName)
  try {
    const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
    assert.ok(hello.capabilities.includes('workspace-drift'))
    assert.ok(hello.capabilities.includes('lineage-canvas'))

    // Attempt to forge pinnedSha256; server must overwrite with real digest.
    await client.canvasLayoutPatch({
      workspaceKey: workspace,
      ops: [
        {
          op: 'node.upsert',
          node: {
            nodeId: 'art:metrics',
            nodeKind: 'artifact',
            title: 'metrics.json',
            bodyJson: JSON.stringify({ artifactPath: 'metrics.json', pinnedSha256: 'deadbeef' }),
          },
        },
        {
          op: 'node.upsert',
          node: {
            nodeId: 'note:conclusion',
            nodeKind: 'note',
            title: 'Conclusion',
            bodyJson: JSON.stringify({ text: 'Depends on metrics' }),
          },
        },
        {
          op: 'wire.upsert',
          wire: {
            wireId: 'w:metrics-to-note',
            fromNodeId: 'art:metrics',
            toNodeId: 'note:conclusion',
            wireKind: 'context-ref',
            enabled: true,
          },
        },
      ],
    })
    const layout = await client.canvasLayoutGet({ workspaceKey: workspace })
    const artNode = layout.nodes.find((n) => n.nodeId === 'art:metrics')
    assert.ok(artNode?.bodyJson)
    assert.equal(JSON.parse(artNode.bodyJson).pinnedSha256, initialSha)

    // Path traversal pin is rejected.
    await assert.rejects(
      () => client.canvasLayoutPatch({
        workspaceKey: workspace,
        ops: [{
          op: 'node.upsert',
          node: {
            nodeId: 'art:escape',
            nodeKind: 'artifact',
            bodyJson: JSON.stringify({ artifactPath: '../outside.txt' }),
          },
        }],
      }),
      (err: unknown) => err instanceof OwnerV2RpcError && err.code === 'bad-request',
    )

    // Initially fresh.
    const freshImpact = await client.lineageImpact({ workspaceKey: workspace })
    assert.equal(freshImpact.summary.stale, 0)
    assert.equal(freshImpact.nodes.find((n) => n.nodeId === 'art:metrics')?.freshness, 'fresh')

    // Modify file -> artifact and wired downstream note become stale.
    writeFileSync(inputFile, JSON.stringify({ loss: 0.9, acc: 0.85 }), 'utf8')
    const staleImpact = await client.lineageImpact({ workspaceKey: workspace })
    assert.equal(staleImpact.nodes.find((n) => n.nodeId === 'art:metrics')?.stale, true)
    assert.equal(staleImpact.nodes.find((n) => n.nodeId === 'art:metrics')?.direct, true)
    const downstream = staleImpact.nodes.find((n) => n.nodeId === 'note:conclusion')
    assert.equal(downstream?.stale, true)
    assert.equal(downstream?.direct, false)
    assert.ok((downstream?.rootCauses.length ?? 0) > 0)

    // Isolated recompute via explicit owner command leaves main workspace unchanged.
    const beforeMain = readFileSync(inputFile, 'utf8')
    const recompute = await client.lineageRecompute({
      target: 'metrics.json',
      command: `node -e "require('fs').writeFileSync('metrics.json', JSON.stringify({ loss: 0.4, acc: 0.93 }))"`,
      keepIsolated: false,
    })
    assert.equal(recompute.ok, true)
    assert.equal(recompute.mainWorkspaceUnchanged, true)
    assert.equal(recompute.changed, true)
    assert.equal(readFileSync(inputFile, 'utf8'), beforeMain)
    assert.ok(recompute.numericDiffs.some((d) => d.path === '$.loss' && d.oldValue === 0.9 && d.newValue === 0.4))
    assert.ok(recompute.numericDiffs.some((d) => d.path === '$.acc' && d.oldValue === 0.85 && d.newValue === 0.93))
    assert.equal(recompute.exitCode, 0)
    assert.equal(recompute.timedOut, false)
    assert.ok((recompute.durationMs ?? -1) >= 0)

    // P0-1: 每次 owner 下发的重算必须进 K4 审计链（不落命令原文，只存 sha256）。
    const auditHits = host.authority.auditLog.query({ kinds: ['lineage.recomputed'] })
    assert.equal(auditHits.length, 1)
    const auditEvent = auditHits[0]!.event
    assert.equal(auditEvent.kind, 'lineage.recomputed')
    if (auditEvent.kind === 'lineage.recomputed') {
      assert.equal(auditEvent.sessionId, host.sessionId)
      assert.equal(auditEvent.target, 'metrics.json')
      assert.equal(auditEvent.ok, true)
      assert.equal(auditEvent.exitCode, 0)
      assert.equal(auditEvent.timedOut, false)
      assert.equal(auditEvent.commandSha256.length, 64)
      assert.ok(!auditEvent.commandSha256.includes('writeFileSync'))
    }
  } finally {
    client.close()
    server.close()
    store.close()
    bus.close()
    host.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('V22-S3-3 Git full lifecycle: historical write-fork drift block, initialPrompt block, worktree isolation, synthesize back to main, cleanup', async () => {
  const root = tempRoot('drift')
  installTrial(root)
  const dataRoot = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'code.txt'), 'v1\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: workspace, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@voidia.local'], { cwd: workspace, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'VOIDIA Test'], { cwd: workspace, stdio: 'pipe' })
  execFileSync('git', ['add', '.'], { cwd: workspace, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, stdio: 'pipe' })

  const host = openTrial(root, {
    engine: 'native',
    driver: scriptedDriver([
      async function* () {
        yield { kind: 'usage', input: 5, output: 5 }
        yield { kind: 'text', text: 'Main turn 1 done (v1)' }
        yield { kind: 'finish', reason: 'stop' }
      },
      async function* () {
        writeFileSync(join(workspace, 'code.txt'), 'v2\n', 'utf8')
        yield { kind: 'usage', input: 5, output: 5 }
        yield { kind: 'text', text: 'Main turn 2 done (v2)' }
        yield { kind: 'finish', reason: 'stop' }
      },
      async function* () {
        yield { kind: 'usage', input: 5, output: 5 }
        yield { kind: 'text', text: 'Worktree branch turn done' }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
  })
  const undo = createWorkspaceUndoService({
    workspace,
    dataRoot,
    ledger: host.ledger,
    authority: host.authority,
  })
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const store = CanvasLayoutStore.open(join(dataRoot, CANVAS_LAYOUT_DB_FILE))
  const pipeName = ownerV2PipeName()
  const baseBinding = bindHost(host)
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, {
      ...baseBinding,
      workspace,
      protectedRoots: [dataRoot],
      captureForkSnapshot: (branchId) => {
        const task = host.ledger.taskForSession(host.sessionId)
        return task ? undo.captureManualSnapshot(task.id, `fork:${branchId}`).snapshotId : undefined
      },
    }]]),
    canvas: { store, workspace, protectedRoots: [dataRoot] },
    stage3: { workspaceUndo: undo, sandboxBackend: 'local', defaultWorkspaceKey: workspace },
  })
  const client = await connectOwnerV2(pipeName)
  try {
    const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
    const epoch = hello.epoch

    // Main branch defaults to workspace-write (critical fix).
    const initialGraph = await client.sessionGraph({ sessionId: host.sessionId })
    assert.equal(initialGraph.branches.find((b) => b.branchId === 'main')?.forkMode, 'workspace-write')

    // Bind a task to host.sessionId so M3-3 snapshots & undo-to-base work against the real ledger.
    const draft = host.ledger.create({ kind: 'owner' }, {
      title: 'V22 Git drift task',
      objective: 'Verify Git historical fork & worktree lifecycle',
      acceptance: { kind: 'owner-confirm' },
    })
    let task = host.ledger.activate({ kind: 'owner' }, { id: draft.id, revision: draft.revision })
    task = host.ledger.bindSession({ kind: 'owner' }, { id: task.id, revision: task.revision }, host.sessionId)
    const snap1 = undo.captureManualSnapshot(task.id, 'at-v1')
    assert.ok(undo.getSnapshotFingerprint(snap1.snapshotId))
    await client.submit({ sessionId: host.sessionId, requestId: 't1', expectedEpoch: epoch, text: 'hello main v1' })
    await waitUntil(() => host.journal.events().filter((e) => e.kind === 'completed').length === 1, 5000, 'turn 1 completed')
    const turn1Seq = host.journal.events().find((e) => e.kind === 'completed')!.seq

    // Turn 2 mutates workspace to v2.
    await client.submit({ sessionId: host.sessionId, requestId: 't2', expectedEpoch: epoch, text: 'mutate to v2' })
    await waitUntil(() => host.journal.events().filter((e) => e.kind === 'completed').length === 2, 5000, 'turn 2 completed')
    assert.equal(readFileSync(join(workspace, 'code.txt'), 'utf8'), 'v2\n')

    // Historical fork WITH initialPrompt must reject with workspace-drift and NOT enqueue a turn.
    let initForkErr: OwnerV2RpcError | undefined
    try {
      await client.forkSession({
        sessionId: host.sessionId,
        requestId: 'f-hist-init',
        expectedEpoch: epoch,
        sourceBranch: 'main',
        atSeq: turn1Seq,
        newBranchId: 'hist-init',
        mode: 'workspace-write',
        initialPrompt: 'should not run before drift choice',
      })
    } catch (e) {
      if (e instanceof OwnerV2RpcError) initForkErr = e
      else throw e
    }
    assert.ok(initForkErr, 'historical write-fork with initialPrompt must fail with workspace-drift')
    assert.equal(initForkErr.code, 'workspace-drift')
    assert.equal(initForkErr.details?.forkedBranchId, 'hist-init')
    assert.equal(host.journal.events().some((e) => e.kind === 'accepted' && e.branch === 'hist-init'), false)

    // Historical fork without initialPrompt -> submit blocked with workspace-drift -> spawn worktree -> run turn -> synthesize -> cleanup.
    await client.forkSession({
      sessionId: host.sessionId,
      requestId: 'f-hist',
      expectedEpoch: epoch,
      sourceBranch: 'main',
      atSeq: turn1Seq,
      newBranchId: 'hist-wt',
      mode: 'workspace-write',
    })
    let caught: OwnerV2RpcError | undefined
    try {
      await client.submit({
        sessionId: host.sessionId,
        requestId: 't3-blocked',
        expectedEpoch: epoch,
        text: 'try write on drifted historical fork',
        branch: 'hist-wt',
      })
    } catch (e) {
      if (e instanceof OwnerV2RpcError) caught = e
      else throw e
    }
    assert.ok(caught, 'expected workspace-drift error')
    assert.equal(caught.code, 'workspace-drift')
    assert.equal(caught.details?.branchId, 'hist-wt')
    assert.equal(caught.details?.isGitRepo, true)
    assert.notEqual(caught.details?.baseFingerprint, caught.details?.currentFingerprint)

    const wtRes = await client.resolveBranchDrift({
      sessionId: host.sessionId,
      branchId: 'hist-wt',
      action: 'spawn-worktree',
    })
    assert.equal(wtRes.ok, true)
    assert.ok(wtRes.worktreePath && existsSync(wtRes.worktreePath))
    assert.equal(readFileSync(join(wtRes.worktreePath, 'code.txt'), 'utf8'), 'v1\n')
    assert.equal(readFileSync(join(workspace, 'code.txt'), 'utf8'), 'v2\n')

    await client.submit({
      sessionId: host.sessionId,
      requestId: 't3-wt',
      expectedEpoch: epoch,
      text: 'work inside isolated worktree',
      branch: 'hist-wt',
    })
    await waitUntil(() => host.journal.events().filter((e) => e.kind === 'completed').length === 3, 5000, 'wt turn completed')
    const wtDoneSeq = host.journal.events().findLast((e) => e.kind === 'completed')!.seq

    const synth = await client.synthesizeBranch({
      sessionId: host.sessionId,
      requestId: 'syn-git-1',
      expectedEpoch: epoch,
      sourceBranch: 'hist-wt',
      sourceSeqs: [wtDoneSeq],
      targetBranch: 'main',
      summary: 'Isolated Git worktree verified v1 hypothesis safely.',
    })
    assert.equal(synth.targetBranch, 'main')
    const finalGraph = await client.sessionGraph({ sessionId: host.sessionId })
    assert.ok(finalGraph.nodes.some((n) => n.kind === 'synthesis' && n.branchId === 'main'))
    assert.ok(finalGraph.edges.some((e) => e.kind === 'synthesis'))

    // Cleanup removes worktree and leaves main untouched at v2.
    writeFileSync(join(wtRes.worktreePath, 'code.txt'), 'v1-wt-mod\n', 'utf8')
    const cleaned = await client.cleanupBranchWorktree({ sessionId: host.sessionId, branchId: 'hist-wt' })
    assert.equal(cleaned.removed, true)
    assert.equal(existsSync(wtRes.worktreePath), false)
    assert.equal(readFileSync(join(workspace, 'code.txt'), 'utf8'), 'v2\n')
  } finally {
    client.close()
    server.close()
    store.close()
    bus.close()
    host.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('V22-S3-4 owner-query runs includes real ExplorationStore tombstones (summary <=5 lines)', async () => {
  const root = tempRoot('real-tomb')
  const expStore = ExplorationStore.open(join(root, 'exploration.sqlite'))
  try {
    expStore.upsertRun({
      runId: 'run-1',
      taskId: 'task-1' as never,
      parentSessionId: 'sid-1',
      goal: 'test real tombstone',
      phase: 'done',
      budget: { maxBranches: 2, maxConcurrent: 1, maxRoundsPerBranch: 4, maxTotalCostUsd: 0.5, maxWallMs: 60_000 },
      spentUsd: 0,
      createdAtMs: 1,
      updatedAtMs: 2,
    })
    expStore.appendTombstone({
      tombstoneId: 'tb-real-1',
      runId: 'run-1',
      branchId: 'b-fail',
      angle: 'ZnS layer',
      falsificationCriterion: 'RMSE > 0.5',
      outcome: 'dead_end',
      summary: 'Attempted ZnS\nMeasured R=2.3%\nFalsified',
      diffSummary: '0 files',
      sourceTrust: 'local',
      createdAtMs: Date.now(),
    })
    const query = createOwnerQuery({
      ledger: undefined,
      explorationRunner: {
        listRuns: () => [{ runId: 'run-1', taskId: 'task-1' as never, goal: 'test', phase: 'done', createdAtMs: 1, updatedAtMs: 2 }],
        getRunStatus: () => ({
          run: { runId: 'run-1', taskId: 'task-1' as never, goal: 'test', phase: 'done', createdAtMs: 1, updatedAtMs: 2 },
          branches: [],
          boardCount: 0,
          boardEntries: [],
        } as never),
        hasActiveRun: () => false,
      },
      explorationStore: expStore,
    } as never)
    const res = await query({ type: 'query', id: 'q1', what: 'runs' })
    assert.equal(res.ok, true)
    const payload = res.data as { runs: Array<{ tombstones: Array<{ tombstoneId: string; summary: string }> }> }
    assert.equal(payload.runs[0]?.tombstones.length, 1)
    assert.equal(payload.runs[0]?.tombstones[0]?.tombstoneId, 'tb-real-1')
    assert.equal(payload.runs[0]?.tombstones[0]?.summary, 'Attempted ZnS\nMeasured R=2.3%\nFalsified')
    assert.ok(payload.runs[0]!.tombstones[0]!.summary.split(/\r?\n/).length <= 5)
  } finally {
    expStore.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('V22-S3-5 Non-Git full lifecycle: historical write-fork drift block, undo-to-base, IRREVERSIBLE_BLOCKED fallback, synthesize back to main', async () => {
  const root = tempRoot('nongit-e2e')
  installTrial(root)
  const dataRoot = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'data.txt'), 'v1\n', 'utf8')

  const host = openTrial(root, {
    engine: 'native',
    driver: scriptedDriver([
      async function* () {
        yield { kind: 'usage', input: 5, output: 5 }
        yield { kind: 'text', text: 'Non-Git turn 1 (v1)' }
        yield { kind: 'finish', reason: 'stop' }
      },
      async function* () {
        writeFileSync(join(workspace, 'data.txt'), 'v2\n', 'utf8')
        yield { kind: 'usage', input: 5, output: 5 }
        yield { kind: 'text', text: 'Non-Git turn 2 (v2)' }
        yield { kind: 'finish', reason: 'stop' }
      },
      async function* () {
        yield { kind: 'usage', input: 5, output: 5 }
        yield { kind: 'text', text: 'Non-Git branch resumed' }
        yield { kind: 'finish', reason: 'stop' }
      },
    ]),
  })
  const undo = createWorkspaceUndoService({
    workspace,
    dataRoot,
    ledger: host.ledger,
    authority: host.authority,
    forceBackend: 'file-cas',
  })
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const store = CanvasLayoutStore.open(join(dataRoot, CANVAS_LAYOUT_DB_FILE))
  const pipeName = ownerV2PipeName()
  const baseBinding = bindHost(host)
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, {
      ...baseBinding,
      workspace,
      protectedRoots: [dataRoot],
      captureForkSnapshot: (branchId) => {
        const task = host.ledger.taskForSession(host.sessionId)
        return task ? undo.captureManualSnapshot(task.id, `fork:${branchId}`).snapshotId : undefined
      },
    }]]),
    canvas: { store, workspace, protectedRoots: [dataRoot] },
    stage3: { workspaceUndo: undo, sandboxBackend: 'local', defaultWorkspaceKey: workspace },
  })
  const client = await connectOwnerV2(pipeName)
  try {
    const hello = await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })
    const epoch = hello.epoch
    const draft = host.ledger.create({ kind: 'owner' }, {
      title: 'V22 Non-Git drift task',
      objective: 'Verify Non-Git file-cas rollback & synthesize lifecycle',
      acceptance: { kind: 'owner-confirm' },
    })
    let task = host.ledger.activate({ kind: 'owner' }, { id: draft.id, revision: draft.revision })
    task = host.ledger.bindSession({ kind: 'owner' }, { id: task.id, revision: task.revision }, host.sessionId)
    const snapV1 = undo.captureManualSnapshot(task.id, 'at-v1')

    await client.submit({ sessionId: host.sessionId, requestId: 'ng-t1', expectedEpoch: epoch, text: 'turn 1' })
    await waitUntil(() => host.journal.events().filter((e) => e.kind === 'completed').length === 1, 5000, 'ng turn 1')
    const turn1Seq = host.journal.events().find((e) => e.kind === 'completed')!.seq

    await client.submit({ sessionId: host.sessionId, requestId: 'ng-t2', expectedEpoch: epoch, text: 'turn 2 mutate' })
    await waitUntil(() => host.journal.events().filter((e) => e.kind === 'completed').length === 2, 5000, 'ng turn 2')
    assert.equal(readFileSync(join(workspace, 'data.txt'), 'utf8'), 'v2\n')

    await client.forkSession({
      sessionId: host.sessionId,
      requestId: 'ng-fork',
      expectedEpoch: epoch,
      sourceBranch: 'main',
      atSeq: turn1Seq,
      newBranchId: 'ng-hist',
      mode: 'workspace-write',
    })
    // Ensure baseSnapshotId is anchored to snapV1 so undo-to-base restores v1.
    const curMeta = store.getBranchMeta(host.sessionId, 'ng-hist')!
    store.upsertBranchMeta({ ...curMeta, baseSnapshotId: snapV1.snapshotId })

    let driftErr: OwnerV2RpcError | undefined
    try {
      await client.submit({
        sessionId: host.sessionId,
        requestId: 'ng-blocked',
        expectedEpoch: epoch,
        text: 'try write on non-git historical fork',
        branch: 'ng-hist',
      })
    } catch (e) {
      if (e instanceof OwnerV2RpcError) driftErr = e
      else throw e
    }
    assert.ok(driftErr)
    assert.equal(driftErr.code, 'workspace-drift')
    assert.equal(driftErr.details?.isGitRepo, false)
    assert.equal((driftErr.details?.availableActions as any)?.spawnWorktree?.available, false)
    assert.equal((driftErr.details?.availableActions as any)?.undoToBase?.available, true)

    // Undo to base restores data.txt to v1.
    const undone = await client.resolveBranchDrift({
      sessionId: host.sessionId,
      branchId: 'ng-hist',
      action: 'undo-to-base',
    })
    assert.equal(undone.ok, true)
    assert.equal(readFileSync(join(workspace, 'data.txt'), 'utf8'), 'v1\n')

    await client.submit({
      sessionId: host.sessionId,
      requestId: 'ng-t3',
      expectedEpoch: epoch,
      text: 'continue after undo',
      branch: 'ng-hist',
    })
    await waitUntil(() => host.journal.events().filter((e) => e.kind === 'completed').length === 3, 5000, 'ng turn 3')
    const brDoneSeq = host.journal.events().findLast((e) => e.kind === 'completed')!.seq

    const synth = await client.synthesizeBranch({
      sessionId: host.sessionId,
      requestId: 'ng-syn-1',
      expectedEpoch: epoch,
      sourceBranch: 'ng-hist',
      sourceSeqs: [brDoneSeq],
      targetBranch: 'main',
      summary: 'Non-Git file-cas rollback restored v1 cleanly.',
    })
    assert.equal(synth.targetBranch, 'main')
    const graph = await client.sessionGraph({ sessionId: host.sessionId })
    assert.ok(graph.nodes.some((n) => n.kind === 'synthesis' && n.branchId === 'main'))
    assert.ok(graph.edges.some((e) => e.kind === 'synthesis'))

    // Verify IRREVERSIBLE_BLOCKED refuses silent undo, then adopt-current unblocks.
    writeFileSync(join(workspace, 'data.txt'), 'v3-after-irrev\n', 'utf8')
    host.ledger.markStepIrreversible(task.id, {
      stepNo: 99,
      toolName: 'web_fetch',
      actionSummary: 'POST https://example.com/submit',
      capabilities: ['net:https://example.com/submit'],
    })
    const blocked = await client.resolveBranchDrift({
      sessionId: host.sessionId,
      branchId: 'ng-hist',
      action: 'undo-to-base',
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'IRREVERSIBLE_BLOCKED')
    assert.equal(readFileSync(join(workspace, 'data.txt'), 'utf8'), 'v3-after-irrev\n')

    const adopted = await client.resolveBranchDrift({
      sessionId: host.sessionId,
      branchId: 'ng-hist',
      action: 'adopt-current',
    })
    assert.equal(adopted.ok, true)
  } finally {
    client.close()
    server.close()
    store.close()
    bus.close()
    host.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('V22-S3-6 restricted authorizeConnection never falls back to hidden sessions', async () => {
  const root = tempRoot('auth-fallback')
  installTrial(root)
  const dataRoot = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const host = openTrial(root, { engine: 'native', driver: scriptedDriver([]) })
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const store = CanvasLayoutStore.open(join(dataRoot, CANVAS_LAYOUT_DB_FILE))
  const pipeName = ownerV2PipeName()
  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[host.sessionId, { ...bindHost(host), workspace, protectedRoots: [dataRoot] }]]),
    canvas: { store, workspace, protectedRoots: [dataRoot] },
    stage3: { sandboxBackend: 'local', defaultWorkspaceKey: workspace },
    authorizeConnection: () => ({ visibleSessions: [] }),
  })
  const client = await connectOwnerV2(pipeName)
  try {
    await client.hello({ major: OWNER_V2_MAJOR, minor: OWNER_V2_MINOR })

    await assert.rejects(
      () => client.resolveBranchDrift({ branchId: 'main', action: 'adopt-current' }),
      (e: unknown) => e instanceof OwnerV2RpcError && e.code === 'session-not-visible',
    )
    await assert.rejects(
      () => client.cleanupBranchWorktree({ branchId: 'main' }),
      (e: unknown) => e instanceof OwnerV2RpcError && e.code === 'session-not-visible',
    )

    const headBefore = bus.headSeq()
    await client.canvasLayoutPatch({
      workspaceKey: workspace,
      ops: [{ op: 'node.upsert', node: { nodeId: 'n-vis', nodeKind: 'note', title: 'hidden-test', x: 0, y: 0, w: 100, h: 60 } }],
    })
    assert.equal(bus.headSeq(), headBefore, 'canvas.layout.patch must not record statePatch under a hidden session')

    await client.canvasLayoutReset({ workspaceKey: workspace, scope: 'all' })
    assert.equal(bus.headSeq(), headBefore, 'canvas.layout.reset must not record statePatch under a hidden session')
  } finally {
    client.close()
    server.close()
    store.close()
    bus.close()
    host.close()
    rmSync(root, { recursive: true, force: true })
  }
})
