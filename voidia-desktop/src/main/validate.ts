/**
 * IPC 入参收敛（hand-written narrow validation）。
 *
 * 所有 renderer → main 的 IPC 通道在进入业务逻辑前必须过这里：
 * 非法入参返回明确的失败结果（或忽略），绝不透传到文件系统 / 子进程 / 协议层。
 * QueryWhat / OwnerMutateOp 白名单来自 protocol.types.ts（与 voidia-system owner-protocol.ts 同步）。
 */
import { QUERY_WHAT, OWNER_MUTATE_OP, type QueryWhat, type OwnerMutateOp } from '../shared/protocol.types.ts'

const QUERY_SET: ReadonlySet<string> = new Set(QUERY_WHAT)
const OP_SET: ReadonlySet<string> = new Set(OWNER_MUTATE_OP)

export const isPlainObject = (v: unknown): v is Record<string, any> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

export const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

export const isQueryWhat = (v: unknown): v is QueryWhat => typeof v === 'string' && QUERY_SET.has(v)
export const isOwnerMutateOp = (v: unknown): v is OwnerMutateOp => typeof v === 'string' && OP_SET.has(v)

export type QueryIpcResult =
  | { ok: true; id: string; what: QueryWhat; args?: Record<string, unknown> }
  | { ok: false; id: string; what: string }

export function validateQueryRequest(req: unknown): QueryIpcResult {
  const r = isPlainObject(req) ? req : null
  const id = r && typeof r.id === 'string' ? r.id : ''
  const what = r && typeof r.what === 'string' ? r.what : ''
  if (id === '' || !isQueryWhat(what)) return { ok: false, id, what }
  const args = r && isPlainObject(r.args) ? r.args : undefined
  return { ok: true, id, what, ...(args ? { args } : {}) }
}

export type MutateIpcResult =
  | { ok: true; id: string; op: OwnerMutateOp; args?: Record<string, unknown> }
  | { ok: false; id: string; op: string }

export function validateMutateRequest(req: unknown): MutateIpcResult {
  const r = isPlainObject(req) ? req : null
  const id = r && typeof r.id === 'string' ? r.id : ''
  const op = r && typeof r.op === 'string' ? r.op : ''
  if (id === '' || !isOwnerMutateOp(op)) return { ok: false, id, op }
  const args = r && isPlainObject(r.args) ? r.args : undefined
  return { ok: true, id, op, ...(args ? { args } : {}) }
}

/** 标题栏系统按钮颜色：只接受 #rgb / #rrggbb / #rrggbbaa（防止任意 CSS 注入到 setTitleBarOverlay）。 */
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

export function validateChromePayload(c: unknown): { color: string; symbolColor: string } | null {
  if (!isPlainObject(c)) return null
  const { color, symbolColor } = c
  if (typeof color !== 'string' || typeof symbolColor !== 'string') return null
  if (!HEX_COLOR_RE.test(color) || !HEX_COLOR_RE.test(symbolColor)) return null
  return { color, symbolColor }
}

