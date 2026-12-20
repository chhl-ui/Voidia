/** Owner-only offline review and rollback seal. Never import a task, grant, endpoint or executable action. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import { project } from '../../engine/history.ts'
import type { Ledger } from '../../ledger/index.ts'
import { SessionJournal, type Row } from './journal.ts'

function digest(value: unknown) { return sha256hex(canonicalJson(value)) }
interface Anchor { seq: number; hash: string }
interface Snapshot {
  version: 1; rows: Row[]; audit: Anchor; ledger: Anchor; digest: string
}
export interface RevokedGrantRecord {
  seq: number
  hash: string
  grantId: string
  reason: string
}
export interface UnresolvedStepRecord {
  taskId: string
  stepNo: number
  name: string
  toolCallRef: string | null
  status: 'unknown' | 'started'
}
export interface ParkedTurnRecord {
  turnId: string
  pendingEffect?: unknown
}
export interface UnrepresentedBranchRecord {
  branch: string
  alias: string
  exportPath: string
  readOnlyExport: true
}
interface ReviewOptions {
  liveBusy?: () => boolean
  parkedTurns?: () => ParkedTurnRecord[]
}

export function review(
  root: string,
  db: DatabaseSync,
  journal: SessionJournal,
  ledger: Ledger,
  busy: () => boolean,
  options?: ReviewOptions,
) {
  const liveBusy = options?.liveBusy ?? busy
  const parkedTurns = options?.parkedTurns ?? (() => [])
  const reviews = new Set<string>()
  function discard() {
    for (const path of reviews) {
      if (existsSync(path)) {
        const absolute = realpathSync.native(path)
        if (lstatSync(path).isSymbolicLink() || dirname(absolute) !== realpathSync.native(root) ||
            !/^review-[a-z0-9]{6}$/i.test(basename(absolute))) throw Error('review directory changed')
        rmSync(absolute, { recursive: true, maxRetries: 3 })
      }
      reviews.delete(path)
    }
  }
  function anchor(table: 'audit_events' | 'ledger_events', seq?: number) {
    const row = seq === undefined
      ? db.prepare('SELECT seq,hash FROM ' + table + ' ORDER BY seq DESC LIMIT 1').get()
      : db.prepare('SELECT seq,hash FROM ' + table + ' WHERE seq=?').get(seq)
    return row ? { seq: Number(row.seq), hash: String(row.hash) } : { seq: 0, hash: '' }
  }
  function revokedGrantsSince(baseAuditSeq: number, currentAuditSeq: number): RevokedGrantRecord[] {
    const rows = db.prepare(
      `SELECT seq, hash, payload_json FROM audit_events WHERE kind = 'grant.revoked' AND seq > ? AND seq <= ? ORDER BY seq`,
    ).all(baseAuditSeq, currentAuditSeq) as { seq: number; hash: string; payload_json: string }[]
    return rows.map((row) => {
      const payload = JSON.parse(row.payload_json) as { grantId?: string; reason?: string }
      return {
        seq: Number(row.seq),
        hash: String(row.hash),
        grantId: String(payload.grantId ?? ''),
        reason: String(payload.reason ?? ''),
      }
    })
  }
  function snapshot(allowParked: boolean) {
    if (allowParked ? liveBusy() : busy()) throw Error(allowParked ? 'live execution active' : 'busy migration')
    const rows = journal.snapshotRows()
    const value = { version: 1 as const, rows, audit: anchor('audit_events'), ledger: anchor('ledger_events') }
    return { ...value, digest: digest(value) }
  }
  function materialize(archive: string, watermark: string, mode: 'review-only' | 'rollback-seal') {
    // A live, verified single writer supplies the mandatory current deletion and revocation frontier.
    const allowParked = mode === 'rollback-seal'
    const current = snapshot(allowParked)
    if (!watermark || watermark !== current.digest) throw Error('missing or stale watermark')
    const { digest: expected, ...base } = JSON.parse(archive) as Snapshot
    if (base.version !== 1 || digest(base) !== expected || !Array.isArray(base.rows)) throw Error('backup digest')
    if (!base.audit.seq || base.audit.seq > current.audit.seq || base.ledger.seq > current.ledger.seq ||
        anchor('audit_events', base.audit.seq).hash !== base.audit.hash ||
        anchor('ledger_events', base.ledger.seq).hash !== base.ledger.hash ||
        base.rows.length > current.rows.length) throw Error('lineage mismatch')
    const rows = current.rows.map((row, i) => {
      if (i >= base.rows.length) return row
      const old = base.rows[i]
      if (!old || old.hash !== row.hash || old.seq !== row.seq ||
          (old.payload !== null && sha256hex(old.payload) !== row.digest)) throw Error('journal lineage mismatch')
      if (row.payload === null) return row
      if (old.payload !== row.payload) throw Error('missing payload')
      return { ...row, payload: old.payload }
    })
    const dir = mkdtempSync(join(root, 'review-'))
    reviews.add(dir)
    const events = SessionJournal.restore(join(dir, 'review.db'), rows)
    if (digest(events) !== digest(journal.events())) throw Error('projection mismatch')
    const branches = new Set(['main', ...events.flatMap(e => e.kind === 'fork' || e.kind === 'import' ? [e.branch] : [])])
    const history: Record<string, ReturnType<typeof project>> = Object.create(null)
    const aliases: Record<string, string> = Object.create(null)
    for (const branch of branches) {
      const messages = history[branch] = project(events, branch)
      // Only two known aliases are literal. No arbitrary branch ever becomes a path.
      const alias = aliases[branch] = ['main', 'legacy'].includes(branch) ? branch : 'branch-' + sha256hex(branch)
      const target = join(dir, 'rollback', alias)
      mkdirSync(target, { recursive: true })
      const lines = messages.filter(m => m.text && (m.role === 'assistant' || m.role === 'user')).map((m, i) =>
        canonicalJson({ seq: i + 1, type: m.role + '/message', data: { message: { id: 'restored-' + i,
          source: { kind: m.role === 'user' ? 'user' : 'model' }, content: m.text } } }))
      writeFileSync(join(target, 'session.v4.jsonl'), lines.join('\n'), { flag: 'wx' })
    }
    const delta = rows.slice(base.rows.length).map(({ seq, hash, kind }) => ({ seq, hash, kind }))
    const steps = ledger.list().flatMap(t => ledger.steps(t.id))
    const unresolvedSteps: UnresolvedStepRecord[] = steps
      .filter((s): s is typeof s & { status: 'unknown' | 'started' } => s.status === 'unknown' || s.status === 'started')
      .map(s => ({ taskId: s.taskId, stepNo: s.stepNo, name: s.name, toolCallRef: s.toolCallRef ?? null, status: s.status }))
    const revokedGrants = revokedGrantsSince(base.audit.seq, current.audit.seq)
    const importedBranches = new Set(events.filter(e => e.kind === 'import').map(e => e.branch))
    const unrepresentedBranches: UnrepresentedBranchRecord[] = [...branches]
      .filter(branch => branch !== 'main' && branch !== 'legacy' && !importedBranches.has(branch))
      .sort()
      .map(branch => ({
        branch,
        alias: aliases[branch],
        exportPath: 'rollback/' + aliases[branch] + '/session.v4.jsonl',
        readOnlyExport: true as const,
      }))
    const parked = allowParked ? parkedTurns() : []
    const manifest = {
      watermark, audit: current.audit, ledger: current.ledger, aliases, delta, steps,
      unresolvedSteps, parkedTurns: parked, revokedGrants, unrepresentedBranches,
      noReplayUnresolved: true as const, mode, externalCopies: 'unmanaged' as const,
    }
    writeFileSync(join(dir, 'reconcile.json'), canonicalJson(manifest), { flag: 'wx' })
    return { root: dir, history, ...manifest }
  }
  return { discard, api: {
    backup: () => canonicalJson(snapshot(false)),
    watermark: () => snapshot(false).digest,
    restore: (archive: string, watermark: string) => materialize(archive, watermark, 'review-only'),
    rollbackWatermark: () => snapshot(true).digest,
    sealForRollback: (archive: string, watermark: string) => materialize(archive, watermark, 'rollback-seal'),
  } }
}
