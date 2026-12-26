/**
 * Owner Protocol v2.1 桌面主进程客户端（owner-v2-client.cjs）回归。
 * 用真实 Windows 命名管道 + mock v2 server 验证：
 * - hello/snapshot/subscribe 握手与 cursor；
 * - v2 event → 旧 renderer push 形状（state/patch、delta、turn-end、tool、approval.request）；
 * - query/mutate → query.result / owner/mutate.result；
 * - approval.pending → approval.request → answer 自动补全 v2 五元组；
 * - 断线重连从上次 eventSeq 回放（而不是丢事件重新 snapshot）；
 * - 常用斜杠命令映射到 domain.mutate / session.new / session.switch。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  OWNER_V2_ENDPOINT_FILE,
  REQUIRED_CAPABILITIES,
  connectOwnerV2,
  encode,
  lineParser,
  __resetCursorMemoryForTests,
} = require('../owner-v2-client.cjs')

const WIN = process.platform === 'win32'

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function waitFor(pred, label = 'condition', timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value
      try { value = pred() } catch (e) { reject(e); return }
      if (value) return resolve(value)
      if (Date.now() > deadline) return reject(new Error(`timeout waiting for ${label}`))
      setTimeout(tick, 10)
    }
    tick()
  })
}

function createMockServer(options = {}) {
  const pipeName = `\\\\.\\pipe\\voidia-desktop-v2-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const received = []
  const sockets = new Set()
  const events = []
  const state = {
    epoch: 1,
    cursorSeq: options.cursorSeq ?? 0,
    pendingApprovals: options.pendingApprovals ?? [],
    subscription: null,
    synced: false,
    autoTurn: options.autoTurn !== false,
    nextEventSeq: options.firstEventSeq ?? 0,
  }
  let turnCounter = 0

  function appendEvent(kind, payload, extra = {}) {
    state.nextEventSeq += 1
    const event = {
      eventSeq: state.nextEventSeq,
      epoch: state.epoch,
      sessionId: extra.sessionId ?? 's-main',
      branchId: extra.branchId ?? 'main',
      turnId: extra.turnId ?? '',
      kind,
      payload,
      evidenceRefs: [],
      createdAtMs: Date.now(),
    }
    events.push(event)
    if (state.synced && state.subscription) {
      state.subscription.write(encode({ type: 'event', event, scannedSeq: event.eventSeq }))
    }
    return event
  }

  function broadcastEphemeral(frame) {
    if (!state.subscription) return
    state.subscription.write(encode({ type: 'ephemeral', epoch: state.epoch, ...frame }))
  }

  const server = net.createServer((socket) => {
    sockets.add(socket)
    let sub = null
    socket.on('close', () => {
      sockets.delete(socket)
      if (sub === socket) { state.subscription = null; state.synced = false }
    })
    socket.on('error', () => {})
    socket.on('data', lineParser((msg) => {
      received.push(msg)
      const rpcId = msg.rpcId
      const ok = (data) => socket.write(encode({ type: 'rpc.ok', rpcId, data }))
      const err = (code, message) => socket.write(encode({ type: 'rpc.error', rpcId, code, message }))
      switch (msg.type) {
        case 'hello':
          ok({
            major: 2, minor: 1, capabilities: REQUIRED_CAPABILITIES,
            epoch: state.epoch, retentionFloor: 0, highWaterSeq: state.nextEventSeq,
            visibleSessions: ['s-main', 's-alt'],
          })
          break
        case 'snapshot':
          ok({
            epoch: state.epoch, retentionFloor: 0, cursorSeq: state.cursorSeq,
            sessions: [
              { sessionId: 's-main', activeTurnId: null, task: null, pendingApprovals: state.pendingApprovals, historyCount: 0 },
              { sessionId: 's-alt', activeTurnId: null, task: null, pendingApprovals: [], historyCount: 0 },
            ],
          })
          break
        case 'subscribe': {
          sub = socket
          state.subscription = socket
          state.synced = false
          ok({ epoch: state.epoch, highWaterSeq: state.nextEventSeq, scannedSeq: msg.afterSeq })
          for (const ev of events) {
            if (ev.eventSeq > msg.afterSeq && ev.eventSeq <= state.nextEventSeq) {
              socket.write(encode({ type: 'event', event: ev, scannedSeq: ev.eventSeq }))
            }
          }
          socket.write(encode({ type: 'synced', epoch: state.epoch, highWaterSeq: state.nextEventSeq, scannedSeq: state.nextEventSeq }))
          state.synced = true
          break
        }
        case 'domain.query': {
          if (msg.what === 'persona') {
            ok({ what: 'persona', data: { active: 'prts', presets: ['prts', 'priestess'], channels: { prts: 's-main' }, currentSessionId: 's-main' } })
          } else if (msg.what === 'tasks') {
            ok({ what: 'tasks', data: { currentSessionId: 's-main', boundTaskId: 't1', tasks: [{ id: 't1', phase: 'active', revision: 1, title: '归档核对', sessionId: 's-main' }] } })
          } else if (msg.what === 'skills') {
            ok({ what: 'skills', data: { skills: [{ id: 'sk-aaaa1111bbbb2222', revision: 2, phase: 'candidate', title: '先读日志', trigger: '排查失败', steps: ['读日志', '再改代码'], pitfalls: [], sourceRefs: [], proposedBy: { kind: 'model' }, evaluations: [] }] } })
          } else if (msg.what === 'snapshots') {
            ok({ what: 'snapshots', data: { taskId: msg.args?.taskId ?? 't1', snapshots: [{ snapshotId: 'snap-1', stepNo: 1, kind: 'auto', backend: 'git', toolName: 'write', affectedPaths: ['a.txt'] }], irreversibleActions: [], undos: [] } })
          } else if (msg.what === 'cost') {
            ok({ what: 'cost', data: { totalUsd: 0.5, todayUsd: 0.1, capUsd: 10, gate: { ok: true } } })
          } else if (msg.what === 'sandbox') {
            ok({ what: 'sandbox', data: { mode: 'read-only' } })
          } else if (msg.what === 'policy.effective') {
            ok({ what: 'policy.effective', data: {
              sessionId: 's-main', mode: 'standard', executionScope: 'workspace', approvalPolicy: 'balanced',
              surfaceProfile: 'auto', readonlyLayers: [], sandboxActive: true,
              securityLocks: { localOnly: false, tainted: false, localOnlyRoots: [] },
              defaultMode: 'standard',
              permissions: { defaultMode: 'standard', net: { allowHosts: ['api.firecrawl.dev'], allowPublicReadInAuto: false, taintOnWebHit: false } },
              tools: { surface: 'auto', computerUse: { enabled: false }, hostBridges: {} },
              envOverrides: [],
            } })
          } else if (msg.what === 'grants') {
            ok({ what: 'grants', data: { grants: [{ grantId: 'grant-1', capability: 'net:example.test', origin: 'owner-manual', sessionId: null, expiresAt: null }] } })
          } else if (msg.what === 'background') {
            ok({ what: 'background', data: { jobs: [{ jobId: 'job-1', status: 'running', prompt: '整理归档' }] } })
          } else if (msg.what === 'model') {
            ok({ what: 'model', data: { profile: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high', routing: { mode: 'auto' }, profiles: [{ id: 'deepseek', label: 'DeepSeek 官方（1M 上下文）' }, { id: 'strata', label: '本地 Strata' }, { id: 'custom-local', label: '自定义本地模型' }] } })
          } else {
            ok({ what: msg.what, data: { echo: msg.what, args: msg.args ?? null } })
          }
          break
        }
        case 'domain.mutate':
          if (msg.op === 'sessions.purge') {
            if (msg.args && msg.args.confirm === true) {
              ok({ op: msg.op, data: { op: msg.op, deleted: true, count: 1 }, receipt: '已清除 1 个会话的历史记录' })
            } else {
              ok({ op: msg.op, data: { op: msg.op, deleted: false, fingerprint: 'fp-1', bytes: 10, count: 1, turns: 2, facts: 1 }, receipt: '删除预览' })
            }
          } else if (msg.op === 'persona.switch') {
            ok({ op: msg.op, data: { op: msg.op, active: msg.args?.preset ?? '', sessionId: 's-persona' }, receipt: '已切换人格' })
          } else {
            ok({ op: msg.op, data: { ok: true, op: msg.op }, receipt: `已执行 ${msg.op}` })
          }
          break
        case 'turn.submit': {
          turnCounter += 1
          const turnId = `turn-${turnCounter}`
          ok({ sessionId: msg.sessionId, turnId, status: 'queued', duplicate: false })
          if (state.autoTurn) {
            setTimeout(() => {
              if (socket.destroyed) return
              socket.write(encode({
                type: 'ephemeral', epoch: state.epoch, sessionId: msg.sessionId, turnId, kind: 'delta', text: '模型回复',
              }))
              appendEvent('turn.started', { branch: 'main' }, { sessionId: msg.sessionId, turnId })
              appendEvent('turn.completed', { text: '模型回复', claim: false, revision: 0, authoritativeCompletion: false }, { sessionId: msg.sessionId, turnId })
            }, 5)
          }
          break
        }
        case 'session.new':
          ok({ sessionId: 's-new-1', created: true })
          break
        case 'session.switch':
          ok({ sessionId: msg.sessionId, switched: true })
          break
        case 'approval.answer':
          ok({ accepted: true, allow: msg.allow, turnId: msg.turnId, effectId: msg.effectId })
          break
        case 'stop':
          ok({ level: msg.level, durationMs: 1, stoppedTasks: [], interruptedTurns: [] })
          break
        default:
          err('bad-request', `unknown ${String(msg.type)}`)
      }
    }, () => {}))
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipeName, () => {
      resolve({
        pipeName,
        received,
        state,
        appendEvent,
        broadcastEphemeral,
        close() {
          for (const s of sockets) { try { s.destroy() } catch { /* ignore */ } }
          return new Promise((res) => server.close(() => res()))
        },
      })
    })
  })
}