/** 项目名：禁止路径分隔符 / 上一级 / Windows 保留字符与控制字符，最长 80 字符。 */
const PROJECT_NAME_RE = /^[^\\/:*?"<>|\u0000-\u001f]{1,80}$/

export function validateProjectName(name: unknown): string | null {
  if (typeof name !== 'string') return null
  const t = name.trim()
  if (t === '' || t.startsWith('.') || t.includes('..') || t.endsWith('.')) return null
  if (!PROJECT_NAME_RE.test(t)) return null
  // Windows reserves these names even when an extension follows them.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(t)) return null
  return t
}

export function normalizeAttachments(attachments: unknown): Array<Record<string, string>> | undefined {
  if (!Array.isArray(attachments)) return undefined
  const out: Array<Record<string, string>> = []
  for (const a of attachments.slice(0, 16)) {
    if (!isPlainObject(a) || typeof a.path !== 'string' || a.path.trim() === '') continue
    out.push({
      path: a.path.trim(),
      kind: typeof a.kind === 'string' ? a.kind : 'file',
      ...(typeof a.name === 'string' && a.name.trim() !== '' ? { name: a.name.trim() } : {}),
      ...(typeof a.mimeType === 'string' && a.mimeType.trim() !== '' ? { mimeType: a.mimeType.trim() } : {}),
    })
  }
  return out
}

export function validateStringList(value: unknown, max = 64): string[] | null {
  if (!Array.isArray(value) || value.length > max) return null
  if (!value.every((v) => typeof v === 'string')) return null
  return value as string[]
}

export function validateKbTargetMode(mode: unknown): 'file' | 'directory' | null {
  return mode === 'file' || mode === 'directory' ? mode : null
}

export function validateWorkspaceMode(mode: unknown): 'open' | 'reveal' {
  return mode === 'reveal' ? 'reveal' : 'open'
}

const BRANCH_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/

export function validateBranchName(branch: unknown): string | null {
  if (typeof branch !== 'string') return null
  const t = branch.trim()
  if (!BRANCH_ID_RE.test(t)) return null
  return t
}

export function validateSteerText(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const t = text.trim()
  if (t === '' || t.length > 8000) return null
  return t
}

export function validateForkRequest(req: unknown):
  | { ok: true; value: { sessionId?: string; sourceBranch: string; atSeq: number; newBranchId?: string; mode: 'readonly-think' | 'workspace-write'; anchorNodeId?: string; quoteText?: string; initialPrompt?: string } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法分叉参数' }
  const sourceBranch = validateBranchName(req.sourceBranch)
  if (!sourceBranch) return { ok: false, error: '非法来源分支名' }
  if (typeof req.atSeq !== 'number' || !Number.isSafeInteger(req.atSeq) || req.atSeq < 1) {
    return { ok: false, error: 'atSeq 必须是正整数' }
  }
  let newBranchId: string | undefined
  if (req.newBranchId !== undefined) {
    const v = validateBranchName(req.newBranchId)
    if (!v || v === 'main') return { ok: false, error: '非法目标分支名' }
    newBranchId = v
  }
  const mode = req.mode === undefined ? 'readonly-think' : req.mode
  if (mode !== 'readonly-think' && mode !== 'workspace-write') {
    return { ok: false, error: 'mode 必须是 readonly-think 或 workspace-write' }
  }
  const sessionId = isNonEmptyString(req.sessionId) ? req.sessionId.trim() : undefined
  const anchorNodeId = isNonEmptyString(req.anchorNodeId) ? req.anchorNodeId.trim() : undefined
  const quoteText = typeof req.quoteText === 'string' && req.quoteText !== '' ? req.quoteText.slice(0, 4000) : undefined
  const initialPrompt = typeof req.initialPrompt === 'string' && req.initialPrompt.trim() !== '' ? req.initialPrompt.trim().slice(0, 16000) : undefined
  return {
    ok: true,
    value: {
      ...(sessionId ? { sessionId } : {}),
      sourceBranch,
      atSeq: req.atSeq,
      ...(newBranchId ? { newBranchId } : {}),
      mode,
      ...(anchorNodeId ? { anchorNodeId } : {}),
      ...(quoteText ? { quoteText } : {}),
      ...(initialPrompt ? { initialPrompt } : {}),
    },
  }
}

export function validateGraphRequest(req: unknown):
  | { ok: true; value: { sessionId?: string; branchFilter?: string } }
  | { ok: false; error: string } {
  if (req === undefined || req === null) return { ok: true, value: {} }
  if (!isPlainObject(req)) return { ok: false, error: '非法图查询参数' }
  const sessionId = isNonEmptyString(req.sessionId) ? req.sessionId.trim() : undefined
  let branchFilter: string | undefined
  if (req.branchFilter !== undefined) {
    const b = validateBranchName(req.branchFilter)
    if (!b) return { ok: false, error: '非法 branchFilter' }
    branchFilter = b
  }
  return { ok: true, value: { ...(sessionId ? { sessionId } : {}), ...(branchFilter ? { branchFilter } : {}) } }
}

export function validateBodiesRequest(req: unknown):
  | { ok: true; value: { sessionId?: string; selectors: Array<{ branchId: string; seq: number }>; cursor?: number; limit?: number } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法正文查询参数' }
  if (!Array.isArray(req.selectors) || req.selectors.length === 0 || req.selectors.length > 40) {
    return { ok: false, error: 'selectors 数量需在 1..40 之间' }
  }
  const selectors: Array<{ branchId: string; seq: number }> = []
  for (const item of req.selectors) {
    if (!isPlainObject(item)) return { ok: false, error: 'selector 必须是对象' }
    const branchId = validateBranchName(item.branchId)
    if (!branchId || typeof item.seq !== 'number' || !Number.isSafeInteger(item.seq) || item.seq < 1) {
      return { ok: false, error: 'selector 需要合法 branchId 与正整数 seq' }
    }
    selectors.push({ branchId, seq: item.seq })
  }
  const cursor = req.cursor !== undefined ? Number(req.cursor) : undefined
  if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0)) {
    return { ok: false, error: 'cursor 需为非负整数' }
  }
  const limit = req.limit !== undefined ? Number(req.limit) : undefined
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)) {
    return { ok: false, error: 'limit 需在 1..20 之间' }
  }
  const sessionId = isNonEmptyString(req.sessionId) ? req.sessionId.trim() : undefined
  return { ok: true, value: { ...(sessionId ? { sessionId } : {}), selectors, ...(cursor !== undefined ? { cursor } : {}), ...(limit !== undefined ? { limit } : {}) } }
}

