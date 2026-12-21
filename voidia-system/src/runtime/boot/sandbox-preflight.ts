/**
 * 运行时启动前检查与预装配（零 Cordis / 零 DSH）：
 * - 生产数据根防误写保护（`assertSafeDataRoot`）；
 * - 沙箱后端判定、读隔离警告、WO/ACL 预授与 `.git` 只读保护；
 * - 人格库预开与哈希链校验；
 * - 模型后端探活与装配窗口收敛（`DSH_CONTEXT_WINDOW`）。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { assertSafeDataRoot } from '../native/native-preflight.ts'
export { assertSafeDataRoot }
import { appContainerProfileName } from '../../sandbox/provider.ts'
import {
  ensureWorkspaceWriteOwner,
  prematerializeLocalWriteGrant,
  protectSubpathLocal,
  protectSubpathAppContainer,
} from '../../sandbox/workspace-acl.ts'
import { readIsolationWarning } from '../../sandbox/backend-warning.ts'
import { deriveAppContainerSid } from '../../sandbox/appcontainer.ts'
import { DEFAULT_READ_ONLY_SUBPATHS } from '../../authority/index.ts'
import { PersonaStore } from '../../persona/index.ts'
import { clampContextWindow, probeModelBackend, startupProbeWarning, type ModelBackendStatus } from '../providers/model-probe.ts'
import { isLocalLoopbackBaseUrl } from '../providers/anthropic-sse-compat.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export interface BootAclOps {
  ensureWO?: typeof ensureWorkspaceWriteOwner
  prematerializeLocal?: typeof prematerializeLocalWriteGrant
  protectLocal?: typeof protectSubpathLocal
  protectAC?: typeof protectSubpathAppContainer
}

export interface BootPreflightOptions {
  dataRoot: string
  workspace: string
  /** 强类型配置源选定的沙箱后端；缺省回退 env（旧调用/测试兼容）。 */
  sandboxBackend?: 'local' | 'appcontainer'
  /** 强类型配置源选定的装配窗口；缺省回退 env/默认 1M。 */
  contextWindow?: number
  aclOps?: BootAclOps
}

export interface BootPreflightResult {
  backend: 'local' | 'appcontainer'
  aclContainerSids: readonly string[]
  appContainerProfile: string
  persona: PersonaStore | undefined
  backendLine: string
  modelProbe: () => Promise<ModelBackendStatus>
  startupProbe: ModelBackendStatus
}

export async function runBootPreflight(o: BootPreflightOptions): Promise<BootPreflightResult> {
  assertSafeDataRoot(o.dataRoot)
  const backend: 'local' | 'appcontainer' =
    o.sandboxBackend ?? (readVoidiaEnv(process.env, 'VOIDIA_SANDBOX_BACKEND') === 'appcontainer' ? 'appcontainer' : 'local')
  const readIsolationNotice = readIsolationWarning(backend, o.dataRoot)
  if (readIsolationNotice !== undefined) console.warn(readIsolationNotice)

  const appContainerProfile = appContainerProfileName()
  const aclOps = {
    ensureWO: o.aclOps?.ensureWO ?? ensureWorkspaceWriteOwner,
    prematerializeLocal: o.aclOps?.prematerializeLocal ?? prematerializeLocalWriteGrant,
    protectLocal: o.aclOps?.protectLocal ?? protectSubpathLocal,
    protectAC: o.aclOps?.protectAC ?? protectSubpathAppContainer,
  }
  if (backend === 'local') {
    try {
      await aclOps.ensureWO(o.workspace)
    } catch (error) {
      console.warn(
        `[voidia] workspace WRITE_OWNER 授权失败：${formatUnknownError(error)}`
        + `——shell 在该 workspace 上可能起不来。管理员可执行：`
        + `icacls "${o.workspace}" /grant "%USERNAME%:(OI)(CI)(WO)"`
        + `（或换用 VOIDIA_SANDBOX_BACKEND=appcontainer）。`,
      )
    }
    try {
      aclOps.prematerializeLocal(o.workspace)
    } catch (error) {
      console.warn(
        `[voidia] workspace local AclWriteGrant 预物化失败：${formatUnknownError(error)}`
        + '（将回落至首次 shell 懒物化）。',
      )
    }
  }

  const aclContainerSids = backend === 'appcontainer'
    ? [deriveAppContainerSid(appContainerProfile)]
    : []
  for (const sub of DEFAULT_READ_ONLY_SUBPATHS) {
    if (backend === 'local') await aclOps.protectLocal(o.workspace, sub)
    else for (const sid of aclContainerSids) await aclOps.protectAC(o.workspace, sub, sid)
  }

  let persona: PersonaStore | undefined
  try {
    mkdirSync(o.dataRoot, { recursive: true })
    persona = PersonaStore.open(readVoidiaEnv(process.env, 'VOIDIA_PERSONA_DB') ?? join(o.dataRoot, 'persona.sqlite'))
    const chain = persona.verifyChain()
    if (!chain.ok) {
      console.error(`[voidia] persona chain broken at seq ${chain.brokenAtSeq} — 回落到默认系统前缀`)
      persona.close()
      persona = undefined
    }
  } catch (error) {
    console.error(`[voidia] persona store unavailable: ${formatUnknownError(error)}`)
  }

  const llmModel = readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash'
  const llmBase = process.env.DEEPSEEK_BASE_URL ?? ''
  const backendLine = llmBase === ''
    ? `\n运行时事实：当前推理后端为 DeepSeek 官方 API（${llmModel}）。`
    : `\n运行时事实：当前推理后端为本地模型服务 ${llmBase}（${llmModel}），非 DeepSeek 官方 API。`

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

  const configuredWindow = o.contextWindow ?? Number(process.env.DSH_CONTEXT_WINDOW ?? '1000000')
  const windowClamp = clampContextWindow(configuredWindow, startupProbe)
  if (windowClamp.note !== null) {
    console.error(windowClamp.note)
  }
  // 配置源/实测上限统一回写到 env：NativeHost、上下文装配与 compactor 共享同一窗口。
  if (o.contextWindow !== undefined || windowClamp.note !== null) {
    process.env.DSH_CONTEXT_WINDOW = String(windowClamp.window)
  }

  return {
    backend,
    aclContainerSids,
    appContainerProfile,
    persona,
    backendLine,
    modelProbe,
    startupProbe,
  }
}
