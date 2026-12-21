/**
 * Owner Protocol v2.2 Stage 4 helpers:
 * - U5 Dashed Draft Card Protocol: fixed read-only planning prompt, fenced
 *   `voidia-draft-cards` JSON block parser (2..4 cards), deterministic canvas node builder,
 *   and K2a readonly tracker for active draft-proposal turns.
 * - Cross-day Return Handoff builder: bounded read-only aggregator strictly
 *   respecting ADR-08 Scheme A (never exposes locked Priestess note content).
 */
import type { CanvasNodePatchInput } from '../../canvas/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import type { ExplorationRunner } from '../../exploration/index.ts'
import type { KbStore } from '../../kb/index.ts'
import type { Ledger, TaskPhase } from '../../ledger/index.ts'
import type { MemoryStore } from '../../memory/index.ts'
import type { PriestessNoteStore } from '../../proactive/index.ts'
import type { BackgroundActorPool } from '../workers/background-actors.ts'
import { absenceReason } from '../cognition/emotion-absence.ts'

export const DRAFT_CARD_FENCE_TAG = 'voidia-draft-cards'
export const DRAFT_CARDS_MIN = 2
export const DRAFT_CARDS_MAX = 4
export const DRAFT_GOAL_MAX_CHARS = 4000
export const DRAFT_CONTEXT_HINT_MAX_CHARS = 2000
export const DRAFT_TITLE_MAX_CHARS = 80
export const DRAFT_APPROACH_MAX_CHARS = 240
export const DRAFT_COST_MAX_CHARS = 60
export const DRAFT_PROMPT_MAX_CHARS = 1500
export const CROSS_DAY_ABSENCE_MS = 8 * 3_600_000

export type DraftCardRisk = 'low' | 'medium' | 'high'
export type DraftCardStatus = 'pending' | 'confirmed' | 'expanded' | 'dismissed'
export type DraftCardForkMode = 'readonly-think' | 'workspace-write'

export interface DraftCardProposal {
  id: string
  title: string
  approach: string
  risk: DraftCardRisk
  estimatedCost: string
  forkMode: DraftCardForkMode
  prompt: string
}

export interface DraftCardBodyPayload {
  status: DraftCardStatus
  groupId: string
  order: number
  goal: string
  approach: string
  risk: DraftCardRisk
  estimatedCost: string
  forkMode: DraftCardForkMode
  prompt: string
  sourceBranch: string
  sourceSeq?: number | null
  sourceTurnNodeId?: string | null
  expandedBranchId?: string | null
  expandedTurnId?: string | null
  dismissReason?: string | null
  createdAtMs: number
  updatedAtMs: number
}

export type ParseDraftCardsResult =
  | { ok: true; goal: string; cards: DraftCardProposal[]; usedFallback: boolean }
  | { ok: false; error: string }

export interface DraftReadonlyTracker {
  enter(sessionId: string, branchId: string): () => void
  isActive(sessionId: string, branchId: string): boolean
  clearSession(sessionId: string): void
  size(): number
}

