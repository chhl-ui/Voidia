/**
 * Zero-DSH runtime preflight for the default Native engine:
 * - Protects production data root from test pollution (`assertSafeDataRoot`);
 * - Opens & verifies PersonaStore hash chain;
 * - Probes model backend reachability & clamps context window;
 * - Zero `@deepseek-ai/*`, zero `child_process`, zero `src/sandbox/*` imports (AB9 clean).
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { resolveDataStorePath } from '../../core/data-stores.ts'
import { mkdirSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { PersonaStore } from '../../persona/index.ts'
import {
  clampContextWindow,
  probeModelBackend,
  startupProbeWarning,
  type ModelBackendStatus,
} from '../providers/model-probe.ts'
import { isLocalLoopbackBaseUrl } from '../providers/anthropic-sse-compat.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

function normalizeForPrefixCheck(targetPath: string): string {
  let resolved = resolve(targetPath)
  try {
    resolved = realpathSync(resolved)
  } catch { /* directory may not exist yet */ }
  const cleaned = resolved.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned
}

/**
 * M0 guard: refuse writing to production data root (`C:\prts-data` by default)
 * when running under `NODE_TEST_CONTEXT` or `VOIDIA_TEST_GUARD=1`, unless
 * `VOIDIA_ALLOW_PROD_DATA_IN_TEST=1` is explicitly set.
 */
export function assertSafeDataRoot(
  dataRoot: string,
  opts: { env?: NodeJS.ProcessEnv } = {},
): void {
  const env = opts.env ?? process.env
  const inTestContext = env.NODE_TEST_CONTEXT !== undefined || readVoidiaEnv(env, 'VOIDIA_TEST_GUARD') === '1'
  if (!inTestContext || readVoidiaEnv(env, 'VOIDIA_ALLOW_PROD_DATA_IN_TEST') === '1') return
  const explicitProd = readVoidiaEnv(env, 'VOIDIA_PROD_DATA_ROOT')?.trim()
  const prodRoots = explicitProd ? [explicitProd] : ['C:\\voidia-data', 'C:\\prts-data']
  const normTarget = normalizeForPrefixCheck(dataRoot)
  for (const prodRoot of prodRoots) {
    const normProd = normalizeForPrefixCheck(prodRoot)
    if (normTarget === normProd || normTarget.startsWith(`${normProd}${sep}`)) {
      throw new Error(
        `[voidia] 拒绝在测试上下文中写入生产数据目录：dataRoot="${dataRoot}" 命中受保护生产根 "${prodRoot}"。`
        + '请改用 os.tmpdir() 独立临时目录，或显式设置 VOIDIA_ALLOW_PROD_DATA_IN_TEST=1。',
      )
    }
  }
}

export interface NativePreflightOptions {
  dataRoot: string
  workspace: string
}

export interface NativePreflightResult {
  backend: 'local' | 'appcontainer'
  aclContainerSids: readonly string[]
  persona: PersonaStore | undefined
  backendLine: string
  modelProbe: () => Promise<ModelBackendStatus>
  startupProbe: ModelBackendStatus
}

export async function runNativePreflight(o: NativePreflightOptions): Promise<NativePreflightResult> {
  assertSafeDataRoot(o.dataRoot)
  const backend: 'local' | 'appcontainer' =
    readVoidiaEnv(process.env, 'VOIDIA_SANDBOX_BACKEND') === 'appcontainer' ? 'appcontainer' : 'local'

  let persona: PersonaStore | undefined
  try {
    mkdirSync(o.dataRoot, { recursive: true })
    persona = PersonaStore.open(resolveDataStorePath(o.dataRoot, 'persona.sqlite'))
    const chain = persona.verifyChain()
    if (!chain.ok) {
      console.error(`[voidia] persona chain broken at seq ${chain.brokenAtSeq} — 回落到默认系统前缀`)
      persona.close()
      persona = undefined
    }
  } catch (error) {
    console.error(`[voidia] persona store unavailable: ${formatUnknownError(error)}`)
  }

  const backendLine = backend === 'appcontainer'
    ? '当前沙箱后端：appcontainer（Windows AppContainer 读/写隔离，受保护路径不可见）。'
      + '沙箱内删除/移动文件请用管道对象（Get-Item x | Remove-Item 或 Get-Item x | Move-Item -Destination y）'
      + '或 .NET API（[IO.File]::Delete/Move、[IO.Directory]::Delete）；'
      + 'PS7 的 Remove-Item/Move-Item/Rename-Item 传字符串路径（-LiteralPath/-Path）以及 cmd /c del|dir '
      + '会探查 C:\\ 根目录而报拒绝访问（与沙箱授权无关）。'
    : '当前沙箱后端：local（Windows 原生写隔离 + 仅允许工作区写入）。'

  const modelProbe = (): Promise<ModelBackendStatus> => probeModelBackend()
  const skipProbe =
    readVoidiaEnv(process.env, 'VOIDIA_SKIP_MODEL_PROBE') === '1'
    || process.env.NODE_TEST_CONTEXT !== undefined
    || (!isLocalLoopbackBaseUrl(process.env.DEEPSEEK_BASE_URL) && readVoidiaEnv(process.env, 'VOIDIA_LOCAL_BACKEND_STARTING') !== '1')
  const startupProbe: ModelBackendStatus = skipProbe
    ? { ok: true, skipped: true, baseUrl: process.env.DEEPSEEK_BASE_URL ?? '', detail: 'skipped' }
    : await modelProbe()

  const probeWarning = startupProbeWarning(startupProbe)
  if (readVoidiaEnv(process.env, 'VOIDIA_LOCAL_BACKEND_STARTING') === '1' && !startupProbe.skipped && !startupProbe.ok) {
    console.error(
      `[voidia] 本地模型后端加载中（${startupProbe.baseUrl ?? 'local'}，已由 Voidia 拉起）：`
      + '就绪前发出的第一条消息会等它加载完成；Voidia 退出时模型随之停止。',
    )
  } else if (probeWarning !== null) {
    console.error(probeWarning)
  }

  const windowClamp = clampContextWindow(Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000'), startupProbe)
  if (windowClamp.note !== null) {
    console.error(windowClamp.note)
    process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
  }

  return {
    backend,
    aclContainerSids: [],
    persona,
    backendLine,
    modelProbe,
    startupProbe,
  }
}
