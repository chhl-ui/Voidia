/**
 * owner-mutate.ts 的参数校验 / 错误归一 helper：不访问 Store，保持纯输入边界。
 */
import { formatUnknownError } from '../../core/error-text.ts'
import type { MutateErrorCode } from '../owner-protocol.ts'

interface CodedError extends Error {
  code: MutateErrorCode
}

export function mutateError(code: MutateErrorCode, message: string): CodedError {
  const err = new Error(message) as CodedError
  err.code = code
  return err
}

export function requireStr(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  if (typeof v !== 'string' || v.trim() === '') {
    throw mutateError('bad-request', `缺少非空字符串参数 args.${key}`)
  }
  return v.trim()
}

export function optionalStr(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  if (v === undefined) return undefined
  if (typeof v !== 'string') {
    throw mutateError('bad-request', `args.${key} 必须是字符串`)
  }
  const t = v.trim()
  return t === '' ? undefined : t
}

export function requireBool(args: Record<string, unknown>, key: string): boolean {
  const v = args[key]
  if (typeof v !== 'boolean') {
    throw mutateError('bad-request', `args.${key} 必须是布尔值`)
  }
  return v
}

export function resolveRevision(args: Record<string, unknown>, currentRevision: number): number {
  const raw = args.expectedRevision
  if (raw === undefined) return currentRevision
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw mutateError('bad-request', 'args.expectedRevision 必须是非负整数')
  }
  return raw
}

export function classifyCaughtError(err: unknown): { code: MutateErrorCode; message: string } {
  const msg = formatUnknownError(err)
  const rawCode = (err as { code?: unknown } | null)?.code
  if (rawCode === 'conflict' || rawCode === 'CONFLICT' || rawCode === 'STALE_REVISION') {
    return { code: 'conflict', message: msg }
  }
  if (rawCode === 'forbidden' || rawCode === 'FORBIDDEN' || /^FORBIDDEN/i.test(msg)) {
    return { code: 'forbidden', message: msg }
  }
  if (rawCode === 'unavailable') {
    return { code: 'unavailable', message: msg }
  }
  if (
    rawCode === 'bad-request'
    || rawCode === 'not-found'
    || rawCode === 'NOT_FOUND'
    || rawCode === 'INVALID_INPUT'
    || rawCode === 'INVALID_TRANSITION'
    || rawCode === 'TASK_LIMIT'
    || rawCode === 'READ_ONLY'
    || rawCode === 'UNEXPECTED_STEP'
    || rawCode === 'STEP_NOT_STARTED'
    || rawCode === 'TASK_STOPPED'
    || rawCode === 'EVIDENCE_MISSING'
    || rawCode === 'ARTIFACT_INVALID'
    || rawCode === 'BUDGET_EXCEEDED'
    || /不存在|已删除|已退役|must be|not found|Unknown|未知/i.test(msg)
  ) {
    return { code: 'bad-request', message: msg }
  }
  return { code: 'internal', message: msg }
}