export function validateSynthesizeRequest(req: unknown):
  | { ok: true; value: { sessionId?: string; sourceBranch: string; sourceSeqs: number[]; targetBranch: string; summary: string; evidenceRefs?: string[] } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法回流参数' }
  const sourceBranch = validateBranchName(req.sourceBranch)
  const targetBranch = validateBranchName(req.targetBranch)
  if (!sourceBranch || !targetBranch) return { ok: false, error: '非法分支名' }
  if (sourceBranch === targetBranch) return { ok: false, error: '不能向同一分支自环回流' }
  if (typeof req.summary !== 'string') return { ok: false, error: 'summary 必填' }
  const summary = req.summary.trim()
  if (summary.length < 1 || summary.length > 500) return { ok: false, error: '结论摘要须在 1..500 字内' }
  if (!Array.isArray(req.sourceSeqs) || req.sourceSeqs.length === 0 || req.sourceSeqs.length > 50 || !req.sourceSeqs.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1)) {
    return { ok: false, error: 'sourceSeqs 需为 1..50 个正整数' }
  }
  let evidenceRefs: string[] | undefined
  if (req.evidenceRefs !== undefined) {
    if (!Array.isArray(req.evidenceRefs) || req.evidenceRefs.length > 20 || !req.evidenceRefs.every((r) => isNonEmptyString(r) && r.length <= 512)) {
      return { ok: false, error: 'evidenceRefs 最多 20 条且每条不超过 512 字符' }
    }
    evidenceRefs = (req.evidenceRefs as string[]).map((r) => r.trim())
  }
  const sessionId = isNonEmptyString(req.sessionId) ? req.sessionId.trim() : undefined
  return {
    ok: true,
    value: {
      ...(sessionId ? { sessionId } : {}),
      sourceBranch,
      sourceSeqs: req.sourceSeqs as number[],
      targetBranch,
      summary,
      ...(evidenceRefs ? { evidenceRefs } : {}),
    },
  }
}

const VALID_CANVAS_OPS = new Set([
  'node.upsert',
  'node.delete',
  'wire.upsert',
  'wire.delete',
  'view.set',
  'branchMeta.upsert',
])

