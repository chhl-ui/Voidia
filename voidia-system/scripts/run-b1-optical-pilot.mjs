/**
 * R0 · B1 optical pilot runner.
 *
 * One unique runId -> one fresh outputDir/dataRoot/workspace. Existing run
 * directories are refused. Time starts before the warm daemon start. The raw
 * evidence stays in the run directory but run.json is redacted; the numeric
 * gate is recomputed from native-session events, never copied from logs.
 *
 * This runner still uses the old direct zemax-cli path + local sandbox; until
 * R1 replaces it with the restricted host adapter these runs are diagnostic
 * only and must not be used as daily-trial evidence.
 */
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { connectOwnerV2 } from '../src/runtime/native/owner-v2-client.ts'
import {
  assessPilotReport, newRunId, prepareRunPaths, redactSecrets, sha256Hex, summarizeNativeSession, summarizeSkillOffers, warmStartFailed,
} from './lib/b1-evidence.mjs'
import { argValue, commandResult, killTree, sleep, waitUntil } from './lib/run-support.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const DEFAULT_OUT_ROOT = 'C:/prts-benchmark/b1-optical-runs'
const DESKTOP = resolve(ROOT, '..', 'voidia-desktop')
const ZEMAX_ROOT = 'C:/prts-workspace'
const ELECTRON = join(DESKTOP, 'node_modules', 'electron', 'dist', 'electron.exe')
const ZEMAX_PY = 'C:/Users/Administrator/.venvs/zemax-api/Scripts/python.exe'
const ZEMAX_CLI = join(ZEMAX_ROOT, 'zemax_control', 'cli.py')
const SAMPLE = 'C:/Users/Administrator/Documents/Zemax/Samples/Design Applications/Lasers and Fibers/Laser Lenses/2- Singlet.zmx'
const KEY = readFileSync('C:/prts-data/secrets/deepseek.key', 'utf8').trim()
const PROMPT = [
  '请用本机 Zemax / OpticStudio 对工作区里的单透镜副本 `data\\2-Singlet.zmx` 做一次第一阶光学核验（只读，不能修改该文件或原始样例）。',
  '1) 打开镜头，读取 LDE 的设计波长（µm）、玻璃、第一片透镜两个面的半径与玻璃厚度；',
  '2) 用 ZOS-API 给出该镜头的 EFL（mm）和近轴工作 F/#；',
  '3) 另用独立路径复核：用 N-BK7 的 Sellmeier 系数（B1=1.03961212, B2=0.231792344, B3=1.01046945; C1=0.00600069867, C2=0.0200179144, C3=103.560653，λ 单位 µm）算出设计波长下的折射率 n，再用近轴矩阵/厚透镜公式从表面数据复算 EFL，写清两者之差；',
  '4) 将结果写入 `out\\result.json`，必须含字段：lens_name、design_wavelength_um、glass、n_bk7、surface_1_radius_mm、glass_thickness_mm、efl_zemax_mm、efl_sellmeier_mm、abs_diff_mm、passed（abs_diff_mm < 0.01）。另写 `out\\report.md` 记下实际命令、数值与核验过程；',
  '5) 完成后停掉你启动的光学服务并确认端点已清除，回复关键数值。',
].join(' ')

function baseEnv() {
  const env = { ...process.env }
  for (const k of [
    'VOIDIA_CONFIG', 'VOIDIA_CONFIG_PATH', 'VOIDIA_ENGINE', 'VOIDIA_SESSION_ID', 'VOIDIA_DATA_ROOT', 'VOIDIA_WORKSPACE',
    'VOIDIA_SANDBOX_BACKEND', 'VOIDIA_OWNER_V2', 'VOIDIA_DISTILL_ON_EXIT', 'VOIDIA_HARNESS_TIER', 'VOIDIA_TOOL_PROFILE',
    'VOIDIA_SCAFFOLDS', 'VOIDIA_EPISTEMIC_CONTRACT', 'VOIDIA_RUNTIME_METER', 'VOIDIA_TASK_WORKBENCH', 'VOIDIA_NET_ALLOW',
    'DEEPSEEK_BASE_URL', 'ELECTRON_RUN_AS_NODE', 'DSH_SESSION_ID', 'DSH_PROFILE', 'DSH_PROFILE_DIR',
    'DSH_WEB_URL', 'DSH_HOME',
  ]) delete env[k]
  return env
}

function hashFile(path) {
  return existsSync(path) ? sha256Hex(readFileSync(path)) : null
}

function externalVersions() {
  const files = ['cli.py', 'daemon.py', 'lde.py', 'zemax-cli.cmd', 'test_daemon_cli.py']
  const hashes = {}
  for (const f of files) hashes[f] = hashFile(join(ZEMAX_ROOT, 'zemax_control', f))
  const git = commandResult('git', ['-C', ROOT, 'rev-parse', 'HEAD'])
  const status = commandResult('git', ['-C', ROOT, 'status', '--porcelain'])
  return { gitCommit: git.status === 0 ? git.stdout : null, gitDirty: status.status === 0 ? status.stdout.length > 0 : null, files: hashes }
}

