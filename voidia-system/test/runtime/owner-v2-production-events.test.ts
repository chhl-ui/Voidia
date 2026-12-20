/**
 * Owner Protocol v2 生产接线事件与附件回归套件（OP7–OP11）：
 * - OP7: unhandshaken socket 回退外部 v1；v2 断连即使外部 v1 存在也 fail-closed。
 * - OP8: 真实 chat-serve 进程同时发布 v1/v2 endpoint，并在 v2 stop(S2) 下干净退出。
 * - OP9: turn.submit 附件经 native actor facade 路径域收敛与幂等。
 * - OP10: Owner v2 UI ephemeral：tool call start 早于 settled，以及 owner-wide run/card 广播。
 * - OP11: live approval.pending 携带 fork 分支 branchId，session close 清理 submitDigests。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startRuntime } from '../../src/runtime/start.ts'
import { connectOwnerV2 } from '../../src/runtime/native/owner-v2-client.ts'
import {
  OWNER_V2_ENDPOINT_FILE,
  pipeConnect,
  readOwnerV2Endpoint,
  type OwnerV2EventEnvelope,
  type OwnerV2Frame,
} from '../../src/runtime/native/owner-v2-protocol.ts'
import { startOwnerV2Production } from '../../src/runtime/native/owner-v2-production.ts'
import { makeTmp } from '../support/tmp.ts'
import {
  installNativeScriptedLlm,
  openNativePrimarySession,
  REPO_ROOT,
  waitFor,
  WIN,
} from '../support/owner-v2-production-fixture.ts'
test('OP7 unhandshaken socket defers to external v1 and v2 disconnect with external v1 still fails closed', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op7-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  const outsideDir = join(tmp.dir, 'outside')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  const out1 = join(outsideDir, 'v1-deferred.txt')
  const out2 = join(outsideDir, 'v2-disconnect-ext.txt')

  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  // Register a v1-style approval handler BEFORE startOwnerV2Production to verify prepend precedence.
  let v1Approvals = 0
  const offV1 = (app.ctx as unknown as { on(n: string, fn: (...a: unknown[]) => unknown): () => void }).on(
    'approval/request',
    async (rawReq: unknown, nextRaw: unknown) => {
      const r = rawReq as { callId?: unknown }
      const p = app.approvalBridge.take(String(r?.callId ?? ''))
      if (!p) return (nextRaw as () => unknown)()
      v1Approvals += 1
      app.authority.recordOwnerDecision({
        sessionId: p.sessionId,
        callId: p.callId,
        tool: p.tool,
        capabilities: p.capabilities,
        outcome: 'allowed-once',
      })
      return 'allowed-once'
    },
  )

  installNativeScriptedLlm(app, [
    { toolCalls: [{ id: 'op7-c1', name: 'write', arguments: { file_path: out1, content: 'from-v1' } }] },
    { text: 'v1 handled' },
    { toolCalls: [{ id: 'op7-c2', name: 'write', arguments: { file_path: out2, content: 'should-deny' } }] },
    { text: 'v2 disconnected' },
  ])
  const sid = 'op7-primary'
  await openNativePrimarySession(app, sid, workspace)
  const v2 = startOwnerV2Production({
    app,
    dataRoot,
    hasExternalApprovalOwner: () => true,
  })
  try {
    // 1) Open a raw socket WITHOUT hello handshake: must NOT count as observer; approval defers to v1.
    const rawSock = await pipeConnect(v2.pipeName)
    try {
      await waitFor(() => (v2.server.stats().activeConnections === 1 ? true : undefined), 3_000, 'raw sock connected')
      assert.equal(v2.server.hasObserver(sid), false)
      const agent = (app.ctx as { get(n: string): unknown }).get('agents') as {
        get(id: string): { followup(m: unknown): void; whenIdle(): Promise<void> } | undefined
      }
      agent.get(sid)!.followup({ role: 'user', content: 'trigger v1 approval', source: { kind: 'user' } })
      await agent.get(sid)!.whenIdle()
      assert.equal(v1Approvals, 1, 'unhandshaken socket must defer approval to external v1')
      assert.equal(readFileSync(out1, 'utf8'), 'from-v1')
    } finally {
      rawSock.destroy()
      await waitFor(() => (v2.server.stats().activeConnections === 0 ? true : undefined), 3_000, 'raw sock closed')
    }

    // 2) Handshaken v2 client takes precedence over earlier-registered v1 handler; disconnecting fails closed (no deadlock).
    const client = await connectOwnerV2(v2.pipeName)
    const events: OwnerV2EventEnvelope[] = []
    client.onFrame((f) => {
      if (f.type === 'event') events.push(f.event)
    })
    const hello = await client.hello({ major: 2, minor: 0 })
    assert.equal(v2.server.hasObserver(sid), true)
    await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })
    const t2 = await client.submit({
      sessionId: sid,
      requestId: 'op7-t2',
      expectedEpoch: hello.epoch,
      text: 'trigger v2 approval then disconnect',
    })
    await waitFor(
      () => events.find((e) => e.kind === 'approval.pending' && e.turnId === t2.turnId),
      10_000,
      'op7 approval.pending',
    )
    assert.equal(v1Approvals, 1, 'v2 prepend handler must claim approval ahead of v1')
    client.close()
    await waitFor(() => (v2.server.stats().activeConnections === 0 ? true : undefined), 5_000, 'op7 client closed')

    const client2 = await connectOwnerV2(v2.pipeName)
    const events2: OwnerV2EventEnvelope[] = []
    client2.onFrame((f) => {
      if (f.type === 'event') events2.push(f.event)
    })
    try {
      const h2 = await client2.hello({ major: 2, minor: 0 })
      await client2.subscribe({ afterSeq: 0, expectedEpoch: h2.epoch })
      await waitFor(
        () => events2.find((e) => e.kind === 'turn.completed' && e.turnId === t2.turnId),
        10_000,
        'op7 turn2 completed without deadlock',
      )
      assert.equal(existsSync(out2), false, 'disconnect must fail closed even when external v1 exists')
      assert.equal(v1Approvals, 1)
    } finally {
      client2.close()
    }
  } finally {
    offV1()
    v2.close()
    await app.dispose()
    tmp.cleanup()
  }
})

test('OP8 real chat-serve process publishes both v1 & v2 endpoints and shuts down cleanly on v2 stop(S2)', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op8-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const serveScript = join(REPO_ROOT, 'src', 'cli', 'chat-serve.ts')
  const fixedSid = 'op8-serve-session'
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serveScript], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      VOIDIA_DATA_ROOT: dataRoot,
      VOIDIA_WORKSPACE: workspace,
      VOIDIA_SESSION_ID: fixedSid,
      VOIDIA_DISTILL_ON_EXIT: '0',
      VOIDIA_OWNER_V2: '1',
      VOIDIA_ENGINE: 'native',
      DEEPSEEK_API_KEY: 'sk-op8-dummy',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr?.on('data', (d) => { stderr += String(d) })
  const exitPromise = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code))
  })

  try {
    const v2Ep = await waitFor(() => readOwnerV2Endpoint(dataRoot), 20_000, `owner-v2.endpoint (stderr: ${stderr.slice(-400)})`)
    assert.equal(v2Ep.version, '2.2')
    assert.equal(v2Ep.engine, 'native')
    assert.equal(existsSync(join(dataRoot, 'terminal.endpoint')), true, 'v1 terminal.endpoint must coexist')

    const client = await connectOwnerV2(v2Ep.pipe)
    try {
      const statePatches: OwnerV2EventEnvelope[] = []
      client.onFrame((frame) => {
        if (frame.type === 'event' && frame.event.kind === 'state.patch') statePatches.push(frame.event)
      })
      const hello = await client.hello({ major: 2, minor: 0 })
      assert.ok(hello.visibleSessions.includes(fixedSid), `expected ${fixedSid} in visibleSessions: ${hello.visibleSessions.join(', ')}`)
      const snap = await client.snapshot()
      assert.ok(snap.sessions.some((s) => s.sessionId === fixedSid))

      // v2.1 薄封套走真实 chat-serve 的同一个 owner-query / owner-mutate 处理器。
      const tasksQ = await client.domainQuery({ what: 'tasks' })
      assert.equal(tasksQ.what, 'tasks')
      const tasksData = tasksQ.data as { currentSessionId: string; boundTaskId: string | null; tasks: unknown[] }
      assert.equal(tasksData.currentSessionId, fixedSid)
      assert.equal(tasksData.boundTaskId, null)
      assert.deepEqual(tasksData.tasks, [])
      const xray = await client.domainQuery({ what: 'context.xray' })
      assert.equal(xray.what, 'context.xray')
      assert.equal((xray.data as { sessionId: string }).sessionId, fixedSid)

      // v2.1 session.new / session.switch：新建主人格会话并切回原会话（纯 v2，不经 v1 /new）。
      const created = await client.newSession({ expectedEpoch: hello.epoch })
      assert.equal(created.created, true)
      assert.notEqual(created.sessionId, fixedSid)
      const afterNew = await client.domainQuery({ what: 'tasks' })
      assert.equal((afterNew.data as { currentSessionId: string }).currentSessionId, created.sessionId)
      const snap2 = await client.snapshot()
      assert.ok(snap2.sessions.some((s) => s.sessionId === created.sessionId), 'new session should attach to Owner v2')
      const switchedBack = await client.switchSession({ expectedEpoch: hello.epoch, sessionId: fixedSid })
      assert.deepEqual(switchedBack, { sessionId: fixedSid, switched: true })
      const idempotent = await client.switchSession({ expectedEpoch: hello.epoch, sessionId: fixedSid })
      assert.deepEqual(idempotent, { sessionId: fixedSid, switched: false })
      const afterSwitch = await client.domainQuery({ what: 'tasks' })
      assert.equal((afterSwitch.data as { currentSessionId: string }).currentSessionId, fixedSid)
      await assert.rejects(
        () => client.switchSession({ expectedEpoch: hello.epoch, sessionId: 'no-such-session' }),
        (e: Error & { code?: string }) => e.code === 'session-not-visible',
      )

      await client.subscribe({ afterSeq: hello.highWaterSeq, expectedEpoch: hello.epoch })
      const effort = await client.domainMutate({ op: 'model.effort', args: { effort: 'low' } })
      assert.equal(effort.op, 'model.effort')
      assert.match(effort.receipt, /思考强度/)
      await waitFor(
        () => statePatches.find((e) => e.payload.op === 'model.effort'),
        5000,
        'v2 state.patch event after domain.mutate',
      )
      assert.equal((statePatches.find((e) => e.payload.op === 'model.effort')!.payload.patch as { reasoningEffort?: string }).reasoningEffort, 'low')

      // 真实 chat-serve 子进程已把 workspace 传给 v2.1 附件路径：越界附件必须被拒，不能触达模型。
      const outsideAttachment = join(tmp.dir, 'outside-att.png')
      writeFileSync(
        outsideAttachment,
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
      )
      await assert.rejects(
        () => client.submit({
          sessionId: fixedSid,
          requestId: 'op8-att-outside',
          expectedEpoch: hello.epoch,
          text: '越界附件',
          attachments: [{ path: outsideAttachment, kind: 'image', mimeType: 'image/png' }],
        }),
        (e: Error & { code?: string; message?: string }) =>
          e.code === 'bad-request' && String(e.message).includes('附件被拒绝'),
      )

      const stopRes = await client.stop({ level: 'S2' })
      assert.equal(stopRes.level, 'S2')
    } finally {
      client.close()
    }

    const code = await Promise.race([
      exitPromise,
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 15_000)),
    ])
    assert.equal(code, 0, `chat-serve should exit cleanly with 0 after v2 S2 stop (got ${String(code)}, stderr=${stderr.slice(-400)})`)
    assert.equal(existsSync(join(dataRoot, OWNER_V2_ENDPOINT_FILE)), false, 'owner-v2.endpoint must be cleaned up on exit')
    assert.equal(existsSync(join(dataRoot, 'terminal.endpoint')), false, 'terminal.endpoint must be cleaned up on exit')
  } finally {
    if (child.exitCode === null) {
      try { child.kill() } catch { /* ignore */ }
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 3_000))])
    }
    tmp.cleanup()
  }
})

