/**
 * Strict Owner Protocol v2 request decoder.
 * Rejects any incoming payload containing actor/impersonation fields fail-closed.
 */
import { normalizePromptAttachments } from '../owner-protocol.ts'
import {
  CANVAS_NODE_KINDS,
  CANVAS_WIRE_KINDS,
  MAX_CANVAS_BODY_BYTES,
  MAX_CANVAS_LABEL_CHARS,
  MAX_CANVAS_PATCH_OPS,
  MAX_CANVAS_TITLE_CHARS,
  type CanvasLayoutPatchOp,
  type CanvasNodeKind,
  type CanvasSensitivity,
  type CanvasWireKind,
} from '../../canvas/index.ts'
import type {
  OwnerV2ErrorCode,
  OwnerV2LineageImpactRequest,
  OwnerV2Request,
} from './owner-v2-protocol-types.ts'

const FORBIDDEN_IDENTITY_KEYS = new Set(['actor', 'actorKind', 'actor_kind', 'impersonate'])

function containsForbiddenIdentityKey(value: unknown, depth = 0): string | undefined {
  if (depth > 8 || value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsForbiddenIdentityKey(item, depth + 1)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_IDENTITY_KEYS.has(key)) return key
    const hit = containsForbiddenIdentityKey(nested, depth + 1)
    if (hit !== undefined) return hit
  }
  return undefined
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function nonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function posInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
}

function isForkMode(v: unknown): v is 'readonly-think' | 'workspace-write' {
  return v === 'readonly-think' || v === 'workspace-write'
}

function isSensitivity(v: unknown): v is CanvasSensitivity {
  return v === 'normal' || v === 'local-only'
}

function trimmedOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
}

function boundedNonEmpty(v: unknown, maxLen: number): v is string {
  return nonEmptyString(v) && v.length <= maxLen
}

export type DecodeOwnerV2Result =
  | { ok: true; request: OwnerV2Request }
  | { ok: false; rpcId: string; code: OwnerV2ErrorCode; message: string }

function fail(rpcId: string, message: string, code: OwnerV2ErrorCode = 'bad-request'): DecodeOwnerV2Result {
  return { ok: false, rpcId, code, message }
}

function ok(request: OwnerV2Request): DecodeOwnerV2Result {
  return { ok: true, request }
}

