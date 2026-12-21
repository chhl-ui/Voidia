/**
 * M3-1 · 语义驱动注意力接力引擎核心纯逻辑与 L0 门禁（`EpochRelay`）：
 *
 * 借鉴 Temporal Continue-as-New + LangGraph Checkpoint 父子链思想，
 * 严禁按固定 token 死线机械切窗，只由四类语义/故障信号驱动：
 * 1. `subgoal-verified`（阶段收敛）
 * 2. `branch-falsified`（假设证伪写 ≤5 行失败墓碑）
 * 3. `loop-poisoned`（ToolLoopGuard 循环投毒止损）
 * 4. `compaction-pressure`（NativeCompactor 真实压缩压力信号）
 *
 * 每次换棒前强制经过四道 L0 内核硬闸：
 * 审批闸（在后台池短路）→ 验收闸 → 父预算闸 → 进度闸（连续 2 棒无净进展强停）。
 * 不反向依赖 `background-actors.ts`，保证全仓零循环依赖（AB6）。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  RELAY_TRIGGER_KINDS,
  clampTombstoneSummary,
  computeCheckpointProgressSignature,
  usageExceeded,
  type CheckpointArtifactRef,
  type FailureTombstoneSummary,
  type Ledger,
  type RelayTriggerKind,
  type TaskCheckpoint,
  type TaskId,
} from '../../ledger/index.ts'

const DEFAULT_RELAY_MAX_EPOCHS = 8
const DEFAULT_RELAY_MAX_STAGNANT_EPOCHS = 2

const RELAY_TRIGGER_SET: ReadonlySet<string> = new Set(RELAY_TRIGGER_KINDS)
const MAX_REAL_TOMBSTONES = 12
const MAX_LOOP_TOMBSTONES = 4
const MAX_AUTO_SCAN_FILES = 64
const MAX_AUTO_SCAN_FILE_BYTES = 2 * 1024 * 1024

export interface CompactionPressureEvent {
  sessionId: string
  usedTokens: number
  contextWindow?: number
  compacted?: boolean
  reason?: string
}

export interface RelayEpochAssessment {
  done?: boolean
  trigger?: RelayTriggerKind
  completedMilestones?: string[]
  artifacts?: CheckpointArtifactRef[]
  tombstone?: Omit<FailureTombstoneSummary, 'id' | 'recordedAt'> & { id?: string; recordedAt?: number }
  passedChecks?: string[]
  nextAction?: string
}

export interface RelayEpochEvaluateContext {
  jobId: string
  taskId: TaskId
  epoch: number
  sessionId: string
  trigger: RelayTriggerKind
  triggerReason?: string
  summary: string
  previousCheckpoint?: TaskCheckpoint
}

export type RelayEpochEvaluator = (
  ctx: RelayEpochEvaluateContext,
) => RelayEpochAssessment | Promise<RelayEpochAssessment>

export interface SubmitRelayJobInput {
  taskId: TaskId
  prompt: string
  parentSessionId: string
  jobId?: string
  /** 首棒锁定的不可变硬约束（后续系统棒次严禁删改）。 */
  hardConstraints: string[]
  initialNextAction?: string
  initialMilestones?: string[]
  initialArtifacts?: CheckpointArtifactRef[]
  /** 最多接力棒次，默认 8。 */
  maxEpochs?: number
  /** 连续无进展棒次熔断阈值，默认 2。 */
  maxStagnantEpochs?: number
  /** 可选阶段评估钩子；缺省时由确定性输出解析器决定是否续棒。 */
  evaluateEpoch?: RelayEpochEvaluator
}

export interface ResumeRelayJobOptions {
  prompt?: string
  approveActionCard?: boolean
  grantTtlMs?: number | null
  unblockTask?: boolean
  /** 解除 `relay-max-epochs` 阻塞时可扩展上限。 */
  maxEpochs?: number
  evaluateEpoch?: RelayEpochEvaluator
}

export interface RelayJobState {
  enabled: true
  hardConstraints: string[]
  maxEpochs: number
  maxStagnantEpochs: number
  currentEpoch: number
  /** 单调递增的会话分配序号，防止崩溃重启后复用旧 `audit_sessions.session_id` 主键。 */
  sessionSeq: number
  stagnantEpochs: number
  baselineSignature: string
  lastCheckpointId?: string
  lastProgressSignature?: string
  lastTrigger?: RelayTriggerKind
  completedMilestones: string[]
  artifacts: CheckpointArtifactRef[]
  tombstones: FailureTombstoneSummary[]
  nextAction: string
  epochSessions: string[]
  /** 单调持久化的隐私与污点锁定，跨换棒及崩溃重启不丢。 */
  localOnly?: boolean
  tainted?: boolean
}