export function createDraftReadonlyTracker(): DraftReadonlyTracker {
  const counts = new Map<string, number>()
  const keyOf = (sessionId: string, branchId: string): string => `${sessionId}::${branchId || 'main'}`

  return {
    enter(sessionId: string, branchId: string): () => void {
      const k = keyOf(sessionId, branchId)
      counts.set(k, (counts.get(k) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        const next = (counts.get(k) ?? 0) - 1
        if (next <= 0) counts.delete(k)
        else counts.set(k, next)
      }
    },
    isActive(sessionId: string, branchId: string): boolean {
      const k = keyOf(sessionId, branchId)
      if ((counts.get(k) ?? 0) > 0) return true
      return false
    },
    clearSession(sessionId: string): void {
      const prefix = `${sessionId}::`
      for (const k of [...counts.keys()]) {
        if (k.startsWith(prefix)) counts.delete(k)
      }
    },
    size(): number {
      return counts.size
    },
  }
}

export function buildDraftProposalPrompt(input: { goal: string; contextHint?: string }): string {
  const goal = input.goal.trim().slice(0, DRAFT_GOAL_MAX_CHARS)
  const hint = typeof input.contextHint === 'string' && input.contextHint.trim() !== ''
    ? `\n\n补充背景：\n${input.contextHint.trim().slice(0, DRAFT_CONTEXT_HINT_MAX_CHARS)}`
    : ''
  return [
    '[Voidia 草案规划模式 · 严格只读]',
    '你当前处于只读方案起草阶段。禁止调用任何写文件、删除、修改或 shell 命令工具，禁止产生磁盘副作用。',
    `请围绕以下目标提出 ${DRAFT_CARDS_MIN} 到 ${DRAFT_CARDS_MAX} 个彼此有实质差异的可选执行方案，并仅输出一个 \`\`\`${DRAFT_CARD_FENCE_TAG} JSON 代码块（不要在代码块外冗长解释）。`,
    '',
    '目标：',
    goal + hint,
    '',
    '严格 JSON 结构：',
    `\`\`\`${DRAFT_CARD_FENCE_TAG}`,
    JSON.stringify({
      version: 1,
      goal: goal.slice(0, 120),
      cards: [
        {
          id: 'opt-1',
          title: '方案标题（<=80字）',
          approach: '核心做法与关键取舍（<=240字）',
          risk: 'low',
          estimatedCost: '约 10 分钟 / 低成本',
          forkMode: 'readonly-think',
          prompt: '确认展开后直接发给执行分支的完整指令（1..1500字）',
        },
        {
          id: 'opt-2',
          title: '备选方案标题（<=80字）',
          approach: '另一条可行路径与取舍（<=240字）',
          risk: 'medium',
          estimatedCost: '约 25 分钟 / 中成本',
          forkMode: 'workspace-write',
          prompt: '确认展开后直接发给执行分支的完整指令（1..1500字）',
        },
      ],
    }, null, 2),
    '```',
    '',
    '约束：risk 仅限 low | medium | high；forkMode 仅限 readonly-think | workspace-write；cards 数量必须为 2..4。',
  ].join('\n')
}

function normalizeRisk(raw: unknown): DraftCardRisk | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim().toLowerCase()
  if (v === 'low' || v === 'medium' || v === 'high') return v
  return null
}

function normalizeForkMode(raw: unknown): DraftCardForkMode | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim().toLowerCase()
  if (v === 'readonly-think' || v === 'workspace-write') return v
  return null
}

function clipText(raw: string, maxChars: number): string {
  const s = raw.trim()
  return s.length <= maxChars ? s : s.slice(0, maxChars)
}

function sanitizeCardId(raw: unknown, fallbackIndex: number): string {
  const fallback = `opt-${fallbackIndex + 1}`
  if (typeof raw !== 'string') return fallback
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return cleaned !== '' ? cleaned : fallback
}

function validateParsedDraftPayload(raw: unknown, usedFallback: boolean): ParseDraftCardsResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'draft payload must be a JSON object' }
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.cards)) {
    return { ok: false, error: 'draft payload missing cards array' }
  }
  if (obj.cards.length < DRAFT_CARDS_MIN || obj.cards.length > DRAFT_CARDS_MAX) {
    return { ok: false, error: `cards count must be ${DRAFT_CARDS_MIN}..${DRAFT_CARDS_MAX}, got ${obj.cards.length}` }
  }
  const cards: DraftCardProposal[] = []
  const seenIds = new Set<string>()
  for (let i = 0; i < obj.cards.length; i += 1) {
    const item = obj.cards[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `card[${i}] must be an object` }
    }
    const rec = item as Record<string, unknown>
    const title = typeof rec.title === 'string' ? rec.title.trim() : ''
    const approach = typeof rec.approach === 'string' ? rec.approach.trim() : ''
    const prompt = typeof rec.prompt === 'string' ? rec.prompt.trim() : ''
    if (title === '' || title.length > DRAFT_TITLE_MAX_CHARS) {
      return { ok: false, error: `card[${i}].title must be 1..${DRAFT_TITLE_MAX_CHARS} chars` }
    }
    if (approach === '' || approach.length > DRAFT_APPROACH_MAX_CHARS) {
      return { ok: false, error: `card[${i}].approach must be 1..${DRAFT_APPROACH_MAX_CHARS} chars` }
    }
    if (prompt === '' || prompt.length > DRAFT_PROMPT_MAX_CHARS) {
      return { ok: false, error: `card[${i}].prompt must be 1..${DRAFT_PROMPT_MAX_CHARS} chars` }
    }
    const risk = normalizeRisk(rec.risk)
    if (risk === null) {
      return { ok: false, error: `card[${i}].risk must be low | medium | high` }
    }
    const forkMode = normalizeForkMode(rec.forkMode)
    if (forkMode === null) {
      return { ok: false, error: `card[${i}].forkMode must be readonly-think | workspace-write` }
    }
    const rawCost = typeof rec.estimatedCost === 'string' && rec.estimatedCost.trim() !== ''
      ? rec.estimatedCost
      : '未估算'
    const estimatedCost = clipText(rawCost, DRAFT_COST_MAX_CHARS)
    let id = sanitizeCardId(rec.id, i)
    if (seenIds.has(id)) id = `${id}-${i + 1}`
    seenIds.add(id)
    cards.push({ id, title, approach, risk, estimatedCost, forkMode, prompt })
  }
  const goal = typeof obj.goal === 'string' ? clipText(obj.goal, DRAFT_GOAL_MAX_CHARS) : ''
  return { ok: true, goal, cards, usedFallback }
}

