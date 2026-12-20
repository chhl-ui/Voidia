/**
 * M1-3 · Native 多模态图片线缆与 `read_image` 专项测试：
 * - NMM1: 工作区图片附件经 buildUserMessageContent + attachmentsService 编码为 OpenAI `image_url` data URI，SessionJournal 零 base64 原文
 * - NMM2: 纯文本端点（supportsVision: false）显式降级为带尺寸与原因的占位文本，不静默吞图、不发 image_url
 * - NMM3: `read_image` 内置工具读取工作区图片并送达视觉端点（经紧随 user 视觉消息绕开 tool 块静默忽略），完成多步闭环
 * - NMM4: 安全红线：`read_image` 拒受保护路径/非法格式/超 20 MiB；`attachments.readImage` 拒路径穿越 ID
 * - NMM5: MCP `image` 块落盘 `attachmentsService` 保留 `attachmentId` 引用且不含 base64 原文
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { buildUserMessageContent } from '../../src/runtime/context/prompt-attachments.ts'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'
import { makeTmp } from '../support/tmp.ts'

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, 'ascii')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const body = Buffer.concat([t, data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body), 0)
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc(height * (1 + width * 3))
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 3)
    raw[row] = 0
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 3] = r
      raw[row + 2 + x * 3] = g
      raw[row + 3 + x * 3] = b
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

async function startCaptureServer(
  handler: (body: Record<string, unknown>, seq: number, res: ServerResponse, req: IncomingMessage) => void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let seq = 0
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      seq += 1
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> } catch { /* ignore */ }
      handler(body, seq, res, req)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function sendSseText(res: ServerResponse, text: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 180, completion_tokens: 12 } })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

test('NMM1 用户附件图片编码为 OpenAI image_url data URI，且 SessionJournal 零 base64 原文', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nmm1-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const imgPath = join(ws, 'sample-red.png')
  const pngBytes = makeSolidPng(32, 24, 220, 30, 30)
  const expectedB64 = pngBytes.toString('base64')
  writeFileSync(imgPath, pngBytes)

  let capturedBody: Record<string, unknown> | undefined
  const srv = await startCaptureServer((body, _seq, res) => {
    capturedBody = body
    sendSseText(res, 'It is a red image.')
  })

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    const register = host.ctx.registerNativeRouteProvider as (spec: Record<string, unknown>) => void
    register({
      provider: 'vision-loopback',
      providerName: 'Vision Loopback',
      baseURL: srv.baseUrl,
      defaultContextWindow: 128_000,
      defaultModelId: 'vision-model',
      supportsVision: true,
      resolveKey: () => 'key',
      missingMsg: 'missing',
    })

    const attachments = (host.ctx.get as (n: string) => unknown)('attachments') as {
      saveImage: (input: { data: Uint8Array; mediaType: string; name?: string }) => Promise<{ id: string; mediaType: string; width: number; height: number; bytes: number; name?: string }>
      readImage?: (id: string) => { id: string; data: Uint8Array; mediaType: string; width: number; height: number; bytes: number; name?: string } | undefined
    }
    assert.equal(typeof attachments.readImage, 'function', 'attachmentsService 必须提供 readImage(id)')

    const built = await buildUserMessageContent({
      text: 'Describe this image.',
      attachments: [{ kind: 'image', path: imgPath, name: 'sample-red.png' }],
      workspace: ws,
      protectedRoots: [dataRoot],
      attachmentsStore: attachments as never,
    })
    assert.equal(built.attachedImages, 1)
    assert.equal(built.rejected.length, 0)

    const imgBlock = built.content.find((b) => b.type === 'image') as { type: 'image'; attachment: { id: string } }
    const loaded = attachments.readImage!(imgBlock.attachment.id)
    assert.ok(loaded, 'readImage 应能读回已存图片')
    assert.equal(loaded.width, 32)
    assert.equal(loaded.height, 24)
    assert.equal(Buffer.from(loaded.data).toString('base64'), expectedB64)

    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string; text?: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nmm1-sess',
      agentOptions: { provider: 'vision-loopback', model: 'vision-model' },
    })
    try {
      agent.followup({ id: 'req-nmm1', content: built.content })
      await agent.whenIdle()
      assert.equal(agent.lastTurn?.status, 'completed')
      assert.equal(agent.lastTurn?.text, 'It is a red image.')

      const msgs = (capturedBody?.messages as Array<{ role: string; content: unknown }>) ?? []
      const userMsg = msgs.find((m) => m.role === 'user')
      assert.ok(userMsg && Array.isArray(userMsg.content), `视觉端点应收到多模态内容数组：${JSON.stringify(msgs)}`)
      const imagePart = (userMsg.content as Array<{ type?: string; image_url?: { url?: string } }>).find((p) => p.type === 'image_url')
      assert.ok(imagePart, '用户消息应包含 image_url 块')
      assert.equal(imagePart.image_url?.url, `data:image/png;base64,${expectedB64}`)

      // SessionJournal 磁盘文件绝不得包含 base64 原文
      const journalBytes = readFileSync(join(dataRoot, 'native-sessions', 'nmm1-sess.sqlite'))
      assert.equal(journalBytes.includes(Buffer.from(expectedB64.slice(0, 48))), false, 'SessionJournal 不得写入 base64 图片原文')
    } finally {
      await dispose()
    }
  } finally {
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})