export type RelayGateVerdict =
  | {
      action: 'complete'
      reason: string
      stagnantEpochs: number
    }
  | {
      action: 'continue'
      stagnantEpochs: number
      overrideNextAction?: string
    }
  | {
      action: 'stop-blocked'
      code: string
      message: string
      stagnantEpochs: number
    }
  | {
      action: 'stop-cancelled'
      reason: string
      stagnantEpochs: number
    }

const SAFE_SESSION_CHARS = /[^A-Za-z0-9_-]/g

function sanitizeJobSegment(jobId: string): string {
  const safe = jobId.replace(SAFE_SESSION_CHARS, '-')
  if (safe.length <= 48) return safe
  const digest = createHash('sha256').update(jobId).digest('hex').slice(0, 8)
  return `${safe.slice(0, 39)}-${digest}`
}

/**
 * 为接力棒分配全局唯一的子会话 ID：
 * - 首轮未冲突时形如 `subtask-relay-<job>-e<epoch>`；
 * - 若崩溃重启后同 epoch 重开或历史上已存在同 ID，则附带 `-s<seq>` 彻底避开 `audit_sessions.session_id` PK 冲突与脏日志污染。
 */
export function allocateRelayEpochSessionId(
  jobId: string,
  epoch: number,
  state: RelayJobState,
): string {
  const base = `subtask-relay-${sanitizeJobSegment(jobId)}-e${epoch}`
  const used = new Set(state.epochSessions)
  if (!used.has(base)) {
    state.sessionSeq = Math.max(state.sessionSeq + 1, epoch)
    return base
  }
  let candidate = ''
  do {
    state.sessionSeq += 1
    candidate = `${base}-s${state.sessionSeq}`
  } while (used.has(candidate))
  return candidate
}

export function createInitialRelayState(
  input: SubmitRelayJobInput,
  opts?: { existingCheckpoint?: TaskCheckpoint; localOnly?: boolean; tainted?: boolean },
): RelayJobState {
  const existing = opts?.existingCheckpoint
  const inputConstraints = [...new Set(input.hardConstraints.map((c) => c.trim()).filter(Boolean))]
  const hardConstraints = existing !== undefined && existing.hardConstraints.length > 0
    ? [...existing.hardConstraints, ...inputConstraints.filter((c) => !existing.hardConstraints.includes(c))]
    : inputConstraints

  const completedMilestones = mergeMilestones(existing?.completedMilestones ?? [], input.initialMilestones)
  const artifacts = mergeArtifacts(existing?.artifacts ?? [], input.initialArtifacts)
  const tombstones = existing === undefined ? [] : [...existing.tombstones]
  const baselineSignature = existing?.progressSignature ?? computeCheckpointProgressSignature({
    completedMilestones,
    artifacts,
    tombstones,
  })
  const startEpoch = existing === undefined ? 1 : existing.epoch + 1
  const requestedMax = Math.max(1, Math.floor(input.maxEpochs ?? DEFAULT_RELAY_MAX_EPOCHS))
  const effectiveMaxEpochs = existing === undefined ? requestedMax : existing.epoch + requestedMax

  return {
    enabled: true,
    hardConstraints,
    maxEpochs: effectiveMaxEpochs,
    maxStagnantEpochs: Math.max(1, Math.floor(input.maxStagnantEpochs ?? DEFAULT_RELAY_MAX_STAGNANT_EPOCHS)),
    currentEpoch: startEpoch,
    sessionSeq: existing?.epoch ?? 0,
    stagnantEpochs: 0,
    baselineSignature,
    ...(existing === undefined ? {} : {
      lastCheckpointId: existing.checkpointId,
      lastProgressSignature: existing.progressSignature,
      lastTrigger: existing.trigger,
    }),
    completedMilestones,
    artifacts,
    tombstones,
    nextAction: (input.initialNextAction ?? input.prompt).trim(),
    epochSessions: [],
    ...(opts?.localOnly === true ? { localOnly: true } : {}),
    ...(opts?.tainted === true ? { tainted: true } : {}),
  }
}

