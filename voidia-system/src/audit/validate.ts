/** K4 审计事件逐 kind 结构校验（不查投影）。 */
import { raise } from './errors.ts'
import type { AuditEvent } from './types.ts'

export const LEVELS = new Set(['S0', 'S1', 'S2', 'S3'])
export const OUTCOMES = new Set(['allowed-once', 'allowed-always', 'denied', 'cancelled', 'unavailable'])

export function nonEmpty(v: unknown, f: string): asserts v is string {
  if (typeof v !== 'string' || v === '') raise('INVALID_INPUT', `${f} must be non-empty string`)
}

export function num(v: unknown, f: string): asserts v is number {
  if (typeof v !== 'number' || !Number.isFinite(v)) raise('INVALID_INPUT', `${f} must be a number`)
}

export function validateEvent(e: AuditEvent): void {
  if (e === null || typeof e !== 'object' || typeof (e as { kind?: unknown }).kind !== 'string') {
    raise('INVALID_INPUT', 'event must have a string kind')
  }
  switch (e.kind) {
    case 'grant.issued':
      nonEmpty(e.grantId, 'grantId'); nonEmpty(e.subject, 'subject'); nonEmpty(e.capability, 'capability')
      if (e.expiresAt !== null) num(e.expiresAt, 'expiresAt')
      // sessionId 缺省 = 全局授予；给了就必须是非空串（空串会被读成「没有归属」的歧义）
      if (e.sessionId !== undefined) nonEmpty(e.sessionId, 'sessionId')
      if (e.origin !== undefined && e.origin !== 'foreground-approval'
        && e.origin !== 'background-relay' && e.origin !== 'owner-manual') {
        raise('INVALID_INPUT', `bad grant origin ${String(e.origin)}`)
      }
      return
    case 'grant.revoked':
      nonEmpty(e.grantId, 'grantId'); nonEmpty(e.reason, 'reason'); return
    case 'tool.denied':
      nonEmpty(e.sessionId, 'sessionId'); nonEmpty(e.tool, 'tool'); nonEmpty(e.reason, 'reason'); return
    case 'approval.decided':
      nonEmpty(e.sessionId, 'sessionId'); nonEmpty(e.callId, 'callId'); nonEmpty(e.tool, 'tool')
      if (!OUTCOMES.has(e.outcome)) raise('INVALID_INPUT', `bad outcome ${String(e.outcome)}`)
      if (!Array.isArray(e.capabilities) || !e.capabilities.every((c) => typeof c === 'string' && c !== '')) {
        raise('INVALID_INPUT', 'capabilities must be an array of non-empty strings')
      }
      if (e.grantId !== undefined) nonEmpty(e.grantId, 'grantId')
      if (e.feedback !== undefined && typeof e.feedback !== 'string') raise('INVALID_INPUT', 'feedback must be a string')
      return
    case 'approval.consumed':
      nonEmpty(e.callId, 'callId'); return
    case 'tool.loop.suspected':
      nonEmpty(e.sessionId, 'sessionId')
      nonEmpty(e.tool, 'tool')
      num(e.count, 'count')
      nonEmpty(e.fingerprint, 'fingerprint')
      return
    case 'stop.requested':
      if (!LEVELS.has(e.level)) raise('INVALID_INPUT', `bad level ${String(e.level)}`); return
    case 'stop.completed':
      if (!LEVELS.has(e.level)) raise('INVALID_INPUT', `bad level ${String(e.level)}`)
      num(e.durationMs, 'durationMs')
      if (e.escalatedTo !== undefined && e.escalatedTo !== 'S3') raise('INVALID_INPUT', 'escalatedTo must be S3')
      return
    case 'plugin.approved':
      nonEmpty(e.pluginId, 'pluginId'); nonEmpty(e.contentSha256, 'contentSha256'); return
    case 'plugin.rejected':
      nonEmpty(e.pluginId, 'pluginId'); nonEmpty(e.contentSha256, 'contentSha256'); nonEmpty(e.reason, 'reason'); return
    case 'integrity.checked':
      if (typeof e.ok !== 'boolean') raise('INVALID_INPUT', 'ok must be boolean')
      nonEmpty(e.detail, 'detail'); return
    case 'integrity.manifest-updated': {
      if (e.oldSha256 !== null && typeof e.oldSha256 !== 'string') raise('INVALID_INPUT', 'oldSha256 must be string|null')
      nonEmpty(e.newSha256, 'newSha256')
      for (const k of ['added', 'removed', 'changed'] as const) {
        if (!Array.isArray(e[k]) || e[k].some((x) => typeof x !== 'string')) {
          raise('INVALID_INPUT', `${k} must be string[]`)
        }
      }
      return
    }
    case 'undo.performed':
      nonEmpty(e.target?.kind, 'target.kind'); nonEmpty(e.target?.id, 'target.id'); nonEmpty(e.detail, 'detail'); return
    case 'deletion.requested':
      nonEmpty(e.deletionId, 'deletionId'); nonEmpty(e.target?.kind, 'target.kind'); nonEmpty(e.target?.id, 'target.id')
      if (!Array.isArray(e.derivatives) || e.derivatives.length === 0) {
        raise('INVALID_INPUT', 'derivatives must be a non-empty array')
      }
      for (const d of e.derivatives) { nonEmpty(d?.kind, 'derivative.kind'); nonEmpty(d?.ref, 'derivative.ref') }
      return
    case 'deletion.derivative-done':
      nonEmpty(e.deletionId, 'deletionId')
      if (!Number.isInteger(e.index) || (e.index as number) < 0) raise('INVALID_INPUT', 'index must be a non-negative integer')
      return
    case 'deletion.completed':
      raise('INVALID_INPUT', 'deletion.completed is appended internally, not by callers')
    case 'session.registered': {
      nonEmpty(e.sessionId, 'sessionId')
      if (e.sessionKind !== 'primary' && e.sessionKind !== 'subagent') {
        raise('INVALID_INPUT', `bad session kind ${String(e.sessionKind)}`)
      }
      if (!Array.isArray(e.roots)) raise('INVALID_INPUT', 'roots must be string[]')
      if (e.roots.some((r) => typeof r !== 'string' || r === '')) {
        raise('INVALID_INPUT', 'roots must be non-empty strings')
      }
      if (e.parentSession !== undefined) nonEmpty(e.parentSession, 'parentSession')
      return
    }
    case 'session.released':
      nonEmpty(e.sessionId, 'sessionId'); return
    case 'clock.fired':
      if (e.sessionId !== undefined) nonEmpty(e.sessionId, 'sessionId')
      nonEmpty(e.refId, 'refId')
      nonEmpty(e.text, 'text')
      if (e.reasonKind !== 'intent' && e.reasonKind !== 'stale-task' && e.reasonKind !== 'fact') {
        raise('INVALID_INPUT', 'reasonKind must be intent|stale-task|fact')
      }
      return
    case 'clock.stopped':
      if (!Number.isFinite(e.consecutive)) raise('INVALID_INPUT', 'consecutive must be finite')
      nonEmpty(e.why, 'why'); return
    case 'package.changed':
      nonEmpty(e.pluginId, 'pluginId')
      nonEmpty(e.version, 'version')
      if (!/^[a-f0-9]{64}$/.test(e.digest) || !Number.isSafeInteger(e.revision) || e.revision < 1
          || !['install', 'enable', 'disable', 'rollback', 'uninstall'].includes(e.action)) {
        raise('INVALID_INPUT', 'invalid package revision')
      }
      return
    case 'asset.hard-approved':
      nonEmpty(e.assetId, 'assetId')
      nonEmpty(e.codeSha256, 'codeSha256')
      nonEmpty(e.basis, 'basis')
      if (!Array.isArray(e.capabilities) || e.capabilities.some((c) => typeof c !== 'string' || c === '')) {
        raise('INVALID_INPUT', 'capabilities must be non-empty string[]')
      }
      return
    case 'device.desired-set':
      nonEmpty(e.deviceId, 'deviceId')
      nonEmpty(e.desiredStateHash, 'desiredStateHash')
      nonEmpty(e.riskLevel, 'riskLevel')
      return
    case 'asset.canary-rolled-back':
      nonEmpty(e.assetId, 'assetId')
      nonEmpty(e.alertId, 'alertId')
      nonEmpty(e.metric, 'metric')
      nonEmpty(e.reason, 'reason')
      return
    case 'device.fail-safe-triggered':
      nonEmpty(e.deviceId, 'deviceId')
      nonEmpty(e.reason, 'reason')
      return
    case 'lineage.recomputed':
      nonEmpty(e.sessionId, 'sessionId')
      nonEmpty(e.target, 'target')
      nonEmpty(e.branchId, 'branchId')
      nonEmpty(e.commandSha256, 'commandSha256')
      if (typeof e.ok !== 'boolean') raise('INVALID_INPUT', 'ok must be boolean')
      if (typeof e.timedOut !== 'boolean') raise('INVALID_INPUT', 'timedOut must be boolean')
      if (e.exitCode !== null && (typeof e.exitCode !== 'number' || !Number.isFinite(e.exitCode))) {
        raise('INVALID_INPUT', 'exitCode must be null or a finite number')
      }
      if (typeof e.durationMs !== 'number' || !Number.isFinite(e.durationMs) || e.durationMs < 0) {
        raise('INVALID_INPUT', 'durationMs must be a non-negative finite number')
      }
      return
    default:
      raise('INVALID_INPUT', `unknown event kind: ${String((e as { kind?: unknown }).kind)}`)
  }
}
