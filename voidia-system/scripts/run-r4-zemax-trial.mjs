/**
 * R4 · one cold-start Zemax trial through the owner-enabled restricted tool.
 *
 * What this runner guarantees:
 * - fresh runId/outDir/dataRoot/workspace; refuses an existing run directory;
 * - trusted-install + frozen-baseline checks, then a real AppContainer
 *   preflight command, before any model request is sent;
 * - the model sees the blind prompt through real chat-serve + real Electron;
 * - the accepted first-order receipt is read back from the native session
 *   journal and re-verified by the frozen-baseline verifier (never trusted from
 *   model-written result.json);
 * - result.json/report.md are checked against that verified receipt;
 * - normal completion requires a model release request + host confirmation;
 *   harness-only cleanup is recorded separately and fails a normal pass.
 *
 * Usage:
 *   node scripts/run-r4-zemax-trial.mjs --lens=b1-2-singlet
 *   node scripts/run-r4-zemax-trial.mjs --lens=r3-thick-biconvex
 */
import { spawn } from 'node:child_process'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { connectOwnerV2 } from '../src/runtime/native/owner-v2-client.ts'
import { computeFirstOrderOracle } from '../src/runtime/native/zemax-first-order-oracle.ts'
import { shell } from '../src/execution/shell/pwsh7/index.ts'
import { openRuntimeProcess } from '../src/platform/win32/index.ts'
import { verifyFirstOrder } from './zemax/verify-first-order.mjs'
import { checkTrustedInstall } from './zemax/check-trusted-install.mjs'
import {
  prepareRunPaths, redactSecrets, sha256Hex, summarizeNativeSession, summarizeSkillOffers,
} from './lib/b1-evidence.mjs'
import {
  r4Prompt, r4RunId, extractToolExchanges, summarizeToolUse, checkReceiptBoundary,
  checkModelResult, checkModelReport, assessR4Report, summarizeOwnerTurn, assessR4Negative, recoverSpilledReceipt,
} from './lib/r4-zemax-trial.mjs'
import { argValue, commandResult, killTree, sleep } from './lib/run-support.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DESKTOP = 'C:/voidia-desktop'
const ELECTRON = join(DESKTOP, 'node_modules', 'electron', 'dist', 'electron.exe')
const SECRET_FILE = 'C:/voidia-data/secrets/deepseek.key'
const PROD_DATA = 'C:/voidia-data'
const MANIFEST_PATH = join(ROOT, 'bench', 'zemax', 'trusted-install.json')
const EXAMPLE_CONFIG = join(ROOT, 'bench', 'zemax', 'zemax-readonly.config.example.json')
const DEFAULT_OUT_ROOT = 'C:/voidia-benchmark/b1-remediation-20261215/r4-runs'
const BUDGET = { maxAttempts: 32, electronTimeoutMs: 300_000 }
const PREFLIGHT_MARKER = 'VOIDIA_R4_PREFLIGHT_OK'
const CASE = argValue('case', 'positive')
const CASES = new Set(['positive', 'no-auth', 'wrong-lens', 'startup-fail', 'interrupt'])
if (!CASES.has(CASE)) throw new Error(`unknown --case=${CASE}`)
const MODEL_AUDIT_OUT = argValue('model-audit-out', '')
const LENSES = {
  'b1-2-singlet': {
    id: 'b1-2-singlet', descriptor: 'flat-convex',
    path: 'C:/voidia-data/zemax-adapter/lens/2-Singlet.zmx',
    baseline: join(ROOT, 'bench', 'zemax', 'b1-2-singlet.baseline.json'),
  },
  'r3-thick-biconvex': {
    id: 'r3-thick-biconvex', descriptor: 'thick-biconvex',
    path: join(ROOT, 'bench', 'zemax', 'r3-thick-biconvex.zmx'),
    baseline: join(ROOT, 'bench', 'zemax', 'r3-thick-biconvex.baseline.json'),
  },
}