const FENCED_DRAFT_RE = /```voidia-draft-cards\s*([\s\S]*?)```/i
const GENERIC_JSON_FENCE_RE = /```(?:json)?\s*(\{[\s\S]*?"cards"\s*:[\s\S]*?\})\s*```/i

function extractBareJsonObject(text: string): string | null {
  const idx = text.indexOf('{')
  if (idx < 0) return null
  const end = text.lastIndexOf('}')
  if (end <= idx) return null
  const slice = text.slice(idx, end + 1)
  if (!slice.includes('"cards"')) return null
  return slice
}

export function parseDraftCardsBlock(
  text: string,
  opts: { allowBareJsonFallback?: boolean } = {},
): ParseDraftCardsResult {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, error: 'empty draft response' }
  }
  const strictMatch = FENCED_DRAFT_RE.exec(text)
  if (strictMatch && strictMatch[1] !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(strictMatch[1].trim())
    } catch (e) {
      return { ok: false, error: `invalid JSON inside ${DRAFT_CARD_FENCE_TAG} fence: ${e instanceof Error ? e.message : String(e)}` }
    }
    return validateParsedDraftPayload(parsed, false)
  }

  if (opts.allowBareJsonFallback !== true) {
    return { ok: false, error: `missing \`\`\`${DRAFT_CARD_FENCE_TAG} fenced block` }
  }

  const genericMatch = GENERIC_JSON_FENCE_RE.exec(text)
  const candidate = genericMatch?.[1] ?? extractBareJsonObject(text)
  if (!candidate) {
    return { ok: false, error: 'no draft JSON block found (including fallback)' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate.trim())
  } catch (e) {
    return { ok: false, error: `fallback JSON parse failed: ${e instanceof Error ? e.message : String(e)}` }
  }
  return validateParsedDraftPayload(parsed, true)
}

export function buildDraftCanvasNodes(input: {
  sessionId: string
  groupId: string
  goal: string
  sourceBranch: string
  sourceSeq?: number | null
  sourceTurnNodeId?: string | null
  cards: readonly DraftCardProposal[]
  nowMs?: number
}): CanvasNodePatchInput[] {
  const nowMs = input.nowMs ?? Date.now()
  return input.cards.map((card, index) => {
    const payload: DraftCardBodyPayload = {
      status: 'pending',
      groupId: input.groupId,
      order: index,
      goal: clipText(input.goal, DRAFT_GOAL_MAX_CHARS),
      approach: card.approach,
      risk: card.risk,
      estimatedCost: card.estimatedCost,
      forkMode: card.forkMode,
      prompt: card.prompt,
      sourceBranch: input.sourceBranch,
      sourceSeq: input.sourceSeq ?? null,
      sourceTurnNodeId: input.sourceTurnNodeId ?? null,
      expandedBranchId: null,
      expandedTurnId: null,
      dismissReason: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    }
    return {
      nodeId: `draft:${input.groupId}:${index}`,
      sessionId: input.sessionId,
      branchId: input.sourceBranch,
      nodeKind: 'draft',
      title: card.title,
      bodyJson: JSON.stringify(payload),
      sensitivity: 'normal',
      locked: false,
      collapsed: false,
    }
  })
}