export function validateCanvasLayoutGet(req: unknown):
  | { ok: true; value: { workspaceKey: string; sessionId?: string } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法画布查询参数' }
  if (!isNonEmptyString(req.workspaceKey) || req.workspaceKey.trim().length > 256) {
    return { ok: false, error: 'workspaceKey 无效' }
  }
  const sessionId = isNonEmptyString(req.sessionId) ? req.sessionId.trim() : undefined
  return { ok: true, value: { workspaceKey: req.workspaceKey.trim(), ...(sessionId ? { sessionId } : {}) } }
}

export function validateCanvasLayoutPatch(req: unknown):
  | { ok: true; value: { workspaceKey: string; expectedUpdatedAtMs?: number; ops: any[] } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法画布更新参数' }
  if (!isNonEmptyString(req.workspaceKey) || req.workspaceKey.trim().length > 256) {
    return { ok: false, error: 'workspaceKey 无效' }
  }
  if (req.expectedUpdatedAtMs !== undefined && (typeof req.expectedUpdatedAtMs !== 'number' || !Number.isSafeInteger(req.expectedUpdatedAtMs) || req.expectedUpdatedAtMs < 0)) {
    return { ok: false, error: 'expectedUpdatedAtMs 需为非负整数' }
  }
  if (!Array.isArray(req.ops) || req.ops.length === 0 || req.ops.length > 200) {
    return { ok: false, error: 'ops 数量需在 1..200 之间' }
  }
  for (const op of req.ops) {
    if (!isPlainObject(op) || typeof op.op !== 'string' || !VALID_CANVAS_OPS.has(op.op)) {
      return { ok: false, error: '存在未知画布操作类型' }
    }
  }
  return {
    ok: true,
    value: {
      workspaceKey: req.workspaceKey.trim(),
      ...(req.expectedUpdatedAtMs !== undefined ? { expectedUpdatedAtMs: req.expectedUpdatedAtMs as number } : {}),
      ops: req.ops,
    },
  }
}

export function validateCanvasLayoutReset(req: unknown):
  | { ok: true; value: { workspaceKey: string; scope: 'positions' | 'view' | 'all' } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法画布重置参数' }
  if (!isNonEmptyString(req.workspaceKey) || req.workspaceKey.trim().length > 256) {
    return { ok: false, error: 'workspaceKey 无效' }
  }
  if (req.scope !== 'positions' && req.scope !== 'view' && req.scope !== 'all') {
    return { ok: false, error: 'scope 必须是 positions、view 或 all' }
  }
  return { ok: true, value: { workspaceKey: req.workspaceKey.trim(), scope: req.scope } }
}

const VALID_DRIFT_ACTIONS = new Set([
  'upgrade-to-write',
  'adopt-current',
  'spawn-worktree',
  'undo-to-base',
])

export function validateResolveBranchDrift(req: unknown):
  | { ok: true; value: { sessionId?: string; branchId: string; action: 'upgrade-to-write' | 'adopt-current' | 'spawn-worktree' | 'undo-to-base'; createWorktree?: boolean; reason?: string } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法漂移裁定参数' }
  const branchId = validateBranchName(req.branchId)
  if (!branchId) return { ok: false, error: '非法分支名' }
  if (typeof req.action !== 'string' || !VALID_DRIFT_ACTIONS.has(req.action)) {
    return { ok: false, error: '非法漂移处理动作' }
  }
  const sessionId = isNonEmptyString(req.sessionId) ? req.sessionId.trim() : undefined
  if (req.createWorktree !== undefined && typeof req.createWorktree !== 'boolean') {
    return { ok: false, error: 'createWorktree 必须是布尔值' }
  }
  if (req.reason !== undefined && (typeof req.reason !== 'string' || req.reason.length > 512)) {
    return { ok: false, error: 'reason 长度不能超过 512' }
  }
  return {
    ok: true,
    value: {
      ...(sessionId ? { sessionId } : {}),
      branchId,
      action: req.action as 'upgrade-to-write' | 'adopt-current' | 'spawn-worktree' | 'undo-to-base',
      ...(req.createWorktree !== undefined ? { createWorktree: req.createWorktree } : {}),
      ...(typeof req.reason === 'string' && req.reason.trim() !== '' ? { reason: req.reason.trim() } : {}),
    },
  }
}