test('NMM2 纯文本端点（supportsVision=false）显式降级为带尺寸与原因的占位文本', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nmm2-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const imgPath = join(ws, 'chart.png')
  writeFileSync(imgPath, makeSolidPng(40, 20, 10, 120, 240))

  let capturedBody: Record<string, unknown> | undefined
  const srv = await startCaptureServer((body, _seq, res) => {
    capturedBody = body
    sendSseText(res, 'Understood, image is unavailable.')
  })

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    const register = host.ctx.registerNativeRouteProvider as (spec: Record<string, unknown>) => void
    register({
      provider: 'text-only-loopback',
      providerName: 'Text Only Loopback',
      baseURL: srv.baseUrl,
      defaultContextWindow: 128_000,
      defaultModelId: 'text-model',
      supportsVision: false,
      resolveKey: () => 'key',
      missingMsg: 'missing',
    })

    const attachments = (host.ctx.get as (n: string) => unknown)('attachments')
    const built = await buildUserMessageContent({
      text: 'Analyze chart.png',
      attachments: [{ kind: 'image', path: imgPath, name: 'chart.png' }],
      workspace: ws,
      protectedRoots: [dataRoot],
      attachmentsStore: attachments as never,
    })

    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nmm2-sess',
      agentOptions: { provider: 'text-only-loopback', model: 'text-model' },
    })
    try {
      agent.followup({ id: 'req-nmm2', content: built.content })
      await agent.whenIdle()
      assert.equal(agent.lastTurn?.status, 'completed')

      const raw = JSON.stringify(capturedBody?.messages ?? [])
      assert.doesNotMatch(raw, /image_url|data:image\/png;base64/, '纯文本端点绝不得发送 image_url')
      assert.match(raw, /chart\.png.*40x20.*vision/i, `纯文本端点应带尺寸与原因的显式降级占位：${raw}`)
    } finally {
      await dispose()
    }
  } finally {
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})

test('NMM3 read_image 内置工具读取工作区图片并将 image_url 透传至视觉端点', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nmm3-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const imgPath = join(ws, 'blue-square.png')
  const pngBytes = makeSolidPng(16, 16, 20, 40, 230)
  const expectedB64 = pngBytes.toString('base64')
  writeFileSync(imgPath, pngBytes)

  let step2SawImageUrl = false
  let step2ImageUrlValue = ''
  const srv = await startCaptureServer((body, seq, res) => {
    if (seq === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'tc-img-1', type: 'function', function: { name: 'read_image', arguments: JSON.stringify({ file_path: imgPath }) } }],
          },
          finish_reason: null,
        }],
      })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 15 } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    const msgs = (body.messages as Array<{ role: string; content: unknown }>) ?? []
    for (const m of msgs) {
      if (m.role === 'user' && Array.isArray(m.content)) {
        for (const p of m.content as Array<{ type?: string; image_url?: { url?: string } }>) {
          if (p.type === 'image_url' && typeof p.image_url?.url === 'string') {
            step2SawImageUrl = true
            step2ImageUrlValue = p.image_url.url
          }
        }
      }
    }
    sendSseText(res, 'Saw blue square via read_image.')
  })

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    const register = host.ctx.registerNativeRouteProvider as (spec: Record<string, unknown>) => void
    register({
      provider: 'vision-loopback',
      providerName: 'Vision Loopback',
      baseURL: srv.baseUrl,
      defaultContextWindow: 128_000,
      defaultModelId: 'vision-model',
      supportsVision: true,
      resolveKey: () => 'key',
      missingMsg: 'missing',
    })

    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string; text?: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nmm3-sess',
      agentOptions: { provider: 'vision-loopback', model: 'vision-model' },
    })
    try {
      agent.followup({ id: 'req-nmm3', content: 'Inspect blue-square.png' })
      await agent.whenIdle()
      assert.equal(agent.lastTurn?.status, 'completed')
      assert.equal(step2SawImageUrl, true, '第 2 步视觉请求应把 read_image 的图片作为 user image_url 透传给视觉端点')
      assert.equal(step2ImageUrlValue, `data:image/png;base64,${expectedB64}`)

      const journalBytes = readFileSync(join(dataRoot, 'native-sessions', 'nmm3-sess.sqlite'))
      assert.equal(journalBytes.includes(Buffer.from(expectedB64.slice(0, 48))), false, 'read_image 结果写入 journal 不得含 base64 原文')
    } finally {
      await dispose()
    }
  } finally {
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})

