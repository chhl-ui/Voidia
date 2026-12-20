import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createComputerUse } from '../../src/runtime/tools/computer-use.ts'
import { readCuaFrames, verifiedBundle } from '../../src/runtime/execution/cua-windows.ts'
import { Readable } from 'node:stream'
import { makeTmp } from '../support/tmp.ts'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

test('CU4 invalid executable payload never runs', () => {
  const tmp = makeTmp()
  try {
    writeFileSync(join(tmp.dir, 'dsh-cua-windows.exe'), '{"schemaVersion":1}')
    assert.throws(() => verifiedBundle(tmp.dir), /integrity/)
  } finally { tmp.cleanup() }
})

function fixture() {
  let closed = 0
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const use = createComputerUse({
    open: () => ({
      async request(method, params) {
        calls.push({ method, params })
        switch (method) {
          case 'listApps': return [{ id: 'C:\\Tools\\test.exe', name: 'Test', isRunning: true }]
          case 'getApp': return { appHandle: 'secret', running: true, applicationIcon: 'icon' }
          case 'listWindows': return [{ windowId: 'w', title: 'sample', bounds: { width: 1, height: 1 } }]
          case 'getState': return { windowId: 'w', snapshotId: 's', tree: 'button e1', appHandle: 'secret' }
          case 'screenshot': return { windowId: 'w', mimeType: 'image/png', data: png.toString('base64'), pixelWidth: 1, pixelHeight: 1 }
          default: return { dispatched: true }
        }
      },
      async dispose() { closed++ },
    }),
    attachments: { async saveImage({ data, mediaType }) {
      assert.deepEqual(Buffer.from(data), png)
      return { id: 'att-12345678901234567890', mediaType, height: 1, width: 1, bytes: data.length }
    } },
    markExternal() {},
  })
  const run = (method: string, args: object = {}) => use.execute('main', { method, ...args })
  const select = async () => {
    const apps = await run('listApps')
    assert.doesNotMatch(apps, /test\.exe/)
    const app = JSON.parse(apps)[0].app
    const windows = await run('listWindows', { app })
    assert.doesNotMatch(windows, /secret|icon/)
    return { app, windowId: JSON.parse(windows)[0].windowId }
  }
  return { use, run, select, calls, closed: () => closed }
}

test('CU5 opaque session scope, explicit window, read-only and strict methods', async t => {
  const { use, run, select, calls, closed } = fixture()
  t.after(() => use.dispose())
  const target = await select()
  assert.equal(calls[1]!.params.selector, 'C:\\Tools\\test.exe')
  const input = { ...target, method: 'typeText', text: 'hello' }
  assert.match(use.describe('main', input, 'workspace-write'), /Test.*sample.*hello/)
  assert.match(use.describe('main', { ...input, text: '  ' }, 'workspace-write'), /"  "/)
  assert.match(use.describe('main', { ...input, text: 'a\u202eb' }, 'workspace-write'), /a\\u202eb/)
  assert.throws(() => use.describe('main', input, 'read-only'), /read-only/)
  assert.throws(() => use.describe('other', input, 'workspace-write'), /app/)
  assert.throws(() => use.describe('main', { ...input, windowId: 'bad' }, 'workspace-write'), /window/)
  for (const bad of [
    { method: 'getApp', selector: 'cmd.exe' }, { method: 'findApps', query: 'C:\\Tools\\test.exe' },
    { ...input, useSystemInput: true }, { ...input, appHandle: 'secret' }, { ...input, method: 'paste' },
    { ...target, method: 'pressKey', key: 'R', modifiers: ['win'] },
    { ...target, method: 'click', x: -1, y: 1 }, { method: 'getState', app: target.app },
  ]) assert.throws(() => use.describe('main', bad, 'workspace-write'))
  assert.equal(calls.length, 3)
  await run('typeText', { ...target, text: 'hello' })
  assert.deepEqual(calls.at(-1), { method: 'typeText', params: { appHandle: 'secret', windowId: 'w', text: 'hello' } })
  await use.release('main')
  assert.equal(closed(), 1)
  await assert.rejects(run('getState', target), /app/)
})

test('CU6 single-use observations, screenshot attachment and bounded pointer coordinates', async t => {
  const { use, run, select, calls } = fixture()
  t.after(() => use.dispose())
  const target = await select()
  const element = { ...target, snapshotId: 's', elementId: 'e1' }
  await assert.rejects(run('invoke', element), /getState/)
  const state = await run('getState', target)
  assert.match(state, /button e1/)
  assert.doesNotMatch(state, /secret/)
  await run('invoke', element)
  await assert.rejects(run('invoke', element), /getState/)
  const point = { ...target, x: 0, y: 0 }
  await assert.rejects(run('click', point), /screenshot/)
  const shot = await run('screenshot', target)
  assert.match(shot, /\[voidia:image id=att-12345678901234567890/)
  assert.doesNotMatch(shot, /iVBOR/)
  await assert.rejects(run('click', { ...point, x: 1 }), /bounds/)
  await run('click', point)
  assert.deepEqual(calls.at(-1)!.params, { appHandle: 'secret', windowId: 'w', x: 0, y: 0 })
  await assert.rejects(run('click', point), /screenshot/)
  const ctrl = new AbortController()
  ctrl.abort()
  await assert.rejects(use.execute('main', { method: 'listApps' }, ctrl.signal), /abort/i)
  assert.equal(calls.at(-1)!.method, 'click')
})

test('CU7 pipe framing handles split UTF-8, coalesced lines, partial EOF and oversized data', async () => {
  const bytes = Buffer.from('{"a":"界"}\n{"b":2}\n')
  const frames = readCuaFrames(Readable.from([bytes.subarray(0, 7), bytes.subarray(7)]), 32)
  const received = []
  for await (const frame of frames) received.push(frame)
  assert.deepEqual(received, [{ a: '界' }, { b: 2 }])
  for (const bad of ['{"x":', '123456789', '[]\n', 'null\n']) {
    await assert.rejects(readCuaFrames(Readable.from([Buffer.from(bad)]), 8).next())
  }
})

test('CU8 failure after dispatch closes the channel with no automatic replay', async () => {
  const calls: string[] = []
  let marked = 0
  const use = createComputerUse({
    open: () => ({
      async request(method) {
        calls.push(method)
        if (method === 'listApps') return [{ id: 'test', name: 'example', isRunning: true }]
        if (method === 'getApp') return { appHandle: 'h', running: true }
        if (method === 'listWindows') return [{ windowId: 'w', title: 'fixture' }]
        throw Error('disconnected')
      },
      async dispose() { calls.push('dispose') },
    }),
    markExternal: () => { marked++ },
    attachments: { async saveImage() { throw Error('not used') } },
  })
  try {
    const [{ app }] = JSON.parse(await use.execute('sid', { method: 'listApps' }))
    await use.execute('sid', { method: 'listWindows', app })
    const input = { method: 'typeText', app, windowId: 'w', text: 'hello' }
    await assert.rejects(use.execute('sid', input), /disconnected/)
    await assert.rejects(use.execute('sid', input), /app/)
    assert.deepEqual(calls, ['listApps', 'getApp', 'listWindows', 'typeText', 'dispose'])
    assert.equal(marked, 2)
  } finally { await use.dispose() }
})
