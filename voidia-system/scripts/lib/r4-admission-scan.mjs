/**
 * R4 admission · one-shot token scan across the full persisted run surface.
 *
 * Tokens are supplied only in memory by the caller. Results contain labels,
 * counts and relative paths — never a token value or a matching snippet.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const MAX_CHANNELS = ['model-request', 'receipt', 'desktop-event', 'log', 'sqlite', 'spill', 'export', 'workspace', 'report', 'other']

function channelOf(rel) {
  const norm = rel.replaceAll('\\', '/')
  const base = norm.split('/').pop()?.toLowerCase() ?? ''
  if (norm.startsWith('workspace/')) return 'workspace'
  if (norm.startsWith('export/')) return 'export'
  if (/(^|\/)voidia-spill(\/|$)/.test(norm)) return 'spill'
  if (/(^|\/)model-requests(?:\.|$)/.test(norm)) return 'model-request'
  if (/\.(?:sqlite|db)(?:-(?:wal|shm|journal))?$/i.test(base)) return 'sqlite'
  if (base === 'electron.log' || base === 'electron-output.txt') return 'desktop-event'
  if (/\.log(?:\.|$)/i.test(base)) return 'log'
  if (['run.json', 'verification.json', 'deliverables-check.json', 'admission-scan.json'].includes(base)) return 'report'
  return 'other'
}

function walk(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) walk(p, out)
    else if (ent.isFile()) out.push(p)
  }
  return out
}

function tokenCounts(text, tokens) {
  const buf = typeof text === 'string' ? Buffer.from(text, 'utf8') : text
  const found = []
  for (const token of tokens) {
    const needle = Buffer.from(token.value, 'utf8')
    if (needle.length === 0) continue
    let count = 0
    let from = 0
    for (;;) {
      const at = buf.indexOf(needle, from)
      if (at < 0) break
      count += 1
      from = at + Math.max(1, needle.length)
    }
    if (count > 0) found.push({ label: token.label, count })
  }
  return found
}

function emptyStats() {
  return { files: 0, bytes: 0, scanned: 0, hits: 0 }
}

/**
 * Scan every file under outDir (which contains data-root, workspace, logs,
 * spill, export, evidence) plus every native receipt string and owner event
 * payload. Every hit is reported without the token or matching snippet.
 */
export function scanAdmissionArtifacts({ outDir, tokens }) {
  const valid = tokens.filter((t) => typeof t?.label === 'string' && typeof t?.value === 'string' && t.value.length > 0)
  const channels = Object.fromEntries(MAX_CHANNELS.map((c) => [c, { ...emptyStats(), labels: [] }]))
  const hits = []
  const record = (channel, rel, found) => {
    const stats = channels[channel] ?? channels.other
    stats.scanned += 1
    stats.hits += found.reduce((n, f) => n + f.count, 0)
    for (const f of found) {
      if (!stats.labels.includes(f.label)) stats.labels.push(f.label)
      hits.push({ channel, file: rel, label: f.label, count: f.count })
    }
  }

  const files = existsSync(outDir) ? walk(outDir) : []
  for (const file of files) {
    const rel = relative(outDir, file).replaceAll('\\', '/')
    const channel = channelOf(rel)
    const stats = channels[channel]
    stats.files += 1
    const buf = readFileSync(file)
    stats.bytes += buf.length
    record(channel, rel, tokenCounts(buf, valid))
  }

  // Channel-specific structural surfaces inside SQLite: observation receipts
  // (model-visible) and owner event payloads (desktop projection).
  for (const file of files) {
    if (!/\.sqlite$/i.test(file)) continue
    const rel = relative(outDir, file).replaceAll('\\', '/')
    let db
    try { db = new DatabaseSync(file, { readOnly: true }) } catch { continue }
    try {
      const names = new Set(db.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name))
      if (names.has('session_events') && names.has('payloads') && rel.includes('native-sessions')) {
        for (const row of db.prepare('select p.payload as payload from session_events e join payloads p on p.seq=e.seq where e.kind=\'observation\'').all()) {
          try {
            const p = JSON.parse(row.payload)
            if (typeof p?.receipt === 'string') record('receipt', rel, tokenCounts(p.receipt, valid))
          } catch { /* non-JSON observations do not reach the model as JSON receipts */ }
        }
      }
      if (names.has('owner_events')) {
        for (const row of db.prepare('select payload_json as payload from owner_events').all()) {
          record('desktop-event', rel, tokenCounts(String(row.payload ?? ''), valid))
        }
      }
    } finally { db.close() }
  }

  const exportRoot = join(outDir, 'export')
  const exportsPresent = existsSync(exportRoot) && files.some((f) => f.startsWith(exportRoot + '\\') || f.startsWith(exportRoot + '/'))
  const modelRequests = files.find((f) => /(^|[\\/])model-requests\.jsonl$/.test(f))
  let modelRequestsParsed = { requests: 0, advertisedToolSets: [], errors: 0 }
  if (modelRequests !== undefined) {
    for (const line of readFileSync(modelRequests, 'utf8').split(/\r?\n/)) {
      if (line.trim() === '') continue
      try {
        const rec = JSON.parse(line)
        modelRequestsParsed.requests += 1
        if (Array.isArray(rec.toolNames)) modelRequestsParsed.advertisedToolSets.push(rec.toolNames)
      } catch { modelRequestsParsed.errors += 1 }
    }
  }

  return {
    ok: hits.length === 0,
    generatedAt: new Date().toISOString(),
    tokens: valid.map((t) => ({ label: t.label, length: t.value.length, sha256Prefix: createHash('sha256').update(t.value).digest('hex').slice(0, 12) })),
    scannedFiles: files.length,
    channels,
    hits,
    exportPresent: exportsPresent,
    modelRequests: {
      filePresent: modelRequests !== undefined,
      requests: modelRequestsParsed.requests,
      advertisedToolSets: modelRequestsParsed.advertisedToolSets,
      parseErrors: modelRequestsParsed.errors,
    },
  }
}