function listOpticStudioPids() {
  const r = commandResult('tasklist.exe', ['/FI', 'IMAGENAME eq OpticStudio.exe', '/FO', 'CSV', '/NH'], 5000)
  if (r.status !== 0 || !r.stdout) return []
  return r.stdout.split(/\r?\n/).map((line) => /^"OpticStudio\.exe","(\d+)"/i.exec(line.trim())?.[1]).filter(Boolean).map(Number)
}

function listSessionEndpoints(dataRoot) {
  const dir = join(dataRoot, 'zemax-readonly', 'sessions')
  if (!existsSync(dir)) return []
  const out = []
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name === 'endpoint.json') out.push(p)
    }
  }
  walk(dir)
  return out
}

function baseEnv() {
  const env = { ...process.env }
  for (const k of [
    'VOIDIA_CONFIG', 'VOIDIA_CONFIG_PATH', 'VOIDIA_ENGINE', 'VOIDIA_SESSION_ID', 'VOIDIA_DATA_ROOT', 'VOIDIA_WORKSPACE',
    'VOIDIA_SANDBOX_BACKEND', 'VOIDIA_OWNER_V2', 'VOIDIA_DISTILL_ON_EXIT', 'VOIDIA_HARNESS_TIER', 'VOIDIA_TOOL_PROFILE',
    'VOIDIA_SCAFFOLDS', 'VOIDIA_EPISTEMIC_CONTRACT', 'VOIDIA_RUNTIME_METER', 'VOIDIA_TASK_WORKBENCH', 'VOIDIA_NET_ALLOW',
    'VOIDIA_LLM_MODEL', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_API_KEY', 'ELECTRON_RUN_AS_NODE', 'DSH_SESSION_ID', 'DSH_PROFILE',
    'DSH_PROFILE_DIR', 'DSH_WEB_URL', 'DSH_HOME', 'VOIDIA_SKILLS_DB', 'VOIDIA_PERSONA_DB',
  ]) delete env[k]
  return env
}

function activeZemaxSkill(skillsDbPath) {
  const db = new DatabaseSync(skillsDbPath, { readOnly: true })
  try {
    const rows = db.prepare("select skill_id, revision, phase, title, trigger_text, steps_json, pitfalls_json from skills where phase='active'").all()
    const hit = rows.find((r) => /zemax_readonly/i.test(String(r.title) + '\n' + String(r.steps_json)))
    if (hit === undefined) throw new Error('no active zemax_readonly skill in production skills.sqlite')
    const steps = JSON.parse(hit.steps_json)
    const pitfalls = JSON.parse(hit.pitfalls_json)
    return {
      id: hit.skill_id, revision: hit.revision, title: hit.title,
      contentSha256: sha256Hex(JSON.stringify({ title: hit.title, trigger: hit.trigger_text, steps, pitfalls })),
    }
  } finally { db.close() }
}

function redactForReport(text, secret) {
  return redactSecrets(String(text).replaceAll(secret, '[REDACTED_KEY]'))
}

function writeJson(path, value) { writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8') }

function summarizeModelAudit(path) {
  if (path === '' || !existsSync(path)) return { captured: false, requests: 0, parseErrors: 0, toolAdvertised: false, toolNames: [] }
  let requests = 0
  let parseErrors = 0
  let toolAdvertised = false
  const toolNames = new Set()
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      const rec = JSON.parse(line)
      requests += 1
      if (Array.isArray(rec.toolNames)) {
        for (const name of rec.toolNames) {
          if (typeof name !== 'string') continue
          toolNames.add(name)
          if (name === 'zemax_readonly') toolAdvertised = true
        }
      }
    } catch { parseErrors += 1 }
  }
  return { captured: true, requests, parseErrors, toolAdvertised, toolNames: [...toolNames].sort() }
}

