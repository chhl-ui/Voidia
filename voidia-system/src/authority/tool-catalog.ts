/**
 * 单一事实源 A：`ToolCatalog` 与 `ToolDescriptor`（权限治理 Phase 1）。
 *
 * 收归 7 大来源工具的分类元数据（来源等级、分组、生命周期、允许上下文、风险级、
 * 污点行为、作用域收窄）。运行期工具注册仍由既有模块完成，但风险级与来源
 * 判定统一从这里读取，避免各模块各自维护一份白名单。
 */
import { parseApplyPatchOps } from '../execution/apply-patch-ops.ts'
import { classify } from './classify.ts'
import { isHighPrivilegeMutationTool } from './taint-matrix.ts'
import type {
  ClassifyContext,
  ToolContextKind,
  ToolDescriptor,
  ToolOrigin,
  ToolRiskTier,
  ToolTaintBehavior,
} from './policy-types.ts'

const ALL_CONTEXTS: readonly ToolContextKind[] = ['primary', 'researcher', 'coder', 'analyst', 'verifier', 'background', 'clock']
const READ_CONTEXTS: readonly ToolContextKind[] = ['primary', 'researcher', 'verifier', 'clock']
const LOCAL_CONTEXTS: readonly ToolContextKind[] = ['primary', 'researcher', 'coder', 'analyst', 'verifier', 'background', 'clock']

export const EXTENSION_TOOL_PREFIX = 'voidia_ext_'
export const EXTENSION_CLI_PREFIX = 'voidia_ext_cli_'

export function isExtensionToolName(name: string): boolean {
  return name.startsWith(EXTENSION_TOOL_PREFIX) || name.startsWith(EXTENSION_CLI_PREFIX)
}

export function isMcpToolName(name: string): boolean {
  return name.startsWith('mcp__')
}

/** 纯只读本地工具（R0），列在此处供目录与默认风险推导共用。 */
const R0_TOOLS = new Set<string>([
  'read', 'read_image', 'glob', 'grep', 'working_directory',
  'zemax_readonly', 'tool_search',
  'voidia_task_list', 'voidia_task_get',
  'voidia_memory_recall',
  'voidia_session_recall',
  'voidia_skill_list',
  'voidia_intent_list',
  'voidia_kb_search', 'voidia_kb_read_chunk',
  'voidia_artifact_check', 'voidia_doc_inspect',
  'voidia_explore_status', 'voidia_explore_board', 'voidia_board_read',
])

/** R1-internal：内部非文件状态变更（计划/只读叠压下仍放行，污点态按高权工具升 ask）。 */
const R1_INTERNAL_TOOLS = new Set<string>([
  'voidia_task_create', 'voidia_task_note', 'voidia_task_set_resume',
  'voidia_task_step_begin', 'voidia_task_step_end', 'voidia_task_step_retry',
  'voidia_task_add_evidence', 'voidia_task_claim_done',
  'voidia_task_block', 'voidia_task_unblock', 'voidia_task_pause', 'voidia_task_resume',
  'voidia_memory_summarize',
  'voidia_session_archive',
  'voidia_skill_propose', 'voidia_skill_evaluate', 'voidia_skill_adopt',
  'voidia_skill_reject', 'voidia_skill_retire', 'voidia_skill_restore',
  'voidia_intent_create',
  'voidia_board_post', 'voidia_explore_start', 'voidia_explore_prune',
  'voidia_explore_adjudicate', 'voidia_explore_steer',
  'voidia_subtask', 'voidia_fanout',
])

/** R1-fs：工作区内可逆写（promote 与宿主桥接写操作随参数归到本层或更高层）。 */
const R1_FS_TOOLS = new Set<string>([
  'write', 'edit',
  'voidia_explore_promote',
])

const R3_TOOLS = new Set<string>([
  'voidia_web_fetch', 'voidia_web_search', 'voidia_academic_search',
  'web_fetch', 'web_search',
])

function staticRiskTier(name: string): ToolRiskTier {
  if (R0_TOOLS.has(name)) return 'R0'
  if (R1_INTERNAL_TOOLS.has(name)) return 'R1-internal'
  if (R1_FS_TOOLS.has(name)) return 'R1-fs'
  if (R3_TOOLS.has(name)) return 'R3'
  return 'R3'
}

function patchTier(args: unknown): ToolRiskTier {
  const input = (args as { input?: unknown } | null)?.input
  if (typeof input !== 'string' || input.trim() === '') return 'R1-fs'
  try {
    const ops = parseApplyPatchOps(input)
    return ops.some((op) => op.kind === 'delete' || op.moveTo !== undefined) ? 'R4' : 'R1-fs'
  } catch {
    return 'R4'
  }
}

