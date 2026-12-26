/**
 * Charter 回执定位与分列：历史状态、文件存在、指纹可信、当前版本适用性。
 * 历史文件保持原样；旧根路径缺失时重定位到当前基准根，找不到继续列缺。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { sha256hex } from '../../chain/index.ts'
import { arr, obj, type M4CharterReceipt } from './m4-trial.ts'

export interface ReceiptResolveContext {
  scorecardPath: string
  benchmarkRoot: string
  legacyRoots: readonly string[]
  currentVersion: string | null
}

function normalizeSlash(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '')
}

function resolveEvidencePath(evidencePath: string, ctx: ReceiptResolveContext): {
  resolved: string | null
  resolution: M4CharterReceipt['evidenceResolution']
} {
  const candidates: string[] = []
  const push = (p: string): void => { if (!candidates.includes(p)) candidates.push(p) }
  push(evidencePath)
  if (!isAbsolute(evidencePath)) {
    push(join(ctx.benchmarkRoot, evidencePath))
    push(join(dirname(ctx.scorecardPath), evidencePath))
  }
  const origNorm = normalizeSlash(evidencePath)
  const origLower = origNorm.toLowerCase()
  const aliasRoots = [...new Set([ctx.benchmarkRoot, ...ctx.legacyRoots].map(normalizeSlash).filter((r) => r !== ''))]
  for (const alias of aliasRoots) {
    const aliasLower = alias.toLowerCase()
    if (origLower === aliasLower || origLower.startsWith(aliasLower + '/')) {
      const rel = origNorm.slice(alias.length).replace(/^\/+/, '')
      if (rel !== '') {
        push(join(ctx.benchmarkRoot, rel))
        push(join(dirname(ctx.scorecardPath), rel))
      }
    }
  }
  for (const cand of candidates) {
    if (cand !== '' && existsSync(cand)) {
      return { resolved: cand, resolution: cand === evidencePath ? 'as-is' : 'rebased-root' }
    }
  }
  return { resolved: null, resolution: 'missing' }
}

export function readCharterReceipts(
  scorecardPath: string,
  ctx: Omit<ReceiptResolveContext, 'scorecardPath'>,
): { exists: boolean; generatedAt: string | null; receipts: M4CharterReceipt[] } {
  const expected = ['A01', 'A02', 'A04', 'A05']
  const rowsById = new Map<string, Record<string, unknown>>()
  let exists = false
  let generatedAt: string | null = null
  if (existsSync(scorecardPath)) {
    try {
      const parsed = obj(JSON.parse(readFileSync(scorecardPath, 'utf8')))
      exists = true
      if (typeof parsed.generatedAt === 'string') generatedAt = parsed.generatedAt
      for (const row of arr(parsed.rows)) {
        const r = obj(row)
        if (typeof r.id === 'string') rowsById.set(r.id, r)
      }
    } catch { exists = false }
  }
  const resolveCtx: ReceiptResolveContext = { ...ctx, scorecardPath }
  const receipts = expected.map((id): M4CharterReceipt => {
    const row = rowsById.get(id)
    if (row === undefined) {
      return {
        id, status: 'MISSING', historicalStatus: 'MISSING', detail: '',
        evidencePath: null, resolvedEvidencePath: null, evidenceResolution: 'not-recorded',
        evidenceExists: false, evidenceBytes: null, evidenceSha256: null, expectedSha256: null,
        fingerprintTrust: 'unknown', applicability: 'unknown', applicableToCurrentVersion: null,
        countsAsCurrentVerification: false,
      }
    }
    const historicalStatus = typeof row.status === 'string' ? row.status : 'UNKNOWN'
    const evidencePath = typeof row.evidence === 'string' && row.evidence !== '' ? row.evidence : null
    const rawExpected = row.evidenceSha256 ?? row.sha256 ?? row.digest ?? row.evidenceDigest
    const expectedSha256 = typeof rawExpected === 'string' && rawExpected.trim() !== '' ? rawExpected.trim().toLowerCase() : null
    let evidenceExists = false
    let evidenceBytes: number | null = null
    let evidenceSha256: string | null = null
    let resolvedEvidencePath: string | null = null
    let evidenceResolution: M4CharterReceipt['evidenceResolution'] = 'not-recorded'
    if (evidencePath !== null) {
      const hit = resolveEvidencePath(evidencePath, resolveCtx)
      resolvedEvidencePath = hit.resolved
      evidenceResolution = hit.resolution
      if (hit.resolved !== null) {
        try {
          const buf = readFileSync(hit.resolved)
          evidenceExists = true
          evidenceBytes = buf.length
          evidenceSha256 = sha256hex(buf).toLowerCase()
        } catch { evidenceExists = false }
      }
    }
    const fingerprintTrust: M4CharterReceipt['fingerprintTrust'] = !evidenceExists || evidenceSha256 === null
      ? 'unknown'
      : expectedSha256 === null ? 'unknown' : evidenceSha256 === expectedSha256 ? 'match' : 'mismatch'
    const declaredVersionRaw = row.appliesToVersion ?? row.version ?? row.appliesTo
    const declaredVersion = typeof declaredVersionRaw === 'string' && declaredVersionRaw.trim() !== ''
      ? declaredVersionRaw.trim().toLowerCase() : null
    const currentVersion = ctx.currentVersion === null ? null : ctx.currentVersion.trim().toLowerCase()
    let applicability: M4CharterReceipt['applicability'] = 'unknown'
    let applicableToCurrentVersion: boolean | null = null
    if (declaredVersion !== null && currentVersion !== null && currentVersion !== '') {
      if (declaredVersion === currentVersion) {
        applicability = 'confirmed'
        applicableToCurrentVersion = true
      } else {
        applicability = 'mismatch'
        applicableToCurrentVersion = false
      }
    }
    const countsAsCurrentVerification = historicalStatus.toUpperCase() === 'PASS'
      && evidenceExists
      && fingerprintTrust === 'match'
      && applicableToCurrentVersion === true
    return {
      id,
      status: historicalStatus,
      historicalStatus,
      detail: typeof row.detail === 'string' ? row.detail : '',
      evidencePath,
      resolvedEvidencePath,
      evidenceResolution,
      evidenceExists,
      evidenceBytes,
      evidenceSha256,
      expectedSha256,
      fingerprintTrust,
      applicability,
      applicableToCurrentVersion,
      countsAsCurrentVerification,
    }
  })
  return { exists, generatedAt, receipts }
}
