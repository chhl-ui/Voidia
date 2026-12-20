/**
 * 会话级内存安全状态（local-only 锁、external 污点、只读 MCP 工具、Clean-Room Verifier 读屏障）。
 * 统一封装 mark/clear/list 模板逻辑，由 Authority 持有并在会话释放时一并清除。
 */
import { randomUUID } from 'node:crypto'
import { raise } from './errors.ts'
import { isWithin, realpathBestEffort } from './paths.ts'
import type { TaintRecord } from './taint-matrix.ts'
import type { LocalOnlyRecord, VerifierSessionOptions } from './types.ts'

export interface VerifierBarrier {
  workDir: string
  allowReadPaths: string[]
  denyReadPaths: string[]
}

interface KeyedSessionRecord {
  sessionId: string
  source: string
  note?: string
  markedAtMs: number
}

function assertNonEmptySessionId(label: string, sessionId: string): void {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    raise('INVALID_INPUT', `${label} sessionId must be a non-empty string`)
  }
}

function upsertSessionRecord<T extends KeyedSessionRecord>(
  store: Map<string, T[]>,
  idField: keyof T,
  label: string,
  prefix: string,
  sessionId: string,
  input: { source: string; id?: string; note?: string },
  nowMs: number,
  build: (base: { id: string; sessionId: string; source: string; note?: string; markedAtMs: number }) => T,
): T {
  assertNonEmptySessionId(label, sessionId)
  if (input === null || typeof input !== 'object' || typeof input.source !== 'string' || input.source.trim() === '') {
    raise('INVALID_INPUT', `${label} source must be a non-empty string`)
  }
  const id = typeof input.id === 'string' && input.id.trim() !== ''
    ? input.id.trim()
    : `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const note = typeof input.note === 'string' && input.note.trim() !== '' ? input.note.trim() : undefined
  const rec = build({ id, sessionId, source: input.source.trim(), note, markedAtMs: nowMs })
  const list = store.get(sessionId) ?? []
  const idx = list.findIndex((item) => item[idField] === id)
  if (idx >= 0) list[idx] = rec
  else list.push(rec)
  store.set(sessionId, list)
  return { ...rec }
}

function clearSessionRecords<T>(
  store: Map<string, T[]>,
  idField: keyof T,
  label: string,
  actor: { kind: string },
  sessionId: string,
  recordId?: string,
): number {
  if (actor?.kind !== 'owner') {
    raise('FORBIDDEN', `only owner may clear session ${label}`)
  }
  assertNonEmptySessionId(label.split(' ')[0]!, sessionId)
  const list = store.get(sessionId)
  if (list === undefined || list.length === 0) return 0
  if (recordId === undefined) {
    store.delete(sessionId)
    return list.length
  }
  const next = list.filter((item) => item[idField] !== recordId)
  const removed = list.length - next.length
  if (next.length === 0) store.delete(sessionId)
  else store.set(sessionId, next)
  return removed
}

export class SessionGuardState {
  private readonly now: () => number
  private readonly verifierBarriers = new Map<string, VerifierBarrier>()
  private readonly sessionTaints = new Map<string, TaintRecord[]>()
  private readonly sessionLocalOnly = new Map<string, LocalOnlyRecord[]>()
  private readonly localOnlyTasks = new Set<string>()
  private readOnlyMcpTools = new Set<string>()

  constructor(now: () => number) {
    this.now = now
  }

  releaseSession(sessionId: string): void {
    this.verifierBarriers.delete(sessionId)
    this.sessionTaints.delete(sessionId)
    this.sessionLocalOnly.delete(sessionId)
  }

  markSessionLocalOnly(
    sessionId: string,
    input: { source: string; lockId?: string; note?: string },
  ): LocalOnlyRecord {
    return upsertSessionRecord(
      this.sessionLocalOnly,
      'lockId',
      'local-only',
      'local-only',
      sessionId,
      { source: input?.source, id: input?.lockId, note: input?.note },
      this.now(),
      ({ id, sessionId: sid, source, note, markedAtMs }) => ({
        lockId: id,
        sessionId: sid,
        source,
        ...(note === undefined ? {} : { note }),
        markedAtMs,
      }),
    )
  }

  clearSessionLocalOnly(actor: { kind: string }, sessionId: string, lockId?: string): number {
    return clearSessionRecords(this.sessionLocalOnly, 'lockId', 'local-only lock', actor, sessionId, lockId)
  }

  isSessionLocalOnly(sessionId: string): boolean {
    const list = this.sessionLocalOnly.get(sessionId)
    return list !== undefined && list.length > 0
  }

  sessionLocalOnlyOf(sessionId: string): readonly LocalOnlyRecord[] {
    return (this.sessionLocalOnly.get(sessionId) ?? []).map((r) => ({ ...r }))
  }

  markTaskLocalOnly(actor: { kind: string }, taskId: string): void {
    if (actor?.kind !== 'owner') {
      raise('FORBIDDEN', 'only owner may mark task local-only')
    }
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      raise('INVALID_INPUT', 'taskId must be a non-empty string')
    }
    this.localOnlyTasks.add(taskId.trim())
  }

  isTaskLocalOnly(taskId: string | undefined): boolean {
    return typeof taskId === 'string' && taskId !== '' && this.localOnlyTasks.has(taskId)
  }

  markSessionTainted(
    sessionId: string,
    input: { source: string; taintId?: string; note?: string },
  ): TaintRecord {
    return upsertSessionRecord(
      this.sessionTaints,
      'taintId',
      'taint',
      'taint',
      sessionId,
      { source: input?.source, id: input?.taintId, note: input?.note },
      this.now(),
      ({ id, sessionId: sid, source, note, markedAtMs }) => ({
        taintId: id,
        sessionId: sid,
        source,
        trust: 'external',
        ...(note === undefined ? {} : { note }),
        markedAtMs,
      }),
    )
  }

  clearSessionTaint(actor: { kind: string }, sessionId: string, taintId?: string): number {
    return clearSessionRecords(this.sessionTaints, 'taintId', 'taint', actor, sessionId, taintId)
  }

  sessionTaintsOf(sessionId: string): readonly TaintRecord[] {
    return (this.sessionTaints.get(sessionId) ?? []).map((t) => ({ ...t }))
  }

  isSessionTainted(sessionId: string): boolean {
    const list = this.sessionTaints.get(sessionId)
    return list !== undefined && list.length > 0
  }

  setReadOnlyMcpTools(names: Iterable<string>): void {
    const next = new Set<string>()
    for (const raw of names) {
      if (typeof raw !== 'string') continue
      const trimmed = raw.trim()
      if (trimmed.startsWith('mcp__')) next.add(trimmed)
    }
    this.readOnlyMcpTools = next
  }

  isReadOnlyMcpTool(toolName: string): boolean {
    return this.readOnlyMcpTools.has(toolName.trim())
  }

  setVerifierBarrier(sessionId: string, opts: VerifierSessionOptions): string {
    if (typeof sessionId !== 'string' || sessionId === '') {
      raise('INVALID_INPUT', 'verifier sessionId must be a non-empty string')
    }
    if (opts === null || typeof opts !== 'object' || typeof opts.workDir !== 'string' || opts.workDir.trim() === '') {
      raise('INVALID_INPUT', 'verifier workDir must be a non-empty path')
    }
    const workDir = realpathBestEffort(opts.workDir)
    const allowReadPaths = opts.allowReadPaths.map(realpathBestEffort)
    const denyReadPaths = opts.denyReadPaths.map(realpathBestEffort)
    this.verifierBarriers.set(sessionId, { workDir, allowReadPaths, denyReadPaths })
    return workDir
  }

  hasVerifierBarrier(sessionId: string): boolean {
    return this.verifierBarriers.has(sessionId)
  }

  verifierWorkDir(sessionId: string): string | undefined {
    return this.verifierBarriers.get(sessionId)?.workDir
  }

  /**
   * Clean-Room Verifier 读路径核验：放行返回 undefined，拒绝返回同步理由串。
   * 判定优先级：denyReadPaths（Worker 源码/草稿）> workDir > allowReadPaths。
   */
  checkVerifierRead(sessionId: string, targetPath: string): string | undefined {
    const barrier = this.verifierBarriers.get(sessionId)
    if (barrier === undefined) return undefined
    const rp = realpathBestEffort(targetPath)
    if (barrier.denyReadPaths.some((d) => isWithin(rp, d))) {
      return `fs.read denied: ${targetPath} is blocked by clean-room verifier barrier (worker source/draft)`
    }
    if (isWithin(rp, barrier.workDir)) {
      return undefined
    }
    if (barrier.allowReadPaths.length > 0 && !barrier.allowReadPaths.some((a) => isWithin(rp, a))) {
      return `fs.read denied: ${targetPath} is outside clean-room verifier read allowlist`
    }
    return undefined
  }
}
