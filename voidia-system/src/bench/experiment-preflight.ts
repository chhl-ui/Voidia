/**
 * 实验预检：对照题面、实际宿主发出的工具清单、批准范围与运行后端。
 * 只做纯计算，不启动运行时；由运行器在会话启动后调用。
 */
import type { HarnessTier } from '../runtime/execution/harness-tier.ts'
import {
  isToolVisibleInProfile,
  type SessionToolProfileState,
  type ToolProfileMode,
} from '../runtime/execution/tool-profile.ts'

export interface ExperimentPreflightInput {
  taskPrompt: string
  /** startRuntime().toolNames：宿主已注册工具清单。 */
  hostToolNames: readonly string[]
  sessionState: SessionToolProfileState
  mode?: ToolProfileMode
  /** ondemand 模式已解锁的延迟工具；缺省视为未解锁。 */
  unlockedTools?: ReadonlySet<string>
  /** 已批准的禁用范围（P1.5 disabledTools 模式）。 */
  approvedDisabledTools?: readonly string[]
  backend: string
  sandbox: string
  expectedBackend?: string
  expectedSandbox?: string
}

export interface ExperimentPreflightResult {
  ok: boolean
  reasons: string[]
  backend: string
  sandbox: string
  expectedBackend: string | null
  expectedSandbox: string | null
  backendMatches: boolean | null
  sandboxMatches: boolean | null
  hostToolCount: number
  visibleToolNames: string[]
  promptMentionedTools: string[]
  promptRequiredNotInHost: string[]
  promptRequiredButHidden: string[]
  promptRequiredButDisabled: string[]
  approvedDisabledTools: string[]
  mode: ToolProfileMode
  harnessTier: HarnessTier | null
}

function matchesDisabledPattern(name: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    const hit = pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern
    if (hit) return true
  }
  return false
}

const NEGATION_RE = /(?:不要|禁止|禁用|不得|不能|勿|无需|不需要|避免|不许|不准|别用|别调用|别再|别去|do\s+not|don't|never|avoid|without)/i
const CLAUSE_BREAK_RE = /[。！？；;!?\n，,]/
const NEGATED_AFTER_RE = /(?:已禁用|被禁用|不可用|禁止使用|不得使用|已停用|disabled|forbidden)/i

/** 同一子句内、提及前出现否定词或提及后紧跟“已禁用”等，视为否定提及而非题面要求。 */
function isNegatedMention(prompt: string, start: number, end: number): boolean {
  const beforeRaw = prompt.slice(Math.max(0, start - 32), start)
  let cut = -1
  for (let i = beforeRaw.length - 1; i >= 0; i -= 1) {
    if (CLAUSE_BREAK_RE.test(beforeRaw[i]!)) { cut = i; break }
  }
  const prefix = cut >= 0 ? beforeRaw.slice(cut + 1) : beforeRaw
  if (NEGATION_RE.test(prefix)) return true
  const afterRaw = prompt.slice(end, Math.min(prompt.length, end + 24))
  const after = afterRaw.split(CLAUSE_BREAK_RE)[0] ?? ''
  return NEGATED_AFTER_RE.test(after)
}

function mentionedInPrompt(prompt: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'g')
  for (const m of prompt.matchAll(re)) {
    const start = m.index ?? 0
    if (!isNegatedMention(prompt, start, start + m[0].length)) return true
  }
  return false
}

export interface RunnerPreflightInput {
  taskPrompt: string
  hostToolNames: readonly string[]
  harnessTier: HarnessTier
  hasBoundTask: boolean
  taskPhase?: SessionToolProfileState['taskPhase']
  hasRetryableSteps?: boolean
  hasExplorationRun?: boolean
  isBoardMemberSession?: boolean
  hasKbDocuments?: boolean
  hasCandidateSkills?: boolean
  hasActiveSkills?: boolean
  hasRetiredSkills?: boolean
  mode: ToolProfileMode
  unlockedTools?: ReadonlySet<string>
  approvedDisabledTools?: readonly string[]
  backend: string
  sandbox: string
  expectedBackend?: string
  expectedSandbox?: string
}

export function runnerTaskState(phase: unknown): { hasBoundTask: boolean; taskPhase?: SessionToolProfileState['taskPhase'] } {
  const raw = phase === undefined || phase === null ? undefined : String(phase)
  const taskPhase = raw === 'draft' || raw === 'active' || raw === 'verifying' || raw === 'blocked' || raw === 'paused'
    ? raw : undefined
  return {
    hasBoundTask: raw !== undefined && raw !== 'done' && raw !== 'cancelled' && raw !== 'stopped-by-owner',
    taskPhase,
  }
}

