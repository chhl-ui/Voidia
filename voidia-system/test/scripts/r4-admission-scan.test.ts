/** R4 admission · full-channel token scan reports every surface without echoing the token. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { makeTmp } from '../support/tmp.ts'
// @ts-expect-error — plain .mjs runner helper; not a product API
import { scanAdmissionArtifacts } from '../../scripts/lib/r4-admission-scan.mjs'

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function write(path: string, text: string): void { writeFileSync(path, text, 'utf8') }

function fixture(root: string, leak: boolean): void {
  const token = leak ? TOKEN : 'absent-token-value'
  const data = join(root, 'data-root')
  mkdirSync(join(root, 'audit'), { recursive: true })
  mkdirSync(join(root, 'export'), { recursive: true })
  mkdirSync(join(root, 'workspace', 'out'), { recursive: true })
  mkdirSync(join(root, 'voidia-spill'), { recursive: true })
  mkdirSync(join(data, 'native-sessions'), { recursive: true })
  write(join(root, 'audit', 'model-requests.jsonl'), JSON.stringify({ seq: 1, toolNames: ['zemax_readonly'], body: token }) + '\n')
  write(join(root, 'data-root', 'serve.log'), `log ${token}\n`)
  write(join(root, 'electron.log'), `desktop ${token}\n`)
  write(join(root, 'workspace', 'out', 'report.md'), `report ${token}\n`)
  write(join(root, 'voidia-spill', 'x.txt'), `spill ${token}\n`)
  write(join(root, 'export', 'archive.txt'), `export ${token}\n`)
  write(join(root, 'run.json'), JSON.stringify({ ok: true }))
  const native = new DatabaseSync(join(data, 'native-sessions', 's.sqlite'))
  native.exec('create table session_events(seq integer primary key, kind text not null); create table payloads(seq integer primary key, payload text not null)')
  native.prepare('insert into session_events values (1, ?)').run('observation')
  native.prepare('insert into payloads values (1, ?)').run(JSON.stringify({ receipt: `receipt ${token}` }))
  native.close()
  const owner = new DatabaseSync(join(data, 'owner-v2.sqlite'))
  owner.exec('create table owner_events(event_seq integer primary key, payload_json text not null)')
  owner.prepare('insert into owner_events values (1, ?)').run(JSON.stringify({ text: `desktop ${token}` }))
  owner.close()
  if (leak) write(join(data, 'raw.dat'), token)
}

test('R4-SCAN1 全通道零命中：模型请求/回执/桌面事件/日志/SQLite/spill/导出/工作区全部计入', () => {
  const t = makeTmp('voidia-r4-scan-ok-')
  try {
    fixture(t.dir, false)
    const r = scanAdmissionArtifacts({ outDir: t.dir, tokens: [{ label: 'fake', value: TOKEN }] })
    assert.equal(r.ok, true)
    assert.equal(r.hits.length, 0)
    for (const channel of ['model-request', 'desktop-event', 'log', 'sqlite', 'spill', 'export', 'workspace', 'report']) {
      assert.ok(r.channels[channel].files > 0, `${channel} should have been scanned`)
    }
    assert.ok(r.channels.receipt.scanned > 0)
    assert.equal(r.modelRequests.requests, 1)
    assert.deepEqual(r.modelRequests.advertisedToolSets[0], ['zemax_readonly'])
    assert.equal(r.exportPresent, true)
  } finally { t.cleanup() }
})

test('R4-SCAN2 任一通道检出即失败；报告只给标签/计数/路径，不回显 token', () => {
  const t = makeTmp('voidia-r4-scan-bad-')
  try {
    fixture(t.dir, true)
    const r = scanAdmissionArtifacts({ outDir: t.dir, tokens: [{ label: 'fake', value: TOKEN }] })
    assert.equal(r.ok, false)
    const channels = new Set(r.hits.map((h: { channel: string }) => h.channel))
    for (const channel of ['model-request', 'receipt', 'desktop-event', 'log', 'sqlite', 'spill', 'export', 'workspace']) {
      assert.ok(channels.has(channel), `hit should be reported on ${channel}, got ${[...channels]}`)
    }
    assert.ok(r.hits.every((h: { label: string; count: number }) => h.label === 'fake' && h.count > 0))
    const text = JSON.stringify(r)
    assert.equal(text.includes(TOKEN), false, 'scan report must never echo the token')
  } finally { t.cleanup() }
})