export function parseRelayJobState(raw: string | null | undefined): RelayJobState | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<RelayJobState>
    if (parsed?.enabled !== true) return undefined
    const epochSessions = Array.isArray(parsed.epochSessions)
      ? parsed.epochSessions.filter((s): s is string => typeof s === 'string' && s.trim() !== '')
      : []
    const currentEpoch = typeof parsed.currentEpoch === 'number' && parsed.currentEpoch >= 1 ? parsed.currentEpoch : 1
    return {
      enabled: true,
      hardConstraints: Array.isArray(parsed.hardConstraints) ? parsed.hardConstraints : [],
      maxEpochs: typeof parsed.maxEpochs === 'number' && parsed.maxEpochs >= 1 ? parsed.maxEpochs : DEFAULT_RELAY_MAX_EPOCHS,
      maxStagnantEpochs: typeof parsed.maxStagnantEpochs === 'number' && parsed.maxStagnantEpochs >= 1
        ? parsed.maxStagnantEpochs
        : DEFAULT_RELAY_MAX_STAGNANT_EPOCHS,
      currentEpoch,
      sessionSeq: typeof parsed.sessionSeq === 'number' && parsed.sessionSeq >= 0
        ? parsed.sessionSeq
        : Math.max(currentEpoch, epochSessions.length),
      stagnantEpochs: typeof parsed.stagnantEpochs === 'number' && parsed.stagnantEpochs >= 0 ? parsed.stagnantEpochs : 0,
      baselineSignature: typeof parsed.baselineSignature === 'string' && parsed.baselineSignature !== ''
        ? parsed.baselineSignature
        : computeCheckpointProgressSignature({ completedMilestones: [], artifacts: [], tombstones: [] }),
      ...(typeof parsed.lastCheckpointId === 'string' ? { lastCheckpointId: parsed.lastCheckpointId } : {}),
      ...(typeof parsed.lastProgressSignature === 'string' ? { lastProgressSignature: parsed.lastProgressSignature } : {}),
      ...(typeof parsed.lastTrigger === 'string' && RELAY_TRIGGER_SET.has(parsed.lastTrigger)
        ? { lastTrigger: parsed.lastTrigger }
        : {}),
      completedMilestones: Array.isArray(parsed.completedMilestones) ? parsed.completedMilestones : [],
      artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts : [],
      tombstones: Array.isArray(parsed.tombstones) ? parsed.tombstones : [],
      nextAction: typeof parsed.nextAction === 'string' ? parsed.nextAction : '',
      epochSessions,
      ...(parsed.localOnly === true ? { localOnly: true } : {}),
      ...(parsed.tainted === true ? { tainted: true } : {}),
    }
  } catch {
    return undefined
  }
}

