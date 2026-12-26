import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { classify } from '../../src/authority/index.ts'
import { parseVoidiaConfig } from '../../src/runtime/config/voidia-config.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { detectIrreversibleToolCall } from '../../src/runtime/execution/workspace-undo-targets.ts'
import { buildApprovalDecisionSummary } from '../../src/runtime/native/owner-v2-protocol.ts'
import { makeTmp } from '../support/tmp.ts'

const name = 'voidia_computer_use'

test('CU9 desktop approvals keep the full input and undo only treats actions as irreversible', () => {
  const reason = 'Test input ' + 'a'.repeat(300) + '  ending'
  const summary = buildApprovalDecisionSummary({
    tool: name, reason, capabilities: [], argsDigest: 'test', stepNo: 1, taskRevision: 1,
  })
  assert.equal(summary.reason, reason)
  assert.equal(detectIrreversibleToolCall(name, { method: 'getState' }), undefined)
  assert.equal(detectIrreversibleToolCall(name, { method: 'screenshot' }), undefined)
  for (const method of ['typeText', 'invoke', 'click', 'launchApp', 'pressKey']) {
    const hit = detectIrreversibleToolCall(name, { method, text: 'private input' })
    assert.equal(hit?.irreversible, true)
    assert.doesNotMatch(JSON.stringify(hit), /private input/)
  }
})

test('CU1 disabled by default, explicit opt-in, no configurable command', () => {
  assert.equal(parseVoidiaConfig({}).computerUse.enabled, false)
  assert.equal(parseVoidiaConfig({ computerUse: { enabled: true } }).computerUse.enabled, true)
  assert.throws(() => parseVoidiaConfig({ computerUse: { exe: 'anything' } }), /computerUse.exe/)
  assert.throws(() => parseVoidiaConfig({ computerUse: { enabled: 'true' } }), /computerUse.enabled/)
})

test('CU2 one-shot system capability binds every argument without logging input', () => {
  const args = { method: 'typeText', text: 'private', app: 'a', windowId: 'w' }
  const c = classify(name, args)
  assert.match(c[0]!, /^system:computer-use:typeText:[a-f0-9]{64}$/)
  assert.doesNotMatch(c[0]!, /private/)
  for (const change of [{ app: 'b' }, { windowId: 'v' }, { text: 'other' }, { method: 'click' }]) {
    assert.notDeepEqual(classify(name, { ...args, ...change }), c)
  }
})

test('CU3 Native runtime, real K2a, no desktop process without owner and intact bundle', {
  skip: process.platform !== 'win32', timeout: 120000,
}, async t => {
  const tmp = makeTmp('voidia-cua-')
  let dispose: (() => Promise<void>) | undefined
  t.after(async () => {
    try { await dispose?.() } finally { tmp.cleanup() }
  })
  const dataRoot = join(tmp.dir, 'data'), workspace = join(tmp.dir, 'ws')
  mkdirSync(dataRoot)
  mkdirSync(workspace)
  writeFileSync(join(dataRoot, 'prts.config.json'), JSON.stringify({ computerUse: { enabled: true } }))
  const rt = await startRuntime({ dataRoot, workspace, mode: 'normal', patches: [{ id: 'llm-deepseek', disabled: true }] })
  dispose = () => rt.dispose()
  assert.equal(rt.toolNames.filter(n => n === name).length, 1)
  type Session = { id: string; cwd: string; header: { cwd: string } }
  const tools = rt.ctx.get('tools') as {
    resolve(ctx: unknown): Promise<{ names: Set<string> }>
    executeTool(session: Session, agent: unknown, call: unknown): Promise<{ content: string; isError: boolean }>
    checkGuards(exec: unknown): string | undefined
  }
  const session = (id: string) => ({ id, cwd: workspace, header: { cwd: workspace } })
  const agent = { session: session('owner') }
  rt.authority.registerPrimarySession('owner')
  rt.authority.registerPrimarySession('voidia-clock-1')
  rt.authority.registerSessionRoots('child', [workspace], 'owner')
  const args = { method: 'listApps' }
  const call = (id: string, callId: string, a: object = args) =>
    tools.executeTool(session(id), { session: session(id) }, { name, callId, arguments: a })
  assert.ok((await tools.resolve({ agent })).names.has(name))
  for (const id of ['child', 'missing', 'voidia-clock-1']) {
    assert.ok(!(await tools.resolve({ agent: { session: session(id) } })).names.has(name))
    assert.equal((await call(id, id)).isError, true)
  }
  const check = (callId: string, a: object = args) => tools.checkGuards({ name, agent, callId, arguments: a })
  assert.ok(check('no-pre-execute'))
  const decision = { sessionId: 'owner', callId: 'specific', tool: name, capabilities: classify(name, args) }
  rt.authority.recordOwnerDecision({ ...decision, outcome: 'allowed-once' })
  assert.ok(check('specific', { method: 'getCapabilities' }))
  assert.equal(check('specific'), undefined)
  assert.ok(check('specific'))
  const key = 'sk-' + 'a'.repeat(30)
  const blocked = check('secret', { method: 'findApps', query: key })
  assert.ok(blocked && !blocked.includes(key) && !blocked.includes('requires per-call approval'))
  assert.equal((await call('owner', 'no-owner')).isError, true)
  const approvals: string[] = []
  rt.ctx.on('approval/request', (r: { callId: string; reason: string }) => {
    approvals.push(r.reason)
    const pending = rt.approvalBridge.take(r.callId)!
    assert.ok(pending)
    if (r.callId !== 'forged') rt.authority.recordOwnerDecision({ ...pending, outcome: 'allowed-once' })
    return 'allowed-once'
  })
  assert.equal((await call('owner', 'forged')).isError, true)
  assert.equal((await call('owner', 'bad', { method: 'getApp', selector: 'any.exe' })).isError, true)
  assert.equal(approvals.length, 1)
  const res = await call('owner', 'once')
  assert.match(approvals.at(-1)!, /listApps/)
  assert.equal(res.isError, true)
  assert.match(res.content, /install:computer-use/)
  assert.ok(check('once'))
  assert.equal(rt.authority.isSessionTainted('owner'), false)
  rt.authority.markSessionLocalOnly('owner', { source: 'test' })
  assert.match(check('locked')!, /local-only/)
  assert.equal((await call('owner', 'locked')).isError, true)
  assert.equal(approvals.length, 2)
})