function zemaxDesignTier(args: unknown): ToolRiskTier {
  const op = (args as { op?: unknown } | null)?.op
  if (op === 'run') return 'R3'
  if (op === 'status' || op === 'inspect') return 'R0'
  return 'R1-fs'
}

interface DescribeInput {
  name: string
  origin: ToolOrigin
  group: string
  lifecycle: ToolDescriptor['lifecycle']
  riskTier?: ToolDescriptor['riskTier']
  allowedContexts?: readonly ToolContextKind[]
  taintBehavior?: ToolTaintBehavior
  irreversible?: (args: unknown) => boolean
  scopeNarrowing?: ToolDescriptor['scopeNarrowing']
}

function descriptor(input: DescribeInput): ToolDescriptor {
  const contexts = input.allowedContexts ?? ALL_CONTEXTS
  return {
    name: input.name,
    origin: input.origin,
    group: input.group,
    lifecycle: input.lifecycle,
    allowedContexts: contexts,
    classify: (args, ctx: ClassifyContext) => classify(input.name, args, {
      cwd: ctx.cwd,
      executionScope: ctx.executionScope,
      sandboxActive: ctx.sandboxActive,
    }),
    riskTier: input.riskTier ?? ((args) => {
      if (input.name === 'apply_patch') return patchTier(args)
      if (input.name === 'zemax_design') return zemaxDesignTier(args)
      if (input.name === 'pwsh' || input.name === 'bash') {
        // 无法从 ctx 读取时由 engine 覆盖；默认按沙箱受控处理。
        return 'R2'
      }
      if (isExtensionToolName(input.name)) return 'R2'
      return staticRiskTier(input.name)
    }),
    taintBehavior: input.taintBehavior ?? 'none',
    ...(input.irreversible === undefined ? {} : { irreversible: input.irreversible }),
    ...(input.scopeNarrowing === undefined ? {} : { scopeNarrowing: input.scopeNarrowing }),
  }
}

