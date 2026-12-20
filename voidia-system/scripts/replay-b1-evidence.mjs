/**
 * R0 · read-only offline replay of the original B1 evidence root.
 * Never writes a historical SQLite / chain / log. Emits only a sanitized
 * summary; the raw token is reported as a boolean, never as a value.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { summarizeNativeSession, summarizeSkillOffers } from './lib/b1-evidence.mjs'

const ROOT = 'C:/voidia-benchmark/b1-optical-20261215'
const SESSION = 'b1-optical-20261215'
const RUNS = ['run1-success', 'run2-attempt-limit']
const FAILED = ['attempt1-appcontainer', 'attempt2-local-root-acl-fail', 'attempt3-local-acl-fail', 'attempt4-local-dotnet-pipe-fail']

const sha = (x) => createHash('sha256').update(x).digest('hex')
const seconds = (a, b) => Math.round(((new Date(b) - new Date(a)) / 1000) * 1000) / 1000

function rawObservations(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare("select p.payload from session_events e join payloads p on p.seq = e.seq where e.kind = 'observation'").all()
      .map((r) => { try { return JSON.parse(r.payload).receipt ?? '' } catch { return '' } })
  } finally { db.close() }
}

function tokenExposure(runDir) {
  const receipts = rawObservations(join(runDir, 'data-root', 'native-sessions', `${SESSION}.sqlite`))
  const text = readFileSync(join(runDir, 'electron.log'), 'utf8')
  let token = null
  for (const r of receipts) {
    const m = r.match(/"token"\s*:\s*"([^"]+)"/)
    if (m) { token = m[1]; break }
  }
  return {
    rawTokenDisclosed: false,
    electronLogContainsToken: token !== null && text.includes(token),
    observationContainsToken: token !== null && receipts.some((r) => r.includes(token)),
    tokenValueOmitted: true,
  }
}

function endpointFromObservations(runDir) {
  const receipts = rawObservations(join(runDir, 'data-root', 'native-sessions', `${SESSION}.sqlite`))
  for (const r of receipts) {
    const m = r.match(/"host"\s*:\s*"([^"]+)"[\s\S]{0,100}?"port"\s*:\s*(\d+)/)
    if (m) return { host: m[1], port: Number(m[2]) }
  }
  return null
}

async function reachable(ep) {
  if (!ep) return null
  const net = await import('node:net')
  return new Promise((resolve) => {
    const s = net.connect({ host: ep.host, port: ep.port })
    let settled = false
    const done = (v) => { if (settled) return; settled = true; s.destroy(); resolve(v) }
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
    setTimeout(() => done(false), 700)
  })
}

async function summarizeRun(name) {
  const dir = join(ROOT, name)
  const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
  const db = join(dir, 'data-root', 'native-sessions', `${SESSION}.sqlite`)
  const native = summarizeNativeSession(db)
  const skills = summarizeSkillOffers(join(dir, 'data-root', 'skills.sqlite'), SESSION)
  const electron = seconds(run.electronStartedAt, run.electronFinishedAt)
  const runner = seconds(run.startedAt, run.finishedAt)
  const token = tokenExposure(dir)
  const ep = endpointFromObservations(dir)
  const oldFields = ['gitCommit', 'externalVersions', 'warmStartMs', 'skillsOffered', 'budget', 'effort', 'model']
  const missing = oldFields.filter((k) => !(k in run))
  return {
    evidenceDir: name,
    electronSeconds: electron,
    runnerSeconds: runner,
    attempts: native.attempts,
    invocations: native.invocations,
    observations: native.observations,
    outcomes: native.outcomes,
    errorObservations: native.outcomes.error ?? 0,
    pipeDenials: native.pipeDenials,
    businessOkFalse: native.businessOkFalse,
    blocked: native.blocked,
    completed: native.completed,
    models: native.models,
    skillsOffered: skills.map((s) => ({ skillId: s.skillId, offerRevision: s.offerRevision, contentSha256: s.contentSha256, title: s.title })),
    tokenExposure: token,
    missingFields: missing,
    timingGaps: ['preWarmStartedAt', 'warmStartMs', 'cleanupMs'],
    legacyEndpointReachable: await reachable(ep),
  }
}

const runs = {}
for (const name of RUNS) runs[name] = await summarizeRun(name)
const failed = []
for (const name of FAILED) {
  const p = join(ROOT, name, 'run.json')
  if (!existsSync(p)) continue
  const b = readFileSync(p)
  const r = JSON.parse(b.toString('utf8'))
  failed.push({
    evidenceDir: name, runJsonSha256: sha(b), electronExitCode: r.electronExitCode,
    electronTimedOut: r.electronTimedOut, runnerSeconds: seconds(r.startedAt, r.finishedAt),
    electronSeconds: r.electronStartedAt && r.electronFinishedAt ? seconds(r.electronStartedAt, r.electronFinishedAt) : null,
    assessment: false,
  })
}
const a1 = failed.find((x) => x.evidenceDir.startsWith('attempt1'))
const a2 = failed.find((x) => x.evidenceDir.startsWith('attempt2'))
const out = {
  generatedAt: new Date().toISOString(),
  sourceRoot: ROOT,
  rawHistoricalEvidenceUnchanged: true,
  rawHistoricalEvidenceDistribution: 'restricted — contains transient daemon tokens; do not share',
  runs,
  failedRuns: failed,
  observations: {
    duplicateRunJsonOnlyAttempt1And2: a1?.runJsonSha256 === a2?.runJsonSha256,
    distinctEvidenceDirs: failed.length,
    totalFailedRunnerSeconds: Math.round(failed.reduce((n, x) => n + x.runnerSeconds, 0) * 10) / 10,
  },
}

const outPath = process.argv.find((a) => a.startsWith('--out='))?.slice('--out='.length) ?? join(ROOT, 'replay-summary.json')
writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8')
console.log(JSON.stringify({ outPath, runs: Object.fromEntries(Object.entries(runs).map(([k, v]) => [k, { electronSeconds: v.electronSeconds, runnerSeconds: v.runnerSeconds, attempts: v.attempts, invocations: v.invocations, errorObservations: v.errorObservations, pipeDenials: v.pipeDenials, businessOkFalse: v.businessOkFalse, blocked: v.blocked, completed: v.completed, legacyEndpointReachable: v.legacyEndpointReachable, tokenExposure: v.tokenExposure, skillsOffered: v.skillsOffered, missingFields: v.missingFields }])), failedRuns: failed.length, duplicate: out.observations.duplicateRunJsonOnlyAttempt1And2, totalFailedRunnerSeconds: out.observations.totalFailedRunnerSeconds }, null, 2))