test('OP9 turn.submit attachments flow through native actor facade with path-domain convergence and idempotency', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op9-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const imagePath = join(workspace, 'dot.png')
  const secondPath = join(workspace, 'dot-copy.png')
  const outsidePath = join(tmp.dir, 'outside.png')
  const dataRootImage = join(dataRoot, 'secret.png')
  for (const p of [imagePath, secondPath, outsidePath, dataRootImage]) writeFileSync(p, png)

  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  const requests: unknown[] = []
  const llm = (app.ctx as { get(name: string): unknown }).get('llm') as {
    setTestResponder(fn: (req: unknown) => AsyncIterable<unknown>): void
  }
  assert.equal(typeof llm?.setTestResponder, 'function')
  llm.setTestResponder(function (req: unknown) {
    requests.push(req)
    return (async function* () {
      yield { type: 'text-delta', text: '看到图片了' }
      yield { type: 'finish', reason: 'stop', usage: { inputTokens: 10, outputTokens: 4 } }
    })()
  })

  const sid = 'op9-primary'
  await openNativePrimarySession(app, sid, workspace)
  // workspace 传入后，production bridge 的所有 turn.submit 走 submitInput（附件路径+纯文本回退）。
  const v2 = startOwnerV2Production({ app, dataRoot, workspace })
  try {
    const client = await connectOwnerV2(v2.pipeName)
    const events: OwnerV2EventEnvelope[] = []
    client.onFrame((frame) => {
      if (frame.type === 'event') events.push(frame.event)
    })
    try {
      const hello = await client.hello({ major: 2, minor: 1 })
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })
      const input = {
        sessionId: sid,
        requestId: 'op9-req-1',
        expectedEpoch: hello.epoch,
        text: '请描述图片',
        attachments: [{
          path: imagePath,
          kind: 'image' as const,
          name: 'dot.png',
          mimeType: 'image/png',
        }],
      }
      const sub = await client.submit(input)
      assert.equal(sub.duplicate, false)
      await waitFor(
        () => events.find((e) => e.kind === 'turn.completed' && e.turnId === sub.turnId),
        10_000,
        'op9 turn.completed',
      )
      assert.equal(requests.length, 1)

      const request = requests[0] as { messages?: Array<{ role?: string; content?: unknown }> }
      const userMessage = request.messages?.find((m) => m.role === 'user' && Array.isArray(m.content))
      assert.ok(userMessage, 'model request should carry structured user content blocks')
      const blocks = userMessage!.content as Array<{
        type?: string
        text?: string
        attachment?: { id?: string; name?: string; mediaType?: string }
      }>
      assert.ok(blocks.some((b) => b.type === 'text' && (b.text ?? '').includes('请描述图片')))
      const imageBlock = blocks.find((b) => b.type === 'image')
      assert.ok(imageBlock, 'expected an image content block in the native model request')
      assert.match(String(imageBlock!.attachment?.id), /^att-[a-f0-9]{20}$/)
      assert.equal(imageBlock!.attachment?.name, 'dot.png')
      assert.equal(imageBlock!.attachment?.mediaType, 'image/png')
      const storedImage = join(dataRoot, 'native-attachments', `${imageBlock!.attachment!.id}.bin`)
      assert.equal(existsSync(storedImage), true)
      assert.deepEqual(readFileSync(storedImage), readFileSync(imagePath))

      // 同一 requestId + 同一附件重试：返回同一回合，不再调用模型。
      const duplicate = await client.submit(input)
      assert.equal(duplicate.duplicate, true)
      assert.equal(duplicate.turnId, sub.turnId)
      assert.equal(requests.length, 1)

      // 同一 requestId 换附件 / 换文本：request-conflict，不新建回合。
      await assert.rejects(
        () => client.submit({
          ...input,
          attachments: [{ path: secondPath, kind: 'image', name: 'dot-copy.png', mimeType: 'image/png' }],
        }),
        (e: Error & { code?: string }) => e.code === 'request-conflict',
      )
      await assert.rejects(
        () => client.submit({ ...input, text: '换一句' }),
        (e: Error & { code?: string }) => e.code === 'request-conflict',
      )
      assert.equal(requests.length, 1)

      // 工作区外与 dataRoot/protectedRoots 内的附件一律拒绝，模型不会被调用。
      for (const [requestId, badPath, badName] of [
        ['op9-req-2', outsidePath, 'outside.png'],
        ['op9-req-3', dataRootImage, 'secret.png'],
      ] as const) {
        await assert.rejects(
          () => client.submit({
            ...input,
            requestId,
            attachments: [{ path: badPath, kind: 'image', name: badName, mimeType: 'image/png' }],
          }),
          (e: Error & { code?: string; message?: string }) =>
            e.code === 'bad-request' && String(e.message).includes('附件被拒绝'),
        )
      }
      assert.equal(requests.length, 1)

      // 未知 branch 的附件请求仍被拒绝（unknown branch）。
      await assert.rejects(
        () => client.submit({ ...input, requestId: 'op9-req-4', branch: 'fork-x' }),
        (e: Error & { code?: string }) => e.code === 'bad-request',
      )
      assert.equal(requests.length, 1)

      // 合法已分叉的非 main 分支允许携带图片附件并走同一路径域收敛。
      const journal = (app.ctx as unknown as { sessionJournal(id: string): import('../../src/runtime/native/journal.ts').SessionJournal }).sessionJournal(sid)
      const doneSeq = journal.events().findLast((e) => e.kind === 'completed')!.seq
      const forked = await client.forkSession({
        sessionId: sid,
        requestId: 'op9-fork-att',
        expectedEpoch: hello.epoch,
        sourceBranch: 'main',
        atSeq: doneSeq,
        newBranchId: 'fork-att',
      })
      assert.equal(forked.branchId, 'fork-att')
      const branchSub = await client.submit({
        ...input,
        requestId: 'op9-req-fork-att',
        branch: 'fork-att',
        text: '分支上看看这张图',
      })
      assert.equal(branchSub.duplicate, false)
      await waitFor(
        () => events.some((e) => e.kind === 'turn.completed' && e.turnId === branchSub.turnId),
        10_000,
        'forked branch attachment turn completed',
      )
      assert.equal(requests.length, 2)
      const lastBranchMsg = ((requests[1] as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? []).find(
        (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b: { type?: string }) => b.type === 'image'),
      )
      assert.ok(lastBranchMsg, 'forked branch request must include image attachment block')
      const branchBlocks = lastBranchMsg!.content as Array<{ type?: string; text?: string }>
      assert.ok(branchBlocks.some((b) => b.type === 'text' && (b.text ?? '').includes('分支上看看这张图')))
      assert.ok(branchBlocks.some((b) => b.type === 'image'))
    } finally {
      client.close()
    }
  } finally {
    v2.close()
    await app.dispose()
    tmp.cleanup()
  }
})

