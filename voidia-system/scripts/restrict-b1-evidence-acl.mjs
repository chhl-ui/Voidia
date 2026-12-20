#!/usr/bin/env node
/**
 * R0 收口 · 把历史 B1 证据根目录锁定为仅 SYSTEM / Administrators / 当前用户可读。
 *
 * - 固定目标：C:/voidia-benchmark/b1-optical-20261215（不接受任意路径，避免误伤）。
 * - 只改 ACL：根目录断继承，授予三个 SID (OI)(CI)F；子项原本全部是继承 ACE，自动跟随。
 * - 不写任何历史日志 / SQLite；结构化读回逐项校验后把报告写 --report=<file>。
 * - 已处于锁定状态时为只读幂等返回。
 *
 * 用法：node scripts/restrict-b1-evidence-acl.mjs [--report=<path>]
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DEFAULT_B1_EVIDENCE_ROOT, lockEvidenceAcl } from './lib/b1-evidence-governance.mjs'

const reportArg = process.argv.find((a) => a.startsWith('--report='))?.slice('--report='.length)

try {
  if (process.platform !== 'win32') throw new Error('R0 ACL lock is Windows-only')
  const report = lockEvidenceAcl(DEFAULT_B1_EVIDENCE_ROOT)
  if (!report.ok) throw new Error(`ACL lock report not ok: ${(report.problems ?? []).join('; ')}`)
  if (reportArg) {
    const target = resolve(reportArg)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }
  console.log(JSON.stringify({
    ok: report.ok,
    root: report.root,
    alreadyLocked: report.alreadyLocked,
    itemCount: report.itemCount,
    rootProtected: report.rootProtected,
    allowedSids: report.allowedSids,
    before: report.before ?? null,
    lockedAt: report.lockedAt ?? null,
    reportPath: reportArg ? resolve(reportArg) : null,
  }, null, 2))
} catch (e) {
  console.error(`R0 ACL lock failed: ${e?.message ?? String(e)}`)
  process.exitCode = 1
}
