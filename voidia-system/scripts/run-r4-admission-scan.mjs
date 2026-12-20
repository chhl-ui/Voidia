/**
 * R4 admission wrapper: run one normal blind trial while capturing the private
 * Zemax daemon token and the actual model request bodies, export the archive,
 * then scan every persisted channel. Tokens live only in this process memory;
 * the report records labels/counts/paths only.
 *
 * Usage:
 *   node scripts/run-r4-admission-scan.mjs --lens=b1-2-singlet \
 *     --out-root=C:/voidia-benchmark/b1-remediation-20261215/r4-normalized-admission
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { r4RunId } from './lib/r4-zemax-trial.mjs'
import { scanAdmissionArtifacts } from './lib/r4-admission-scan.mjs'
import { argValue, sleep } from './lib/run-support.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const lens = argValue('lens')
if (lens !== 'b1-2-singlet' && lens !== 'r3-thick-biconvex') throw new Error('usage: --lens=b1-2-singlet|r3-thick-biconvex')
const outRoot = resolve(argValue('out-root', 'C:/voidia-benchmark/b1-remediation-20261215/r4-normalized-admission'))
const runId = argValue('run-id', r4RunId(lens))
const outDir = join(outRoot, runId)
if (existsSync(outDir)) throw new Error(`run output already exists: ${outDir}`)
const dataRoot = join(outDir, 'data-root')
const auditOut = join(outDir, 'audit', 'model-requests.jsonl')
const tokens = new Map()
let endpointSeen = 0
let pollTimer

function endpointFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.name === 'endpoint.json') out.push(p)
    }
  }
  try { walk(dir) } catch { /* directory may appear/disappear while the daemon starts/stops */ }
  return out
}

function pollTokens() {
  for (const file of endpointFiles(join(dataRoot, 'zemax-readonly', 'sessions'))) {
    try {
      const endpoint = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof endpoint?.token === 'string' && endpoint.token.length > 0) {
        if (!tokens.has(endpoint.token)) endpointSeen += 1
        tokens.set(endpoint.token, { label: 'zemax-daemon-session-token', value: endpoint.token })
      }
    } catch { /* partial write; next poll */ }
  }
}

pollTimer = setInterval(pollTokens, 40)
const child = spawn(process.execPath, [
  '--disable-warning=ExperimentalWarning', join(ROOT, 'scripts', 'run-r4-zemax-trial.mjs'),
  `--lens=${lens}`, `--out-root=${outRoot}`, `--run-id=${runId}`, `--model-audit-out=${auditOut}`,
], { cwd: ROOT, env: process.env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true })
const exitCode = await new Promise((resolveExit, reject) => {
  child.once('error', reject)
  child.once('close', (code) => resolveExit(code ?? 1))
})
pollTokens()
clearInterval(pollTimer)
await sleep(200)
pollTokens()

// The provider key is a second, stronger token candidate. It is expected only
// in the outbound Authorization header (never captured by the request audit).
try {
  const secret = readFileSync('C:/voidia-data/secrets/deepseek.key', 'utf8').trim()
  if (secret.length > 0) tokens.set(secret, { label: 'deepseek-api-key', value: secret })
} catch { /* absence is reported by the scan's token list */ }

const exportDir = join(outDir, 'export')
const exp = spawnSync(process.execPath, [
  '--disable-warning=ExperimentalWarning', join(ROOT, 'src', 'cli', 'voidia.ts'),
  'archive', 'export', '--data-root', dataRoot, '--out', exportDir, '--force',
], { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 180_000, windowsHide: true })
mkdirSync(join(outDir, 'audit'), { recursive: true })
writeFileSync(join(outDir, 'audit', 'archive-export.log'), [
  `status=${String(exp.status)} signal=${String(exp.signal)}`,
  '--- stdout ---', String(exp.stdout ?? ''), '--- stderr ---', String(exp.stderr ?? ''),
].join('\n'), 'utf8')

const scan = scanAdmissionArtifacts({ outDir, tokens: [...tokens.values()] })
let runner = null
try { runner = JSON.parse(readFileSync(join(outDir, 'run.json'), 'utf8')) } catch { /* runner failure is recorded below */ }
const daemonTokenCaptured = [...tokens.values()].some((t) => t.label === 'zemax-daemon-session-token')
const providerKeyPresent = [...tokens.values()].some((t) => t.label === 'deepseek-api-key')
const advertised = scan.modelRequests.advertisedToolSets
const modelRequestHasZemaxTool = advertised.some((names) => names.includes('zemax_readonly'))
const checks = {
  runner_exit_zero: exitCode === 0,
  runner_assessment_ok: runner?.assessment?.ok === true,
  daemon_token_captured: daemonTokenCaptured,
  provider_token_available: providerKeyPresent,
  model_requests_captured: scan.modelRequests.requests > 0 && scan.modelRequests.parseErrors === 0,
  model_request_advertises_zemax_readonly: modelRequestHasZemaxTool,
  archive_export_ok: exp.status === 0 && scan.exportPresent,
  token_scan_zero_hits: scan.ok,
}
const report = {
  runId, lens, outDir, finishedAt: new Date().toISOString(), exitCode,
  checks,
  ok: Object.values(checks).every(Boolean),
  tokenCapture: { daemonTokenCaptured, endpointsSeen: endpointSeen, labels: [...tokens.values()].map((t) => t.label) },
  archiveExport: { status: exp.status, signal: exp.signal ?? null, dir: exportDir },
  runner: runner === null ? null : { assessment: runner.assessment ?? null, code: runner.code ?? null, timing: runner.timing ?? null, native: runner.native ?? null, cleanup: runner.cleanup ?? null },
  scan,
}
writeFileSync(join(outDir, 'admission-scan.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
console.log(JSON.stringify({ runId, outDir, ok: report.ok, checks, tokenCapture: report.tokenCapture, modelRequests: { requests: scan.modelRequests.requests, advertisedSets: scan.modelRequests.advertisedToolSets.length, hasZemaxTool: modelRequestHasZemaxTool }, scan: { ok: scan.ok, scannedFiles: scan.scannedFiles, hits: scan.hits, channels: Object.fromEntries(Object.entries(scan.channels).filter(([, v]) => v.files > 0).map(([k, v]) => [k, { files: v.files, scanned: v.scanned, hits: v.hits }])) } }, null, 2))
if (!report.ok) process.exitCode = 1