function writeEndpoint(dataRoot, pipeName) {
  fs.writeFileSync(path.join(dataRoot, OWNER_V2_ENDPOINT_FILE), JSON.stringify({
    version: '2.1', pipe: pipeName, pid: process.pid, startedAt: Date.now(), engine: 'native',
  }), 'utf8')
}

function collect() {
  const pushes = []
  return { pushes, onPush: (p) => pushes.push(p) }
}

test('V2D1 v2 client handshake, snapshot approvals, query/mutate, event adaptation and approval answer', { skip: !WIN }, async () => {
  __resetCursorMemoryForTests()
  const dir = tmpDir('voidia-desktop-v2d1-')
  const pending = [{
    approvalId: 'appr-snap', turnId: 'turn-old', effectId: 'eff-old', argsDigest: 'd'.repeat(64),
    tool: 'pwsh', stepNo: 1, taskRevision: 1,
    decisionSummary: { headline: '允许 pwsh 执行这一步？', reason: '需要执行脚本', scope: ['tool:pwsh'], consequence: '仅本次', digestShort: 'd'.repeat(16), stepNo: 1, taskRevision: 1 },
  }]
  const mock = await createMockServer({ pendingApprovals: pending })
  writeEndpoint(dir, mock.pipeName)
  const { pushes, onPush } = collect()
  let closed = 0
  let client
  try {
    client = await connectOwnerV2(dir, onPush, () => { closed += 1 })
    const hello = mock.received.find((m) => m.type === 'hello')
    assert.ok(hello, 'hello must be sent')
    assert.equal(hello.major, 2)
    assert.equal(hello.minor, 1)
    assert.deepEqual(hello.capabilities, REQUIRED_CAPABILITIES)
    assert.ok(mock.received.some((m) => m.type === 'snapshot'))
    const firstSub = mock.received.find((m) => m.type === 'subscribe')
    assert.equal(firstSub.afterSeq, 0)
    assert.equal(firstSub.expectedEpoch, 1)

    // snapshot.pendingApprovals → 旧 renderer approval.request（callId 回退为 approvalId）
    const snapApproval = await waitFor(() => pushes.find((p) => p.type === 'approval.request' && p.approvalId === 'appr-snap'), 'snapshot approval')
    assert.equal(snapApproval.callId, 'appr-snap')
    assert.equal(snapApproval.tool, 'pwsh')
    assert.equal(snapApproval.decisionSummary.headline, '允许 pwsh 执行这一步？')
    // 快照里的待审批也可以直接应答：sessionId 从快照会话取，callId 回退为 approvalId。
    client.answer('appr-snap', false)
    const snapAnswer = await waitFor(
      () => mock.received.find((x) => x.type === 'approval.answer' && x.approvalId === 'appr-snap'),
      'snapshot approval.answer',
    )
    assert.equal(snapAnswer.sessionId, 's-main')
    assert.equal(snapAnswer.turnId, 'turn-old')
    assert.equal(snapAnswer.allow, false)
    assert.equal(snapAnswer.decision, 'deny')
    await waitFor(() => pushes.find((p) => p.type === 'approval.resolved' && p.approvalId === 'appr-snap'), 'snapshot approval resolved')

    client.query('q1', 'tasks', {})
    const q = await waitFor(() => pushes.find((p) => p.type === 'query.result' && p.id === 'q1'), 'query.result')
    assert.equal(q.ok, true)
    assert.equal(q.data.currentSessionId, 's-main')

    client.mutate('m1', 'model.effort', { effort: 'low' })
    const m = await waitFor(() => pushes.find((p) => p.type === 'owner/mutate.result' && p.id === 'm1'), 'mutate result')
    assert.equal(m.ok, true)
    assert.equal(m.op, 'model.effort')
    assert.equal(m.receipt, '已执行 model.effort')
    const sentMutate = mock.received.find((x) => x.type === 'domain.mutate')
    assert.deepEqual(sentMutate.args, { effort: 'low' })

    // 持久 state.patch event → 旧 state/patch push，seq 用全局 eventSeq。
    const patchEv = mock.appendEvent('state.patch', { domain: 'tasks', op: 'task.activate', patch: { task: { id: 't1' } }, receipt: '已激活', ts: 123 })
    const patchPush = await waitFor(() => pushes.find((p) => p.type === 'state/patch' && p.seq === patchEv.eventSeq), 'state/patch push')
    assert.equal(patchPush.domain, 'tasks')
    assert.equal(patchPush.op, 'task.activate')
    assert.equal(patchPush.receipt, '已激活')

    await client.sendPrompt('请看一下', [{ path: 'out/a.png', kind: 'image', name: 'a.png', mimeType: 'image/png' }])
    const turnReq = mock.received.find((x) => x.type === 'turn.submit')
    assert.equal(turnReq.sessionId, 's-main')
    assert.equal(turnReq.text, '请看一下')
    assert.equal(turnReq.attachments[0].kind, 'image')
    assert.equal(turnReq.attachments[0].path, 'out/a.png')

    const delta = await waitFor(() => pushes.find((p) => p.type === 'event' && p.kind === 'delta' && p.text === '模型回复'), 'delta push')
    assert.ok(delta)
    await waitFor(() => pushes.find((p) => p.type === 'event' && p.kind === 'turn-end'), 'turn-end push')
    assert.ok(pushes.some((p) => p.type === 'status' && p.phase === 'running'))
    assert.ok(pushes.some((p) => p.type === 'status' && p.phase === 'idle'))

    // live approval.pending → approval.request；answer 自动带齐 v2 五元组。
    mock.appendEvent('approval.pending', {
      approvalId: 'appr-live', callId: 'call-live', turnId: 'turn-live', effectId: 'eff-1',
      taskId: 't1', stepNo: 2, taskRevision: 3, tool: 'write', argsDigest: 'a'.repeat(64),
      capabilities: ['tool:write'], reason: '写入工作区文件',
    }, { turnId: 'turn-live' })
    const liveApproval = await waitFor(() => pushes.find((p) => p.type === 'approval.request' && p.callId === 'call-live'), 'live approval')
    assert.equal(liveApproval.tool, 'write')
    client.answer('call-live', true)
    const answer = await waitFor(
      () => mock.received.find((x) => x.type === 'approval.answer' && x.approvalId === 'appr-live'),
      'approval.answer',
    )
    assert.equal(answer.sessionId, 's-main')
    assert.equal(answer.approvalId, 'appr-live')
    assert.equal(answer.turnId, 'turn-live')
    assert.equal(answer.effectId, 'eff-1')
    assert.equal(answer.argsDigest, 'a'.repeat(64))
    assert.equal(answer.allow, true)
    assert.equal(answer.decision, 'allow-once')
    assert.equal(typeof answer.expectedEpoch, 'number')
    await waitFor(() => pushes.find((p) => p.type === 'approval.resolved' && p.callId === 'call-live'), 'approval.resolved')

    // effect.settled → tool result（无预先 call push 也能被 renderer 渲染为结果行）。
    // 结果与 call 阶段统一用持久 effectId 配对；effect.settled.callId 是 provider-local id。
    mock.appendEvent('effect.settled', { effectId: 'eff-2', callId: 'call-2', tool: 'read', receipt: 'file-read-ok', isError: false, outcome: 'succeeded' })
    const toolPush = await waitFor(() => pushes.find((p) => p.type === 'tool' && p.callId === 'eff-2'), 'tool result')
    assert.equal(toolPush.phase, 'result')
    assert.equal(toolPush.name, 'read')
    assert.equal(toolPush.isError, false)

    // A2: structured ephemeral UI frames map to the old renderer push shapes.
    mock.broadcastEphemeral({
      sessionId: 's-main', turnId: 'turn-live', kind: 'ui', text: '',
      payload: { type: 'tool.call', callId: 'eff-2', name: 'read', detail: '{"path":"a.txt"}', preview: { path: 'a.txt' } },
    })
    const callPush = await waitFor(() => pushes.find((p) => p.type === 'tool' && p.phase === 'call' && p.callId === 'eff-2'), 'tool call')
    assert.equal(callPush.name, 'read')
    assert.deepEqual(callPush.preview, { path: 'a.txt' })

    mock.broadcastEphemeral({
      sessionId: '', turnId: '', kind: 'ui', text: '',
      payload: { type: 'run.progress', runId: 'run-1', taskId: 't1', phase: 'running', branchCount: 2, completedCount: 1, blockedCount: 0, boardCount: 0, spentUsd: 0.01, updatedAtMs: 7 },
    })
    const progPush = await waitFor(() => pushes.find((p) => p.type === 'run.progress' && p.runId === 'run-1'), 'run progress')
    assert.equal(progPush.branchCount, 2)

    mock.broadcastEphemeral({
      sessionId: '', turnId: '', kind: 'ui', text: '',
      payload: { type: 'action.card', cardId: 'card-1', taskId: 't1', sessionId: 'worker-1', tool: 'pwsh', capabilities: ['tool:pwsh'], reason: '需要批准', phase: 'blocked', createdAtMs: 7 },
    })
    const cardPush = await waitFor(() => pushes.find((p) => p.type === 'action.card' && p.cardId === 'card-1'), 'action card')
    assert.equal(cardPush.tool, 'pwsh')

    client.close()
    assert.equal(closed, 0, 'intentional close must not trigger main reconnect callback')
  } finally {
    try { client && client.close() } catch { /* ignore */ }
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('V2D2 reconnect resumes after last eventSeq and slash commands map to v2', { skip: !WIN }, async () => {
  __resetCursorMemoryForTests()
  const dir = tmpDir('voidia-desktop-v2d2-')
  const mock = await createMockServer({ autoTurn: false })
  writeEndpoint(dir, mock.pipeName)
  const first = collect()
  let client = await connectOwnerV2(dir, first.onPush, () => {})
  try {
    // 第一条连接期间产生两个 durable 事件；cursor 应记住 2。
    mock.appendEvent('state.patch', { domain: 'tasks', op: 'task.pause', patch: { n: 1 }, receipt: '1', ts: 1 })
    mock.appendEvent('state.patch', { domain: 'tasks', op: 'task.resume', patch: { n: 2 }, receipt: '2', ts: 2 })
    await waitFor(() => first.pushes.filter((p) => p.type === 'state/patch' && p.seq > 0).length >= 2, 'two live patches')
    client.close()
    client = null

    // 断线期间又写 3 个事件；新 snapshot.cursorSeq 设成当前 head=5（故意与旧 cursor 2 不同），
    // 客户端必须用内存里的旧 cursor 2 订阅，才能回放 3/4/5。
    mock.appendEvent('state.patch', { domain: 'tasks', op: 'task.activate', patch: { n: 3 }, receipt: '3', ts: 3 })
    mock.appendEvent('state.patch', { domain: 'memory', op: 'memory.pin', patch: { n: 4 }, receipt: '4', ts: 4 })
    mock.appendEvent('state.patch', { domain: 'model', op: 'model.effort', patch: { n: 5 }, receipt: '5', ts: 5 })
    mock.state.cursorSeq = 5

    const second = collect()
    client = await connectOwnerV2(dir, second.onPush, () => {})
    const subs = mock.received.filter((m) => m.type === 'subscribe')
    assert.equal(subs.length, 2)
    assert.equal(subs[1].afterSeq, 2, 'reconnect must subscribe after last seen eventSeq')
    for (const seq of [3, 4, 5]) {
      assert.ok(second.pushes.some((p) => p.type === 'state/patch' && p.seq === seq), `missed patch ${seq} should replay`)
    }

    // /new → session.new；后续普通消息必须发到新 sessionId。
    assert.equal(await client.sendPrompt('/new'), 's-new-1')
    const newReq = mock.received.find((m) => m.type === 'session.new')
    assert.ok(newReq)
    assert.equal(newReq.expectedEpoch, 1)
    await client.sendPrompt('新会话第一句')
    const turns = mock.received.filter((m) => m.type === 'turn.submit')
    assert.equal(turns[turns.length - 1].sessionId, 's-new-1')

    // /switch → session.switch
    await client.sendPrompt('/switch s-alt')
    const sw = mock.received.find((m) => m.type === 'session.switch')
    assert.equal(sw.sessionId, 's-alt')
    assert.equal(sw.expectedEpoch, 1)

    // /task、/correct、/forget、/effort、/route 走 domain.mutate，且不再是模型输入。
    await client.sendPrompt('/task 核对报告')
    await client.sendPrompt('/dispatch 核对光谱实验报告')
    await client.sendPrompt('/correct f1 新的对象')
    await client.sendPrompt('/forget f1 --yes')
    await client.sendPrompt('/effort low')
    await client.sendPrompt('/route auto')
    const mutates = mock.received.filter((m) => m.type === 'domain.mutate').map((m) => ({ op: m.op, args: m.args }))
    assert.deepEqual(mutates.map((m) => m.op), ['task.create', 'task.dispatch', 'memory.correct', 'memory.forget', 'model.effort', 'model.route'])
    assert.deepEqual(mutates[0].args, { objective: '核对报告' })
    assert.deepEqual(mutates[1].args, { task: '核对光谱实验报告' })
    assert.deepEqual(mutates[2].args, { factId: 'f1', object: '新的对象' })
    assert.deepEqual(mutates[3].args, { ids: ['f1'], confirm: true })
    assert.deepEqual(mutates[4].args, { effort: 'low' })
    assert.deepEqual(mutates[5].args, { mode: 'auto' })
    const preview = {ids:['inactive'],confirm:false}
    assert.equal((await client.purgeHistory(preview)).op, 'sessions.purge')
    assert.deepEqual(mock.received.find(m=>m.op === 'sessions.purge').args, preview)
    assert.equal(mock.received.filter((m) => m.type === 'turn.submit').length, 1, 'slash commands must not become model turns')
  } finally {
    try { client && client.close() } catch { /* ignore */ }
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('V2D2b /model 按服务端 profiles 校验，不再硬编码 deepseek|strata', { skip: !WIN }, async () => {
  __resetCursorMemoryForTests()
  const dir = tmpDir('voidia-desktop-v2d2b-')
  const mock = await createMockServer({ autoTurn: false })
  writeEndpoint(dir, mock.pipeName)
  const { pushes, onPush } = collect()
  const hostText = () => pushes
    .filter((p) => p.type === 'event' && p.kind === 'host')
    .map((p) => p.text)
    .join('')
  let client = await connectOwnerV2(dir, onPush, () => {})
  try {
    await client.sendPrompt('/model')
    assert.match(hostText(), /当前模型预设：deepseek/, `无参应显示当前预设：${hostText()}`)

    await client.sendPrompt('/model nope')
    assert.match(hostText(), /未知模型预设：nope/, `未知预设应给出提示：${hostText()}`)
    assert.match(hostText(), /custom-local/, `未知预设应列出服务端可选值：${hostText()}`)
    assert.equal(mock.received.filter((m) => m.type === 'domain.mutate').length, 0, '未知预设不得下发 mutate')

    await client.sendPrompt('/model custom-local')
    const sel = mock.received.find((m) => m.type === 'domain.mutate')
    assert.ok(sel, '服务端 profiles 里的自定义预设应下发 model.select')
    assert.equal(sel.op, 'model.select')
    assert.deepEqual(sel.args, { profile: 'custom-local' })
  } finally {
    try { client && client.close() } catch { /* ignore */ }
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('V2D2c 补齐 README 全部斜杠能力：task-approve/tasks/budget/step/skill/sandbox/undo/verify-clean/cost/clock/intent/dispatch/sessions prune/forget-session', { skip: !WIN }, async () => {
  __resetCursorMemoryForTests()
  const dir = tmpDir('voidia-desktop-v2d2c-')
  const mock = await createMockServer({ autoTurn: false })
  writeEndpoint(dir, mock.pipeName)
  const { pushes, onPush } = collect()
  const hostText = () => pushes
    .filter((p) => p.type === 'event' && p.kind === 'host')
    .map((p) => p.text)
    .join('\n')
  const client = await connectOwnerV2(dir, onPush, () => {})
  const mutates = () => mock.received.filter((m) => m.type === 'domain.mutate')
  try {
    // 每行 = [输入, 应下发的 domain.mutate op]；只读命令写 null，补全测试仍保证它们出现在 suggestions 里。
    const CASES = [
      ['/task-approve', 'task.approve'], ['/task-approve t1', 'task.approve'], ['/task-bind t1', 'task.bind'],
      ['/tasks', null], ['/tasks --all', null],
      ['/budget {"maxRounds":2}', 'task.budget'], ['/step-retry t1 2', 'task.retry-step'], ['/step-end t1 2 failed', 'task.end-step'],
      ['/skill eval sk-aaaa1111 adopt 演练通过', 'skill.eval'], ['/skill adopt sk-aaaa1111', 'skill.adopt'],
      ['/skill reject sk-aaaa1111 不适用', 'skill.reject'], ['/skill retire sk-aaaa1111 暂退', 'skill.retire'],
      ['/skill restore sk-aaaa1111 恢复', 'skill.restore'],
      ['/sandbox view', 'policy.mode'], ['/mode plan', 'policy.mode'], ['/mode host-full balanced', 'policy.mode'],
      ['/revoke grant-1', 'grant.revoke'],
      ['/undo 2 回滚', 'workspace.undo'], ['/verify-clean --deny src/a.ts --apply', 'task.verify-clean'],
      ['/cost', null], ['/clock', 'clock.run'], ['/clock tick', 'clock.run'], ['/intent cancel i1', 'intent.cancel'],
      ['/dispatch --bg 整理文件', 'bg.submit'], ['/dispatch --relay 继续核对', 'bg.relay'], ['/dispatch 现问现答', 'task.dispatch'],
      ['/bg list', null], ['/bg cancel job-1', 'bg.cancel'],
      ['/sessions prune 30', 'sessions.prune'], ['/forget-session s1 --yes', 'sessions.purge'], ['/persona priestess', 'persona.switch'],
    ]
    for (const [line] of CASES) await client.sendPrompt(line)
    await client.sendPrompt('/skill list')
    await client.sendPrompt('/skill show sk-aaaa1111')
    await client.sendPrompt('/undo')
    await client.sendPrompt('/sandbox')
    await client.sendPrompt('/mode')
    await client.sendPrompt('/policy')
    await client.sendPrompt('/grants')

    const ops = mutates().map((m) => m.op)
    for (const [line, expected] of CASES) {
      if (expected !== null) assert.ok(ops.includes(expected), `${line} 未下发 ${expected}：${ops.join(', ')}`)
    }
    const firstOf = (op) => mutates().find((m) => m.op === op)
    assert.deepEqual(firstOf('task.budget').args, { budget: { maxRounds: 2 } })
    assert.deepEqual(firstOf('task.retry-step').args, { taskId: 't1', stepNo: 2 })
    assert.deepEqual(firstOf('task.end-step').args, { taskId: 't1', stepNo: 2, status: 'failed' })
    assert.deepEqual(firstOf('skill.eval').args, { skillId: 'sk-aaaa1111bbbb2222', expectedRevision: 2, verdict: 'adopt', basis: '演练通过' })
    assert.deepEqual(firstOf('skill.reject').args, { skillId: 'sk-aaaa1111bbbb2222', expectedRevision: 2, reason: '不适用' })
    assert.deepEqual(firstOf('policy.mode').args, { mode: 'plan' })
    assert.ok(mutates().some((m) => m.op === 'policy.mode' && m.args?.mode === 'host-full' && m.args?.approval === 'balanced'))
    assert.deepEqual(firstOf('grant.revoke').args, { grantId: 'grant-1' })
    assert.deepEqual(firstOf('workspace.undo').args, { taskId: 't1', stepNo: 2, reason: '回滚' })
    assert.deepEqual(firstOf('task.verify-clean').args, { raw: '--deny src/a.ts --apply' })
    assert.deepEqual(firstOf('bg.submit').args, { prompt: '整理文件' })
    assert.deepEqual(firstOf('bg.relay').args, { prompt: '继续核对', taskId: 't1' })
    assert.deepEqual(firstOf('task.dispatch').args, { task: '现问现答' })
    assert.deepEqual(firstOf('sessions.prune').args, { days: '30' })
    const purges = mutates().filter((m) => m.op === 'sessions.purge')
    assert.equal(purges.length, 2, 'forget-session --yes 应先取预览再带 fingerprint 确认')
    assert.deepEqual(purges[1].args, { ids: ['s1'], confirm: true, fingerprint: 'fp-1' })

    const text = hostText()
    assert.match(text, /t1\tactive\t归档核对/, 'tasks 应列出任务行')
    assert.match(text, /sk-aaaa1111b\tcandidate\t先读日志/, 'skill list 应列出候选短 id')
    assert.match(text, /何时用：排查失败/, 'skill show 应给出全文')
    assert.match(text, /snap-1\s+step=#1/, 'undo 列表应展示快照锚点')
    assert.match(text, /当前模式：standard/, 'sandbox 无参应展示当前模式')
    assert.match(text, /有效策略：standard/, 'policy 应展示有效策略')
    assert.match(text, /出网白名单：api\.firecrawl\.dev/, 'policy 应展示出网白名单')
    assert.match(text, /grant-1\tnet:example\.test\towner-manual/, 'grants 应列出活跃授权')
    assert.match(text, /累计 \$0\.5000 \/ 上限 \$10\.00/, 'cost 应展示累计与上限')
    assert.match(text, /job-1\trunning\t整理归档/, 'bg list 应列出后台作业')
  } finally {
    try { client && client.close() } catch { /* ignore */ }
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('V2D3 reconnect after epoch change starts from snapshot.cursorSeq', { skip: !WIN }, async () => {
  __resetCursorMemoryForTests()
  const dir = tmpDir('voidia-desktop-v2d3-')
  const mock = await createMockServer({ autoTurn: false })
  writeEndpoint(dir, mock.pipeName)
  let client = await connectOwnerV2(dir, () => {}, () => {})
  try {
    mock.appendEvent('state.patch', { domain: 'tasks', op: 'task.pause', patch: { n: 1 }, receipt: '1', ts: 1 })
    await waitFor(() => mock.state.nextEventSeq >= 1, 'event seq 1')
    client.close()
    client = null
    // 模拟备份恢复后的新 epoch：旧 cursor 必须作废，从新 snapshot.cursorSeq 起订。
    mock.state.epoch = 2
    mock.state.cursorSeq = 1
    mock.appendEvent('state.patch', { domain: 'tasks', op: 'task.resume', patch: { n: 2 }, receipt: '2', ts: 2 }, { sessionId: 's-main', epoch: 2 })
    const second = collect()
    client = await connectOwnerV2(dir, second.onPush, () => {})
    const subs = mock.received.filter((m) => m.type === 'subscribe')
    assert.equal(subs[subs.length - 1].expectedEpoch, 2)
    assert.equal(subs[subs.length - 1].afterSeq, 1, 'invalidated cursor must restart from snapshot cursorSeq')
  } finally {
    try { client && client.close() } catch { /* ignore */ }
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('V2D4 main.cjs 只经 owner-v2.endpoint / owner-v2-client 接入，不再依赖 v1 pipe-client', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8')
  assert.match(mainSrc, /require\('\.\/owner-v2-client\.cjs'\)/)
  assert.equal(mainSrc.includes("require('./pipe-client.cjs')"), false)
  assert.equal(mainSrc.includes('terminal.endpoint'), false)
  assert.match(mainSrc, /owner-v2\.endpoint/)
  assert.match(mainSrc, /connectOwnerV2\(DATA_ROOT/)
  const pixelSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pixel', 'app.js'), 'utf8')
  assert.match(pixelSrc, /case 'approval\.resolved'/)
})

test('launcher checks the current owner v2 pipe, ignoring stale PID and legacy endpoint', async t => {
  const fs = require('node:fs')
  const net = require('node:net')
  const path = require('node:path')
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'voidia-launch-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\voidia-owner-v2-' + require('node:crypto').randomUUID() : path.join(root,'test.sock')
  const server = net.createServer(s=>s.end())
  await new Promise((resolve,reject)=>server.once('error',reject).listen(pipe,resolve))
  t.after(()=>server.close())
  const check = () => require('node:child_process').spawnSync(process.execPath,[require.resolve('../serve-alive.cjs')],{env:{...process.env,VOIDIA_DATA_ROOT:root},windowsHide:true}).status
  const write = (name,p) => fs.writeFileSync(path.join(root,name),JSON.stringify({pid:process.pid,pipe:p}))
  write('owner-v2.endpoint',pipe)
  assert.equal(check(),0)
  write('terminal.endpoint',pipe)
  write('owner-v2.endpoint',pipe+'-gone')
  assert.equal(check(),1)
})