export function validateCleanupBranchWorktree(req: unknown):
  | { ok: true; value: { sessionId?: string; branchId: string } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法工作树回收参数' }
  const branchId = validateBranchName(req.branchId)
  if (!branchId) return { ok: false, error: '非法分支名' }
  const sessionId = isNonEmptyString(req.sessionId) ? req.sessionId.trim() : undefined
  return { ok: true, value: { ...(sessionId ? { sessionId } : {}), branchId } }
}

export function validateLineageImpact(req: unknown):
  | { ok: true; value: { taskId?: string; workspaceKey?: string; currentParams?: Record<string, any> } }
  | { ok: false; error: string } {
  if (req === undefined || req === null) return { ok: true, value: {} }
  if (!isPlainObject(req)) return { ok: false, error: '非法血缘查询参数' }
  const taskId = isNonEmptyString(req.taskId) ? req.taskId.trim() : undefined
  const workspaceKey = isNonEmptyString(req.workspaceKey) && req.workspaceKey.trim().length <= 256
    ? req.workspaceKey.trim()
    : undefined
  if (req.workspaceKey !== undefined && !workspaceKey) return { ok: false, error: 'workspaceKey 无效' }
  if (req.currentParams !== undefined && !isPlainObject(req.currentParams)) {
    return { ok: false, error: 'currentParams 必须是对象' }
  }
  return {
    ok: true,
    value: {
      ...(taskId ? { taskId } : {}),
      ...(workspaceKey ? { workspaceKey } : {}),
      ...(req.currentParams ? { currentParams: req.currentParams } : {}),
    },
  }
}