export function parseDraftBodyJson(bodyJson: string | null | undefined): DraftCardBodyPayload | null {
  if (typeof bodyJson !== 'string' || bodyJson.trim() === '') return null
  try {
    const obj = JSON.parse(bodyJson) as Record<string, unknown>
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    const status = obj.status
    if (status !== 'pending' && status !== 'confirmed' && status !== 'expanded' && status !== 'dismissed') {
      return null
    }
    if (typeof obj.prompt !== 'string' || typeof obj.sourceBranch !== 'string') return null
    return {
      status,
      groupId: typeof obj.groupId === 'string' ? obj.groupId : '',
      order: typeof obj.order === 'number' && Number.isFinite(obj.order) ? obj.order : 0,
      goal: typeof obj.goal === 'string' ? obj.goal : '',
      approach: typeof obj.approach === 'string' ? obj.approach : '',
      risk: normalizeRisk(obj.risk) ?? 'low',
      estimatedCost: typeof obj.estimatedCost === 'string' ? obj.estimatedCost : '',
      forkMode: normalizeForkMode(obj.forkMode) ?? 'readonly-think',
      prompt: obj.prompt,
      sourceBranch: obj.sourceBranch,
      sourceSeq: typeof obj.sourceSeq === 'number' ? obj.sourceSeq : null,
      sourceTurnNodeId: typeof obj.sourceTurnNodeId === 'string' ? obj.sourceTurnNodeId : null,
      expandedBranchId: typeof obj.expandedBranchId === 'string' ? obj.expandedBranchId : null,
      expandedTurnId: typeof obj.expandedTurnId === 'string' ? obj.expandedTurnId : null,
      dismissReason: typeof obj.dismissReason === 'string' ? obj.dismissReason : null,
      createdAtMs: typeof obj.createdAtMs === 'number' ? obj.createdAtMs : 0,
      updatedAtMs: typeof obj.updatedAtMs === 'number' ? obj.updatedAtMs : 0,
    }
  } catch {
    return null
  }
}

export interface ReturnHandoffSummary {
  generatedAtMs: number
  lastOwnerTurnAtMs: number | null
  lastAbsenceEventAtMs: number | null
  absenceMs: number | null
  isCrossDay: boolean
  absenceLabel: string | null
  openTasks: Array<{ id: string; title: string; phase: TaskPhase; updatedAt: number }>
  dueIntents: Array<{ intentId: string; conditionRaw: string; action: string; fireAtMs: number }>
  recentBgOrRuns: Array<{ kind: 'background' | 'exploration'; id: string; label: string; status: string; updatedAtMs: number }>
  kbAlertCounts: { conflicted: number; retracted: number; superseded: number; totalDocs: number }
  /** Scheme A safe: only hint metadata, NEVER locked Priestess note content. */
  pendingPriestessHint: { noteId: string; hint: string; triggerReason: string; createdAtMs: number } | null
}

export interface ReturnHandoffDeps {
  memory?: Pick<MemoryStore, 'listIntents'> & Partial<Pick<MemoryStore, 'lastOwnerTurnAtMs'>>
  emotion?: Pick<EmotionStore, 'lastEventAtMs'>
  ledger?: Pick<Ledger, 'list'>
  backgroundActors?: Pick<BackgroundActorPool, 'list'>
  explorationRunner?: Pick<ExplorationRunner, 'listRuns'>
  kb?: Pick<KbStore, 'listDocuments'>
  priestessNotes?: Pick<PriestessNoteStore, 'pendingHint'>
  nowMs?: number
}

const OPEN_TASK_PRIORITY: Readonly<Record<string, number>> = {
  blocked: 0,
  verifying: 1,
  active: 2,
  paused: 3,
  draft: 4,
}