function decodeCanvasPatchOps(
  rawOps: unknown,
  rpcId: string,
): { ok: true; ops: CanvasLayoutPatchOp[] } | { ok: false; err: DecodeOwnerV2Result } {
  if (!Array.isArray(rawOps) || rawOps.length === 0 || rawOps.length > MAX_CANVAS_PATCH_OPS) {
    return { ok: false, err: fail(rpcId, `ops must contain 1..${MAX_CANVAS_PATCH_OPS} entries`) }
  }
  const ops: CanvasLayoutPatchOp[] = []
  for (const rawOp of rawOps) {
    if (!isPlainObject(rawOp)) return { ok: false, err: fail(rpcId, 'each canvas op must be an object') }
    const o = rawOp
    if (o.op === 'node.upsert') {
      if (!isPlainObject(o.node)) return { ok: false, err: fail(rpcId, 'node.upsert requires node object') }
      const n = o.node
      if (!boundedNonEmpty(n.nodeId, 256)) return { ok: false, err: fail(rpcId, 'node.nodeId must be 1..256 chars') }
      if (typeof n.nodeKind !== 'string' || !CANVAS_NODE_KINDS.includes(n.nodeKind as CanvasNodeKind)) {
        return { ok: false, err: fail(rpcId, `invalid nodeKind: ${String(n.nodeKind)}`) }
      }
      if (n.nodeKind === 'turn' && n.bodyJson !== undefined && n.bodyJson !== null) {
        return { ok: false, err: fail(rpcId, 'turn nodes cannot carry bodyJson') }
      }
      if (n.bodyJson !== undefined && n.bodyJson !== null) {
        if (typeof n.bodyJson !== 'string' || Buffer.byteLength(n.bodyJson, 'utf8') > MAX_CANVAS_BODY_BYTES) {
          return { ok: false, err: fail(rpcId, `bodyJson must be <= ${MAX_CANVAS_BODY_BYTES} bytes`) }
        }
      }
      if (n.title !== undefined && n.title !== null && (typeof n.title !== 'string' || n.title.length > MAX_CANVAS_TITLE_CHARS)) {
        return { ok: false, err: fail(rpcId, `title must be <= ${MAX_CANVAS_TITLE_CHARS} chars`) }
      }
      for (const coord of ['x', 'y', 'w', 'h'] as const) {
        const val = n[coord]
        if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val))) {
          return { ok: false, err: fail(rpcId, `node.${coord} must be finite or null`) }
        }
      }
      if (n.sensitivity !== undefined && !isSensitivity(n.sensitivity)) {
        return { ok: false, err: fail(rpcId, 'invalid node sensitivity') }
      }
      ops.push({
        op: 'node.upsert',
        node: {
          nodeId: n.nodeId.trim(),
          nodeKind: n.nodeKind as CanvasNodeKind,
          ...(n.sessionId !== undefined ? { sessionId: n.sessionId === null ? null : String(n.sessionId) } : {}),
          ...(n.branchId !== undefined ? { branchId: n.branchId === null ? null : String(n.branchId) } : {}),
          ...(n.x !== undefined ? { x: n.x as number | null } : {}),
          ...(n.y !== undefined ? { y: n.y as number | null } : {}),
          ...(n.w !== undefined ? { w: n.w as number | null } : {}),
          ...(n.h !== undefined ? { h: n.h as number | null } : {}),
          ...(typeof n.locked === 'boolean' ? { locked: n.locked } : {}),
          ...(typeof n.collapsed === 'boolean' ? { collapsed: n.collapsed } : {}),
          ...(typeof n.color === 'number' && Number.isInteger(n.color) ? { color: n.color } : {}),
          ...(n.title !== undefined ? { title: n.title as string | null } : {}),
          ...(n.bodyJson !== undefined ? { bodyJson: n.bodyJson as string | null } : {}),
          ...(n.sensitivity !== undefined ? { sensitivity: n.sensitivity } : {}),
        },
      })
    } else if (o.op === 'node.delete') {
      if (!boundedNonEmpty(o.nodeId, 256)) return { ok: false, err: fail(rpcId, 'node.delete requires nodeId') }
      ops.push({ op: 'node.delete', nodeId: o.nodeId.trim() })
    } else if (o.op === 'wire.upsert') {
      if (!isPlainObject(o.wire)) return { ok: false, err: fail(rpcId, 'wire.upsert requires wire object') }
      const w = o.wire
      if (!nonEmptyString(w.wireId) || !nonEmptyString(w.fromNodeId) || !nonEmptyString(w.toNodeId)) {
        return { ok: false, err: fail(rpcId, 'wire requires wireId, fromNodeId, toNodeId') }
      }
      if (w.fromNodeId.trim() === w.toNodeId.trim()) {
        return { ok: false, err: fail(rpcId, 'self-loop wire is not allowed') }
      }
      if (typeof w.wireKind !== 'string' || !CANVAS_WIRE_KINDS.includes(w.wireKind as CanvasWireKind)) {
        return { ok: false, err: fail(rpcId, `invalid wireKind: ${String(w.wireKind)}`) }
      }
      if (w.label !== undefined && w.label !== null && (typeof w.label !== 'string' || w.label.length > MAX_CANVAS_LABEL_CHARS)) {
        return { ok: false, err: fail(rpcId, `wire label must be <= ${MAX_CANVAS_LABEL_CHARS} chars`) }
      }
      if (w.sensitivity !== undefined && !isSensitivity(w.sensitivity)) {
        return { ok: false, err: fail(rpcId, 'invalid wire sensitivity') }
      }
      ops.push({
        op: 'wire.upsert',
        wire: {
          wireId: w.wireId.trim(),
          fromNodeId: w.fromNodeId.trim(),
          toNodeId: w.toNodeId.trim(),
          wireKind: w.wireKind as CanvasWireKind,
          ...(typeof w.enabled === 'boolean' ? { enabled: w.enabled } : {}),
          ...(w.label !== undefined ? { label: w.label as string | null } : {}),
          ...(w.sensitivity !== undefined ? { sensitivity: w.sensitivity } : {}),
        },
      })
    } else if (o.op === 'wire.delete') {
      if (!boundedNonEmpty(o.wireId, 256)) return { ok: false, err: fail(rpcId, 'wire.delete requires wireId') }
      ops.push({ op: 'wire.delete', wireId: o.wireId.trim() })
    } else if (o.op === 'view.set') {
      if (!isPlainObject(o.view)) return { ok: false, err: fail(rpcId, 'view.set requires view object') }
      const v = o.view
      if (
        typeof v.cameraX !== 'number' || !Number.isFinite(v.cameraX)
        || typeof v.cameraY !== 'number' || !Number.isFinite(v.cameraY)
        || typeof v.zoom !== 'number' || !Number.isFinite(v.zoom) || v.zoom <= 0
      ) {
        return { ok: false, err: fail(rpcId, 'view.set requires finite cameraX, cameraY, zoom > 0') }
      }
      ops.push({
        op: 'view.set',
        view: {
          cameraX: v.cameraX,
          cameraY: v.cameraY,
          zoom: v.zoom,
          ...(v.focusedBranchKey !== undefined
            ? { focusedBranchKey: v.focusedBranchKey === null ? null : String(v.focusedBranchKey) }
            : {}),
        },
      })
    } else if (o.op === 'branchMeta.upsert') {
      if (!isPlainObject(o.meta)) return { ok: false, err: fail(rpcId, 'branchMeta.upsert requires meta object') }
      const m = o.meta
      if (!nonEmptyString(m.sessionId) || !nonEmptyString(m.branchId)) {
        return { ok: false, err: fail(rpcId, 'branchMeta requires sessionId and branchId') }
      }
      if (!isForkMode(m.forkMode)) {
        return { ok: false, err: fail(rpcId, 'branchMeta.forkMode must be readonly-think or workspace-write') }
      }
      ops.push({
        op: 'branchMeta.upsert',
        meta: {
          sessionId: m.sessionId.trim(),
          branchId: m.branchId.trim(),
          anchorNodeId: trimmedOrNull(m.anchorNodeId),
          forkMode: m.forkMode,
          baseSnapshotId: trimmedOrNull(m.baseSnapshotId),
          baseWorkspaceFingerprint: trimmedOrNull(m.baseWorkspaceFingerprint),
          worktreePath: trimmedOrNull(m.worktreePath),
        },
      })
    } else {
      return { ok: false, err: fail(rpcId, `unknown canvas op: ${String(o.op)}`) }
    }
  }
  return { ok: true, ops }
}

