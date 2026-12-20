#!/usr/bin/env node
/**
 * R0 收口 · 生成 B1 历史证据的对外可分发脱敏副本。
 *
 * 只读原始证据：先结构化审计 ACL 必须已锁定；输出目录必须不存在且不得位于源树内。
 * 只导出脱敏摘要 + 白名单产物副本，不复制原始 SQLite / 日志 / run.json；
 * 已知 token 值只在内存中用于替换和零命中核对，绝不写入报告/导出文件。
 *
 * 用法：
 *   node scripts/export-b1-evidence-redacted.mjs \
 *     --out=C:/voidia-benchmark/b1-optical-20261215-redacted-20261216 \
 *     [--source=C:/voidia-benchmark/b1-optical-20261215] \
 *     [--replay-summary=<path>] [--now=<ISO time>]
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  DEFAULT_B1_EVIDENCE_ROOT,
  auditAclLock,
  createRedactedEvidenceExport,
} from './lib/b1-evidence-governance.mjs'

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(`--${name}=`.length) : fallback
}

try {
  const sourceRoot = resolve(arg('source', DEFAULT_B1_EVIDENCE_ROOT))
  const outArg = arg('out', null)
  if (!outArg) throw new Error('missing required --out=<new directory>')
  const outRoot = resolve(outArg)
  const aclReport = auditAclLock(sourceRoot)
  if (!aclReport.ok) throw new Error(`historical evidence ACL is not locked: ${aclReport.problems.join('; ')}`)
  const replayPath = resolve(arg('replay-summary', join(sourceRoot, 'replay-summary.json')))
  const replaySummary = JSON.parse(readFileSync(replayPath, 'utf8'))
  const nowArg = arg('now', null)
  const now = nowArg ? new Date(nowArg) : new Date()
  if (Number.isNaN(now.getTime())) throw new Error(`invalid --now value: ${nowArg}`)
  const result = createRedactedEvidenceExport({ sourceRoot, outRoot, aclReport, replaySummary, now })
  console.log(JSON.stringify({
    ok: result.ok,
    outRoot: result.outRoot,
    fileCount: result.fileCount,
    knownTokenCount: result.knownTokenCount,
    secretScan: result.secretScan,
    sourceDigest: result.sourceDigest,
    missingArtifacts: result.missingArtifacts,
  }, null, 2))
} catch (e) {
  console.error(`R0 redacted export failed: ${e?.message ?? String(e)}`)
  process.exitCode = 1
}
