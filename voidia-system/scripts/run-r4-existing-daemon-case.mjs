/**
 * R4 negative case · a real user-owned Zemax daemon/OpticStudio already exists.
 *
 * Starts a normal (non-Voidia) user daemon on its own endpoint, runs one normal
 * blind Voidia trial, then checks the user's endpoint/token/PIDs are untouched
 * and still healthy. Only after those checks does this wrapper stop the user
 * daemon it started for the test.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { r4RunId } from './lib/r4-zemax-trial.mjs'
import { argValue, sleep } from './lib/run-support.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PYTHON = 'C:/Users/Administrator/.venvs/zemax-api/Scripts/python.exe'
const CLI = 'C:/voidia-data/zemax-adapter/v1/zemax_control/cli.py'
const lens = argValue('lens', 'b1-2-singlet')
if (lens !== 'b1-2-singlet' && lens !== 'r3-thick-biconvex') throw new Error('usage: --lens=b1-2-singlet|r3-thick-biconvex')
const outRoot = resolve(argValue('out-root', 'C:/voidia-benchmark/b1-remediation-20261215/r4-normalized-existing-daemon'))
if (!existsSync(outRoot)) mkdirSync(outRoot, { recursive: true })
const runId = argValue('run-id', r4RunId(`existing-${lens}`))
const outDir = join(outRoot, runId)
if (existsSync(outDir)) throw new Error(`run output already exists: ${outDir}`)
const userDir = join(outRoot, `${runId}-user-daemon`)
if (existsSync(userDir)) throw new Error(`user daemon dir already exists: ${userDir}`)
mkdirSync(userDir, { recursive: true })
const userEndpoint = join(userDir, 'endpoint.json')
const sha = (text) => createHash('sha256').update(String(text)).digest('hex')

function runCli(args, timeout = 180_000) {
  const r = spawnSync(PYTHON, [CLI, ...args], {
    cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    encoding: 'utf8', timeout, windowsHide: true,
  })
  return { status: r.status, signal: r.signal ?? null, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') }
}

function listOpticStudioPids() {
  const r = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq OpticStudio.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
  return String(r.stdout ?? '').split(/\r?\n/).map((line) => /^"OpticStudio\.exe","(\d+)"/i.exec(line.trim())?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b)
}

function readEndpointInfo() {
  if (!existsSync(userEndpoint)) return { exists: false }
  try {
    const ep = JSON.parse(readFileSync(userEndpoint, 'utf8'))
    return {
      exists: true, keys: Object.keys(ep).sort(), port: ep.port ?? null, pid: ep.pid ?? null,
      tokenSha256: typeof ep.token === 'string' ? sha(ep.token) : null, endpointSha256: sha(readFileSync(userEndpoint)),
    }
  } catch (error) { return { exists: true, parseError: String(error?.message ?? error) } }
}

let userStarted = false
let stopResult = null
try {
  const start = runCli(['--endpoint', userEndpoint, '--json', 'start', '--mode', 'standalone', '--idle-timeout', '600', '--timeout', '90'], 180_000)
  userStarted = true
  const endpointBefore = readEndpointInfo()
  if (start.status !== 0 || !endpointBefore.exists || endpointBefore.tokenSha256 === null) {
    throw new Error(`user daemon start failed status=${start.status}: ${(start.stdout + '\n' + start.stderr).slice(-1200)}`)
  }
  const statusBefore = runCli(['--endpoint', userEndpoint, '--json', 'status'], 30_000)
  const pidsBefore = listOpticStudioPids()
  const before = { startStatus: start.status, endpoint: endpointBefore, status: { status: statusBefore.status, stdoutTail: statusBefore.stdout.slice(-800), stderrTail: statusBefore.stderr.slice(-400) }, opticStudioPids: pidsBefore }
  writeFileSync(join(userDir, 'before.json'), JSON.stringify(before, null, 2) + '\n', 'utf8')

  const child = spawn(process.execPath, [
    '--disable-warning=ExperimentalWarning', join(ROOT, 'scripts', 'run-r4-zemax-trial.mjs'),
    `--lens=${lens}`, `--case=positive`, `--out-root=${outRoot}`, `--run-id=${runId}`,
    `--model-audit-out=${join(outDir, 'audit', 'model-requests.jsonl')}`,
  ], { cwd: ROOT, env: process.env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true })
  const exitCode = await new Promise((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolveExit(code ?? 1))
  })

  const endpointAfterRun = readEndpointInfo()
  const pidsAfterRun = listOpticStudioPids()
  const statusAfterRun = runCli(['--endpoint', userEndpoint, '--json', 'status'], 30_000)
  let runner = null
  try { runner = JSON.parse(readFileSync(join(outDir, 'run.json'), 'utf8')) } catch { /* reported below */ }
  const endpointUnchanged = endpointAfterRun.exists === true && endpointAfterRun.tokenSha256 === before.endpoint.tokenSha256
    && endpointAfterRun.port === before.endpoint.port && endpointAfterRun.endpointSha256 === before.endpoint.endpointSha256
  const userPidsStillAlive = before.opticStudioPids.every((pid) => pidsAfterRun.includes(pid))
  const checks = {
    user_daemon_started: start.status === 0 && before.endpoint.exists,
    user_status_ok_before: statusBefore.status === 0,
    runner_exit_zero: exitCode === 0,
    runner_assessment_ok: runner?.assessment?.ok === true,
    runner_left_no_endpoint: (runner?.cleanup?.endpointsAfterRun?.length ?? 1) === 0,
    runner_left_no_new_opticstudio: runner?.cleanup?.newOpticStudioPidsAfterRun === 0,
    user_endpoint_exists_and_token_unchanged: endpointUnchanged,
    user_opticstudio_pids_still_alive: userPidsStillAlive && before.opticStudioPids.length > 0,
    user_status_ok_after_run: statusAfterRun.status === 0,
  }

  stopResult = runCli(['--endpoint', userEndpoint, '--json', 'stop', '--timeout', '15'], 60_000)
  userStarted = false
  await sleep(800)
  const pidsAfterStop = listOpticStudioPids()
  const userGoneAfterStop = before.opticStudioPids.every((pid) => !pidsAfterStop.includes(pid))
  checks.user_daemon_stopped_by_test_owner = stopResult.status === 0
  checks.user_stopped_after_run = userGoneAfterStop && !existsSync(userEndpoint)

  const report = {
    runId, lens, kind: 'existing-user-daemon', outDir, userDir, finishedAt: new Date().toISOString(), exitCode,
    checks, ok: Object.values(checks).every(Boolean),
    before, afterRun: { endpoint: endpointAfterRun, status: { status: statusAfterRun.status, stdoutTail: statusAfterRun.stdout.slice(-800), stderrTail: statusAfterRun.stderr.slice(-400) }, opticStudioPids: pidsAfterRun },
    stopResult: { status: stopResult.status, stdoutTail: stopResult.stdout.slice(-800), stderrTail: stopResult.stderr.slice(-400), opticStudioPidsAfterStop: pidsAfterStop },
    runner: runner === null ? null : { assessment: runner.assessment ?? null, code: runner.code ?? null, cleanup: runner.cleanup ?? null, cleanupBeforeHarnessStop: runner.cleanupBeforeHarnessStop ?? null, toolUse: runner.toolUse ?? null },
  }
  writeFileSync(join(outDir, 'existing-daemon-case.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  console.log(JSON.stringify({ runId, outDir, ok: report.ok, checks, beforePids: before.opticStudioPids, afterRunPids: pidsAfterRun, afterStopPids: pidsAfterStop }, null, 2))
  if (!report.ok) process.exitCode = 1
} catch (error) {
  console.error(error?.stack ?? error)
  process.exitCode = 1
} finally {
  if (userStarted && existsSync(userEndpoint)) {
    try { stopResult = runCli(['--endpoint', userEndpoint, '--json', 'stop', '--timeout', '15'], 60_000) } catch { /* best effort */ }
  }
}
