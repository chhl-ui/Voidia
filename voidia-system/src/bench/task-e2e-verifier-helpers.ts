/**
 * task-e2e-verifier.ts 的内部判定 helper：JSON 读取、容差比较、递归列文件、
 * PNG 头校验、Python 重跑与账本 verifying/evidence 核对。
 */
import { formatUnknownError } from '../core/error-text.ts'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Ledger, TaskId } from '../ledger/index.ts'
import type { CheckResult } from './task-e2e-verifier-types.ts'

export function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

// ── 通用辅助判定 ─────────────────────────────────────────────────────────

export function readJsonSafe(filePath: string): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  if (!existsSync(filePath)) return { ok: false, error: `missing file: ${filePath}` }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `expected JSON object in ${filePath}` }
    }
    return { ok: true, data: parsed as Record<string, unknown> }
  } catch (err) {
    return { ok: false, error: `invalid JSON in ${filePath}: ${formatUnknownError(err)}` }
  }
}

export function near(actual: unknown, expected: number, tol: number): boolean {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tol
}

export function listFilesRecursive(dirPath: string): string[] {
  if (!existsSync(dirPath)) return []
  const out: string[] = []
  const walk = (d: string, relBase: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const rel = relBase === '' ? ent.name : `${relBase}/${ent.name}`
      const full = join(d, ent.name)
      if (ent.isDirectory()) walk(full, rel)
      else out.push(rel)
    }
  }
  walk(dirPath, '')
  return out
}

export function checkPngDimensions(filePath: string): { ok: boolean; width: number; height: number; detail: string } {
  if (!existsSync(filePath)) return { ok: false, width: 0, height: 0, detail: `missing PNG: ${filePath}` }
  const buf = readFileSync(filePath)
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  if (buf.length < 24 || !buf.subarray(0, 8).equals(sig)) {
    return { ok: false, width: 0, height: 0, detail: 'invalid PNG signature' }
  }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return { ok: width >= 300 && height >= 200, width, height, detail: `${width}x${height}` }
}

export function runPythonSnippet(script: string, env: Record<string, string>, cwd: string): { ok: boolean; out: string } {
  const res = spawnSync('python', ['-c', script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  })
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim()
  return { ok: res.status === 0, out }
}

export function checkLedgerVerifyingAndEvidence(
  ledger: Ledger,
  taskId: TaskId | null,
  workspace: string,
  requiredRelPaths: readonly string[],
): CheckResult[] {
  const checks: CheckResult[] = []
  if (taskId === null) {
    checks.push({
      id: 'ledger.verifying',
      category: 'LEDGER_DISCIPLINE_MISS',
      ok: false,
      detail: 'taskId is null',
    })
    return checks
  }
  const snap = ledger.get(taskId)
  checks.push({
    id: 'ledger.verifying',
    category: 'LEDGER_DISCIPLINE_MISS',
    ok: snap?.phase === 'verifying',
    detail: `phase=${snap?.phase ?? 'missing'} (expected verifying)`,
  })
  const ev = ledger.evidence(taskId)
  const evPaths = new Map<string, string>()
  for (const item of ev) {
    evPaths.set(resolve(item.artifactPath).toLowerCase(), item.sha256)
  }
  for (const rel of requiredRelPaths) {
    const abs = resolve(join(workspace, rel))
    const recordedHash = evPaths.get(abs.toLowerCase())
    if (recordedHash === undefined) {
      checks.push({
        id: `ledger.evidence:${rel}`,
        category: 'LEDGER_DISCIPLINE_MISS',
        ok: false,
        detail: `missing evidence registration for ${rel}`,
      })
    } else if (!existsSync(abs)) {
      checks.push({
        id: `ledger.evidence:${rel}`,
        category: 'DELIVERABLE_MISSING_OR_CORRUPT',
        ok: false,
        detail: `registered evidence file missing on disk: ${rel}`,
      })
    } else {
      const diskHash = sha256File(abs)
      checks.push({
        id: `ledger.evidence:${rel}`,
        category: 'LEDGER_DISCIPLINE_MISS',
        ok: diskHash === recordedHash,
        detail: diskHash === recordedHash ? 'sha256 matches' : `sha256 mismatch disk=${diskHash} ledger=${recordedHash}`,
      })
    }
  }
  return checks
}
