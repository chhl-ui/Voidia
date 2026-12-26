/**
 * 权限治理 Phase 2 · 核心支撑回归：
 * 1. Authority.approvalHints（风险级 / 可授权 / 自动收窄范围）；
 * 2. buildApprovalDecisionSummary 透传风险级提示；
 * 3. owner-query tasks 返回当前会话 draftTask（供桌面「批准并开工」卡片）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Authority, cap } from '../../src/authority/index.ts'
import { buildApprovalDecisionSummary } from '../../src/runtime/native/owner-v2-protocol.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

test('P2-A approvalHints：风险级、可授权判据与自动收窄范围', () => {
  const t = makeTmp('voidia-p2a-')
  const ws = join(t.dir, 'ws')
  const outside = join(t.dir, 'outside')
  const auth = Authority.open(join(t.dir, 'audit.sqlite'), {
    workspaceRoots: [ws],
    protectedRoots: [join(t.dir, 'data')],
  })
  try {
    auth.registerPrimarySession('s1')
    const hints = (capability: string, tool = 'test', args?: unknown) => auth.approvalHints({
      sessionId: 's1', callId: 'c1', tool, capabilities: [capability], ...(args === undefined ? {} : { args }),
    })

    const net = hints(cap.net('example.com'))
    assert.equal(net.riskTier, 'R2')
    assert.equal(net.grantable, true)
    assert.equal(net.narrowedScope, 'example.com')

    const inWs = hints(cap.fsWrite(join(ws, 'a.txt')))
    assert.equal(inWs.riskTier, 'R1-fs')
    assert.equal(inWs.grantable, true)
    assert.equal(inWs.narrowedScope, ws)

    const outWs = hints(cap.fsWrite(join(outside, 'b.txt')))
    assert.equal(outWs.riskTier, 'R3')
    assert.equal(outWs.grantable, true)
    assert.equal(outWs.narrowedScope, outside)

    const del = hints(cap.fsDelete(join(ws, 'a.txt')))
    assert.equal(del.riskTier, 'R4')
    assert.equal(del.grantable, false)
    assert.equal(del.narrowedScope, null)

    const hostShell = hints(cap.execHostShell())
    assert.equal(hostShell.riskTier, 'R4')
    assert.equal(hostShell.grantable, false)

    const system = hints(cap.system('computer-use:click'))
    assert.equal(system.riskTier, 'R4')
    assert.equal(system.grantable, false)

    // 污点跨界：能力本身可签，但当前会话受污点约束 → 不可签持久/会话授权。
    auth.markSessionTainted('s1', { source: 'test' })
    assert.equal(hints(cap.net('example.com')).grantable, false)
    // 工作区内写不受污点跨边界约束，仍可签发。
    assert.equal(hints(cap.fsWrite(join(ws, 'a.txt'))).grantable, true)
  } finally {
    auth.close()
    t.cleanup()
  }
})

test('P2-A2 full-host 会话拒签授权', () => {
  const t = makeTmp('voidia-p2a2-')
  const auth = Authority.open(join(t.dir, 'audit.sqlite'), {
    workspaceRoots: [t.dir],
    protectedRoots: [join(t.dir, 'data')],
    policy: { resolveSessionPolicy: (sid) => sid === 'full' ? { mode: 'host-full', scope: 'full-host', approval: 'strict' } : undefined },
  })
  try {
    auth.registerPrimarySession('full')
    const h = auth.approvalHints({ sessionId: 'full', callId: 'c1', tool: 'pwsh', capabilities: [cap.execShell()] })
    assert.equal(h.grantable, false)
    assert.equal(h.riskTier, 'R4')
  } finally {
    auth.close()
    t.cleanup()
  }
})

test('P2-A3 allow-session 落会话级 Grant，后续同会话同能力免再问', () => {
  const t = makeTmp('voidia-p2a3-')
  const auth = Authority.open(join(t.dir, 'audit.sqlite'), {
    workspaceRoots: [t.dir],
    protectedRoots: [join(t.dir, 'data')],
  })
  try {
    auth.registerPrimarySession('s-grant')
    const r = auth.recordOwnerDecision({
      sessionId: 's-grant',
      callId: 'call-1',
      tool: 'voidia_web_fetch',
      capabilities: [cap.net('docs.example')],
      outcome: 'allowed-once',
      decision: 'allow-session',
    })
    assert.equal(r.grantIds.length, 1, 'allow-session 应签发一条会话级 Grant')
    const grants = auth.activeGrants()
    assert.equal(grants[0]?.sessionId, 's-grant', 'Grant 归属提问会话，不是全局')
    const second = auth.decide({
      sessionId: 's-grant', callId: 'call-2', tool: 'voidia_web_fetch',
      capabilities: [cap.net('docs.example')],
    })
    assert.equal(second.kind, 'allow')
    assert.equal(second.kind === 'allow' ? second.via : undefined, 'grant', '同会话第二次调用应走 Grant 免再问')
    const other = auth.decide({
      sessionId: 's-other', callId: 'call-3', tool: 'voidia_web_fetch',
      capabilities: [cap.net('docs.example')],
    })
    assert.equal(other.kind, 'ask', '其他会话不得复用该 Grant')
  } finally {
    auth.close()
    t.cleanup()
  }
})

test('P2-B buildApprovalDecisionSummary 透传 riskTier / grantable / narrowedScope', () => {
  const summary = buildApprovalDecisionSummary({
    tool: 'voidia_web_fetch', reason: '读取公开文档', capabilities: ['net:api.firecrawl.dev', 'net:docs.example'],
    argsDigest: 'a'.repeat(64), stepNo: 1, taskRevision: 2,
    riskTier: 'R2', grantable: true, narrowedScope: 'docs.example',
  })
  assert.equal(summary.riskTier, 'R2')
  assert.equal(summary.grantable, true)
  assert.equal(summary.narrowedScope, 'docs.example')
  assert.match(summary.consequence, /仅批准这一次调用/)
})

test('P2-C owner-query tasks 返回当前会话 draftTask', async () => {
  const t = makeTmp('voidia-p2c-')
  const ledger = Ledger.open(join(t.dir, 'core.sqlite'))
  try {
    const draft = ledger.create({ kind: 'model', sessionId: 's1' }, {
      title: '整理实验记录', objective: '把本周实验记录整理成摘要', acceptance: { kind: 'owner-confirm' },
    })
    const query = createOwnerQuery({
      ledger,
      sessionsRoot: join(t.dir, 'sessions'),
      currentSessionId: () => 's1',
      draftTaskForSession: (sid) => sid === 's1' ? draft.id : undefined,
    })
    const res = await query({ type: 'query', id: 'q1', what: 'tasks' })
    assert.equal(res.ok, true)
    if (res.ok) {
      const data = res.data as { draftTaskId?: string; draftTask?: { id: string; phase: string; title: string } }
      assert.equal(data.draftTaskId, draft.id)
      assert.equal(data.draftTask?.id, draft.id)
      assert.equal(data.draftTask?.phase, 'draft')
      assert.equal(data.draftTask?.title, '整理实验记录')
    }
    // 无指针时不返回 draftTask 字段
    const query2 = createOwnerQuery({
      ledger,
      sessionsRoot: join(t.dir, 'sessions'),
      currentSessionId: () => 's1',
    })
    const res2 = await query2({ type: 'query', id: 'q2', what: 'tasks' })
    assert.equal(res2.ok, true)
    if (res2.ok) assert.equal((res2.data as { draftTask?: unknown }).draftTask, undefined)
  } finally {
    ledger.close()
    t.cleanup()
  }
})
