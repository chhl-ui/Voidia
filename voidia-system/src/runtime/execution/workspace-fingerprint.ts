/**
 * Controlled workspace fingerprinting & pinned artifact digests.
 *
 * Exclusion set stays aligned with `workspace-undo.ts` and `lineage-recompute.ts`:
 * `.git`, `.voidia-subtask`, `node_modules`, `.voidia-cache`, `.voidia-lineage`.
 *
 * Files `<= 5 MiB` are SHA-256 content-hashed; files `> 5 MiB` use `size:floor(mtimeMs)`
 * so large datasets/binaries do not stall drift checks or pin operations.
 */
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'

export const WORKSPACE_FINGERPRINT_MAX_HASH_BYTES = 5 * 1024 * 1024

export const WORKSPACE_FINGERPRINT_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.voidia-subtask',
  'node_modules',
  '.voidia-cache',
  '.voidia-lineage',
])

export interface WorkspaceFingerprintResult {
  hash: string
  fileCount: number
  hashedFiles: number
  statOnlyFiles: number
}

function toPosixRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '')
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function isInsideRoot(candidate: string, root: string): boolean {
  const norm = (p: string): string => {
    const slash = p.replace(/\\/g, '/').replace(/\/+$/, '')
    return process.platform === 'win32' ? slash.toLowerCase() : slash
  }
  const c = norm(candidate)
  const r = norm(root)
  return c === r || c.startsWith(`${r}/`)
}

/**
 * Compute a deterministic fingerprint of all controlled files under `workspaceRoot`.
 */
export function computeWorkspaceFingerprint(workspaceRoot: string): WorkspaceFingerprintResult {
  let rootReal: string
  try {
    rootReal = realpathSync(workspaceRoot)
  } catch {
    return {
      hash: sha256Hex(''),
      fileCount: 0,
      hashedFiles: 0,
      statOnlyFiles: 0,
    }
  }

  const relEntries: Array<{ rel: string; abs: string; size: number; mtimeMs: number }> = []
  const stack: string[] = [rootReal]

  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (WORKSPACE_FINGERPRINT_EXCLUDED_DIRS.has(ent.name)) continue
      const full = join(dir, ent.name)
      const rel = toPosixRel(relative(rootReal, full))
      if (rel === '' || rel === '.' || rel.startsWith('../')) continue
      const parts = rel.split('/')
      if (parts.some((seg) => WORKSPACE_FINGERPRINT_EXCLUDED_DIRS.has(seg))) continue

      let lst
      try {
        lst = lstatSync(full)
      } catch {
        continue
      }
      if (lst.isSymbolicLink()) {
        try {
          const targetReal = realpathSync(full)
          if (!isInsideRoot(targetReal, rootReal)) continue
        } catch {
          continue
        }
        // Skip symlinks to avoid cycles and escaping outside controlled root.
        continue
      }
      if (lst.isDirectory()) {
        stack.push(full)
      } else if (lst.isFile()) {
        relEntries.push({
          rel,
          abs: full,
          size: lst.size,
          mtimeMs: lst.mtimeMs,
        })
      }
    }
  }

  relEntries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))

  const manifestLines: string[] = []
  let hashedFiles = 0
  let statOnlyFiles = 0

  for (const item of relEntries) {
    if (item.size <= WORKSPACE_FINGERPRINT_MAX_HASH_BYTES) {
      try {
        const digest = sha256Hex(readFileSync(item.abs))
        manifestLines.push(`H:${item.rel}:${digest}`)
        hashedFiles += 1
      } catch {
        manifestLines.push(`S:${item.rel}:${item.size}:${Math.floor(item.mtimeMs)}`)
        statOnlyFiles += 1
      }
    } else {
      manifestLines.push(`S:${item.rel}:${item.size}:${Math.floor(item.mtimeMs)}`)
      statOnlyFiles += 1
    }
  }

  return {
    hash: sha256Hex(manifestLines.join('\n')),
    fileCount: relEntries.length,
    hashedFiles,
    statOnlyFiles,
  }
}

/**
 * Digest for a single pinned artifact file:
 * - `<= 5 MiB`: raw lowercase SHA-256 hex digest (matches Ledger `sha256` format)
 * - `> 5 MiB`: `stat:<size>:<floor(mtimeMs)>`
 */
export function computePinnedArtifactDigest(filePathAbs: string): string {
  const st = lstatSync(filePathAbs)
  if (st.size > WORKSPACE_FINGERPRINT_MAX_HASH_BYTES) {
    return `stat:${st.size}:${Math.floor(st.mtimeMs)}`
  }
  return sha256Hex(readFileSync(filePathAbs))
}