/** 运行器会话态默认值集中在此，避免在 task-e2e-runner 内展开会话状态字段。 */
export function evaluateRunnerPreflight(input: RunnerPreflightInput): ExperimentPreflightResult {
  return evaluateExperimentPreflight({
    taskPrompt: input.taskPrompt,
    hostToolNames: input.hostToolNames,
    sessionState: {
      harnessTier: input.harnessTier,
      hasBoundTask: input.hasBoundTask,
      taskPhase: input.taskPhase,
      hasRetryableSteps: input.hasRetryableSteps === true,
      hasExplorationRun: input.hasExplorationRun === true,
      isExplorationSession: false,
      isSubagent: false,
      isBoardMemberSession: input.isBoardMemberSession === true,
      ...(input.hasKbDocuments === undefined ? {} : { hasKbDocuments: input.hasKbDocuments }),
      ...(input.hasCandidateSkills === undefined ? {} : { hasCandidateSkills: input.hasCandidateSkills }),
      ...(input.hasActiveSkills === undefined ? {} : { hasActiveSkills: input.hasActiveSkills }),
      ...(input.hasRetiredSkills === undefined ? {} : { hasRetiredSkills: input.hasRetiredSkills }),
    },
    mode: input.mode,
    ...(input.unlockedTools === undefined ? {} : { unlockedTools: input.unlockedTools }),
    approvedDisabledTools: input.approvedDisabledTools,
    backend: input.backend,
    sandbox: input.sandbox,
    expectedBackend: input.expectedBackend,
    expectedSandbox: input.expectedSandbox,
  })
}

export function evaluateExperimentPreflight(input: ExperimentPreflightInput): ExperimentPreflightResult {
  const mode = input.mode ?? 'adaptive'
  const approvedDisabled = [...(input.approvedDisabledTools ?? [])]
  const hostSet = new Set(input.hostToolNames)
  // full 模式运行时不挂 profile 裁剪；其余模式按会话态与已解锁集合计算。
  const visibleToolNames = (mode === 'full'
    ? [...input.hostToolNames]
    : input.hostToolNames.filter((name) => isToolVisibleInProfile(name, input.sessionState, {
      mode,
      ...(input.unlockedTools === undefined ? {} : { unlockedTools: input.unlockedTools }),
    }))).sort()
  const visibleSet = new Set(visibleToolNames)

  const mentionedVoidia = new Set<string>()
  for (const m of input.taskPrompt.matchAll(/\bvoidia_[a-z0-9_]+\b/g)) {
    const start = m.index ?? 0
    if (!isNegatedMention(input.taskPrompt, start, start + m[0].length)) mentionedVoidia.add(m[0])
  }
  const promptMentioned = new Set<string>(mentionedVoidia)
  for (const name of input.hostToolNames) {
    if (name === 'voidia_' || name === '') continue
    if (mentionedInPrompt(input.taskPrompt, name)) promptMentioned.add(name)
  }
  const promptMentionedTools = [...promptMentioned].sort()
  const promptRequiredNotInHost = promptMentionedTools.filter((name) => !hostSet.has(name))
  const promptRequiredButHidden = promptMentionedTools.filter((name) => hostSet.has(name) && !visibleSet.has(name))
  const promptRequiredButDisabled = promptMentionedTools.filter((name) => matchesDisabledPattern(name, approvedDisabled))

  const expectedBackend = input.expectedBackend === undefined ? null : input.expectedBackend
  const expectedSandbox = input.expectedSandbox === undefined ? null : input.expectedSandbox
  const backendMatches = expectedBackend === null ? null : input.backend.trim().toLowerCase() === expectedBackend.trim().toLowerCase()
  const sandboxMatches = expectedSandbox === null ? null : input.sandbox.trim().toLowerCase() === expectedSandbox.trim().toLowerCase()

  const reasons: string[] = []
  if (backendMatches === false) reasons.push(`运行后端不一致：实际 ${input.backend}，预期 ${expectedBackend}`)
  if (sandboxMatches === false) reasons.push(`沙箱后端不一致：实际 ${input.sandbox}，预期 ${expectedSandbox}`)
  if (promptRequiredNotInHost.length > 0) reasons.push(`题面要求但宿主未注册工具：${promptRequiredNotInHost.join(', ')}`)
  if (promptRequiredButHidden.length > 0) reasons.push(`题面要求但当前会话不可见：${promptRequiredButHidden.join(', ')}`)
  if (promptRequiredButDisabled.length > 0) reasons.push(`题面要求但已被批准范围禁用：${promptRequiredButDisabled.join(', ')}`)

  return {
    ok: reasons.length === 0,
    reasons,
    backend: input.backend,
    sandbox: input.sandbox,
    expectedBackend,
    expectedSandbox,
    backendMatches,
    sandboxMatches,
    hostToolCount: input.hostToolNames.length,
    visibleToolNames,
    promptMentionedTools,
    promptRequiredNotInHost,
    promptRequiredButHidden,
    promptRequiredButDisabled,
    approvedDisabledTools: approvedDisabled,
    mode,
    harnessTier: input.sessionState.harnessTier ?? null,
  }
}
