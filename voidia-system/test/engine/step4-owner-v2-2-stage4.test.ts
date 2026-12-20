/**
 * Owner Protocol v2.2 Stage 4 end-to-end tests:
 * - capabilities (`draft-cards`, `semantic-zoom`), frozen `OWNER_V2_MINOR = 2` & 12 event kinds
 * - `draft.propose` enforces K2a readonly guard via `draftReadonlyTracker`, zero side effects
 *   before confirmation, materializes dashed `draft` cards on `turn.completed`.
 * - `draft.dismiss` marks a card dismissed with zero execution or disk mutation.
 * - `draft.confirm` expands chosen card into a real branch/turn, rejects re-confirm (`conflict`),
 *   and preserves Stage 3 `workspace-drift` gate for `workspace-write` confirmation.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CANVAS_LAYOUT_DB_FILE, CanvasLayoutStore } from '../../src/canvas/index.ts'
import type { Driver, Frame } from '../../src/engine/contracts.ts'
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
import { createDraftReadonlyTracker, parseDraftBodyJson } from '../../src/runtime/native/owner-v2-stage4.ts'
import { installTrial, openTrial } from './host.ts'
import { bindHost, waitUntil } from '../support/owner-v2-fixture.ts'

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

async function* finalFrames(text: string): AsyncIterable<Frame> {
  yield { kind: 'usage', input: 5, output: 5 }
  yield { kind: 'text', text }
  yield { kind: 'finish', reason: 'stop' }
}

test('V22-S4-1 capabilities, frozen minor/12-event invariant, and strict draft decoders', () => {
  assert.equal(OWNER_V2_MINOR, 2)
  assert.equal(OWNER_V2_EVENT_KINDS.length, 12)
  assert.ok((OWNER_V2_CAPABILITIES as readonly string[]).includes('draft-cards'))
  assert.ok((OWNER_V2_CAPABILITIES as readonly string[]).includes('semantic-zoom'))

  const badActor = decodeOwnerV2Request({
    type: 'draft.propose',
    rpcId: 'dp-1',
    sessionId: 's1',
    requestId: 'r1',
    expectedEpoch: 1,
    goal: 'test',
    actor: { kind: 'model' },
  })
  assert.equal(badActor.ok, false)
  if (!badActor.ok) assert.equal(badActor.code, 'forbidden-field')

  const badGoal = decodeOwnerV2Request({
    type: 'draft.propose',
    rpcId: 'dp-2',
    sessionId: 's1',
    requestId: 'r2',
    expectedEpoch: 1,
    goal: '   ',
  })
  assert.equal(badGoal.ok, false)
  if (!badGoal.ok) assert.equal(badGoal.code, 'bad-request')
})

test('V22-S4-2 draft.propose (readonly tracker) -> zero side effects -> dismiss -> confirm -> drift gate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'voidia-native-s4-'))
  installTrial(root)
  const dataRoot = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'data.json'), JSON.stringify({ v: 1 }), 'utf8')

  const draftJson = [
    '```voidia-draft-cards',
    JSON.stringify({
      version: 1,
      goal: '分析实验数据',
      cards: [
        {
          id: 'ro-plan',
          title: '只读统计检验',
          approach: '仅读取 data.json 计算均值与置信区间',
          risk: 'low',
          estimatedCost: '5 min',
          forkMode: 'readonly-think',
          prompt: 'EXECUTE_RO_PLAN',
        },
        {
          id: 'wr-plan',
          title: '写分叉重跑脚本',
          approach: '更新输出报告文件',
          risk: 'medium',
          estimatedCost: '15 min',
          forkMode: 'workspace-write',
          prompt: 'EXECUTE_WR_PLAN',
        },
        {
          id: 'drop-plan',
          title: '弃用方案',
          approach: '仅用于测试驳回路径',
          risk: 'high',
          estimatedCost: '60 min',
          forkMode: 'workspace-write',
          prompt: 'EXECUTE_DROP_PLAN',
        },
      ],
    }),
    '```',
  ].join('\n')

  const draftReadonlyTracker = createDraftReadonlyTracker()
  let readonlyObservedActive = false
  const driver = scriptedDriver([
    // Turn 1: baseline on main
    () => finalFrames('baseline ok'),
    // Turn 2: draft.propose -> verify draftReadonlyTracker is active during drafting!
    async function* () {
      readonlyObservedActive = draftReadonlyTracker.size() > 0
      yield { kind: 'usage', input: 5, output: 5 }
      yield { kind: 'text', text: draftJson }
      yield { kind: 'finish', reason: 'stop' }
    },
    // Turn 3: confirm ro-plan
    () => finalFrames('ro plan executed'),
    // Turn 4: advance main tip to make wr-plan historical for drift test
    () => finalFrames('main advanced'),
  ])

  const host = openTrial(root, { engine: 'native', driver })
  const sid = host.sessionId
  const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
  const store = CanvasLayoutStore.open(join(dataRoot, CANVAS_LAYOUT_DB_FILE))
  const pipeName = ownerV2PipeName()

  const server = createOwnerV2Server({
    pipeName,
    bus,
    sessions: new Map([[sid, { ...bindHost(host), workspace, protectedRoots: [dataRoot] }]]),
    canvas: {
      store,
      workspace,
      protectedRoots: [dataRoot],
    },
    stage3: { defaultWorkspaceKey: workspace },
    stage4: { draftReadonlyTracker },
  })

  const client = await connectOwnerV2(pipeName)
  try {
    const hello = await client.hello({
      major: OWNER_V2_MAJOR,
      minor: OWNER_V2_MINOR,
      capabilities: ['draft-cards', 'semantic-zoom', 'canvas-layout', 'dag-fork'],
    })
    assert.ok(hello.capabilities.includes('draft-cards'))
    assert.ok(hello.capabilities.includes('semantic-zoom'))

    // 1. Baseline completed turn on main
    const t1 = await client.submit({
      sessionId: sid,
      requestId: 'req-s4-init',
      expectedEpoch: hello.epoch,
      text: 'baseline',
    })
    await waitUntil(() => host.journal.turnEvents(t1.turnId).some((e) => e.kind === 'completed'))

    // 2. Propose dashed draft cards
    const prop = await client.draftPropose({
      sessionId: sid,
      requestId: 'req-s4-draft',
      expectedEpoch: hello.epoch,
      workspaceKey: workspace,
      sourceBranch: 'main',
      goal: '分析实验数据',
    })
    assert.equal(prop.readonlyEnforced, true)
    assert.ok(prop.branchId.startsWith('draft-'))

    await waitUntil(() => store.getLayout(workspace, sid).nodes.filter((n) => n.nodeKind === 'draft').length === 3)
    assert.equal(readonlyObservedActive, true, 'draftReadonlyTracker must be active during draft generation')
    assert.equal(draftReadonlyTracker.size(), 0, 'draftReadonlyTracker must release on turn.completed')
    assert.equal(existsSync(join(workspace, 'illegal.txt')), false)

    const drafts = store.getLayout(workspace, sid).nodes.filter((n) => n.nodeKind === 'draft')
    const roCard = drafts.find((n) => n.title === '只读统计检验')!
    const wrCard = drafts.find((n) => n.title === '写分叉重跑脚本')!
    const dropCard = drafts.find((n) => n.title === '弃用方案')!
    assert.equal(parseDraftBodyJson(roCard.bodyJson)?.status, 'pending')

    // 3. Dismiss one card
    const dis = await client.draftDismiss({ workspaceKey: workspace, nodeId: dropCard.nodeId, reason: 'too risky' })
    assert.equal(dis.status, 'dismissed')
    assert.equal(store.listDraftNodeIds(sid, 'main').includes(dropCard.nodeId), false)

    await assert.rejects(
      () => client.draftConfirm({
        sessionId: sid,
        requestId: 'req-s4-conf-drop',
        expectedEpoch: hello.epoch,
        workspaceKey: workspace,
        nodeId: dropCard.nodeId,
      }),
      (err: unknown) => err instanceof OwnerV2RpcError && err.code === 'conflict',
    )

    // 4. Confirm readonly card -> expands to real branch & turn
    const conf = await client.draftConfirm({
      sessionId: sid,
      requestId: 'req-s4-conf-ro',
      expectedEpoch: hello.epoch,
      workspaceKey: workspace,
      nodeId: roCard.nodeId,
    })
    assert.equal(conf.status, 'expanded')
    assert.equal(conf.forkMode, 'readonly-think')
    await waitUntil(() => host.journal.turnEvents(conf.turnId).some((e) => e.kind === 'completed'))
    const expandedNode = store.getLayout(workspace, sid).nodes.find((n) => n.nodeId === roCard.nodeId)!
    assert.equal(parseDraftBodyJson(expandedNode.bodyJson)?.status, 'expanded')
    assert.equal(parseDraftBodyJson(expandedNode.bodyJson)?.expandedBranchId, conf.branchId)

    // Re-confirming expanded draft -> conflict
    await assert.rejects(
      () => client.draftConfirm({
        sessionId: sid,
        requestId: 'req-s4-conf-ro-2',
        expectedEpoch: hello.epoch,
        workspaceKey: workspace,
        nodeId: roCard.nodeId,
      }),
      (err: unknown) => err instanceof OwnerV2RpcError && err.code === 'conflict',
    )

    // 5. Stage 3 workspace-drift gate still blocks drifted workspace-write draft confirmation!
    const t1DoneSeq = host.journal.events().findLast((e) => e.kind === 'completed' && e.turnId === t1.turnId)!.seq
    store.recordTurnFingerprint(sid, 'main', t1DoneSeq, '0000000000000000000000000000000000000000000000000000000000000000')
    const t2 = await client.submit({
      sessionId: sid,
      requestId: 'req-s4-tip2',
      expectedEpoch: hello.epoch,
      text: 'advance-main-tip',
    })
    await waitUntil(() => host.journal.turnEvents(t2.turnId).some((e) => e.kind === 'completed'))

    await assert.rejects(
      () => client.draftConfirm({
        sessionId: sid,
        requestId: 'req-s4-conf-wr-drift',
        expectedEpoch: hello.epoch,
        workspaceKey: workspace,
        nodeId: wrCard.nodeId,
        forkMode: 'workspace-write',
      }),
      (err: unknown) => err instanceof OwnerV2RpcError && err.code === 'workspace-drift',
    )
    const wrAfter = store.getLayout(workspace, sid).nodes.find((n) => n.nodeId === wrCard.nodeId)!
    assert.equal(parseDraftBodyJson(wrAfter.bodyJson)?.status, 'pending')
    assert.equal(JSON.parse(readFileSync(join(workspace, 'data.json'), 'utf8')).v, 1)
  } finally {
    client.close()
    server.close()
    bus.close()
    store.close()
    host.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