export function decodeOwnerV2Request(raw: unknown): DecodeOwnerV2Result {
  if (!isPlainObject(raw)) return fail('', 'request must be a JSON object')
  const rec = raw
  const rpcId = typeof rec.rpcId === 'string' ? rec.rpcId : ''
  const forbidden = containsForbiddenIdentityKey(rec)
  if (forbidden !== undefined) {
    return fail(
      rpcId,
      `field "${forbidden}" is forbidden; actor identity is fixed by the authenticated owner channel`,
      'forbidden-field',
    )
  }
  if (!nonEmptyString(rec.rpcId) || !nonEmptyString(rec.type)) {
    return fail(rpcId, 'missing rpcId or type')
  }
  switch (rec.type) {
    case 'hello': {
      if (!posInt(rec.major) || !nonNegInt(rec.minor)) {
        return fail(rpcId, 'hello requires integer major >= 1 and minor >= 0')
      }
      if (rec.capabilities !== undefined && (!Array.isArray(rec.capabilities) || !rec.capabilities.every(nonEmptyString))) {
        return fail(rpcId, 'capabilities must be an array of non-empty strings')
      }
      return ok({
        type: 'hello',
        rpcId,
        major: rec.major,
        minor: rec.minor,
        ...(rec.capabilities !== undefined ? { capabilities: rec.capabilities as string[] } : {}),
      })
    }
    case 'subscribe': {
      if (!nonNegInt(rec.afterSeq) || !posInt(rec.expectedEpoch)) {
        return fail(rpcId, 'subscribe requires afterSeq >= 0 and expectedEpoch >= 1')
      }
      if (rec.pageSize !== undefined && (!posInt(rec.pageSize) || rec.pageSize > 1000)) {
        return fail(rpcId, 'pageSize must be an integer between 1 and 1000')
      }
      return ok({
        type: 'subscribe',
        rpcId,
        afterSeq: rec.afterSeq,
        expectedEpoch: rec.expectedEpoch,
        ...(rec.pageSize !== undefined ? { pageSize: rec.pageSize } : {}),
      })
    }
    case 'snapshot':
      return ok({ type: 'snapshot', rpcId })
    case 'turn.submit': {
      if (!nonEmptyString(rec.sessionId) || !nonEmptyString(rec.requestId) || !posInt(rec.expectedEpoch) || !nonEmptyString(rec.text)) {
        return fail(rpcId, 'turn.submit requires sessionId, requestId, expectedEpoch, text')
      }
      if (rec.branch !== undefined && !nonEmptyString(rec.branch)) {
        return fail(rpcId, 'branch must be a non-empty string')
      }
      if (rec.attachments !== undefined && !Array.isArray(rec.attachments)) {
        return fail(rpcId, 'turn.submit attachments must be an array')
      }
      if (Array.isArray(rec.attachments) && rec.attachments.length > 16) {
        return fail(rpcId, 'turn.submit accepts at most 16 attachments')
      }
      const attachments = rec.attachments === undefined ? [] : normalizePromptAttachments(rec.attachments)
      if (Array.isArray(rec.attachments) && rec.attachments.length > 0 && attachments.length === 0) {
        return fail(rpcId, 'turn.submit attachments require a non-empty path')
      }
      return ok({
        type: 'turn.submit',
        rpcId,
        sessionId: rec.sessionId,
        requestId: rec.requestId,
        expectedEpoch: rec.expectedEpoch,
        text: rec.text,
        ...(rec.branch !== undefined ? { branch: rec.branch } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      })
    }
    case 'turn.steer': {
      if (
        !nonEmptyString(rec.sessionId) || !nonEmptyString(rec.requestId)
        || !posInt(rec.expectedEpoch) || !nonEmptyString(rec.expectedTurnId) || !nonEmptyString(rec.text)
      ) {
        return fail(rpcId, 'turn.steer requires sessionId, requestId, expectedEpoch, expectedTurnId, text')
      }
      return ok({
        type: 'turn.steer',
        rpcId,
        sessionId: rec.sessionId,
        requestId: rec.requestId,
        expectedEpoch: rec.expectedEpoch,
        expectedTurnId: rec.expectedTurnId,
        text: rec.text,
      })
    }
    case 'approval.answer': {
      if (
        !nonEmptyString(rec.sessionId) || !nonEmptyString(rec.requestId) || !posInt(rec.expectedEpoch)
        || !nonEmptyString(rec.approvalId) || !nonEmptyString(rec.turnId)
        || !nonEmptyString(rec.effectId) || !nonEmptyString(rec.argsDigest)
      ) {
        return fail(rpcId, 'approval.answer requires sessionId, requestId, expectedEpoch, approvalId, turnId, effectId, argsDigest')
      }
      const DECISIONS = new Set(['allow-once', 'allow-session', 'allow-grant', 'deny'])
      const rawDecision = rec.decision
      if (rawDecision !== undefined && (typeof rawDecision !== 'string' || !DECISIONS.has(rawDecision))) {
        return fail(rpcId, 'decision must be allow-once | allow-session | allow-grant | deny')
      }
      if (rec.allow !== undefined && typeof rec.allow !== 'boolean') {
        return fail(rpcId, 'allow must be a boolean when provided')
      }
      if (rawDecision === undefined && typeof rec.allow !== 'boolean') {
        return fail(rpcId, 'approval.answer requires allow or decision')
      }
      const decision = typeof rawDecision === 'string'
        ? rawDecision as 'allow-once' | 'allow-session' | 'allow-grant' | 'deny'
        : (rec.allow === true ? 'allow-once' : 'deny')
      const derivedAllow = decision !== 'deny'
      if (typeof rec.allow === 'boolean' && rec.allow !== derivedAllow) {
        // 语义冲突一律 fail-closed（如 decision:'deny' 配 allow:true）。
        return fail(rpcId, `approval.answer decision '${decision}' conflicts with allow=${String(rec.allow)}`)
      }
      if (rec.ttlMs !== undefined && (typeof rec.ttlMs !== 'number' || !Number.isFinite(rec.ttlMs) || rec.ttlMs <= 0)) {
        return fail(rpcId, 'ttlMs must be a positive number')
      }
      if (rec.feedback !== undefined && typeof rec.feedback !== 'string') {
        return fail(rpcId, 'feedback must be a string')
      }
      if (rec.narrowedScope !== undefined && !nonEmptyString(rec.narrowedScope)) {
        return fail(rpcId, 'narrowedScope must be a non-empty string')
      }
      return ok({
        type: 'approval.answer',
        rpcId,
        sessionId: rec.sessionId,
        requestId: rec.requestId,
        expectedEpoch: rec.expectedEpoch,
        approvalId: rec.approvalId,
        turnId: rec.turnId,
        effectId: rec.effectId,
        argsDigest: rec.argsDigest,
        allow: derivedAllow,
        ...(rawDecision === undefined ? {} : { decision }),
        ...(rec.ttlMs === undefined ? {} : { ttlMs: rec.ttlMs }),
        ...(rec.feedback === undefined ? {} : { feedback: rec.feedback }),
        ...(rec.narrowedScope === undefined ? {} : { narrowedScope: rec.narrowedScope }),
      })
    }
    case 'task.verify': {
      if (!nonEmptyString(rec.sessionId) || !nonEmptyString(rec.requestId) || !posInt(rec.expectedEpoch) || !nonEmptyString(rec.taskId)) {
        return fail(rpcId, 'task.verify requires sessionId, requestId, expectedEpoch, taskId')
      }
      if (rec.note !== undefined && typeof rec.note !== 'string') return fail(rpcId, 'note must be a string')
      return ok({
        type: 'task.verify',
        rpcId,
        sessionId: rec.sessionId,
        requestId: rec.requestId,
        expectedEpoch: rec.expectedEpoch,
        taskId: rec.taskId,
        ...(rec.note !== undefined ? { note: rec.note } : {}),
      })
    }
    case 'domain.query': {
      if (!nonEmptyString(rec.what)) return fail(rpcId, 'domain.query requires a non-empty what')
      if (rec.args !== undefined && !isPlainObject(rec.args)) return fail(rpcId, 'domain.query args must be an object')
      return ok({
        type: 'domain.query',
        rpcId,
        what: rec.what,
        ...(rec.args !== undefined ? { args: rec.args } : {}),
      })
    }
    case 'domain.mutate': {
      if (!nonEmptyString(rec.op)) return fail(rpcId, 'domain.mutate requires a non-empty op')
      if (rec.args !== undefined && !isPlainObject(rec.args)) return fail(rpcId, 'domain.mutate args must be an object')
      return ok({
        type: 'domain.mutate',
        rpcId,
        op: rec.op,
        ...(rec.args !== undefined ? { args: rec.args } : {}),
      })
    }
    case 'session.switch': {
      if (!posInt(rec.expectedEpoch) || !nonEmptyString(rec.sessionId)) {
        return fail(rpcId, 'session.switch requires expectedEpoch and sessionId')
      }
      return ok({ type: 'session.switch', rpcId, expectedEpoch: rec.expectedEpoch, sessionId: rec.sessionId })
    }
    case 'session.new': {
      if (!posInt(rec.expectedEpoch)) return fail(rpcId, 'session.new requires expectedEpoch')
      return ok({ type: 'session.new', rpcId, expectedEpoch: rec.expectedEpoch })
    }
    case 'session.fork': {
      if (
        !nonEmptyString(rec.sessionId) || !nonEmptyString(rec.requestId)
        || !posInt(rec.expectedEpoch) || !nonEmptyString(rec.sourceBranch) || !posInt(rec.atSeq)
      ) {
        return fail(rpcId, 'session.fork requires sessionId, requestId, expectedEpoch, sourceBranch, atSeq')
      }
      if (rec.newBranchId !== undefined && (typeof rec.newBranchId !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(rec.newBranchId) || rec.newBranchId === 'main')) {
        return fail(rpcId, 'newBranchId must match ^[a-zA-Z0-9._-]{1,64}$ and cannot be "main"')
      }
      if (rec.mode !== undefined && !isForkMode(rec.mode)) {
        return fail(rpcId, 'mode must be readonly-think or workspace-write')
      }
      if (rec.anchorNodeId !== undefined && typeof rec.anchorNodeId !== 'string') return fail(rpcId, 'anchorNodeId must be a string')
      if (rec.quoteText !== undefined && typeof rec.quoteText !== 'string') return fail(rpcId, 'quoteText must be a string')
      if (rec.initialPrompt !== undefined && typeof rec.initialPrompt !== 'string') return fail(rpcId, 'initialPrompt must be a string')
      return ok({
        type: 'session.fork',
        rpcId,
        sessionId: rec.sessionId,
        requestId: rec.requestId,
        expectedEpoch: rec.expectedEpoch,
        sourceBranch: rec.sourceBranch.trim(),
        atSeq: rec.atSeq,
        ...(rec.newBranchId !== undefined ? { newBranchId: rec.newBranchId } : {}),
        ...(rec.mode !== undefined ? { mode: rec.mode } : {}),
        ...(rec.anchorNodeId !== undefined && rec.anchorNodeId.trim() !== '' ? { anchorNodeId: rec.anchorNodeId.trim() } : {}),
        ...(rec.quoteText !== undefined && rec.quoteText !== '' ? { quoteText: rec.quoteText } : {}),
        ...(rec.initialPrompt !== undefined && rec.initialPrompt.trim() !== '' ? { initialPrompt: rec.initialPrompt } : {}),
      })
    }
    case 'session.graph': {
      if (!nonEmptyString(rec.sessionId)) return fail(rpcId, 'session.graph requires sessionId')
      if (rec.branchFilter !== undefined && !nonEmptyString(rec.branchFilter)) return fail(rpcId, 'branchFilter must be a non-empty string')
      return ok({
        type: 'session.graph',
        rpcId,
        sessionId: rec.sessionId,
        ...(rec.branchFilter !== undefined ? { branchFilter: rec.branchFilter.trim() } : {}),
      })
    }
    case 'session.bodies': {
      if (!nonEmptyString(rec.sessionId)) return fail(rpcId, 'session.bodies requires sessionId')
      if (!Array.isArray(rec.selectors) || rec.selectors.length === 0 || rec.selectors.length > 40) {
        return fail(rpcId, 'session.bodies requires 1..40 selectors')
      }
      const selectors: Array<{ branchId: string; seq: number }> = []
      for (const item of rec.selectors) {
        if (!isPlainObject(item)) return fail(rpcId, 'each selector must be an object { branchId, seq }')
        if (!nonEmptyString(item.branchId) || !posInt(item.seq)) {
          return fail(rpcId, 'each selector requires non-empty branchId and integer seq >= 1')
        }
        selectors.push({ branchId: item.branchId.trim(), seq: item.seq })
      }
      if (rec.cursor !== undefined && !nonNegInt(rec.cursor)) return fail(rpcId, 'cursor must be an integer >= 0')
      if (rec.limit !== undefined && (!posInt(rec.limit) || rec.limit > 20)) {
        return fail(rpcId, 'limit must be an integer between 1 and 20')
      }
      return ok({
        type: 'session.bodies',
        rpcId,
        sessionId: rec.sessionId,
        selectors,
        ...(rec.cursor !== undefined ? { cursor: rec.cursor } : {}),
        ...(rec.limit !== undefined ? { limit: rec.limit } : {}),
      })
    }
    case 'branch.synthesize': {
      if (
        !nonEmptyString(rec.sessionId) || !nonEmptyString(rec.requestId) || !posInt(rec.expectedEpoch)
        || !nonEmptyString(rec.sourceBranch) || !nonEmptyString(rec.targetBranch) || typeof rec.summary !== 'string'
      ) {
        return fail(rpcId, 'branch.synthesize requires sessionId, requestId, expectedEpoch, sourceBranch, targetBranch, sourceSeqs, summary')
      }
      const sourceBranch = rec.sourceBranch.trim()
      const targetBranch = rec.targetBranch.trim()
      if (sourceBranch === targetBranch) return fail(rpcId, 'sourceBranch and targetBranch must be different')
      const summary = rec.summary.trim()
      if (summary.length < 1 || summary.length > 500) {
        return fail(rpcId, 'branch.synthesize summary length must be 1..500 characters')
      }
      if (!Array.isArray(rec.sourceSeqs) || rec.sourceSeqs.length === 0 || rec.sourceSeqs.length > 50 || !rec.sourceSeqs.every(posInt)) {
        return fail(rpcId, 'sourceSeqs must contain 1..50 integers >= 1')
      }
      let evidenceRefs: string[] | undefined
      if (rec.evidenceRefs !== undefined) {
        if (!Array.isArray(rec.evidenceRefs) || rec.evidenceRefs.length > 20 || !rec.evidenceRefs.every((r) => boundedNonEmpty(r, 512))) {
          return fail(rpcId, 'evidenceRefs must contain at most 20 non-empty strings (<= 512 chars)')
        }
        evidenceRefs = (rec.evidenceRefs as string[]).map((r) => r.trim())
      }
      return ok({
        type: 'branch.synthesize',
        rpcId,
        sessionId: rec.sessionId,
        requestId: rec.requestId,
        expectedEpoch: rec.expectedEpoch,
        sourceBranch,
        sourceSeqs: rec.sourceSeqs as number[],
        targetBranch,
        summary,
        ...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
      })
    }
    case 'canvas.layout.get': {
      if (!boundedNonEmpty(rec.workspaceKey, 256)) return fail(rpcId, 'canvas.layout.get requires workspaceKey (1..256 chars)')
      if (rec.sessionId !== undefined && !nonEmptyString(rec.sessionId)) return fail(rpcId, 'sessionId must be a non-empty string')
      return ok({
        type: 'canvas.layout.get',
        rpcId,
        workspaceKey: rec.workspaceKey.trim(),
        ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId.trim() } : {}),
      })
    }
    case 'canvas.layout.patch': {
      if (!boundedNonEmpty(rec.workspaceKey, 256)) return fail(rpcId, 'canvas.layout.patch requires workspaceKey (1..256 chars)')
      if (rec.expectedUpdatedAtMs !== undefined && !nonNegInt(rec.expectedUpdatedAtMs)) {
        return fail(rpcId, 'expectedUpdatedAtMs must be an integer >= 0')
      }
      const decoded = decodeCanvasPatchOps(rec.ops, rpcId)
      if (!decoded.ok) return decoded.err
      return ok({
        type: 'canvas.layout.patch',
        rpcId,
        workspaceKey: rec.workspaceKey.trim(),
        ...(rec.expectedUpdatedAtMs !== undefined ? { expectedUpdatedAtMs: rec.expectedUpdatedAtMs } : {}),
        ops: decoded.ops,
      })
    }
    case 'canvas.layout.reset': {
      if (!boundedNonEmpty(rec.workspaceKey, 256)) return fail(rpcId, 'canvas.layout.reset requires workspaceKey (1..256 chars)')
      if (rec.scope !== 'positions' && rec.scope !== 'view' && rec.scope !== 'all') {
        return fail(rpcId, 'scope must be positions, view, or all')
      }
      return ok({ type: 'canvas.layout.reset', rpcId, workspaceKey: rec.workspaceKey.trim(), scope: rec.scope })
    }
    case 'branch.drift.resolve': {
      if (!boundedNonEmpty(rec.branchId, 128)) return fail(rpcId, 'branch.drift.resolve requires branchId (1..128 chars)')
      if (
        rec.action !== 'upgrade-to-write' && rec.action !== 'adopt-current'
        && rec.action !== 'spawn-worktree' && rec.action !== 'undo-to-base'
      ) {
        return fail(rpcId, `invalid drift resolve action: ${String(rec.action)}`)
      }
      if (rec.sessionId !== undefined && !nonEmptyString(rec.sessionId)) return fail(rpcId, 'sessionId must be a non-empty string')
      if (rec.createWorktree !== undefined && typeof rec.createWorktree !== 'boolean') return fail(rpcId, 'createWorktree must be a boolean')
      if (rec.reason !== undefined && (typeof rec.reason !== 'string' || rec.reason.length > 512)) {
        return fail(rpcId, 'reason must be a string <= 512 chars')
      }
      return ok({
        type: 'branch.drift.resolve',
        rpcId,
        branchId: rec.branchId.trim(),
        action: rec.action,
        ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId.trim() } : {}),
        ...(rec.createWorktree !== undefined ? { createWorktree: rec.createWorktree } : {}),
        ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
      })
    }
    case 'branch.worktree.cleanup': {
      if (!boundedNonEmpty(rec.branchId, 128)) return fail(rpcId, 'branch.worktree.cleanup requires branchId (1..128 chars)')
      if (rec.sessionId !== undefined && !nonEmptyString(rec.sessionId)) return fail(rpcId, 'sessionId must be a non-empty string')
      return ok({
        type: 'branch.worktree.cleanup',
        rpcId,
        branchId: rec.branchId.trim(),
        ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId.trim() } : {}),
      })
    }
    case 'lineage.impact': {
      if (rec.taskId !== undefined && !nonEmptyString(rec.taskId)) return fail(rpcId, 'taskId must be a non-empty string')
      if (rec.workspaceKey !== undefined && !boundedNonEmpty(rec.workspaceKey, 256)) return fail(rpcId, 'workspaceKey must be 1..256 chars')
      if (rec.currentParams !== undefined && !isPlainObject(rec.currentParams)) return fail(rpcId, 'currentParams must be an object')
      return ok({
        type: 'lineage.impact',
        rpcId,
        ...(rec.taskId !== undefined ? { taskId: rec.taskId.trim() } : {}),
        ...(rec.workspaceKey !== undefined ? { workspaceKey: rec.workspaceKey.trim() } : {}),
        ...(rec.currentParams !== undefined ? { currentParams: rec.currentParams as OwnerV2LineageImpactRequest['currentParams'] } : {}),
      })
    }
    case 'lineage.recompute': {
      if (!boundedNonEmpty(rec.target, 512)) return fail(rpcId, 'lineage.recompute requires non-empty target (<= 512 chars)')
      if (!boundedNonEmpty(rec.command, 4096)) return fail(rpcId, 'lineage.recompute requires owner-supplied non-empty command (<= 4096 chars)')
      if (rec.taskId !== undefined && !nonEmptyString(rec.taskId)) return fail(rpcId, 'taskId must be a non-empty string')
      if (rec.keepIsolated !== undefined && typeof rec.keepIsolated !== 'boolean') return fail(rpcId, 'keepIsolated must be a boolean')
      if (rec.timeoutMs !== undefined && (!posInt(rec.timeoutMs) || rec.timeoutMs > 600_000)) {
        return fail(rpcId, 'timeoutMs must be integer 1..600000')
      }
      return ok({
        type: 'lineage.recompute',
        rpcId,
        target: rec.target.trim(),
        command: rec.command.trim(),
        ...(rec.taskId !== undefined ? { taskId: rec.taskId.trim() } : {}),
        ...(rec.keepIsolated !== undefined ? { keepIsolated: rec.keepIsolated } : {}),
        ...(rec.timeoutMs !== undefined ? { timeoutMs: rec.timeoutMs } : {}),
      })
    }
    case 'draft.propose': {
      if (!nonEmptyString(rec.sessionId)) return fail(rpcId, 'draft.propose requires non-empty sessionId')
      if (!nonEmptyString(rec.requestId)) return fail(rpcId, 'draft.propose requires non-empty requestId')
      if (!nonNegInt(rec.expectedEpoch)) return fail(rpcId, 'draft.propose requires non-negative expectedEpoch')
      if (!nonEmptyString(rec.goal) || rec.goal.trim().length > 4000) return fail(rpcId, 'draft.propose requires goal (1..4000 chars)')
      if (rec.contextHint !== undefined && (typeof rec.contextHint !== 'string' || rec.contextHint.length > 2000)) {
        return fail(rpcId, 'contextHint must be a string <= 2000 chars')
      }
      if (rec.workspaceKey !== undefined && !boundedNonEmpty(rec.workspaceKey, 256)) return fail(rpcId, 'workspaceKey must be 1..256 chars')
      if (rec.sourceBranch !== undefined && !boundedNonEmpty(rec.sourceBranch, 64)) return fail(rpcId, 'sourceBranch must be 1..64 chars')
      if (rec.atSeq !== undefined && !posInt(rec.atSeq)) return fail(rpcId, 'atSeq must be a positive integer')
      return ok({
        type: 'draft.propose',
        rpcId,
        sessionId: rec.sessionId.trim(),
        requestId: rec.requestId.trim(),
        expectedEpoch: rec.expectedEpoch,
        goal: rec.goal.trim(),
        ...(rec.contextHint !== undefined ? { contextHint: rec.contextHint } : {}),
        ...(rec.workspaceKey !== undefined ? { workspaceKey: rec.workspaceKey.trim() } : {}),
        ...(rec.sourceBranch !== undefined ? { sourceBranch: rec.sourceBranch.trim() } : {}),
        ...(rec.atSeq !== undefined ? { atSeq: rec.atSeq } : {}),
      })
    }
    case 'draft.confirm': {
      if (!nonEmptyString(rec.sessionId)) return fail(rpcId, 'draft.confirm requires non-empty sessionId')
      if (!nonEmptyString(rec.requestId)) return fail(rpcId, 'draft.confirm requires non-empty requestId')
      if (!nonNegInt(rec.expectedEpoch)) return fail(rpcId, 'draft.confirm requires non-negative expectedEpoch')
      if (!boundedNonEmpty(rec.nodeId, 256)) return fail(rpcId, 'draft.confirm requires nodeId (1..256 chars)')
      if (rec.workspaceKey !== undefined && !boundedNonEmpty(rec.workspaceKey, 256)) return fail(rpcId, 'workspaceKey must be 1..256 chars')
      if (rec.forkMode !== undefined && !isForkMode(rec.forkMode)) return fail(rpcId, 'forkMode must be readonly-think or workspace-write')
      if (rec.promptOverride !== undefined && (typeof rec.promptOverride !== 'string' || rec.promptOverride.trim() === '' || rec.promptOverride.length > 4000)) {
        return fail(rpcId, 'promptOverride must be 1..4000 chars')
      }
      return ok({
        type: 'draft.confirm',
        rpcId,
        sessionId: rec.sessionId.trim(),
        requestId: rec.requestId.trim(),
        expectedEpoch: rec.expectedEpoch,
        nodeId: rec.nodeId.trim(),
        ...(rec.workspaceKey !== undefined ? { workspaceKey: rec.workspaceKey.trim() } : {}),
        ...(rec.forkMode !== undefined ? { forkMode: rec.forkMode } : {}),
        ...(rec.promptOverride !== undefined ? { promptOverride: rec.promptOverride.trim() } : {}),
      })
    }
    case 'draft.dismiss': {
      if (!boundedNonEmpty(rec.nodeId, 256)) return fail(rpcId, 'draft.dismiss requires nodeId (1..256 chars)')
      if (rec.workspaceKey !== undefined && !boundedNonEmpty(rec.workspaceKey, 256)) return fail(rpcId, 'workspaceKey must be 1..256 chars')
      if (rec.reason !== undefined && (typeof rec.reason !== 'string' || rec.reason.length > 512)) {
        return fail(rpcId, 'reason must be a string <= 512 chars')
      }
      return ok({
        type: 'draft.dismiss',
        rpcId,
        nodeId: rec.nodeId.trim(),
        ...(rec.workspaceKey !== undefined ? { workspaceKey: rec.workspaceKey.trim() } : {}),
        ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
      })
    }
    case 'stop': {
      if (rec.level !== 'S0' && rec.level !== 'S1' && rec.level !== 'S2') {
        return fail(rpcId, 'stop level must be S0, S1, or S2')
      }
      if (rec.sessionId !== undefined && !nonEmptyString(rec.sessionId)) return fail(rpcId, 'sessionId must be a non-empty string')
      if (rec.turnId !== undefined && !nonEmptyString(rec.turnId)) return fail(rpcId, 'turnId must be a non-empty string')
      return ok({
        type: 'stop',
        rpcId,
        level: rec.level,
        ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId } : {}),
        ...(rec.turnId !== undefined ? { turnId: rec.turnId } : {}),
      })
    }
    default:
      return fail(rpcId, `unknown request type: ${rec.type}`)
  }
}
