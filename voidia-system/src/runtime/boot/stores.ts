/**
 * 运行时全量 SQLite 存储开闭、链校验、策略加载与销毁登记（自 `src/runtime/start.ts` 抽出）。
 *
 * 每个打开的存储句柄在创建处立即登记到 `DisposeRegistry` 对应阶段：
 *   - `core`：`coreDb` / `authority` / `ledger`（LIFO → 先 ledger、再 authority、最后 coreDb）
 *   - `cost`：`cost`
 *   - `memory`：`memory`
 *   - `aux-stores`：`kb` / `skills` / `emotion` / `proactiveMentions` / `priestessNotes` / `reminders` / `metaAssets` / `explorationStore` / `episodes`
 */
import { formatUnknownError } from '../../core/error-text.ts'
import { mkdirSync } from 'node:fs'
import { resolveDataStorePath } from '../../core/data-stores.ts'
import { AuditLog } from '../../audit/index.ts'
import { Authority } from '../../authority/index.ts'
import { openCoreDb } from '../../core/init.ts'
import { assertStartupSafe } from '../../core/startup-check.ts'
import {
  consolidationPriceFromEnv,
  openCostStore,
  withGenerationCost,
  type CostStore,
} from '../../cost/index.ts'
import { resolveCostCap, type CostCapConfig } from '../../cost/gate.ts'
import { createDeviceTwinRegistry, type DeviceTwinRegistry } from '../../devices/index.ts'
import { EmotionStore } from '../../emotion/index.ts'
import { ExplorationStore } from '../../exploration/index.ts'
import { KbStore } from '../../kb/index.ts'
import { Ledger } from '../../ledger/index.ts'
import { MemoryStore, type TextGenerator } from '../../memory/index.ts'
import {
  openPriestessNoteStore,
  openProactiveStore,
  type PriestessNoteStore,
  type ProactiveStore,
} from '../../proactive/index.ts'
import { openReminderStore, type ReminderStore } from '../../reminders/index.ts'
import {
  loadActivePolicyBundle,
  MetaAssetGraph,
  resolveExplorationPolicy,
  SkillStore,
  type PolicyBundle,
} from '../../skills/index.ts'
import { resolveSpillRoot } from '../../spill/wiring.ts'
import type { LocalThinkingPolicy } from '../providers/anthropic-sse-compat.ts'
import { CanvasLayoutStore } from '../../canvas/index.ts'
import { EpisodeStore } from '../evolution/episode-recorder.ts'
import type { DisposeRegistry } from './disposables.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'
import type { VoidiaPermissionsConfig } from '../config/voidia-config.ts'

export interface OpenRuntimeStoresInput {
  dataRoot: string
  workspace: string
  dbPath?: string
  memoryDbPath?: string
  localOnlyRoots?: readonly string[]
  /** 单一配置源 permissions 节；缺省回落代码默认（3 个公开只读站 + standard 档）。 */
  permissions?: VoidiaPermissionsConfig
  disposables: DisposeRegistry
  setThinkingPolicy?: (p: LocalThinkingPolicy) => void
}

export interface RuntimeStores {
  dbPath: string
  ledger: Ledger
  authority: Authority
  memory?: MemoryStore
  kb?: KbStore
  skills?: SkillStore
  emotion?: EmotionStore
  proactiveMentions?: ProactiveStore
  priestessNotes?: PriestessNoteStore
  reminders?: ReminderStore
  cost?: CostStore
  costGateConfig: CostCapConfig
  meterGeneration: (g: TextGenerator) => TextGenerator
  spillRoot: string
  metaAssets?: MetaAssetGraph
  loadedPolicy: ReturnType<typeof loadActivePolicyBundle>
  policyBundle: PolicyBundle
  explorationPolicy: ReturnType<typeof resolveExplorationPolicy>
  devices: DeviceTwinRegistry
  explorationStore?: ExplorationStore
  episodes?: EpisodeStore
  canvasLayout?: CanvasLayoutStore
  canvasLayoutError?: string
}

