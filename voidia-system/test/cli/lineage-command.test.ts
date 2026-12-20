/** M5-3 · `voidia lineage show/recompute` owner CLI 的最小接线测试。 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { sha256hex } from '../../src/chain/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { lineageCommand } from '../../src/cli/lineage.ts'
import { makeTmp } from '../support/tmp.ts'

function put(path: string, text: string): string {
  writeFileSync(path, text, 'utf8')
  return sha256hex(Buffer.from(text, 'utf8'))
}

async function captured<T>(fn: () => T | Promise<T>): Promise<{ value: T; logs: string[] }> {
  const old = console.log
  const logs: string[] = []
  console.log = (...args: unknown[]) => { logs.push(args.map((a) => String(a)).join(' ')) }
  try {
    return { value: await fn(), logs }
  } finally {
    console.log = old
  }
}

test('M53-CLI1 lineage show 标 stale，recompute 在隔离分支输出数值 diff', async () => {
  const t = makeTmp('voidia-m53-cli-')
  const ws = join(t.dir, 'ws')
  mkdirSync(join(ws, 'out'), { recursive: true })
  const inputPath = join(ws, 'input.json')
  const scriptPath = join(ws, 'script.js')
  const resultPath = join(ws, 'out', 'result.json')
  const input1 = '{"x":2}\n'
  const inputSha = put(inputPath, input1)
  const scriptSha = put(scriptPath, [
    "const fs = require('node:fs');",
    "const x = JSON.parse(fs.readFileSync('input.json', 'utf8')).x;",
    "fs.mkdirSync('out', { recursive: true });",
    "fs.writeFileSync('out/result.json', JSON.stringify({ value: x * 3 }));",
    '',
  ].join('\n'))
  const oldOut = '{"value":6}'
  const oldSha = put(resultPath, oldOut)
  const db = join(t.dir, 'core.sqlite')
  const ledger = Ledger.open(db)
  try {
    const t0 = ledger.create({ kind: 'owner' }, { title: 'cli', objective: 'lineage cli', acceptance: { kind: 'owner-confirm' } })
    const cur = ledger.activate({ kind: 'owner' }, { id: t0.id, revision: t0.revision })
    ledger.addEvidence({ kind: 'owner' }, { id: cur.id, revision: cur.revision }, {
      artifactPath: resultPath, producedBy: 'cli-sim',
      repro: {
        command: 'node script.js', codeSha256: scriptSha, codePath: 'script.js',
        inputSha256s: { 'input.json': inputSha }, envFingerprint: 'node', seed: 1, tolerance: 1e-9,
        stage: 'chart', params: { factor: 3 },
      },
    })
  } finally { ledger.close() }

  const show1 = await captured(() => lineageCommand(['show', '--db', db, '--workspace', ws, '--json']))
  assert.equal(show1.value, 0)
  const shown1 = JSON.parse(show1.logs.join('\n')) as { nodes: unknown[]; impact: { stale: string[] } }
  assert.equal(shown1.impact.stale.length, 0)
  assert.ok(shown1.nodes.length >= 3)

  put(inputPath, '{"x":4}\n')
  const show2 = await captured(() => lineageCommand(['show', '--db', db, '--workspace', ws, '--json']))
  assert.equal(show2.value, 0)
  const shown2 = JSON.parse(show2.logs.join('\n')) as { impact: { stale: string[] } }
  assert.ok(shown2.impact.stale.includes(oldSha))

  const recomp = await captured(() => lineageCommand([
    'recompute', '--db', db, '--workspace', ws, '--target', oldSha, '--command', 'node script.js', '--timeout-ms', '30000', '--json',
  ]))
  assert.equal(recomp.value, 0)
  const result = JSON.parse(recomp.logs.join('\n')) as { ok: boolean; numericDiffs: Array<{ path: string; newValue: number }>; kept: boolean }
  assert.equal(result.ok, true)
  assert.equal(result.numericDiffs.find((d) => d.path === '$.value')?.newValue, 12)
  assert.equal(result.kept, true)

  const badUsage = await captured(() => lineageCommand(['recompute', '--db', db]))
  assert.equal(badUsage.value, 2)
  t.cleanup()
})
