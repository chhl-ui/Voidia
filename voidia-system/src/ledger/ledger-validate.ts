/**
 * ledger.ts 的输入校验、检查点规范化与摘要计算（纯 helper，不持有状态）。
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { canonicalJson, sha256hex } from '../chain/index.ts'
import { raise } from './errors.ts'
import {
  RESEARCH_STAGES,
  type Budget,
  type CheckpointArtifactRef,
  type FailureTombstoneSummary,
  type ReproCapsule,
  type TaskReviewBrief,
} from './types.ts'

export const MAX_TOMBSTONE_LINES = 5
export const MAX_TOMBSTONE_CHARS = 360
export const MAX_CHECKPOINT_LIST = 64

export const REPRO_FIELDS = new Set([
  'command', 'codeSha256', 'inputSha256s', 'envFingerprint', 'seed', 'tolerance',
  'stage', 'codePath', 'params', 'independent',
])
const RESEARCH_STAGE_SET: ReadonlySet<string> = new Set(RESEARCH_STAGES)

export const REVIEW_FIELDS = new Set(['assumptions', 'blindSpots', 'riskBoundary', 'tradeoffs', 'verification'])
export const MAX_REVIEW_LIST_ITEMS = 8
export const MAX_REVIEW_ITEM_CHARS = 240
export const MAX_REVIEW_TEXT_CHARS = 320

export function clampTombstoneSummary(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, MAX_TOMBSTONE_LINES)
  let joined = lines.join('\n')
  if (joined.length > MAX_TOMBSTONE_CHARS) {
    joined = `${joined.slice(0, MAX_TOMBSTONE_CHARS - 1)}…`
  }
  return joined
}

/**
 * 确定性计算检查点进展指纹（用于 M3-1 进度闸停滞检测）：
 * 仅计入已完成里程碑、产物哈希、通过检查项及非循环投毒类真实证伪路径（忽略随机 id / 时间戳 / epoch），
 * 避免重复报错或重复触发 tool-loop-guard 伪造进展骗过进度闸。
 */
export function computeCheckpointProgressSignature(input: {
  completedMilestones: readonly string[]
  artifacts?: readonly CheckpointArtifactRef[]
  tombstones?: readonly FailureTombstoneSummary[]
  passedChecks?: readonly string[]
}): string {
  const milestones = [...new Set(input.completedMilestones.map((s) => s.trim()).filter(Boolean))].sort()
  const artifacts = [...new Set(
    (input.artifacts ?? [])
      .map((a) => `${a.path.trim()}::${a.sha256.trim().toLowerCase()}`),
  )].sort()
  const falsifiedAngles = [...new Set(
    (input.tombstones ?? [])
      .filter((t) => t.falsificationCriterion.trim() !== 'tool-loop-guard')
      .map((t) => `${t.angle.trim()}::${t.falsificationCriterion.trim()}`),
  )].sort()
  const passedChecks = [...new Set((input.passedChecks ?? []).map((s) => s.trim()).filter(Boolean))].sort()
  return sha256hex(canonicalJson({ milestones, artifacts, falsifiedAngles, passedChecks }))
}

export function sanitizeConstraintList(raw: unknown, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    raise('INVALID_INPUT', `${fieldName} must be an array of strings`)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') {
      raise('INVALID_INPUT', `${fieldName} entries must be strings`)
    }
    const clean = item.trim()
    if (clean !== '' && !seen.has(clean) && out.length < MAX_CHECKPOINT_LIST) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

export function sanitizeArtifactRefs(raw: unknown): CheckpointArtifactRef[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) raise('INVALID_INPUT', 'artifacts must be an array')
  const out: CheckpointArtifactRef[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') {
      raise('INVALID_INPUT', 'artifacts entries must be objects')
    }
    const rec = item as Record<string, unknown>
    if (typeof rec.path !== 'string' || rec.path.trim() === '') {
      raise('INVALID_INPUT', 'artifact.path must be a non-empty string')
    }
    if (typeof rec.sha256 !== 'string' || rec.sha256.trim() === '') {
      raise('INVALID_INPUT', 'artifact.sha256 must be a non-empty string')
    }
    const clean: CheckpointArtifactRef = {
      path: rec.path.trim(),
      sha256: rec.sha256.trim().toLowerCase(),
    }
    if (typeof rec.label === 'string' && rec.label.trim() !== '') {
      clean.label = rec.label.trim()
    }
    out.push(clean)
  }
  return out
}