test('OP10 Owner v2 UI ephemeral: tool call start before settled result, plus owner-wide run/card broadcast', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op10-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const outFile = join(workspace, 'op10-write.txt')

  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  installNativeScriptedLlm(app, [
    {
      text: 'writing file',
      toolCalls: [{ id: 'tc-op10-1', name: 'write', arguments: { file_path: outFile, content: 'op10' } }],
    },
    { text: 'done' },
  ])
  const sid = 'op10-primary'
  await openNativePrimarySession(app, sid, workspace)
  const v2 = startOwnerV2Production({ app, dataRoot })
  try {
    const client = await connectOwnerV2(v2.pipeName)
    const durableEvents: OwnerV2EventEnvelope[] = []
    const uiFrames: Array<Extract<OwnerV2Frame, { type: 'ephemeral' }>> = []
    const arrivals: string[] = []
    let synced = false
    client.onFrame((f) => {
      if (f.type === 'event') {
        durableEvents.push(f.event)
        if (f.event.kind === 'effect.settled') arrivals.push(`settled:${String(f.event.payload.effectId ?? '')}`)
      }
      if (f.type === 'ephemeral' && f.kind === 'ui') {
        uiFrames.push(f)
        arrivals.push(`ui:${String(f.payload?.type ?? '')}:${String(f.payload?.callId ?? '')}`)
      }
      if (f.type === 'synced') synced = true
    })
    try {
      const hello = await client.hello({ major: 2, minor: 0 })
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })
      await waitFor(() => (synced ? true : undefined), 5_000, 'op10 synced')

      // Owner-wide broadcast (background/exploration) reaches a handshaken client even
      // though its sessionId is not one of the primary owner sessions.
      v2.emitUi({
        type: 'run.progress', runId: 'op10-run', taskId: 't1', phase: 'running',
        branchCount: 2, completedCount: 1, blockedCount: 0, boardCount: 0, spentUsd: 0.01, updatedAtMs: 7,
      })
      await waitFor(() => uiFrames.find((f) => f.payload?.type === 'run.progress' && f.payload?.runId === 'op10-run'), 3_000, 'run progress ui')
      v2.emitUi({
        type: 'action.card', cardId: 'op10-card', taskId: 't1', sessionId: 'worker-hidden',
        tool: 'pwsh', capabilities: ['tool:pwsh'], reason: '需要批准', phase: 'blocked', createdAtMs: 7,
      })
      await waitFor(() => uiFrames.find((f) => f.payload?.type === 'action.card' && f.payload?.cardId === 'op10-card'), 3_000, 'action card ui')
      assert.ok(uiFrames.every((f) => f.type === 'ephemeral' && f.kind === 'ui'))

      const sub = await client.submit({
        sessionId: sid,
        requestId: 'op10-req-1',
        expectedEpoch: hello.epoch,
        text: 'write op10-write.txt',
      })
      await waitFor(
        () => durableEvents.find((e) => e.kind === 'turn.completed' && e.turnId === sub.turnId),
        10_000,
        'op10 turn.completed',
      )
      const settled = durableEvents.find(
        (e) => e.kind === 'effect.settled' && e.turnId === sub.turnId && e.payload.tool === 'write',
      )
      assert.ok(settled, 'expected effect.settled for write')
      const effectId = String(settled.payload.effectId ?? '')
      assert.notEqual(effectId, '')

      const callFrame = await waitFor(
        () => uiFrames.find((f) => f.payload?.type === 'tool.call' && f.payload?.callId === effectId),
        3_000,
        'tool.call ui keyed by durable effectId',
      )
      assert.equal(callFrame.sessionId, sid)
      assert.equal(callFrame.payload?.name, 'write')
      assert.equal(callFrame.turnId, sub.turnId)
      assert.ok(String(callFrame.payload?.detail ?? '').includes('op10-write.txt'))
      assert.equal((callFrame.payload?.preview as { path?: string } | undefined)?.path, outFile)
      const callAt = arrivals.indexOf(`ui:tool.call:${effectId}`)
      const settledAt = arrivals.indexOf(`settled:${effectId}`)
      assert.ok(callAt >= 0 && settledAt >= 0 && callAt < settledAt, 'tool.call must arrive before effect.settled')

      // A late durable replay still has the authoritative result; ephemeral UI is not replayed.
      assert.equal(readFileSync(outFile, 'utf8'), 'op10')
    } finally {
      client.close()
    }
  } finally {
    v2.close()
    await app.dispose()
    tmp.cleanup()
  }
})