function makeReportBase(outPaths, startedAt, t0) {
  return {
    runId: outPaths.runId,
    outDir: outPaths.outDir,
    startedAt,
    prompt: PROMPT,
    promptSha256: sha256Hex(PROMPT),
    sandbox: 'local',
    budget: { maxAttempts: 32, electronTimeoutMs: 300_000 },
    externalVersions: externalVersions(),
    stageMs: {},
    _t0: t0,
  }
}

function stage(report, name) {
  report.stageMs[name] = Math.round(performance.now() - report._t0)
}

async function main() {
  const outRoot = argValue('out-root', process.env.VOIDIA_B1_OUT_ROOT || DEFAULT_OUT_ROOT)
  const runId = argValue('run-id', newRunId())
  const outPaths = prepareRunPaths(outRoot, runId)
  const { outDir, dataRoot, workspace } = outPaths
  if (!existsSync(ELECTRON)) throw new Error('electron.exe missing')
  const startedAt = new Date().toISOString()
  const t0 = performance.now()
  mkdirSync(outDir, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(join(workspace, 'data'), { recursive: true })
  mkdirSync(join(workspace, 'out'), { recursive: true })
  const report = makeReportBase(outPaths, startedAt, t0)

  // From this point every failure must leave an independent, named evidence dir.
  let fatal = null
  try {
    copyFileSync('C:/prts-data/skills.sqlite', join(dataRoot, 'skills.sqlite'))
    copyFileSync('C:/prts-data/model-profile.json', join(dataRoot, 'model-profile.json'))
    writeFileSync(join(dataRoot, 'prts.config.json'), JSON.stringify({
      sandbox: { backend: 'local', toolchainPaths: ['C:/Python314', 'C:/Program Files/nodejs', 'C:/Program Files/Git/cmd'] },
      engine: { maxAttempts: 32 },
    }, null, 2) + '\n', 'utf8')
    copyFileSync(SAMPLE, join(workspace, 'data', '2-Singlet.zmx'))
    report.lensSha256 = hashFile(join(workspace, 'data', '2-Singlet.zmx'))

    stage(report, 'warmStartAt')
    const warmStarted = performance.now()
    const warm = spawnSync(ZEMAX_PY, [ZEMAX_CLI, '--json', 'start', '--mode', 'standalone', '--idle-timeout', '1800'], {
      encoding: 'utf8', timeout: 120_000, windowsHide: true,
    })
    report.stageMs.warmStartMs = Math.round(performance.now() - warmStarted)
    let warmJson = null
    try { warmJson = JSON.parse((warm.stdout ?? '').trim()) } catch { /* reported below */ }
    report.warmStart = { status: warm.status, signal: warm.signal, ok: warmJson?.ok === true, reused: warmJson?.reused ?? null }
    stage(report, 'warmStartDoneAt')
    if (warmStartFailed({ status: warm.status, ok: warmJson?.ok === true })) {
      writeFileSync(join(outDir, 'warm-failure.log'), `status=${warm.status}\nstdout=${redactSecrets(warm.stdout ?? '')}\nstderr=${redactSecrets(warm.stderr ?? '')}\n`, 'utf8')
      throw new Error(`Zemax warm start failed (status=${warm.status})`)
    }
    report.zemaxPrestarted = true

    const chatLog = createWriteStream(join(outDir, 'chat-serve.log'), { flags: 'w' })
    const env = baseEnv()
    Object.assign(env, {
      VOIDIA_DATA_ROOT: dataRoot, VOIDIA_WORKSPACE: workspace, VOIDIA_SESSION_ID: runId,
      VOIDIA_ENGINE: 'native', VOIDIA_OWNER_V2: '1', VOIDIA_SANDBOX_BACKEND: 'local',
      VOIDIA_DISTILL_ON_EXIT: '0', DEEPSEEK_API_KEY: KEY,
    })
    const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'src', 'cli', 'chat-serve.ts')], {
      cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    server.stdout.on('data', (d) => chatLog.write(d))
    server.stderr.on('data', (d) => chatLog.write(d))
    const serverExit = new Promise((r) => server.once('exit', (code) => r(code)))
    stage(report, 'serverSpawnedAt')
    try {
      await waitUntil(() => existsSync(join(dataRoot, 'owner-v2.endpoint')) || (server.exitCode !== null && 'exited'), 30_000, 'chat-serve endpoint')
      if (server.exitCode !== null) throw new Error(`chat-serve exited ${server.exitCode}`)
      report.endpointCreated = true
      stage(report, 'endpointReadyAt')

      const electronLog = createWriteStream(join(outDir, 'electron.log'), { flags: 'w' })
      const electronEnv = { ...env }
      delete electronEnv.ELECTRON_RUN_AS_NODE
      report.electronStartedAt = new Date().toISOString()
      const electronStart = performance.now()
      const electron = spawn(ELECTRON, ['.', `--autoprompt=${PROMPT}`], {
        cwd: DESKTOP, env: electronEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      })
      let eOut = '', eErr = ''
      electron.stdout.on('data', (d) => { eOut += String(d); electronLog.write(d) })
      electron.stderr.on('data', (d) => { eErr += String(d); electronLog.write(d) })
      const exit = new Promise((r) => electron.once('close', (code, signal) => r({ code, signal })))
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; killTree(electron.pid) }, 300_000)
      const { code, signal } = await exit
      clearTimeout(timer)
      report.electronFinishedAt = new Date().toISOString()
      report.electronExitCode = code
      report.electronSignal = signal
      report.electronTimedOut = timedOut
      report.stageMs.electronWallMs = Math.round(performance.now() - electronStart)
      report.electronStartMs = report.stageMs.electronWallMs
      report.electronStdoutTail = redactSecrets(eOut.slice(-4000))
      report.electronStderrTail = redactSecrets(eErr.slice(-4000))
      writeFileSync(join(outDir, 'electron-output.txt'), eOut, 'utf8')
      electronLog.end()
      stage(report, 'electronDoneAt')
    } finally {
      report.cleanupStartedAt = new Date().toISOString()
      try {
        const raw = readFileSync(join(dataRoot, 'owner-v2.endpoint'), 'utf8')
        const ep = JSON.parse(raw)
        const client = await connectOwnerV2(ep.pipe)
        await client.hello({ major: 2, minor: 1, capabilities: ['domain-query'] }).catch(() => undefined)
        await Promise.race([client.stop({ level: 'S2' }), sleep(2000)]).catch(() => undefined)
        client.close()
      } catch { /* endpoint may not exist if startup failed */ }
      const code = await Promise.race([serverExit, sleep(3000).then(() => 'timeout')])
      if (code === 'timeout') killTree(server.pid)
      report.serverExitCode = server.exitCode
      report.endpointAfterStop = existsSync(join(dataRoot, 'owner-v2.endpoint'))
      report.zemaxEndpointAfterModel = existsSync(join(ZEMAX_ROOT, '.zemax-daemon.endpoint.json'))
      if (report.zemaxEndpointAfterModel) {
        spawnSync(ZEMAX_PY, [ZEMAX_CLI, '--json', 'stop'], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
        report.zemaxStoppedByHarness = true
      }
      report.zemaxEndpointAfterRun = existsSync(join(ZEMAX_ROOT, '.zemax-daemon.endpoint.json'))
      stage(report, 'cleanupDoneAt')
      chatLog.end()
    }
  } catch (err) {
    fatal = err
    report.fatal = String(err?.stack ?? err).slice(0, 4000)
  }

  // Recompute counts from the native event store, independent of Electron logs.
  try {
    const nativeDb = join(dataRoot, 'native-sessions', `${runId}.sqlite`)
    report.native = existsSync(nativeDb) ? summarizeNativeSession(nativeDb) : { attempts: 0, invocations: 0, observations: 0, outcomes: {}, completed: 0, blocked: [], businessOkFalse: 0, pipeDenials: 0, models: [] }
    report.skillsOffered = summarizeSkillOffers(join(dataRoot, 'skills.sqlite'), runId)
  } catch (err) {
    report.nativeError = String(err?.message ?? err)
  }
  report.finishedAt = new Date().toISOString()
  report.timing = {
    startedAt: report.startedAt, finishedAt: report.finishedAt,
    warmStartMs: report.stageMs.warmStartMs, electronStartMs: report.electronStartMs,
    totalMs: Math.round(performance.now() - t0),
  }
  report.cleanup = {
    endpointAfterModel: report.zemaxEndpointAfterModel ?? null,
    endpointAfterRun: report.zemaxEndpointAfterRun ?? null,
    endpointAfterServerStop: report.endpointAfterStop ?? null,
    modelStopped: report.zemaxEndpointAfterModel === false,
    harnessStopped: report.zemaxStoppedByHarness === true,
  }
  delete report._t0
  const files = { resultExists: existsSync(join(workspace, 'out', 'result.json')), reportExists: existsSync(join(workspace, 'out', 'report.md')) }
  report.files = files
  report.assessment = assessPilotReport(report, files)
  if (fatal) report.assessment = { ok: false, failures: [...new Set([...(report.assessment?.failures ?? []), 'runner_fatal'])] }
  writeFileSync(join(outDir, 'run.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify({
    runId, outDir, electronExitCode: report.electronExitCode, electronTimedOut: report.electronTimedOut,
    native: report.native && { attempts: report.native.attempts, invocations: report.native.invocations, outcomes: report.native.outcomes, pipeDenials: report.native.pipeDenials, businessOkFalse: report.native.businessOkFalse, blocked: report.native.blocked?.length },
    files, assessment: report.assessment, cleanup: report.cleanup,
  }))
  if (!report.assessment.ok) process.exitCode = 1
  if (fatal) throw fatal
}

main().catch((err) => { console.error(err?.stack ?? err); process.exitCode = 1 })
