/**
 * R0 · B1 evidence helpers. Read-only over historical/shared SQLite files.
 * No raw token or receipt value is returned by summarize/redaction helpers.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function newRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `b1-${stamp}-${randomBytes(4).toString('hex')}`
}

export function prepareRunPaths(outRoot, runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(runId)) throw Error('invalid runId')
  const outDir = join(outRoot, runId)
  if (existsSync(outDir)) {
    const err = Error(`run output already exists: ${outDir}`)
    err.code = 'RUN_DIR_EXISTS'
    throw err
  }
  return { runId, outDir, dataRoot: join(outDir, 'data-root'), workspace: join(outDir, 'workspace') }
}

/** Warm failure is a runner failure, not an empty optical run. */
export function warmStartFailed(warm) {
  return !(warm && warm.status === 0 && warm.ok === true)
}

const BUSINESS_FAIL = /"ok"\s*:\s*false|ok\s*=\s*False|ok\s*=\s*false/i
const PIPE_DENIAL = /pipe\\LOCAL\\dotnet_|pipe\/LOCAL\/dotnet_/i

/** Deterministic view of the native session-rule events. Never validates hashes. */
export function summarizeNativeSession(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const counts = {}
    const rows = db.prepare(
      'select e.kind as kind, p.payload as payload from session_events e join payloads p on p.seq = e.seq',
    ).all()
    const outcomes = {}
    const blocked = []
    const models = new Set()
    let pipeDenials = 0
    let businessOkFalse = 0
    for (const row of rows) {
      counts[row.kind] = (counts[row.kind] || 0) + 1
      let p
      try { p = JSON.parse(row.payload) } catch { continue }
      if (row.kind === 'attempt') {
        if (typeof p.model === 'string') models.add(p.model)
      } else if (row.kind === 'observation') {
        const o = typeof p.outcome === 'string' ? p.outcome : 'unknown'
        outcomes[o] = (outcomes[o] || 0) + 1
        const receipt = typeof p.receipt === 'string' ? p.receipt : ''
        if (PIPE_DENIAL.test(receipt)) pipeDenials++
        if (o === 'ok' && BUSINESS_FAIL.test(receipt)) businessOkFalse++
      } else if (row.kind === 'blocked') {
        blocked.push({ reason: String(p.reason ?? '') })
      }
    }
    return {
      attempts: counts.attempt ?? 0,
      invocations: counts.invocation ?? 0,
      observations: counts.observation ?? 0,
      outcomes,
      errorClasses: { pipeDenial: pipeDenials, other: (outcomes.error ?? 0) - pipeDenials },
      pipeDenials,
      businessOkFalse,
      completed: counts.completed ?? 0,
      interrupted: counts.interrupted ?? 0,
      blocked,
      models: [...models].sort(),
    }
  } finally { db.close() }
}

/** Group skill.offered events by the session and join current skill content hash. */
export function summarizeSkillOffers(skillsDbPath, sessionId) {
  if (!existsSync(skillsDbPath)) return []
  const db = new DatabaseSync(skillsDbPath, { readOnly: true })
  try {
    const events = db.prepare("select skill_id, revision, payload_json from skill_events where kind = 'skill.offered' order by seq").all()
    const seen = new Map()
    for (const e of events) {
      let p
      try { p = JSON.parse(e.payload_json) } catch { continue }
      if (p?.sessionId !== sessionId) continue
      const key = `${e.skill_id}@${e.revision}`
      if (!seen.has(key)) seen.set(key, { skillId: e.skill_id, offerRevision: e.revision })
    }
    const out = []
    for (const v of seen.values()) {
      const s = db.prepare('select skill_id, revision, phase, title, trigger_text, steps_json, pitfalls_json from skills where skill_id = ?').get(v.skillId)
      if (!s) { out.push({ ...v, title: '', phase: 'missing', contentSha256: null }); continue }
      let steps = [], pitfalls = []
      try { steps = JSON.parse(s.steps_json) } catch { /* malformed source is explicit below */ }
      try { pitfalls = JSON.parse(s.pitfalls_json) } catch { /* malformed source is explicit below */ }
      out.push({
        ...v,
        title: s.title,
        phase: s.phase,
        currentRevision: s.revision,
        contentSha256: sha256Hex(JSON.stringify({ title: s.title, trigger: s.trigger_text, steps, pitfalls })),
      })
    }
    return out
  } finally { db.close() }
}

export function redactSecrets(text) {
  return String(text)
    .replace(/("?token"?\s*[:=]\s*"?)([^",\s}]+)/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [REDACTED]')
    .replace(/(("?x-api-key"?|"?api[_-]?key"?)\s*[:=]\s*"?)([^",\s}]+)/gi, '$1[REDACTED]')
}

/**
 * The structural gate. This is deliberately independent of optical-number
 * verification: R3 adds the numeric oracle; R0 only refuses obvious empty runs.
 */
export function assessPilotReport(report, files) {
  const failures = []
  if (!report || typeof report !== 'object') return { ok: false, failures: ['missing_report'] }
  if (report.electronExitCode !== 0) failures.push('electron_nonzero_exit')
  if (report.electronTimedOut === true) failures.push('electron_timeout')
  if (!files?.resultExists) failures.push('missing_result')
  if (!files?.reportExists) failures.push('missing_report')
  const t = report.timing
  if (!t || !t.startedAt || !t.finishedAt || !Number.isFinite(t.warmStartMs) || !Number.isFinite(t.electronStartMs)) failures.push('missing_timing')
  if (report.native?.blocked?.length > 0) failures.push('turn_blocked')
  if (report.native?.completed !== 1) failures.push('turn_not_completed')
  if (!(report.native?.attempts > 0) || !(report.native?.invocations > 0)) failures.push('missing_native_events')
  if (!report.cleanup || report.cleanup.endpointAfterModel === undefined || report.cleanup.endpointAfterRun === undefined) failures.push('missing_cleanup_ownership')
  if (report.cleanup?.endpointAfterRun === true) failures.push('server_endpoint_not_cleaned')
  return { ok: failures.length === 0, failures: [...new Set(failures)] }
}