export function sanitizeTombstones(raw: unknown, nowMs: number): FailureTombstoneSummary[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) raise('INVALID_INPUT', 'tombstones must be an array')
  const out: FailureTombstoneSummary[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') {
      raise('INVALID_INPUT', 'tombstones entries must be objects')
    }
    const rec = item as Record<string, unknown>
    if (typeof rec.angle !== 'string' || rec.angle.trim() === '') {
      raise('INVALID_INPUT', 'tombstone.angle must be a non-empty string')
    }
    if (typeof rec.falsificationCriterion !== 'string' || rec.falsificationCriterion.trim() === '') {
      raise('INVALID_INPUT', 'tombstone.falsificationCriterion must be a non-empty string')
    }
    if (typeof rec.summary !== 'string' || rec.summary.trim() === '') {
      raise('INVALID_INPUT', 'tombstone.summary must be a non-empty string')
    }
    const summary = clampTombstoneSummary(rec.summary)
    if (summary === '') raise('INVALID_INPUT', 'tombstone.summary must not be empty')
    const clean: FailureTombstoneSummary = {
      id: typeof rec.id === 'string' && rec.id.trim() !== '' ? rec.id.trim() : `tomb-${randomUUID().slice(0, 12)}`,
      ...(typeof rec.branchId === 'string' && rec.branchId.trim() !== '' ? { branchId: rec.branchId.trim() } : {}),
      angle: rec.angle.trim(),
      falsificationCriterion: rec.falsificationCriterion.trim(),
      summary,
      recordedAt: typeof rec.recordedAt === 'number' && Number.isFinite(rec.recordedAt) ? rec.recordedAt : nowMs,
    }
    out.push(clean)
  }
  return out
}

export function clipText(raw: string, maxChars: number): string {
  const s = raw.replace(/\s+/g, ' ').trim()
  if (s.length <= maxChars) return s
  return `${s.slice(0, maxChars - 1)}…`
}

export function sanitizeStringList(raw: unknown, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    raise('INVALID_INPUT', `${fieldName} must be an array of strings`)
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      raise('INVALID_INPUT', `${fieldName} entries must be strings`)
    }
    const clean = clipText(item, MAX_REVIEW_ITEM_CHARS)
    if (clean !== '' && out.length < MAX_REVIEW_LIST_ITEMS) {
      out.push(clean)
    }
  }
  return out
}

export function validateTaskReviewBrief(raw: unknown): TaskReviewBrief {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    raise('INVALID_INPUT', 'review must be a plain object')
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!REVIEW_FIELDS.has(key)) {
      raise('INVALID_INPUT', `unknown review field: ${key}`)
    }
  }
  const assumptions = obj.assumptions === undefined ? [] : sanitizeStringList(obj.assumptions, 'review.assumptions')
  const blindSpots = obj.blindSpots === undefined ? [] : sanitizeStringList(obj.blindSpots, 'review.blindSpots')
  const out: TaskReviewBrief = { assumptions, blindSpots }
  for (const key of ['riskBoundary', 'tradeoffs', 'verification'] as const) {
    const val = obj[key]
    if (val !== undefined) {
      if (typeof val !== 'string') {
        raise('INVALID_INPUT', `review.${key} must be a string`)
      }
      const clean = clipText(val, MAX_REVIEW_TEXT_CHARS)
      if (clean !== '') out[key] = clean
    }
  }
  if (
    out.assumptions.length === 0
    && out.blindSpots.length === 0
    && out.riskBoundary === undefined
    && out.tradeoffs === undefined
    && out.verification === undefined
  ) {
    raise('INVALID_INPUT', 'review must include at least one non-empty field (assumptions, blindSpots, riskBoundary, tradeoffs, or verification)')
  }
  return out
}