export function mergeMilestones(existing: readonly string[], added?: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of [...existing, ...(added ?? [])]) {
    const clean = item.trim()
    if (clean !== '' && !seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

export function mergeArtifacts(
  existing: readonly CheckpointArtifactRef[],
  added?: readonly CheckpointArtifactRef[],
): CheckpointArtifactRef[] {
  const byPath = new Map<string, CheckpointArtifactRef>()
  for (const item of [...existing, ...(added ?? [])]) {
    const path = item.path.trim()
    const sha256 = item.sha256.trim().toLowerCase()
    if (path === '' || sha256 === '') continue
    byPath.set(path, {
      path,
      sha256,
      ...(item.label !== undefined && item.label.trim() !== '' ? { label: item.label.trim() } : {}),
    })
  }
  return [...byPath.values()]
}

/**
 * 合并失败墓碑（按 `(angle, falsificationCriterion)` 去重并原地刷新，
 * 且把循环投毒类 `tool-loop-guard` 墓碑与真实证伪类墓碑分池限额，严禁刷循环把真实证伪墓碑挤出窗口）。
 */
export function mergeTombstones(
  existing: readonly FailureTombstoneSummary[],
  added?: readonly FailureTombstoneSummary[],
): FailureTombstoneSummary[] {
  const realMap = new Map<string, FailureTombstoneSummary>()
  const loopMap = new Map<string, FailureTombstoneSummary>()
  for (const t of [...existing, ...(added ?? [])]) {
    const angle = t.angle.trim()
    const crit = t.falsificationCriterion.trim()
    if (angle === '' || crit === '') continue
    const clean: FailureTombstoneSummary = {
      ...t,
      angle,
      falsificationCriterion: crit,
      summary: clampTombstoneSummary(t.summary),
    }
    const key = `${angle}::${crit}`
    if (crit === 'tool-loop-guard') {
      loopMap.delete(key)
      loopMap.set(key, clean)
    } else {
      realMap.delete(key)
      realMap.set(key, clean)
    }
  }
  const realList = [...realMap.values()].slice(-MAX_REAL_TOMBSTONES)
  const loopList = [...loopMap.values()].slice(-MAX_LOOP_TOMBSTONES)
  return [...realList, ...loopList]
}

export function makeFailureTombstone(
  input: Omit<FailureTombstoneSummary, 'id' | 'recordedAt'> & { id?: string; recordedAt?: number },
): FailureTombstoneSummary {
  return {
    id: input.id?.trim() || `tomb-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    ...(input.branchId !== undefined && input.branchId.trim() !== '' ? { branchId: input.branchId.trim() } : {}),
    angle: input.angle.trim(),
    falsificationCriterion: input.falsificationCriterion.trim(),
    summary: clampTombstoneSummary(input.summary),
    recordedAt: input.recordedAt ?? Date.now(),
  }
}

/**
 * 确定性扫描子任务工作目录（`plan.dir`）下的产物文件并计算 SHA-256：
 * 在无自定义 `evaluateEpoch` 且遭遇 `compaction-pressure` 换棒时，作为真实的持久化进展证据，
 * 避免真实产出文件却因中途中断未输出摘要而误触 `relay-stagnant`。
 */
export function scanWorkDirArtifacts(workDir: string): CheckpointArtifactRef[] {
  if (!existsSync(workDir)) return []
  const found: CheckpointArtifactRef[] = []
  const stack: string[] = [workDir]
  while (stack.length > 0 && found.length < MAX_AUTO_SCAN_FILES) {
    const dir = stack.pop()!
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (name === '.git' || name === 'node_modules') continue
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        stack.push(full)
      } else if (st.isFile() && st.size <= MAX_AUTO_SCAN_FILE_BYTES) {
        try {
          const sha256 = createHash('sha256').update(readFileSync(full)).digest('hex')
          found.push({
            path: full,
            sha256,
            label: relative(workDir, full).replace(/\\/g, '/'),
          })
          if (found.length >= MAX_AUTO_SCAN_FILES) break
        } catch { /* skip unreadable */ }
      }
    }
  }
  return found
}

const RELAY_DIRECTIVE_FOOTER =
  '如需自动换棒继续，请在回复末尾单行输出 `VOIDIA_RELAY_JSON: {"done":false,"trigger":"subgoal-verified","completedMilestones":["..."],"nextAction":"..."}`（全部完成则设 `"done":true`）。'

export function renderInitialRelayPrompt(input: {
  objective: string
  prompt: string
  hardConstraints: readonly string[]
  initialNextAction?: string
}): string {
  const lines: string[] = [
    '[Voidia 注意力接力 · 第 1 棒（洁净上下文）]',
    `任务目标：${input.objective}`,
  ]
  if (input.hardConstraints.length > 0) {
    lines.push('', '[不可变硬约束（严禁遗漏或改写）]')
    for (const c of input.hardConstraints) lines.push(`- ${c}`)
  }
  lines.push('', '[本棒行动指示]', (input.initialNextAction ?? input.prompt).trim())
  if (input.initialNextAction !== undefined && input.initialNextAction.trim() !== input.prompt.trim()) {
    lines.push('', '[补充说明]', input.prompt.trim())
  }
  lines.push('', RELAY_DIRECTIVE_FOOTER)
  return lines.join('\n')
}

export function renderRelayHandoffPrompt(
  checkpoint: TaskCheckpoint,
  baseObjective: string,
  extraDirective?: string,
): string {
  const lines: string[] = [
    `[Voidia 注意力接力 · 第 ${checkpoint.epoch + 1} 棒（洁净新窗，承接 ${checkpoint.checkpointId} · trigger=${checkpoint.trigger}）]`,
    `任务目标：${baseObjective}`,
  ]
  if (checkpoint.hardConstraints.length > 0) {
    lines.push('', '[不可变硬约束（严禁遗漏或改写）]')
    for (const c of checkpoint.hardConstraints) lines.push(`- ${c}`)
  }
  lines.push('', '[已完成里程碑]')
  if (checkpoint.completedMilestones.length === 0) {
    lines.push('- （尚无已完成里程碑）')
  } else {
    for (const m of checkpoint.completedMilestones) lines.push(`- ${m}`)
  }
  if (checkpoint.artifacts.length > 0) {
    lines.push('', '[已验证产物（路径 + SHA-256）]')
    for (const a of checkpoint.artifacts) {
      const tag = a.label ? ` (${a.label})` : ''
      lines.push(`- ${a.path}${tag} · sha256=${a.sha256.slice(0, 16)}…`)
    }
  }
  if (checkpoint.tombstones.length > 0) {
    lines.push('', '[前序已证伪路径（失败墓碑，严禁重踩）]')
    for (const tb of checkpoint.tombstones.slice(-6)) {
      lines.push(`- [${tb.angle}] 证伪判据=${tb.falsificationCriterion}`)
      for (const sLine of tb.summary.split('\n').slice(0, 5)) {
        lines.push(`  ${sLine}`)
      }
    }
  }
  lines.push('', '[本棒下一步目标]', checkpoint.nextAction)
  if (extraDirective !== undefined && extraDirective.trim() !== '') {
    lines.push('', '[附加恢复/验收指示]', extraDirective.trim())
  }
  lines.push(
    '',
    '注意：你是全新的接力棒，请勿重复已经完成的里程碑，严禁重踩失败墓碑中的死胡同路径，并严格遵守顶部全部不可变硬约束。',
    RELAY_DIRECTIVE_FOOTER,
  )
  return lines.join('\n')
}

const RELAY_MARKER = 'VOIDIA_RELAY_JSON:'
const LEGACY_RELAY_MARKER = 'PRTS_RELAY_JSON:'

/**
 * 字符串与转义感知的平衡大括号 JSON 抽取器，并做严格字段白名单校验（修复嵌套对象/字符串含 `{}` 与脏类型崩溃）。
 */
export function parseRelayOutputDirectives(summary: string): RelayEpochAssessment | undefined {
  if (typeof summary !== 'string' || summary === '') return undefined
  const vIdx = summary.lastIndexOf(RELAY_MARKER)
  const lIdx = summary.lastIndexOf(LEGACY_RELAY_MARKER)
  const idx = vIdx >= lIdx ? vIdx : lIdx
  const markerLen = vIdx >= lIdx ? RELAY_MARKER.length : LEGACY_RELAY_MARKER.length
  if (idx < 0) return undefined
  const braceStart = summary.indexOf('{', idx + markerLen)
  if (braceStart < 0) return undefined

  let depth = 0
  let inString = false
  let escaped = false
  let braceEnd = -1
  for (let i = braceStart; i < summary.length; i++) {
    const ch = summary[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        braceEnd = i
        break
      }
    }
  }
  if (braceEnd < 0) return undefined

  let raw: unknown
  try {
    raw = JSON.parse(summary.slice(braceStart, braceEnd + 1))
  } catch {
    return undefined
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>

  const out: RelayEpochAssessment = {}
  if (typeof obj.done === 'boolean') out.done = obj.done
  if (typeof obj.trigger === 'string' && RELAY_TRIGGER_SET.has(obj.trigger)) {
    out.trigger = obj.trigger as RelayTriggerKind
  }
  if (typeof obj.nextAction === 'string' && obj.nextAction.trim() !== '') {
    out.nextAction = obj.nextAction.trim()
  }
  if (Array.isArray(obj.completedMilestones)) {
    const ms = obj.completedMilestones.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    if (ms.length > 0) out.completedMilestones = ms
  }
  if (Array.isArray(obj.passedChecks)) {
    const pc = obj.passedChecks.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    if (pc.length > 0) out.passedChecks = pc
  }
  if (Array.isArray(obj.artifacts)) {
    const arts: CheckpointArtifactRef[] = []
    for (const item of obj.artifacts) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const a = item as Record<string, unknown>
      if (typeof a.path === 'string' && a.path.trim() !== '' && typeof a.sha256 === 'string' && a.sha256.trim() !== '') {
        arts.push({
          path: a.path.trim(),
          sha256: a.sha256.trim().toLowerCase(),
          ...(typeof a.label === 'string' && a.label.trim() !== '' ? { label: a.label.trim() } : {}),
        })
      }
    }
    if (arts.length > 0) out.artifacts = arts
  }
  if (obj.tombstone !== null && typeof obj.tombstone === 'object' && !Array.isArray(obj.tombstone)) {
    const tb = obj.tombstone as Record<string, unknown>
    if (
      typeof tb.angle === 'string' && tb.angle.trim() !== ''
      && typeof tb.falsificationCriterion === 'string' && tb.falsificationCriterion.trim() !== ''
      && typeof tb.summary === 'string' && tb.summary.trim() !== ''
    ) {
      out.tombstone = {
        ...(typeof tb.id === 'string' && tb.id.trim() !== '' ? { id: tb.id.trim() } : {}),
        ...(typeof tb.branchId === 'string' && tb.branchId.trim() !== '' ? { branchId: tb.branchId.trim() } : {}),
        angle: tb.angle.trim(),
        falsificationCriterion: tb.falsificationCriterion.trim(),
        summary: tb.summary.trim(),
      }
    }
  }
  return out
}

/**
 * 换棒前四道 L0 内核硬闸（审批闸由后台池挂起短路，此处校验验收闸 → 父预算闸 → 进度闸 → 棒次上限闸）。
 */
export async function evaluateRelayHandoffGates(input: {
  ledger: Ledger
  taskId: TaskId
  state: RelayJobState
  checkpoint: TaskCheckpoint
  prevProgressSignature: string
  assessmentDone: boolean
}): Promise<RelayGateVerdict> {
  const { ledger, taskId, state, checkpoint, prevProgressSignature, assessmentDone } = input
  let task = ledger.get(taskId)

  // 1. 验收闸（优先于停滞与预算判断：已完结或通过确定性检查即立即收敛）
  if (task.phase === 'done') {
    return { action: 'complete', reason: 'task-done', stagnantEpochs: state.stagnantEpochs }
  }
  if (task.phase === 'cancelled' || task.phase === 'stopped-by-owner') {
    return { action: 'stop-cancelled', reason: task.phase, stagnantEpochs: state.stagnantEpochs }
  }

  let rejectionNote: string | undefined
  if (task.phase === 'verifying') {
    if (task.acceptance.kind === 'checks') {
      const verified = await ledger.verify({ id: task.id, revision: task.revision })
      task = verified
      if (verified.phase === 'done') {
        return { action: 'complete', reason: 'acceptance-checks-passed', stagnantEpochs: 0 }
      }
      rejectionNote = `验收检查未通过，请逐项修复后重新提交：${verified.lastRejection ?? 'checks failed'}`
    } else {
      return { action: 'complete', reason: 'awaiting-owner-accept', stagnantEpochs: state.stagnantEpochs }
    }
  }

  if (task.phase === 'blocked') {
    return {
      action: 'stop-blocked',
      code: task.blockedReason?.code ?? 'task-blocked',
      message: task.blockedReason?.message ?? 'task is blocked',
      stagnantEpochs: state.stagnantEpochs,
    }
  }

  if (assessmentDone && rejectionNote === undefined) {
    return { action: 'complete', reason: 'assessment-done', stagnantEpochs: state.stagnantEpochs }
  }

  // 2. 父预算闸（usage 超限立即硬熔断，不启新棒）
  const exceeded = usageExceeded(task.usage, task.budget)
  if (exceeded.length > 0) {
    const message = `parent budget exceeded before next relay epoch: ${exceeded.join('; ')}`
    if (task.phase === 'active') {
      ledger.blockForRelay(taskId, { code: 'budget-exceeded', message })
    }
    return {
      action: 'stop-blocked',
      code: 'budget-exceeded',
      message,
      stagnantEpochs: state.stagnantEpochs,
    }
  }

  // 3. 进度闸（对比 progressSignature，连续 maxStagnantEpochs 棒零净进展即强停）
  const nextStagnant = checkpoint.progressSignature === prevProgressSignature
    ? state.stagnantEpochs + 1
    : 0

  if (nextStagnant >= state.maxStagnantEpochs) {
    const message = `relay-stagnant: ${nextStagnant} consecutive epochs produced no net progress (signature=${checkpoint.progressSignature.slice(0, 12)})`
    if (task.phase === 'active') {
      ledger.blockForRelay(taskId, { code: 'relay-stagnant', message })
    }
    return {
      action: 'stop-blocked',
      code: 'relay-stagnant',
      message,
      stagnantEpochs: nextStagnant,
    }
  }

  // 4. 棒次上限闸（放在进度闸之后，若已停滞优先报 relay-stagnant）
  if (state.currentEpoch >= state.maxEpochs) {
    const message = `relay-max-epochs: reached maxEpochs=${state.maxEpochs} without convergence`
    if (task.phase === 'active') {
      ledger.blockForRelay(taskId, { code: 'relay-max-epochs', message })
    }
    return {
      action: 'stop-blocked',
      code: 'relay-max-epochs',
      message,
      stagnantEpochs: nextStagnant,
    }
  }

  return {
    action: 'continue',
    stagnantEpochs: nextStagnant,
    ...(rejectionNote === undefined ? {} : { overrideNextAction: rejectionNote }),
  }
}