test('OP11 live approval.pending carries forked branchId and session close prunes submitDigests', { skip: !WIN }, async () => {
  const tmp = makeTmp('voidia-op11-')
  const dataRoot = join(tmp.dir, 'data')
  const workspace = join(tmp.dir, 'ws')
  const outsideDir = join(tmp.dir, 'outside')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  const outsideFile = join(outsideDir, 'fork-approved.txt')

  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  installNativeScriptedLlm(app, [
    { text: 'main turn done' },
    { toolCalls: [{ id: 'tc-fk-1', name: 'write', arguments: { file_path: outsideFile, content: 'from-fork' } }] },
    { text: 'fork write done' },
    { text: 'reopened fresh ok' },
  ])
  const sid = 'op11-primary'
  const first = await openNativePrimarySession(app, sid, workspace)
  const v2 = startOwnerV2Production({ app, dataRoot, workspace })
  try {
    const client = await connectOwnerV2(v2.pipeName)
    const events: OwnerV2EventEnvelope[] = []
    client.onFrame((f) => {
      if (f.type === 'event') events.push(f.event)
    })
    try {
      const hello = await client.hello({ major: 2, minor: 0 })
      await client.subscribe({ afterSeq: 0, expectedEpoch: hello.epoch })

      const t1 = await client.submit({
        sessionId: sid,
        requestId: 'op11-shared-req',
        expectedEpoch: hello.epoch,
        text: 'initial main prompt',
      })
      const t1Done = await waitFor(
        () => events.find((e) => e.kind === 'turn.completed' && e.turnId === t1.turnId),
        10_000,
        'op11 main turn.completed',
      )
      const journal = (app.ctx as unknown as { sessionJournal(id: string): { events(): Array<{ kind: string; seq: number; turnId: string }> } }).sessionJournal(sid)
      const completedSeq = journal.events().find((e) => e.kind === 'completed' && e.turnId === t1Done.turnId)!.seq

      const forked = await client.forkSession({
        sessionId: sid,
        requestId: 'op11-fork-req',
        expectedEpoch: hello.epoch,
        sourceBranch: 'main',
        atSeq: completedSeq,
        newBranchId: 'br-fork-appr',
        mode: 'workspace-write',
      })
      assert.equal(forked.branchId, 'br-fork-appr')

      const t2 = await client.submit({
        sessionId: sid,
        requestId: 'op11-fork-turn',
        expectedEpoch: hello.epoch,
        text: 'write outside from fork',
        branch: 'br-fork-appr',
      })
      const pendingEv = await waitFor(
        () => events.find((e) => e.kind === 'approval.pending' && e.turnId === t2.turnId),
        10_000,
        'op11 approval.pending',
      )
      assert.equal(pendingEv.branchId, 'br-fork-appr', 'live approval.pending must carry the forked branchId')

      await client.answerApproval({
        sessionId: sid,
        requestId: 'op11-ans-1',
        expectedEpoch: hello.epoch,
        turnId: t2.turnId,
        approvalId: String(pendingEv.payload.approvalId),
        effectId: String(pendingEv.payload.effectId),
        argsDigest: String(pendingEv.payload.argsDigest),
        allow: true,
      })
      await waitFor(
        () => events.find((e) => e.kind === 'turn.completed' && e.turnId === t2.turnId),
        10_000,
        'op11 fork turn.completed',
      )

      // Close session -> submitDigests for `sid` must be pruned.
      await first.dispose()
      const sqlitePath = join(dataRoot, 'native-sessions', 'op11-primary.sqlite')
      if (existsSync(sqlitePath)) {
        const { rmSync } = await import('node:fs')
        rmSync(sqlitePath, { force: true })
      }
      const agents = (app.ctx as unknown as {
        get(name: string): {
          create(opts: {
            sessionId: string
            meta: { cwd: string }
            agentOptions: { provider: string; model: string }
          }): Promise<{ agent: unknown; dispose(): Promise<void> }>
        }
      }).get('agents')
      await agents.create({
        sessionId: sid,
        meta: { cwd: workspace },
        agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      })

      // Reusing `op11-shared-req` with different text after close+fresh-reopen
      // would throw `request-conflict` from stale in-memory `submitDigests` if not pruned.
      const t3 = await client.submit({
        sessionId: sid,
        requestId: 'op11-shared-req',
        expectedEpoch: hello.epoch,
        text: 'completely different prompt after reopen',
      })
      assert.equal(t3.duplicate, false)
      const reopenedActor = (app.ctx as unknown as {
        sessionActor(id: string): { lookup(reqId: string): { status: string; turnId: string } | undefined }
      }).sessionActor(sid)
      await waitFor(
        () => reopenedActor.lookup('op11-shared-req')?.status === 'completed' ? true : undefined,
        10_000,
        'op11 reopened turn completed',
      )
    } finally {
      client.close()
    }
  } finally {
    v2.close()
    await app.dispose()
    tmp.cleanup()
  }
})