export function validateReproCapsule(raw: unknown): ReproCapsule {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    raise('INVALID_INPUT', 'repro must be a plain object')
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!REPRO_FIELDS.has(key)) {
      raise('INVALID_INPUT', `unknown repro field: ${key}`)
    }
  }
  const out: ReproCapsule = {}
  for (const strKey of ['command', 'codeSha256', 'envFingerprint'] as const) {
    const val = obj[strKey]
    if (val !== undefined) {
      if (typeof val !== 'string' || val.trim() === '') {
        raise('INVALID_INPUT', `repro.${strKey} must be a non-empty string`)
      }
      out[strKey] = val
    }
  }
  if (obj.inputSha256s !== undefined) {
    const mapRaw = obj.inputSha256s
    if (mapRaw === null || typeof mapRaw !== 'object' || Array.isArray(mapRaw)) {
      raise('INVALID_INPUT', 'repro.inputSha256s must be a record of non-empty strings')
    }
    const cleanMap: Record<string, string> = {}
    for (const [k, v] of Object.entries(mapRaw as Record<string, unknown>)) {
      if (typeof v !== 'string' || v.trim() === '') {
        raise('INVALID_INPUT', `repro.inputSha256s.${k} must be a non-empty string`)
      }
      cleanMap[k] = v
    }
    out.inputSha256s = cleanMap
  }
  for (const scalarKey of ['seed', 'tolerance'] as const) {
    const val = obj[scalarKey]
    if (val !== undefined) {
      const ok = (typeof val === 'string' && val.trim() !== '')
        || (typeof val === 'number' && Number.isFinite(val))
      if (!ok) {
        raise('INVALID_INPUT', `repro.${scalarKey} must be a non-empty string or finite number`)
      }
      out[scalarKey] = val
    }
  }
  if (obj.stage !== undefined) {
    if (typeof obj.stage !== 'string' || !RESEARCH_STAGE_SET.has(obj.stage)) {
      raise('INVALID_INPUT', `repro.stage must be one of: ${RESEARCH_STAGES.join(', ')}`)
    }
    out.stage = obj.stage as ReproCapsule['stage']
  }
  if (obj.codePath !== undefined) {
    if (typeof obj.codePath !== 'string' || obj.codePath.trim() === '') {
      raise('INVALID_INPUT', 'repro.codePath must be a non-empty string')
    }
    out.codePath = obj.codePath
  }
  if (obj.independent !== undefined) {
    if (typeof obj.independent !== 'boolean') {
      raise('INVALID_INPUT', 'repro.independent must be a boolean')
    }
    out.independent = obj.independent
  }
  if (obj.params !== undefined) {
    const paramsRaw = obj.params
    if (paramsRaw === null || typeof paramsRaw !== 'object' || Array.isArray(paramsRaw)) {
      raise('INVALID_INPUT', 'repro.params must be a record of scalar values')
    }
    const cleanParams: Record<string, string | number | boolean | null> = {}
    for (const [k, v] of Object.entries(paramsRaw as Record<string, unknown>)) {
      if (k.trim() === '') raise('INVALID_INPUT', 'repro.params keys must be non-empty')
      const ok = v === null
        || typeof v === 'string'
        || typeof v === 'boolean'
        || (typeof v === 'number' && Number.isFinite(v))
      if (!ok) raise('INVALID_INPUT', `repro.params.${k} must be a string, finite number, boolean, or null`)
      cleanParams[k] = v as string | number | boolean | null
    }
    out.params = cleanParams
  }
  return out
}

export function nonEmpty(v: unknown, field: string): asserts v is string {
  if (typeof v !== 'string' || v.trim() === '') {
    raise('INVALID_INPUT', `${field} must be a non-empty string`)
  }
}

export function positiveInt(v: unknown, field: string): asserts v is number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
    raise('INVALID_INPUT', `${field} must be a positive integer`)
  }
}

export function absolutePath(v: unknown, field: string): asserts v is string {
  if (typeof v !== 'string' || !isAbsolute(v)) {
    raise('INVALID_INPUT', `${field} must be an absolute path`)
  }
}

export function checkBudget(budget: Budget | undefined): void {
  if (!budget) return
  for (const [k, v] of Object.entries(budget)) {
    if (!['maxCostUsd', 'maxRounds', 'maxMs'].includes(k)) {
      raise('INVALID_INPUT', `unknown budget field: ${k}`)
    }
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
      raise('INVALID_INPUT', `budget.${k} must be a non-negative number`)
    }
  }
}