export function validateLineageRecompute(req: unknown):
  | { ok: true; value: { target: string; command: string; taskId?: string; keepIsolated?: boolean; timeoutMs?: number } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法隔离重算参数' }
  if (!isNonEmptyString(req.target) || req.target.trim().length > 512) {
    return { ok: false, error: 'target 不能为空且不超过 512 字符' }
  }
  if (!isNonEmptyString(req.command) || req.command.trim().length > 4096) {
    return { ok: false, error: 'command 必须由所有者显式填写且不超过 4096 字符' }
  }
  const taskId = isNonEmptyString(req.taskId) ? req.taskId.trim() : undefined
  if (req.keepIsolated !== undefined && typeof req.keepIsolated !== 'boolean') {
    return { ok: false, error: 'keepIsolated 必须是布尔值' }
  }
  if (req.timeoutMs !== undefined && (typeof req.timeoutMs !== 'number' || !Number.isSafeInteger(req.timeoutMs) || req.timeoutMs < 1 || req.timeoutMs > 600000)) {
    return { ok: false, error: 'timeoutMs 须为 1..600000 的整数' }
  }
  return {
    ok: true,
    value: {
      target: req.target.trim(),
      command: req.command.trim(),
      ...(taskId ? { taskId } : {}),
      ...(req.keepIsolated !== undefined ? { keepIsolated: req.keepIsolated } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    },
  }
}

export function validateDraftPropose(req: unknown):
  | { ok: true; value: { sessionId?: string; workspaceKey?: string; sourceBranch?: string; atSeq?: number; goal: string; contextHint?: string } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法草案起草参数' }
  if (!isNonEmptyString(req.goal) || req.goal.trim().length > 4000) {
    return { ok: false, error: '目标描述须在 1..4000 字内' }
  }
  const sessionId = isNonEmptyString(req.sessionId) ? req.sessionId.trim() : undefined
  const workspaceKey = isNonEmptyString(req.workspaceKey) ? req.workspaceKey.trim() : undefined
  if (workspaceKey !== undefined && workspaceKey.length > 256) return { ok: false, error: 'workspaceKey 无效' }
  let sourceBranch: string | undefined
  if (req.sourceBranch !== undefined) {
    const b = validateBranchName(req.sourceBranch)
    if (!b) return { ok: false, error: '非法 sourceBranch' }
    sourceBranch = b
  }
  if (req.atSeq !== undefined && (typeof req.atSeq !== 'number' || !Number.isSafeInteger(req.atSeq) || req.atSeq < 1)) {
    return { ok: false, error: 'atSeq 必须是正整数' }
  }
  if (req.contextHint !== undefined && (typeof req.contextHint !== 'string' || req.contextHint.length > 2000)) {
    return { ok: false, error: 'contextHint 不能超过 2000 字符' }
  }
  return {
    ok: true,
    value: {
      goal: req.goal.trim(),
      ...(sessionId ? { sessionId } : {}),
      ...(workspaceKey ? { workspaceKey } : {}),
      ...(sourceBranch ? { sourceBranch } : {}),
      ...(req.atSeq !== undefined ? { atSeq: req.atSeq } : {}),
      ...(typeof req.contextHint === 'string' && req.contextHint.trim() !== '' ? { contextHint: req.contextHint.trim() } : {}),
    },
  }
}

export function validateDraftConfirm(req: unknown):
  | { ok: true; value: { sessionId?: string; workspaceKey?: string; nodeId: string; forkMode?: 'readonly-think' | 'workspace-write'; promptOverride?: string } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法草案确认参数' }
  if (!isNonEmptyString(req.nodeId) || req.nodeId.trim().length > 256) {
    return { ok: false, error: 'nodeId 无效' }
  }
  const sessionId = isNonEmptyString(req.sessionId) ? req.sessionId.trim() : undefined
  const workspaceKey = isNonEmptyString(req.workspaceKey) ? req.workspaceKey.trim() : undefined
  if (workspaceKey !== undefined && workspaceKey.length > 256) return { ok: false, error: 'workspaceKey 无效' }
  if (req.forkMode !== undefined && req.forkMode !== 'readonly-think' && req.forkMode !== 'workspace-write') {
    return { ok: false, error: 'forkMode 必须是 readonly-think 或 workspace-write' }
  }
  if (req.promptOverride !== undefined && (!isNonEmptyString(req.promptOverride) || req.promptOverride.trim().length > 4000)) {
    return { ok: false, error: 'promptOverride 须在 1..4000 字内' }
  }
  return {
    ok: true,
    value: {
      nodeId: req.nodeId.trim(),
      ...(sessionId ? { sessionId } : {}),
      ...(workspaceKey ? { workspaceKey } : {}),
      ...(req.forkMode ? { forkMode: req.forkMode } : {}),
      ...(typeof req.promptOverride === 'string' && req.promptOverride.trim() !== '' ? { promptOverride: req.promptOverride.trim() } : {}),
    },
  }
}

export function validateDraftDismiss(req: unknown):
  | { ok: true; value: { workspaceKey?: string; nodeId: string; reason?: string } }
  | { ok: false; error: string } {
  if (!isPlainObject(req)) return { ok: false, error: '非法草案驳回参数' }
  if (!isNonEmptyString(req.nodeId) || req.nodeId.trim().length > 256) {
    return { ok: false, error: 'nodeId 无效' }
  }
  const workspaceKey = isNonEmptyString(req.workspaceKey) ? req.workspaceKey.trim() : undefined
  if (workspaceKey !== undefined && workspaceKey.length > 256) return { ok: false, error: 'workspaceKey 无效' }
  if (req.reason !== undefined && (typeof req.reason !== 'string' || req.reason.length > 512)) {
    return { ok: false, error: 'reason 不能超过 512 字符' }
  }
  return {
    ok: true,
    value: {
      nodeId: req.nodeId.trim(),
      ...(workspaceKey ? { workspaceKey } : {}),
      ...(typeof req.reason === 'string' && req.reason.trim() !== '' ? { reason: req.reason.trim() } : {}),
    },
  }
}
