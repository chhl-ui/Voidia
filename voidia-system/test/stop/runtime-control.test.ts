import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { connectControl } from '../../src/stop/runtime-control.ts'
import { encode, lineParser } from '../../src/supervisor/protocol.ts'

test('connectControl strips env vars immediately and rejects when missing', async () => {
  const prevPipe = process.env.VOIDIA_CONTROL_PIPE
  const prevToken = process.env.VOIDIA_CONTROL_TOKEN
  delete process.env.VOIDIA_CONTROL_PIPE
  delete process.env.VOIDIA_CONTROL_TOKEN
  try {
    await assert.rejects(() => connectControl({ onStop: async () => ({}) }), /VOIDIA_CONTROL_PIPE/)
  } finally {
    if (prevPipe !== undefined) process.env.VOIDIA_CONTROL_PIPE = prevPipe
    if (prevToken !== undefined) process.env.VOIDIA_CONTROL_TOKEN = prevToken
  }
})

test('connectControl deletes env, sends hello/stop ack, survives post-connect pipe reset and clears heartbeat', async () => {
  const pipeName = process.platform === 'win32'
    ? `\\\\.\\pipe\\voidia-ctrl-test-${process.pid}-${Date.now()}`
    : `/tmp/voidia-ctrl-test-${process.pid}-${Date.now()}.sock`
  const received: Array<Record<string, unknown>> = []
  let serverSock: import('node:net').Socket | undefined
  let resolveHello: () => void = () => {}
  const helloArrived = new Promise<void>((r) => { resolveHello = r })
  let resolveStopped: () => void = () => {}
  const stoppedArrived = new Promise<void>((r) => { resolveStopped = r })

  const server = createServer((sock) => {
    serverSock = sock
    sock.on('data', lineParser(
      (msg) => {
        const m = msg as Record<string, unknown>
        received.push(m)
        if (m.type === 'hello') resolveHello()
        if (m.type === 'stopped') resolveStopped()
      },
      () => {},
    ))
  })
  await new Promise<void>((resolve) => server.listen(pipeName, resolve))

  const prevPipe = process.env.VOIDIA_CONTROL_PIPE
  const prevToken = process.env.VOIDIA_CONTROL_TOKEN
  const prevHb = process.env.VOIDIA_HEARTBEAT_MS
  process.env.VOIDIA_CONTROL_PIPE = pipeName
  process.env.VOIDIA_CONTROL_TOKEN = 'secret-token-123'
  process.env.VOIDIA_HEARTBEAT_MS = '25'

  const uncaught: unknown[] = []
  const onUncaught = (err: unknown) => uncaught.push(err)
  process.on('uncaughtException', onUncaught)

  let client: { close(): void } | undefined
  try {
    client = await connectControl({
      onStop: async (level) => ({ ok: true, level }),
    })
    assert.equal(process.env.VOIDIA_CONTROL_PIPE, undefined, 'pipe env must be deleted')
    assert.equal(process.env.VOIDIA_CONTROL_TOKEN, undefined, 'token env must be deleted')

    await helloArrived
    assert.equal(received[0]?.type, 'hello')
    assert.equal(received[0]?.token, 'secret-token-123')

    serverSock!.write(encode({ type: 'stop', id: 'stop-1', level: 'S1' }))
    await stoppedArrived
    const stoppedMsg = received.find((m) => m.type === 'stopped')
    assert.deepEqual(stoppedMsg, { type: 'stopped', id: 'stop-1', report: { ok: true, level: 'S1' } })

    // Simulate abrupt post-connect drop — must NOT throw unhandled error event and must clear heartbeat.
    serverSock!.destroy()
    await new Promise((r) => setTimeout(r, 80))
    const heartbeatsAfterDrop = received.filter((m) => m.type === 'heartbeat').length
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(received.filter((m) => m.type === 'heartbeat').length, heartbeatsAfterDrop, 'heartbeat must stop after pipe close')
    client.close()
    assert.deepEqual(uncaught, [], 'post-connect pipe drop must not trigger uncaught error')
  } finally {
    client?.close()
    serverSock?.destroy()
    process.off('uncaughtException', onUncaught)
    if (prevPipe !== undefined) process.env.VOIDIA_CONTROL_PIPE = prevPipe
    else delete process.env.VOIDIA_CONTROL_PIPE
    if (prevToken !== undefined) process.env.VOIDIA_CONTROL_TOKEN = prevToken
    else delete process.env.VOIDIA_CONTROL_TOKEN
    if (prevHb !== undefined) process.env.VOIDIA_HEARTBEAT_MS = prevHb
    else delete process.env.VOIDIA_HEARTBEAT_MS
    server.close()
  }
})