function buildBuiltinDescriptors(): ToolDescriptor[] {
  const out: ToolDescriptor[] = []
  const add = (input: DescribeInput): void => { out.push(descriptor(input)) }

  // L0-core · Native 内建基础工具
  const nativeRead: Array<[string, ToolRiskTier]> = [
    ['read', 'R0'], ['read_image', 'R0'], ['glob', 'R0'], ['grep', 'R0'], ['working_directory', 'R0'],
  ]
  for (const [name, tier] of nativeRead) {
    add({ name, origin: 'L0-core', group: 'native', lifecycle: 'core', riskTier: () => tier, allowedContexts: READ_CONTEXTS })
  }
  for (const name of ['write', 'edit', 'apply_patch']) {
    add({
      name, origin: 'L0-core', group: 'native', lifecycle: 'core',
      riskTier: (args) => (name === 'apply_patch' ? patchTier(args) : 'R1-fs'),
      allowedContexts: LOCAL_CONTEXTS,
    })
  }
  for (const name of ['pwsh', 'bash']) {
    add({
      name, origin: 'L0-core', group: 'native', lifecycle: 'core',
      riskTier: (_args, ctx) => (ctx.executionScope === 'full-host' || !ctx.sandboxActive ? 'R4' : 'R2'),
      allowedContexts: LOCAL_CONTEXTS,
    })
  }
  for (const name of ['web_fetch', 'web_search']) {
    add({ name, origin: 'L0-core', group: 'native', lifecycle: 'core', riskTier: () => 'R2' })
  }

  // L0-core · 任务账本 14 + 记忆 2（不可卸载）
  const taskTools = [
    'voidia_task_create', 'voidia_task_list', 'voidia_task_get', 'voidia_task_note',
    'voidia_task_set_resume', 'voidia_task_step_begin', 'voidia_task_step_end',
    'voidia_task_step_retry', 'voidia_task_add_evidence', 'voidia_task_claim_done',
    'voidia_task_block', 'voidia_task_unblock', 'voidia_task_pause', 'voidia_task_resume',
  ]
  for (const name of taskTools) {
    add({ name, origin: 'L0-core', group: 'task', lifecycle: 'core', riskTier: () => staticRiskTier(name) })
  }
  for (const name of ['voidia_memory_recall', 'voidia_memory_summarize']) {
    add({ name, origin: 'L0-core', group: 'memory', lifecycle: 'core', riskTier: () => staticRiskTier(name) })
  }
  add({ name: 'tool_search', origin: 'L0-core', group: 'ondemand', lifecycle: 'core', riskTier: () => 'R0' })

  // L1-builtin · 11 个可开关内置插件组（29 个工具）
  const builtinGroups: Array<[string, string[]]> = [
    ['sessions', ['voidia_session_archive', 'voidia_session_recall']],
    ['intents', ['voidia_intent_create', 'voidia_intent_list']],
    ['firecrawl', ['voidia_web_search', 'voidia_web_fetch']],
    ['academic', ['voidia_academic_search']],
    ['skills', [
      'voidia_skill_propose', 'voidia_skill_list', 'voidia_skill_evaluate', 'voidia_skill_adopt',
      'voidia_skill_reject', 'voidia_skill_retire', 'voidia_skill_restore',
    ]],
    ['kb', ['voidia_kb_search', 'voidia_kb_read_chunk']],
    ['artifacts', ['voidia_artifact_check']],
    ['doc-inspect', ['voidia_doc_inspect']],
    ['subtask', ['voidia_subtask']],
    ['fanout', ['voidia_fanout']],
    ['exploration', [
      'voidia_explore_start', 'voidia_explore_status', 'voidia_explore_board',
      'voidia_explore_prune', 'voidia_explore_promote', 'voidia_explore_adjudicate',
      'voidia_explore_steer', 'voidia_board_post', 'voidia_board_read',
    ]],
  ]
  for (const [group, names] of builtinGroups) {
    for (const name of names) {
      const web = group === 'firecrawl' || group === 'academic'
      add({
        name, origin: 'L1-builtin', group, lifecycle: 'boot',
        riskTier: () => (web ? 'R2' : staticRiskTier(name)),
        ...(name === 'voidia_explore_promote' ? { scopeNarrowing: 'parent-dir' as const } : {}),
      })
    }
  }

  // L2-bridge · 受控宿主桥接
  add({ name: 'zemax_readonly', origin: 'L2-bridge', group: 'zemax', lifecycle: 'boot', riskTier: () => 'R0' })
  add({
    name: 'zemax_design', origin: 'L2-bridge', group: 'zemax', lifecycle: 'boot',
    riskTier: (args) => zemaxDesignTier(args),
    irreversible: (args) => (args as { op?: unknown } | null)?.op === 'run',
    scopeNarrowing: 'parent-dir',
  })
  add({
    name: 'voidia_computer_use', origin: 'L2-bridge', group: 'computer-use', lifecycle: 'boot',
    riskTier: () => 'R4', allowedContexts: ['primary'],
    irreversible: () => true,
  })

  return out
}

export class ToolCatalog {
  private readonly descriptors = new Map<string, ToolDescriptor>()

  constructor(initial: readonly ToolDescriptor[] = []) {
    for (const d of initial) this.descriptors.set(d.name, d)
  }

  register(desc: ToolDescriptor): void {
    this.descriptors.set(desc.name, desc)
  }

  list(): ToolDescriptor[] {
    return [...this.descriptors.values()]
  }

  byOrigin(origin: ToolOrigin): ToolDescriptor[] {
    return this.list().filter((d) => d.origin === origin)
  }

  /** 查询显式登记的描述符；未知工具/扩展/MCP 按命名约定合成（不污染静态清单）。 */
  describe(name: string): ToolDescriptor {
    const hit = this.descriptors.get(name)
    if (hit !== undefined) return hit
    if (isExtensionToolName(name)) {
      return descriptor({
        name, origin: 'L3-extension', group: name.startsWith(EXTENSION_CLI_PREFIX) ? 'package-cli' : 'extension',
        lifecycle: 'hot', riskTier: () => 'R2', scopeNarrowing: 'exact-tool',
      })
    }
    if (isMcpToolName(name)) {
      return descriptor({
        name, origin: 'L4-mcp', group: 'mcp', lifecycle: 'hot',
        riskTier: () => 'R3', scopeNarrowing: 'exact-tool',
      })
    }
    return descriptor({
      name, origin: 'L0-core', group: 'other', lifecycle: 'core',
      riskTier: () => staticRiskTier(name),
    })
  }

  riskTier(name: string, args: unknown, ctx: ClassifyContext): ToolRiskTier {
    return this.describe(name).riskTier(args, ctx)
  }
}

export const DEFAULT_TOOL_CATALOG = new ToolCatalog(buildBuiltinDescriptors())

/** 已知高权变更工具（与 `taint-matrix.ts` 同口径）。 */
export function isHighPrivilegeTool(name: string): boolean {
  return isHighPrivilegeMutationTool(name)
}