export function openRuntimeStores(input: OpenRuntimeStoresInput): RuntimeStores {
  const { dataRoot, workspace, disposables } = input

  const dbPath = input.dbPath ?? resolveDataStorePath(dataRoot, 'core.sqlite')
  assertStartupSafe(dbPath)
  const coreDb = openCoreDb(dbPath)
  const ledger = Ledger.fromDb(coreDb)
  try {
    const recovered = ledger.recoverOnStartup()
    if (recovered.length > 0) {
      console.error(
        `[voidia] 启动恢复：${recovered.length} 个中断的步骤已标记 unknown`
        + '（任务仍 active，用 /task-bind <taskId> 接回本会话）',
      )
    }
  } catch (error) {
    console.error(`[voidia] 启动恢复失败：${formatUnknownError(error)}`)
  }

  let memory: MemoryStore | undefined
  try {
    mkdirSync(dataRoot, { recursive: true })
    memory = MemoryStore.open(input.memoryDbPath ?? resolveDataStorePath(dataRoot, 'memory.sqlite'))
    const chain = memory.verifyChain()
    if (!chain.ok) {
      console.error(`[voidia] memory chain broken at seq ${chain.brokenAtSeq} — memory disabled for this run`)
      memory.close()
      memory = undefined
    }
  } catch (error) {
    console.error(`[voidia] memory store unavailable: ${formatUnknownError(error)}`)
  }
  if (memory !== undefined) disposables.add('memory', () => memory!.close(), 'memory')

  let kb: KbStore | undefined
  try {
    kb = KbStore.open(resolveDataStorePath(dataRoot, 'kb.sqlite'))
  } catch (error) {
    console.error(`[voidia] kb store unavailable: ${formatUnknownError(error)}`)
  }
  if (kb !== undefined) disposables.add('aux-stores', () => kb!.close(), 'kb')

  let skills: SkillStore | undefined
  try {
    skills = SkillStore.open(resolveDataStorePath(dataRoot, 'skills.sqlite'))
    const chain = skills.verifyChain()
    if (!chain.ok) {
      console.error(`[voidia] skills chain broken at seq ${chain.brokenAtSeq} — skills disabled for this run`)
      skills.close()
      skills = undefined
    }
  } catch (error) {
    console.error(`[voidia] skills store unavailable: ${formatUnknownError(error)}`)
  }
  if (skills !== undefined) disposables.add('aux-stores', () => skills!.close(), 'skills')

  let emotion: EmotionStore | undefined
  try {
    emotion = EmotionStore.open(resolveDataStorePath(dataRoot, 'emotion.sqlite'))
    const chain = emotion.verifyChain()
    if (!chain.ok) {
      console.error(`[voidia] emotion chain broken at seq ${chain.brokenAtSeq} — 情感面停用`)
      emotion.close()
      emotion = undefined
    }
  } catch (error) {
    console.error(`[voidia] emotion store unavailable: ${formatUnknownError(error)}`)
  }
  if (emotion !== undefined) disposables.add('aux-stores', () => emotion!.close(), 'emotion')

  let proactiveMentions: ProactiveStore | undefined
  try {
    proactiveMentions = openProactiveStore(resolveDataStorePath(dataRoot, 'proactive.sqlite'))
  } catch (error) {
    console.error(`[voidia] proactive store unavailable: ${formatUnknownError(error)}`)
  }
  if (proactiveMentions !== undefined) {
    disposables.add('aux-stores', () => proactiveMentions!.close(), 'proactiveMentions')
  }

  let priestessNotes: PriestessNoteStore | undefined
  try {
    priestessNotes = openPriestessNoteStore(resolveDataStorePath(dataRoot, 'proactive.sqlite'))
  } catch (error) {
    console.error(`[voidia] priestess notes unavailable: ${formatUnknownError(error)}`)
  }
  if (priestessNotes !== undefined) {
    disposables.add('aux-stores', () => priestessNotes!.close(), 'priestessNotes')
  }

  let reminders: ReminderStore | undefined
  try {
    reminders = openReminderStore(resolveDataStorePath(dataRoot, 'reminders.sqlite'))
  } catch (error) {
    console.error(`[voidia] reminder store unavailable: ${formatUnknownError(error)}`)
  }
  if (reminders !== undefined) disposables.add('aux-stores', () => reminders!.close(), 'reminders')

  let cost: CostStore | undefined
  try {
    cost = openCostStore(resolveDataStorePath(dataRoot, 'cost.sqlite'))
  } catch (error) {
    console.error(`[voidia] cost store unavailable: ${formatUnknownError(error)}`)
  }
  if (cost !== undefined) disposables.add('cost', () => cost!.close(), 'cost')

  const costCap = resolveCostCap()
  for (const problem of costCap.problems) console.error(`[voidia] ${problem}`)
  const costGateConfig: CostCapConfig = {
    ...(costCap.capUsd === undefined ? {} : { capUsd: costCap.capUsd }),
    ...(costCap.sinceMs === undefined ? {} : { sinceMs: costCap.sinceMs }),
  }
  if (costCap.capUsd !== undefined) {
    console.error(`[voidia] 费用闸门已启用：上限 $${costCap.capUsd.toFixed(4)}`
      + `（${costCap.sinceMs === undefined ? '全部历史' : `自 ${new Date(costCap.sinceMs).toISOString()} 起算`}）`)
  }
  const consolidationPrice = consolidationPriceFromEnv()
  const meterGeneration = (g: TextGenerator): TextGenerator =>
    cost === undefined ? g : withGenerationCost(g, { cost, price: consolidationPrice })

  const spillRoot = resolveSpillRoot(dataRoot)
  // Phase 1：出网白名单与权限模式统一来自 loadVoidiaConfig（含 VOIDIA_NET_ALLOW envOverrides）；
  // stores 不再私自读取环境变量，避免与配置源分叉。
  const netAllowHosts = [...(input.permissions?.net.allowHosts ?? [
    'api.firecrawl.dev', 'export.arxiv.org', 'api.crossref.org',
  ])]
  const localOnlyRoots = (input.localOnlyRoots !== undefined
    ? [...input.localOnlyRoots]
    : (readVoidiaEnv(process.env, 'VOIDIA_LOCAL_ONLY_ROOTS') ?? '')
      .split(/[;,]/).map((p) => p.trim()).filter((p) => p !== ''))

  const authority = Authority.fromAudit(AuditLog.fromDb(coreDb), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot, ...(input.permissions?.protectedRoots ?? [])],
    spillRoots: [spillRoot],
    ...(netAllowHosts.length === 0 ? {} : { netAllowHosts }),
    ...(localOnlyRoots.length === 0 ? {} : { localOnlyRoots }),
    policy: {
      defaultMode: input.permissions?.defaultMode ?? 'standard',
      allowPublicReadInAuto: input.permissions?.net.allowPublicReadInAuto === true,
    },
  })
  // core 阶段内 LIFO：先关 ledger、再关 authority、最后关 coreDb。
  disposables.add('core', () => coreDb.close(), 'coreDb')
  disposables.add('core', () => authority.close(), 'authority')
  disposables.add('core', () => ledger.close(), 'ledger')

  let metaAssets: MetaAssetGraph | undefined
  try {
    metaAssets = MetaAssetGraph.open(
      resolveDataStorePath(dataRoot, 'meta-assets.sqlite'),
      { auditLog: authority.auditLog },
    )
    const chain = metaAssets.verifyChain()
    if (!chain.ok) {
      console.error(`[voidia] meta-assets chain broken at seq ${chain.brokenAtSeq} — meta-assets disabled for this run`)
      metaAssets.close()
      metaAssets = undefined
    }
  } catch (error) {
    console.error(`[voidia] meta-assets store unavailable: ${formatUnknownError(error)}`)
  }
  if (metaAssets !== undefined) disposables.add('aux-stores', () => metaAssets!.close(), 'metaAssets')

  const loadedPolicy = loadActivePolicyBundle(metaAssets)
  const policyBundle = loadedPolicy.bundle
  const explorationPolicy = resolveExplorationPolicy(policyBundle)
  input.setThinkingPolicy?.(policyBundle.localThinkingBudget)
  const devices: DeviceTwinRegistry = createDeviceTwinRegistry({ auditLog: authority.auditLog })
  if (netAllowHosts.length > 0) {
    console.error(`[voidia] net 白名单已启用（${netAllowHosts.length} 项）：这些域名下的联网动作不再逐次审批`)
  }

  let explorationStore: ExplorationStore | undefined
  try {
    explorationStore = ExplorationStore.open(resolveDataStorePath(dataRoot, 'exploration.sqlite'))
  } catch (error) {
    console.error(`[voidia] exploration store unavailable: ${formatUnknownError(error)}`)
  }
  if (explorationStore !== undefined) {
    disposables.add('aux-stores', () => explorationStore!.close(), 'explorationStore')
  }

  let episodes: EpisodeStore | undefined
  try {
    episodes = EpisodeStore.open(resolveDataStorePath(dataRoot, 'episodes.sqlite'))
  } catch (error) {
    console.error(`[voidia] episodes store unavailable: ${formatUnknownError(error)}`)
  }
  if (episodes !== undefined) disposables.add('aux-stores', () => episodes!.close(), 'episodes')

  let canvasLayout: CanvasLayoutStore | undefined
  let canvasLayoutError: string | undefined
  try {
    canvasLayout = CanvasLayoutStore.open(resolveDataStorePath(dataRoot, 'canvas-layout.sqlite'))
  } catch (error) {
    canvasLayoutError = formatUnknownError(error)
    console.error(`[voidia] canvas-layout store unavailable (original file preserved): ${canvasLayoutError}`)
  }
  if (canvasLayout !== undefined) disposables.add('aux-stores', () => canvasLayout!.close(), 'canvasLayout')

  return {
    dbPath,
    ledger,
    authority,
    memory,
    kb,
    skills,
    emotion,
    proactiveMentions,
    priestessNotes,
    reminders,
    cost,
    costGateConfig,
    meterGeneration,
    spillRoot,
    metaAssets,
    loadedPolicy,
    policyBundle,
    explorationPolicy,
    devices,
    explorationStore,
    episodes,
    ...(canvasLayout === undefined ? {} : { canvasLayout }),
    ...(canvasLayoutError === undefined ? {} : { canvasLayoutError }),
  }
}