export function buildReturnHandoff(deps: ReturnHandoffDeps): ReturnHandoffSummary {
  const nowMs = typeof deps.nowMs === 'number' && Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now()
  let lastOwnerTurnAtMs: number | null = null
  try {
    const raw = deps.memory?.lastOwnerTurnAtMs?.()
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) lastOwnerTurnAtMs = raw
  } catch { /* non-fatal */ }

  let lastAbsenceEventAtMs: number | null = null
  try {
    const raw = deps.emotion?.lastEventAtMs?.('long-absence')
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) lastAbsenceEventAtMs = raw
  } catch { /* non-fatal */ }

  const absenceMs = lastOwnerTurnAtMs !== null ? Math.max(0, nowMs - lastOwnerTurnAtMs) : null
  const isCrossDay = lastOwnerTurnAtMs !== null && (
    new Date(lastOwnerTurnAtMs).toDateString() !== new Date(nowMs).toDateString()
    || (absenceMs !== null && absenceMs >= CROSS_DAY_ABSENCE_MS)
  )
  const absenceLabel = lastOwnerTurnAtMs !== null && absenceMs !== null && absenceMs >= 60_000
    ? absenceReason(nowMs, lastOwnerTurnAtMs)
    : null

  const openTasks: ReturnHandoffSummary['openTasks'] = []
  try {
    const all = deps.ledger?.list() ?? []
    all
      .filter((t) => t.phase in OPEN_TASK_PRIORITY)
      .sort((a, b) => (OPEN_TASK_PRIORITY[a.phase] ?? 9) - (OPEN_TASK_PRIORITY[b.phase] ?? 9) || b.updatedAt - a.updatedAt)
      .slice(0, 5)
      .forEach((t) => openTasks.push({ id: t.id, title: t.title, phase: t.phase, updatedAt: t.updatedAt }))
  } catch { /* non-fatal */ }

  const dueIntents: ReturnHandoffSummary['dueIntents'] = []
  try {
    const intents = deps.memory?.listIntents({ status: 'pending' }) ?? []
    intents
      .sort((a, b) => a.fireAtMs - b.fireAtMs)
      .slice(0, 5)
      .forEach((it) => dueIntents.push({
        intentId: it.intentId,
        conditionRaw: it.conditionRaw,
        action: it.action,
        fireAtMs: it.fireAtMs,
      }))
  } catch { /* non-fatal */ }

  const recentBgOrRuns: ReturnHandoffSummary['recentBgOrRuns'] = []
  try {
    for (const job of deps.backgroundActors?.list() ?? []) {
      const snippet = job.prompt.replace(/\s+/g, ' ').trim().slice(0, 60)
      recentBgOrRuns.push({
        kind: 'background',
        id: job.jobId,
        label: snippet || job.jobId,
        status: job.status,
        updatedAtMs: job.finishedAtMs ?? job.startedAtMs ?? job.createdAtMs ?? 0,
      })
    }
  } catch { /* non-fatal */ }
  try {
    for (const run of deps.explorationRunner?.listRuns() ?? []) {
      recentBgOrRuns.push({
        kind: 'exploration',
        id: run.runId,
        label: run.goal.replace(/\s+/g, ' ').trim().slice(0, 60) || run.runId,
        status: run.phase,
        updatedAtMs: run.updatedAtMs ?? run.createdAtMs ?? 0,
      })
    }
  } catch { /* non-fatal */ }
  recentBgOrRuns.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  recentBgOrRuns.splice(5)

  const kbAlertCounts = { conflicted: 0, retracted: 0, superseded: 0, totalDocs: 0 }
  try {
    const docs = deps.kb?.listDocuments() ?? []
    kbAlertCounts.totalDocs = docs.length
    for (const d of docs) {
      if (d.status === 'conflicted') kbAlertCounts.conflicted += 1
      else if (d.status === 'retracted') kbAlertCounts.retracted += 1
      else if (d.status === 'superseded') kbAlertCounts.superseded += 1
    }
  } catch { /* non-fatal */ }

  let pendingPriestessHint: ReturnHandoffSummary['pendingPriestessHint'] = null
  try {
    pendingPriestessHint = deps.priestessNotes?.pendingHint() ?? null
  } catch { /* non-fatal */ }

  return {
    generatedAtMs: nowMs,
    lastOwnerTurnAtMs,
    lastAbsenceEventAtMs,
    absenceMs,
    isCrossDay,
    absenceLabel,
    openTasks,
    dueIntents,
    recentBgOrRuns,
    kbAlertCounts,
    pendingPriestessHint,
  }
}