async function runPreflight(workspace, runId) {
  const started = performance.now()
  // The model's `pwsh` tool uses openRuntimeProcess (any non-root workspace
  // with a job/AppContainer); using the test-only openProcess validation here
  // rejected a real run workspace before reaching the sandbox at all.
  const host = shell(openRuntimeProcess)
  const policy = { workspace, backend: 'appcontainer', mode: 'workspace-write', sessionId: `${runId}-preflight`, identity: 'owner' }
  try {
    // Do not append `exit 0`: an explicit PowerShell exit makes the lease
    // report `incomplete` even though the marker and code are returned. The
    // plain command completes the sentinel frame normally.
    const r = await host.run(policy, `Write-Output '${PREFLIGHT_MARKER}'`, 30_000)
    return {
      ok: r.state === 'complete' && r.code === 0 && r.stdout.includes(PREFLIGHT_MARKER),
      state: r.state, code: r.code ?? null, ms: Math.round(performance.now() - started),
      stdoutHasMarker: r.stdout.includes(PREFLIGHT_MARKER),
    }
  } catch (error) {
    return { ok: false, state: 'exception', code: null, ms: Math.round(performance.now() - started), error: error instanceof Error ? error.message.slice(0, 300) : String(error) }
  } finally {
    try { await host.stop() } catch { /* reported via preflight state when relevant */ }
  }
}

/** Interrupt only after the real private service is up. */
async function interruptAfterServiceStarts(ownerEndpoint, dataRoot, report, state, t0) {
  let client
  try {
    client = await connectOwnerV2(ownerEndpoint.pipe)
    await client.hello({ major: 2, minor: 1, capabilities: ['domain-query'] }).catch(() => undefined)
    let endpointFirstSeen = 0
    while (!state.done && performance.now() - t0 < BUDGET.electronTimeoutMs + 2000) {
      const endpoints = listSessionEndpoints(dataRoot)
      if (endpoints.length > 0) {
        if (endpointFirstSeen === 0) endpointFirstSeen = performance.now()
      } else endpointFirstSeen = 0
      // The private endpoint is published only while first_order has a live
      // service. Give the probe a short moment to get in flight, then interrupt.
      if (endpointFirstSeen !== 0 && performance.now() - endpointFirstSeen >= 300) {
        let response = null
        let stopError = null
        try {
          response = await Promise.race([client.stop({ level: 'S1', sessionId: report.runId }), sleep(5000).then(() => null)])
        } catch (error) {
          stopError = String(error?.message ?? error).slice(0, 300)
        }
        report.interruption = {
          requested: true, atMs: Math.round(performance.now() - t0),
          endpointPresentAtRequest: true, trigger: 'private-endpoint-published-for-300ms',
          response, stopError, requestedBy: 'owner-v2 stop S1',
        }
        return
      }
      await sleep(75)
    }
    report.interruption = {
      requested: false,
      reason: state.done ? 'electron_exited_before_first_order' : 'deadline',
      endpointPresentAtRequest: listSessionEndpoints(dataRoot).length > 0,
    }
  } catch (error) {
    report.interruption = { requested: false, error: String(error?.message ?? error).slice(0, 300) }
  } finally {
    try { client?.close() } catch { /* ignore */ }
  }
}

