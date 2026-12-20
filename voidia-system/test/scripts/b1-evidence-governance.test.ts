/**
 * R0 收口 · 历史证据目录 OS 级访问限制 + 对外脱敏副本。
 * 只在 os.tmpdir() 独立目录里做 ACL/导出实验，不触碰真实证据；真实治理由
 * scripts/restrict-b1-evidence-acl.mjs 与 scripts/export-b1-evidence-redacted.mjs 执行。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { makeTmp } from '../support/tmp.ts'
import {
  ADMINISTRATORS_SID,
  SYSTEM_SID,
  auditAclLock,
  collectKnownTokens,
  createRedactedEvidenceExport,
  digestSourceTree,
  inspectAclTree,
  lockEvidenceAcl,
  scanForSecrets,
} from '../../scripts/lib/b1-evidence-governance.mjs'

const FULL_CONTROL = 2032127
const TOKEN = 'f'.repeat(64)

test('R0-T8 ACL 锁定：断继承后只剩 SYSTEM/Administrators/当前用户，结构化读回通过', (t) => {
  if (process.platform !== 'win32') { t.skip('Windows ACL only'); return }
  const tmp = makeTmp('voidia-r0-acl-')
  try {
    mkdirSync(join(tmp.dir, 'sub'))
    writeFileSync(join(tmp.dir, 'sub', 'a.txt'), 'hello')
    writeFileSync(join(tmp.dir, 'b.txt'), 'world')
    const before = inspectAclTree(tmp.dir)
    assert.equal(before.length, 4, 'root + sub + 2 files')
    assert.ok(before.every((item: { rules: { inherited: boolean }[] }) => item.rules.every((r) => r.inherited)), '锁定前继承 ACE 仍在')

    const report = lockEvidenceAcl(tmp.dir)
    assert.equal(report.ok, true)
    assert.equal(report.rootProtected, true)

    const after = inspectAclTree(tmp.dir)
    const allowed = new Set([SYSTEM_SID, ADMINISTRATORS_SID, report.currentUserSid])
    for (const item of after) {
      assert.deepEqual(
        [...new Set(item.rules.map((r: { sid: string }) => r.sid))].sort(),
        [...allowed].sort(),
        `只允许 SYSTEM/Administrators/当前用户: ${item.relative}`,
      )
      assert.ok(item.rules.every((r: { type: number }) => r.type === 0), '不留下 Deny ACE')
      assert.ok(item.rules.every((r: { rights: number }) => r.rights === FULL_CONTROL), '残留规则为 FullControl')
      assert.equal(item.rules.some((r: { sid: string }) => r.sid === 'S-1-5-11' || r.sid === 'S-1-5-32-545' || r.sid === 'S-1-1-0'), false)
    }
    const root = after.find((item: { relative: string }) => item.relative === '')
    const children = after.filter((item: { relative: string }) => item.relative !== '')
    assert.ok(root)
    assert.ok(children.length > 0)
    assert.equal(root.protected, true, '根目录必须断继承')
    assert.ok(root.rules.every((r: { inherited: boolean }) => r.inherited === false))
    assert.ok(children.every((item: { rules: { inherited: boolean }[] }) => item.rules.every((r) => r.inherited)))
    assert.equal(readFileSync(join(tmp.dir, 'sub', 'a.txt'), 'utf8'), 'hello', '所有者仍可读')
    const audit = auditAclLock(tmp.dir)
    assert.equal(audit.ok, true)
    assert.equal(audit.itemCount, 4)
  } finally { tmp.cleanup() }
})

test('R0-T9 脱敏导出：迁移已知 token、断言零命中、保护源树、拒绝覆盖/写进源目录', () => {
  const tmp = makeTmp('voidia-r0-export-')
  try {
    const src = join(tmp.dir, 'evidence')
    const out = join(tmp.dir, 'redacted')
    mkdirSync(join(src, 'data-root', 'native-sessions'), { recursive: true })
    const db = new DatabaseSync(join(src, 'data-root', 'native-sessions', 'b1-optical-20261215.sqlite'))
    try {
      db.exec('create table session_events(seq integer primary key, kind text); create table payloads(seq integer primary key, payload text)')
      db.prepare('insert into session_events(seq, kind) values(1, ?)').run('observation')
      db.prepare('insert into payloads(seq, payload) values(1, ?)').run(JSON.stringify({
        receipt: JSON.stringify({ host: '127.0.0.1', port: 1, token: TOKEN }),
      }))
    } finally { db.close() }

    writeFileSync(join(src, 'replay-summary.json'), JSON.stringify({
      generatedAt: '2026-12-15T05:06:37.971Z',
      sourceRoot: src,
      rawHistoricalEvidenceUnchanged: true,
      leakForTest: `token=${TOKEN}`,
      runs: { 'run1-success': { attempts: 1 } },
      failedRuns: [],
      observations: { duplicateRunJsonOnlyAttempt1And2: true },
    }))
    writeFileSync(join(src, 'baseline.json'), JSON.stringify({ answer: 42, token: TOKEN }))
    writeFileSync(join(src, 'verification.json'), JSON.stringify({ ok: true, note: `Bearer ${TOKEN}` }))
    mkdirSync(join(src, 'run1-success', 'workspace', 'out'), { recursive: true })
    writeFileSync(join(src, 'run1-success', 'REPORT.md'), `# REPORT\n${TOKEN}\n`)
    writeFileSync(join(src, 'run1-success', 'verification.json'), JSON.stringify({ allPassed: true }))
    writeFileSync(join(src, 'run1-success', 'workspace', 'out', 'result.json'), JSON.stringify({ passed: true }))
    writeFileSync(join(src, 'run1-success', 'workspace', 'out', 'report.md'), '# report\n')

    const before = digestSourceTree(src)
    assert.equal(before.fileCount, 8)
    assert.deepEqual(collectKnownTokens(src), [TOKEN])
    const hits = scanForSecrets(`{"token":"${TOKEN}"} Bearer ${TOKEN}`, [TOKEN])
    assert.equal(hits.knownTokenHits, 2)
    assert.ok(hits.patternHits >= 1)

    const result = createRedactedEvidenceExport({
      sourceRoot: src, outRoot: out, aclReport: { ok: true, fixture: true },
      now: new Date('2026-12-16T00:00:00.000Z'),
    })
    assert.equal(result.ok, true)
    assert.equal(result.knownTokenCount, 1)
    assert.equal(result.secretScan.ok, true)
    assert.equal(result.secretScan.knownTokenHits, 0)
    assert.equal(result.secretScan.patternHits, 0)

    const exportedFiles = digestSourceTree(out).files
    assert.ok(exportedFiles.some((f: { path: string }) => f.path === 'summary.json'))
    for (const f of exportedFiles) {
      const text = readFileSync(join(out, f.path), 'utf8')
      assert.equal(text.includes(TOKEN), false, `导出文件不得含已知 token: ${f.path}`)
    }
    const summaryText = readFileSync(join(out, 'summary.json'), 'utf8')
    assert.equal(summaryText.includes(TOKEN), false)
    assert.match(summaryText, /\[REDACTED\]/)
    const summary = JSON.parse(summaryText)
    assert.equal(summary.runs['run1-success'].attempts, 1)
    const baseline = readFileSync(join(out, 'artifacts', 'baseline.json'), 'utf8')
    assert.equal(baseline.includes(TOKEN), false)
    assert.match(baseline, /\[REDACTED\]/)
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
    assert.equal(manifest.source.digest, before.digest)
    assert.equal(manifest.files.some((f: { path: string }) => f.path === 'summary.json'), true)
    assert.equal(manifest.files.some((f: { path: string }) => f.path === 'secret-scan.json'), true)
    assert.equal(manifest.files.some((f: { path: string }) => f.path === 'manifest.json'), false)
    const scan = JSON.parse(readFileSync(join(out, 'secret-scan.json'), 'utf8'))
    assert.equal(scan.ok, true)
    assert.equal(scan.knownTokenHits, 0)
    assert.equal(scan.patternHits, 0)
    assert.equal(scan.filesScanned, exportedFiles.filter((f: { path: string }) => f.path !== 'manifest.json').length)

    assert.equal(digestSourceTree(src).digest, before.digest, '导出前后源树逐字节未变')
    assert.throws(() => createRedactedEvidenceExport({ sourceRoot: src, outRoot: out, aclReport: { ok: true } }), /already exists|EXPORT_DIR_EXISTS/i)
    assert.throws(() => createRedactedEvidenceExport({ sourceRoot: src, outRoot: join(src, 'export'), aclReport: { ok: true } }), /inside|within/i)
    assert.equal(existsSync(join(src, 'export')), false, '拒绝把导出写进源证据树')
  } finally { tmp.cleanup() }
})