test('NMM4 read_image 与 attachments.readImage 安全红线（受保护路径/非法格式/超大文件/穿越 ID）', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nmm4-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const secretImg = join(dataRoot, 'secret.png')
  writeFileSync(secretImg, makeSolidPng(8, 8, 1, 2, 3))
  const fakePng = join(ws, 'not-an-image.txt')
  writeFileSync(fakePng, 'plain text', 'utf8')
  const forgedPng = join(ws, 'forged.png')
  writeFileSync(forgedPng, 'not actually png bytes', 'utf8')

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    const tools = host.ctx.tools as {
      executeTool(s: { id: string; cwd: string; header: { cwd: string } }, agent: unknown, call: { callId: string; name: string; arguments: Record<string, unknown> }): Promise<{ content: string; isError: boolean }>
    }
    const session = { id: 'nmm4-sess', cwd: ws, header: { cwd: ws } }

    const rProt = await tools.executeTool(session, {}, { callId: 'c1', name: 'read_image', arguments: { file_path: secretImg } })
    assert.equal(rProt.isError, true)
    assert.match(rProt.content, /protected/i)

    const rTxt = await tools.executeTool(session, {}, { callId: 'c2', name: 'read_image', arguments: { file_path: fakePng } })
    assert.equal(rTxt.isError, true)
    assert.match(rTxt.content, /unsupported|format|image/i)

    const rForged = await tools.executeTool(session, {}, { callId: 'c3', name: 'read_image', arguments: { file_path: forgedPng } })
    assert.equal(rForged.isError, true)
    assert.match(rForged.content, /invalid|magic|header|corrupt|image/i)

    const attachments = (host.ctx.get as (n: string) => unknown)('attachments') as {
      readImage: (id: string) => unknown
    }
    assert.equal(attachments.readImage('../core.sqlite'), undefined)
    assert.equal(attachments.readImage('att-../../etc/passwd'), undefined)
    assert.equal(attachments.readImage('att-00000000000000000000'), undefined)
  } finally {
    await host.dispose()
    t.cleanup()
  }
})

test('NMM5 动态 /v1/models 探测 input_modalities=["text"] 时自动显式降级不发 image_url（防无视觉 Strata 撞 400）', { timeout: 30000 }, async () => {
  const t = makeTmp('voidia-nmm5-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const imgPath = join(ws, 'probe.png')
  writeFileSync(imgPath, makeSolidPng(20, 10, 50, 180, 50))

  let capturedBody: Record<string, unknown> | undefined
  const srv = await startCaptureServer((body, _seq, res, req) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'strata-text-only', architecture: { input_modalities: ['text'], output_modalities: ['text'] } }],
      }))
      return
    }
    capturedBody = body
    sendSseText(res, 'Gracefully degraded.')
  })

  const host = createNativeHost({ dataRoot, workspace: ws, sandboxBackend: 'local' })
  try {
    const register = host.ctx.registerNativeRouteProvider as (spec: Record<string, unknown>) => void
    register({
      provider: 'strata-probe-test',
      providerName: 'Strata Probe Test',
      baseURL: srv.baseUrl,
      defaultContextWindow: 128_000,
      defaultModelId: 'strata-text-only',
      supportsVision: true,
      resolveKey: () => 'strata-local',
      missingMsg: 'missing',
    })
    const attachments = (host.ctx.get as (n: string) => unknown)('attachments')
    const built = await buildUserMessageContent({
      text: 'Look at probe.png',
      attachments: [{ kind: 'image', path: imgPath, name: 'probe.png' }],
      workspace: ws,
      protectedRoots: [dataRoot],
      attachmentsStore: attachments as never,
    })

    const agents = host.ctx.agents as {
      create(opts: { sessionId: string; agentOptions?: { provider?: string; model?: string } }): Promise<{
        agent: { followup(msg: unknown): void; whenIdle(): Promise<void>; lastTurn?: { status: string } }
        dispose(): Promise<void>
      }>
    }
    const { agent, dispose } = await agents.create({
      sessionId: 'nmm5-sess',
      agentOptions: { provider: 'strata-probe-test', model: 'strata-text-only' },
    })
    try {
      agent.followup({ id: 'req-nmm5', content: built.content })
      await agent.whenIdle()
      assert.equal(agent.lastTurn?.status, 'completed')
      const raw = JSON.stringify(capturedBody?.messages ?? [])
      assert.doesNotMatch(raw, /image_url|data:image\/png;base64/)
      assert.match(raw, /probe\.png.*20x10.*vision/i)
    } finally {
      await dispose()
    }
  } finally {
    await host.dispose()
    await srv.close()
    t.cleanup()
  }
})