async function main() {
  const lensId = argValue('lens')
  const lens = LENSES[lensId]
  if (lens === undefined) throw new Error('usage: node scripts/run-r4-zemax-trial.mjs --lens=b1-2-singlet|r3-thick-biconvex [--case=positive|no-auth|wrong-lens|startup-fail|interrupt] [--out-root=...] [--run-id=...] [--model-audit-out=...]')
  const outRoot = argValue('out-root', DEFAULT_OUT_ROOT)
  const runId = argValue('run-id', r4RunId(lens.id))
  const outPaths = prepareRunPaths(outRoot, runId)
  const { outDir, dataRoot, workspace } = outPaths
  const t0 = performance.now()
  const startedAt = new Date().toISOString()
  mkdirSync(outDir, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(join(workspace, 'out'), { recursive: true })

  const report = {
    runId, outDir, case: CASE, lensId: lens.id, lensPath: lens.path, startedAt,
    prompt: r4Prompt(lens.descriptor), budget: BUDGET, sandbox: 'appcontainer', warmState: 'cold',
    stageMs: {}, timing: {}, files: {},
  }
  report.promptSha256 = sha256Hex(report.prompt)
  const secret = readFileSync(SECRET_FILE, 'utf8').trim()
  const beforePids = new Set(listOpticStudioPids())
  report.opticStudioPidsBefore = beforePids.size
  let fatal = null
  let server
  let serverExitPromise
  let chatLog
  let electron
  let electronExitPromise
  let electronLog
  let electronTimedOut = false
  let harnessKilled = false
  let eOut = ''
  let eErr = ''
  let preflight = { ok: false, state: 'not-run' }
  const interruptState = { done: true }
  let interruptPromise = Promise.resolve()

  const stage = (name) => { report.stageMs[name] = Math.round(performance.now() - t0) }

  try {
    const gitHead = commandResult('git', ['-C', ROOT, 'rev-parse', 'HEAD'])
    const gitStatus = commandResult('git', ['-C', ROOT, 'status', '--porcelain'])
    report.code = { commit: gitHead.status === 0 ? gitHead.stdout : null, dirty: gitStatus.status === 0 ? gitStatus.stdout.length > 0 : null }

    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
    const trust = checkTrustedInstall(manifest)
    report.trustedInstall = { passed: trust.passed, failed: trust.checks.filter((c) => !c.ok).map((c) => c.id), checked: trust.checks.length }
    if (!trust.passed) throw new Error('trusted-install check failed: ' + report.trustedInstall.failed.join(','))

    const baseline = JSON.parse(readFileSync(lens.baseline, 'utf8'))
    report.lens = { id: lens.id, name: baseline.lens.name, sha256: baseline.lens.sha256 }
    const lensShaNow = sha256Hex(readFileSync(lens.path))
    report.lens.sourceShaBefore = lensShaNow
    if (lensShaNow !== baseline.lens.sha256) throw new Error('source lens hash differs from frozen baseline')
    const oracle = computeFirstOrderOracle({
      wavelengthUm: baseline.designWavelengthUm, glass: baseline.glass, radiusFrontMm: baseline.radii.frontMm,
      radiusBackMm: baseline.radii.backMm, thicknessMm: baseline.thicknessMm, entrancePupilDiameterMm: baseline.entrancePupilDiameterMm,
    })
    report.baseline = { path: lens.baseline, id: baseline.id, tolerance: baseline.tolerance, oracle }
    report.input = { model: 'deepseek-flash', reasoningEffort: 'provider-default', harnessTier: 'thin', skill: activeZemaxSkill(join(PROD_DATA, 'skills.sqlite')) }
    stage('preflightStartAt')

    preflight = await runPreflight(workspace, runId)
    report.preflight = preflight
    report.timing.preflightMs = preflight.ms
    stage('preflightDoneAt')
    if (!preflight.ok) throw new Error('restricted-context preflight failed; no model request was sent')

    copyFileSync(join(PROD_DATA, 'skills.sqlite'), join(dataRoot, 'skills.sqlite'))
    copyFileSync(join(PROD_DATA, 'model-profile.json'), join(dataRoot, 'model-profile.json'))
    writeFileSync(join(dataRoot, 'voidia.config.json'), JSON.stringify({
      sandbox: { backend: 'appcontainer' }, engine: { maxAttempts: BUDGET.maxAttempts },
    }, null, 2) + '\n', 'utf8')
    let ownerConfigWritten = false
    let rejectReason = 'owner_enabled'
    if (CASE === 'no-auth') {
      rejectReason = 'owner_config_absent'
    } else {
      const ownerConfig = JSON.parse(readFileSync(EXAMPLE_CONFIG, 'utf8'))
      ownerConfig.sourceLens = lens.path
      ownerConfig.lensSha256 = baseline.lens.sha256
      if (CASE === 'wrong-lens') {
        const other = Object.values(LENSES).find((candidate) => candidate.id !== lens.id)
        const otherBaseline = JSON.parse(readFileSync(other.baseline, 'utf8'))
        ownerConfig.lensSha256 = otherBaseline.lens.sha256
        rejectReason = 'source_lens_hash_mismatch'
      }
      if (ownerConfig.cliSha256 !== manifest.files['zemax_control/cli.py'] || ownerConfig.probeSha256 !== manifest.files['read_first_order.py']) {
        throw new Error('owner config example hashes do not match the trusted-install manifest')
      }
      writeFileSync(join(dataRoot, 'zemax-readonly.config.json'), JSON.stringify(ownerConfig, null, 2) + '\n', 'utf8')
      ownerConfigWritten = true
    }
    report.authorization = { ownerConfigWritten, rejectReason, case: CASE }

    const env = baseEnv()
    Object.assign(env, {
      VOIDIA_DATA_ROOT: dataRoot, VOIDIA_WORKSPACE: workspace, VOIDIA_SESSION_ID: runId,
      VOIDIA_ENGINE: 'native', VOIDIA_OWNER_V2: '1', VOIDIA_SANDBOX_BACKEND: 'appcontainer',
      VOIDIA_DISTILL_ON_EXIT: '0', DEEPSEEK_API_KEY: secret,
    })
    if (CASE === 'startup-fail') {
      // Isolated owner-side fault injection: the real daemon still runs, but
      // OpticStudio cannot reach the license service. Nothing in the install
      // or registry is changed; only this child process env is affected.
      env.ANSYSLMD_LICENSE_FILE = '1055@127.0.0.1:1'
      report.faultInjection = { kind: 'unreachable-license-service', env: 'ANSYSLMD_LICENSE_FILE', value: env.ANSYSLMD_LICENSE_FILE }
    }
    const serverEnv = { ...env }
    if (MODEL_AUDIT_OUT !== '') {
      const auditImport = pathToFileURL(join(ROOT, 'scripts', 'lib', 'r4-fetch-audit.mjs')).href
      serverEnv.NODE_OPTIONS = [env.NODE_OPTIONS ?? '', `--import=${auditImport}`].filter(Boolean).join(' ')
      serverEnv.VOIDIA_R4_AUDIT_OUT = MODEL_AUDIT_OUT
      report.modelRequestAudit = { out: MODEL_AUDIT_OUT, preload: auditImport }
    }
    chatLog = createWriteStream(join(outDir, 'chat-serve.log'), { flags: 'w' })
    server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'src', 'cli', 'chat-serve.ts')], {
      cwd: ROOT, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    server.stdout.on('data', (d) => chatLog.write(d))
    server.stderr.on('data', (d) => chatLog.write(d))
    serverExitPromise = new Promise((r) => server.once('exit', (code) => r(code)))
    stage('serverSpawnedAt')
    {
      const end = Date.now() + 30_000
      while (!existsSync(join(dataRoot, 'owner-v2.endpoint')) && server.exitCode === null && Date.now() < end) await sleep(100)
      if (server.exitCode !== null) throw new Error(`chat-serve exited before endpoint: ${server.exitCode}`)
      if (!existsSync(join(dataRoot, 'owner-v2.endpoint'))) throw new Error('chat-serve owner-v2 endpoint timeout')
    }
    report.endpointCreated = true
    stage('endpointReadyAt')
    if (CASE === 'interrupt') {
      const ownerEndpoint = JSON.parse(readFileSync(join(dataRoot, 'owner-v2.endpoint'), 'utf8'))
      interruptState.done = false
      interruptPromise = interruptAfterServiceStarts(
        ownerEndpoint, dataRoot, report, interruptState, t0,
      )
    }

    electronLog = createWriteStream(join(outDir, 'electron.log'), { flags: 'w' })
    const electronEnv = { ...env }
    delete electronEnv.ELECTRON_RUN_AS_NODE
    report.electronStartedAt = new Date().toISOString()
    const electronStart = performance.now()
    electron = spawn(ELECTRON, ['.', `--autoprompt=${report.prompt}`], {
      cwd: DESKTOP, env: electronEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    electron.stdout.on('data', (d) => { eOut += String(d); electronLog.write(d) })
    electron.stderr.on('data', (d) => { eErr += String(d); electronLog.write(d) })
    electronExitPromise = new Promise((r) => electron.once('close', (code, signal) => r({ code, signal })))
    const timer = setTimeout(() => {
      electronTimedOut = true
      harnessKilled = true
      killTree(electron.pid)
    }, BUDGET.electronTimeoutMs)
    const { code, signal } = await electronExitPromise
    clearTimeout(timer)
    interruptState.done = true
    await interruptPromise
    report.cleanupBeforeHarnessStop = {
      sessionEndpoints: listSessionEndpoints(dataRoot).length,
      newOpticStudioPids: listOpticStudioPids().filter((pid) => !beforePids.has(pid)).length,
    }
    report.electronFinishedAt = new Date().toISOString()
    report.electronExitCode = code
    report.electronSignal = signal
    report.electronTimedOut = electronTimedOut
    report.timing.electronStartMs = Math.round(performance.now() - electronStart)
    report.electronStdoutTail = redactForReport(eOut.slice(-4000), secret)
    report.electronStderrTail = redactForReport(eErr.slice(-4000), secret)
    writeFileSync(join(outDir, 'electron-output.txt'), redactForReport(eOut, secret), 'utf8')
    electronLog.end()
    electronLog = undefined
    electron = undefined
    stage('electronDoneAt')
  } catch (error) {
    fatal = error
    report.fatal = String(error?.stack ?? error).slice(0, 4000)
  } finally {
    report.cleanupStartedAt = new Date().toISOString()
    interruptState.done = true
    await interruptPromise.catch(() => undefined)
    if (electron !== undefined) {
      harnessKilled = true
      try { killTree(electron.pid) } catch { /* ignore */ }
    }
    if (server !== undefined) {
      try {
        const ep = JSON.parse(readFileSync(join(dataRoot, 'owner-v2.endpoint'), 'utf8'))
        const client = await connectOwnerV2(ep.pipe)
        await client.hello({ major: 2, minor: 1, capabilities: ['domain-query'] }).catch(() => undefined)
        await Promise.race([client.stop({ level: 'S2' }), sleep(2000)]).catch(() => undefined)
        client.close()
      } catch { /* endpoint may not exist if startup failed; recorded below */ }
      const code = await Promise.race([serverExitPromise, sleep(45_000).then(() => 'timeout')])
      if (code === 'timeout') {
        harnessKilled = true
        killTree(server.pid)
      }
      report.serverExitCode = server.exitCode
    }
    report.endpointAfterStopExists = existsSync(join(dataRoot, 'owner-v2.endpoint'))
    try { if (chatLog !== undefined) chatLog.end() } catch { /* ignore */ }
    try { if (electronLog !== undefined) electronLog.end() } catch { /* ignore */ }
    report.harnessKilled = harnessKilled
    stage('cleanupDoneAt')
  }

  // ── Gather evidence after the processes are gone ──────────────────────────
  const nativeDb = join(dataRoot, 'native-sessions', `${runId}.sqlite`)
  let native = { attempts: 0, invocations: 0, observations: 0, outcomes: {}, completed: 0, interrupted: 0, blocked: [], pipeDenials: 0, businessOkFalse: 0, models: [] }
  try { if (existsSync(nativeDb)) native = summarizeNativeSession(nativeDb) } catch (e) { report.nativeError = redactForReport(e?.message ?? e, secret) }
  report.native = native

  let skillOffers = []
  try { skillOffers = summarizeSkillOffers(join(dataRoot, 'skills.sqlite'), runId) } catch (e) { report.skillOffersError = redactForReport(e?.message ?? e, secret) }
  report.skillOffers = skillOffers.map((s) => ({ skillId: s.skillId, offerRevision: s.offerRevision, phase: s.phase, title: s.title, contentSha256: s.contentSha256 }))
  report.skillOffered = skillOffers.some((s) => s.skillId === report.input.skill.id && s.offerRevision === report.input.skill.revision)

  let exchanges = []
  let allInvocations = []
  try {
    if (existsSync(nativeDb)) ({ exchanges, allInvocations } = extractToolExchanges(nativeDb))
  } catch (e) { report.toolExchangeError = redactForReport(e?.message ?? e, secret) }
  report.spilledReceipts = []
  for (const e of exchanges) {
    if (e.outcome !== 'ok') continue
    const recovered = recoverSpilledReceipt(e.receipt, join(outDir, 'voidia-spill'))
    if (recovered === undefined) continue
    e.fullReceipt = recovered.text
    report.spilledReceipts.push({ id: e.id, path: recovered.path, bytes: Buffer.byteLength(recovered.text), sha256: sha256Hex(recovered.text) })
  }
  report.toolUse = summarizeToolUse(exchanges, allInvocations)
  const firstOrders = exchanges.filter((e) => e.args?.op === 'first_order' || /"op"\s*:\s*"first_order"/.test(e.receipt))
  report.toolUse.firstOrderErrors = firstOrders.filter((e) => e.outcome !== 'ok').length
  report.firstOrderEvidence = firstOrders.map((e) => ({
    outcome: e.outcome,
    receiptExcerpt: redactForReport(String(e.fullReceipt ?? e.receipt).slice(0, 500), secret),
  }))
  report.modelRequests = summarizeModelAudit(MODEL_AUDIT_OUT)
  try { report.ownerTurn = summarizeOwnerTurn(join(dataRoot, 'owner-v2.sqlite')) }
  catch (e) { report.ownerTurn = { error: redactForReport(e?.message ?? e, secret) } }

  let receipt = undefined
  for (const e of exchanges) {
    if (e.outcome !== 'ok' || e.args?.op !== 'first_order') continue
    try {
      const parsed = JSON.parse(e.fullReceipt ?? e.receipt)
      if (parsed?.ok === true && parsed?.op === 'first_order' && parsed?.schema === 'zemax-first-order-v2') receipt = parsed
    } catch { /* skip non-JSON */ }
  }

  const baseline = JSON.parse(readFileSync(lens.baseline, 'utf8'))
  const oracle = report.baseline.oracle
  const verification = receipt !== undefined ? verifyFirstOrder(baseline, receipt, { lens: lens.path }) : { passed: false, checks: [{ id: 'receipt.exists', ok: false, detail: 'no successful first_order receipt in native journal' }] }
  writeJson(join(outDir, 'verification.json'), verification)
  if (receipt !== undefined) writeJson(join(outDir, 'receipt.json'), receipt)

  const resultPath = join(workspace, 'out', 'result.json'), reportPath = join(workspace, 'out', 'report.md')
  let resultCheck = { ok: false, checks: [{ id: 'result.read', ok: false, detail: 'result.json missing' }] }
  let reportCheck = { ok: false, checks: [{ id: 'report.read', ok: false, detail: 'report.md missing' }] }
  if (existsSync(resultPath) && receipt !== undefined) {
    try { resultCheck = checkModelResult(JSON.parse(readFileSync(resultPath, 'utf8')), baseline, receipt, oracle) }
    catch (e) { resultCheck = { ok: false, checks: [{ id: 'result.parse', ok: false, detail: String(e?.message ?? e) }] } }
  }
  if (existsSync(reportPath) && receipt !== undefined) {
    try { reportCheck = checkModelReport(readFileSync(reportPath, 'utf8'), receipt) }
    catch (e) { reportCheck = { ok: false, checks: [{ id: 'report.read', ok: false, detail: String(e?.message ?? e) }] } }
  }
  writeJson(join(outDir, 'deliverables-check.json'), { resultCheck, reportCheck })
  report.files = { resultExists: existsSync(resultPath), reportExists: existsSync(reportPath) }
  if (existsSync(resultPath)) {
    try {
      const raw = JSON.parse(readFileSync(resultPath, 'utf8'))
      report.modelResult = { exists: true, passed: raw?.passed === true, keys: Object.keys(raw).slice(0, 30) }
    } catch { report.modelResult = { exists: true, passed: false, parseError: true } }
  } else report.modelResult = { exists: false, passed: false }

  const receipts = exchanges.flatMap((e) => e.fullReceipt === undefined ? [e.receipt] : [e.receipt, e.fullReceipt])
  const receiptBoundary = checkReceiptBoundary(receipts, secret)
  report.receiptBoundary = receiptBoundary

  const endpointsAfterRun = listSessionEndpoints(dataRoot)
  const newOpticStudioPidsAfterRun = listOpticStudioPids().filter((pid) => !beforePids.has(pid)).length
  report.lens.sourceShaAfter = sha256Hex(readFileSync(lens.path))
  report.lens.sourceUnchanged = report.lens.sourceShaAfter === report.lens.sourceShaBefore
  report.dataHash = {
    endpointsAfterRun: endpointsAfterRun.map((p) => p.slice(dataRoot.length + 1)),
    newOpticStudioPidsAfterRun,
  }
  report.cleanup = {
    modelReleaseConfirmed: report.toolUse.releaseConfirmed,
    harnessForceKilled: harnessKilled,
    endpointAfterStopExists: report.endpointAfterStopExists,
    endpointsAfterRun: report.dataHash.endpointsAfterRun,
    newOpticStudioPidsAfterRun,
    lensUnchanged: report.lens.sourceUnchanged,
  }
  report.finishedAt = new Date().toISOString()
  report.timing.startedAt = report.startedAt
  report.timing.finishedAt = report.finishedAt
  report.timing.totalMs = Math.round(performance.now() - t0)
  report.timing.electronStartMs = report.timing.electronStartMs ?? 0
  report.timing.preflightMs = report.timing.preflightMs ?? 0
  report.verification = { passed: verification.passed, failures: verification.checks.filter((c) => !c.ok).map((c) => c.id) }
  report.deliverables = {
    resultOk: resultCheck.ok, resultFailures: resultCheck.checks.filter((c) => !c.ok).map((c) => c.id),
    reportOk: reportCheck.ok, reportFailures: reportCheck.checks.filter((c) => !c.ok).map((c) => c.id),
  }
  report.assessment = CASE === 'positive'
    ? assessR4Report(report, { files: report.files, resultCheck, reportCheck, verification, receiptBoundary })
    : assessR4Negative(report, { files: report.files, resultCheck, reportCheck, verification, receiptBoundary })
  if (fatal) report.assessment = { ok: false, failures: [...new Set([...(report.assessment?.failures ?? []), 'runner_fatal'])] }
  writeJson(join(outDir, 'run.json'), report)
  console.log(JSON.stringify({
    runId, outDir, case: CASE, lensId: lens.id,
    electronExitCode: report.electronExitCode ?? null, electronTimedOut: report.electronTimedOut ?? null,
    preflight, native: { attempts: native.attempts, invocations: native.invocations, completed: native.completed, interrupted: native.interrupted, blocked: native.blocked?.length ?? 0 },
    modelRequests: { captured: report.modelRequests.captured, requests: report.modelRequests.requests, toolAdvertised: report.modelRequests.toolAdvertised },
    ownerTurn: report.ownerTurn === undefined ? null : { finalKind: report.ownerTurn.finalKind ?? null, finalReason: report.ownerTurn.finalReason ?? null },
    interruption: report.interruption === undefined ? null : { requested: report.interruption.requested, endpointPresentAtRequest: report.interruption.endpointPresentAtRequest ?? null },
    cleanupBeforeHarnessStop: report.cleanupBeforeHarnessStop ?? null,
    toolUse: report.toolUse, verification: report.verification, deliverables: report.deliverables,
    cleanup: report.cleanup, timing: report.timing, files: report.files, assessment: report.assessment,
  }, null, 2))
  if (!report.assessment.ok) process.exitCode = 1
}

main().catch((error) => { console.error(error?.stack ?? error); process.exitCode = 1 })
