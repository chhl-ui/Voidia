/**
 * Session DAG projection, byte-bounded body paging, and synthesis validation.
 * Pure read-only layer over `SessionJournal`; never mutates journals or grants authority.
 */
import type { Event } from '../../engine/contracts.ts'
import { project } from '../../engine/history.ts'
import type { SessionJournal } from './journal.ts'

export const EXCERPT_CHARS = 280
export const MAX_RESPONSE_BYTES = 512 * 1024
export const MAX_MESSAGE_BYTES = 128 * 1024
export const MAX_TEXT_BYTES = 64 * 1024
export const MAX_TOOL_FIELD_BYTES = 8 * 1024
export const MAX_PROCESS_PER_MESSAGE = 12
export const MAX_PROCESS_BYTES_PER_MESSAGE = 64 * 1024
export const MAX_SYNTHESIS_SUMMARY_CHARS = 500
export const MAX_BODY_SELECTORS = 40
export const MAX_BODY_LIMIT = 20

/** Force a fresh backing string so V8 never retains huge sliced journal payloads. */
export function ownString(value: string): string {
  if (value.length === 0) return ''
  return Buffer.from(value, 'utf8').toString('utf8')
}

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/** UTF-8 byte-safe truncation that never splits multi-byte code points or surrogate pairs. */
export function truncateUtf8Bytes(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean; byteLength: number } {
  if (maxBytes <= 0) return { text: '', truncated: value.length > 0, byteLength: 0 }
  const totalBytes = utf8Bytes(value)
  if (totalBytes <= maxBytes) {
    return { text: ownString(value), truncated: false, byteLength: totalBytes }
  }
  const suffix = '…'
  const suffixBytes = utf8Bytes(suffix)
  const target = maxBytes > suffixBytes ? maxBytes - suffixBytes : maxBytes
  let used = 0
  let end = 0
  while (end < value.length) {
    const cp = value.codePointAt(end)!
    const step = cp > 0xffff ? 2 : 1
    const bytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (used + bytes > target) break
    used += bytes
    end += step
  }
  const sliced = value.slice(0, end)
  const out = maxBytes > suffixBytes ? `${sliced}${suffix}` : sliced
  const finalText = ownString(out)
  return { text: finalText, truncated: true, byteLength: utf8Bytes(finalText) }
}

export function clipPreview(value: string, maxChars = EXCERPT_CHARS): { text: string; truncated: boolean } {
  const flat = value.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return { text: ownString(flat), truncated: false }
  const limit = Math.max(1, maxChars - 1)
  // Avoid cutting a surrogate pair in half.
  let end = limit
  const code = flat.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return { text: ownString(`${flat.slice(0, end)}…`), truncated: true }
}

export interface SessionGraphBranch {
  branchId: string
  sourceBranchId: string | null
  parentSeq: number | null
  parentNodeId: string | null
  forkMode: 'readonly-think' | 'workspace-write'
  anchorNodeId: string | null
  quoteText: string | null
  baseSnapshotId: string | null
  baseWorkspaceFingerprint?: string | null
  baseGitHead?: string | null
  worktreePath?: string | null
  worktreeCreatedAtMs?: number | null
  worktreeReclaimSuggested?: boolean
  latestTurnSeq: number
}

export interface SessionGraphNode {
  nodeId: string
  kind: 'turn' | 'synthesis'
  branchId: string
  turnId: string
  turnIndex: number
  userSeq: number
  answerSeq: number | null
  latestSeq: number
  status: 'queued' | 'active' | 'completed' | 'blocked' | 'interrupted' | 'synthesis'
  userPreview: string
  answerPreview: string
  userTruncated: boolean
  answerTruncated: boolean
  correctionCount: number
  toolCount: number
  toolFailedCount: number
  snapshotId: string | null
  taintFlags: string[]
  sensitivity: 'normal' | 'local-only'
  synthesisMeta?: {
    sourceBranch: string
    sourceSeqs: number[]
    evidenceRefs: string[]
  }
}

export interface SessionGraphEdge {
  fromNodeId: string
  toNodeId: string
  kind: 'trunk' | 'fork' | 'synthesis'
}

export interface SessionGraphResult {
  sessionId: string
  cursorSeq: number
  branches: SessionGraphBranch[]
  nodes: SessionGraphNode[]
  edges: SessionGraphEdge[]
}

export interface SessionBodyProcessItem {
  effectId: string
  callId: string
  name: string
  batchId?: string
  argsPreview: string
  argsTruncated: boolean
  receiptPreview: string
  receiptTruncated: boolean
  outcome: 'ok' | 'error' | 'unknown' | 'pending'
}

export interface SessionBodyPayload {
  nodeId: string
  branchId: string
  turnId: string
  userSeq: number
  answerSeq: number | null
  kind: 'turn' | 'synthesis'
  userText: string
  userTruncated: boolean
  corrections: Array<{ seq: number; text: string; truncated: boolean }>
  answerText: string
  answerTruncated: boolean
  process: SessionBodyProcessItem[]
  omittedProcess: number
  truncated: boolean
}

export interface SessionBodiesResult {
  sessionId: string
  messages: Record<string, SessionBodyPayload>
  cursor: number
  nextCursor: number | null
  total: number
  warning?: string
}

interface InternalTurn {
  turnId: string
  branchId: string
  acceptedSeq: number
  userSeq: number
  answerSeq: number | null
  latestSeq: number
  status: 'queued' | 'active' | 'completed' | 'blocked' | 'interrupted'
  userText: string
  answerText: string
  corrections: Array<{ seq: number; text: string }>
  invocations: Array<{
    effectId: string
    callId: string
    name: string
    batchId?: string
    args: string
    receipt: string
    outcome: 'ok' | 'error' | 'unknown' | 'pending'
  }>
  invocationById: Map<string, number>
  pendingProcess: Map<string, { receipt: string; outcome: 'ok' | 'error' | 'unknown' }>
  seqs: Set<number>
}

function safeJson(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return '{}'
  }
}

function collectTurns(events: readonly Event[], sessionId: string) {
  const branches = new Map<string, SessionGraphBranch>()
  branches.set('main', {
    branchId: 'main',
    sourceBranchId: null,
    parentSeq: null,
    parentNodeId: null,
    forkMode: 'workspace-write',
    anchorNodeId: null,
    quoteText: null,
    baseSnapshotId: null,
    baseWorkspaceFingerprint: null,
    baseGitHead: null,
    worktreePath: null,
    worktreeCreatedAtMs: null,
    worktreeReclaimSuggested: false,
    latestTurnSeq: 0,
  })
  const turns = new Map<string, InternalTurn>()
  const branchItems = new Map<string, Array<{ kind: 'turn'; turn: InternalTurn } | { kind: 'synthesis'; event: Extract<Event, { kind: 'synthesis' }> }>>()
  const ensureList = (branchId: string) => {
    let list = branchItems.get(branchId)
    if (!list) {
      list = []
      branchItems.set(branchId, list)
    }
    return list
  }
  const seqToNodeId = new Map<number, string>()
  const seqToTurn = new Map<number, InternalTurn>()
  const seqToSynth = new Map<number, Extract<Event, { kind: 'synthesis' }>>()

  for (const e of events) {
    if (e.kind === 'erased' || e.kind === 'tombstone') continue
    if (e.kind === 'fork') {
      branches.set(e.branch, {
        branchId: e.branch,
        sourceBranchId: e.source,
        parentSeq: e.parent,
        parentNodeId: null,
        forkMode: e.mode ?? 'readonly-think',
        anchorNodeId: e.anchorNodeId ?? null,
        quoteText: e.quoteText ?? null,
        baseSnapshotId: e.baseSnapshotId ?? null,
        baseWorkspaceFingerprint: e.baseWorkspaceFingerprint ?? null,
        baseGitHead: e.baseGitHead ?? null,
        worktreePath: null,
        worktreeCreatedAtMs: null,
        worktreeReclaimSuggested: false,
        latestTurnSeq: 0,
      })
      continue
    }
    if (e.kind === 'synthesis') {
      ensureList(e.targetBranch).push({ kind: 'synthesis', event: e })
      const synthId = `synth:${sessionId}:${e.targetBranch}:${e.seq}`
      seqToNodeId.set(e.seq, synthId)
      seqToSynth.set(e.seq, e)
      const br = branches.get(e.targetBranch)
      if (br && e.seq > br.latestTurnSeq) br.latestTurnSeq = e.seq
      continue
    }
    if (!e.turnId) continue
    if (e.kind === 'accepted') {
      const turn: InternalTurn = {
        turnId: e.turnId,
        branchId: e.branch,
        acceptedSeq: e.seq,
        userSeq: e.seq,
        answerSeq: null,
        latestSeq: e.seq,
        status: 'queued',
        userText: e.text,
        answerText: '',
        corrections: [],
        invocations: [],
        invocationById: new Map(),
        pendingProcess: new Map(),
        seqs: new Set([e.seq]),
      }
      turns.set(e.turnId, turn)
      ensureList(e.branch).push({ kind: 'turn', turn })
      seqToTurn.set(e.seq, turn)
      const br = branches.get(e.branch)
      if (br && e.seq > br.latestTurnSeq) br.latestTurnSeq = e.seq
      continue
    }
    const turn = turns.get(e.turnId)
    if (!turn) continue
    turn.seqs.add(e.seq)
    seqToTurn.set(e.seq, turn)
    if (e.seq > turn.latestSeq) turn.latestSeq = e.seq
    const br = branches.get(turn.branchId)
    if (br && e.seq > br.latestTurnSeq) br.latestTurnSeq = e.seq

    switch (e.kind) {
      case 'claimedInput':
        turn.userSeq = e.seq
        if (turn.status === 'queued') turn.status = 'active'
        break
      case 'correction':
        turn.corrections.push({ seq: e.seq, text: e.text })
        break
      case 'invocation': {
        const idx = turn.invocations.length
        const pending = turn.pendingProcess.get(e.id)
        turn.pendingProcess.delete(e.id)
        turn.invocations.push({
          effectId: e.id,
          callId: e.call.callId,
          name: e.call.name,
          ...(e.batchId !== undefined ? { batchId: e.batchId } : {}),
          args: safeJson(e.call.args),
          receipt: pending?.receipt ?? '',
          outcome: pending?.outcome ?? 'pending',
        })
        turn.invocationById.set(e.id, idx)
        break
      }
      case 'observation': {
        const idx = turn.invocationById.get(e.id)
        if (idx !== undefined) {
          turn.invocations[idx]!.receipt = e.receipt
          turn.invocations[idx]!.outcome = e.outcome
        } else {
          turn.pendingProcess.set(e.id, { receipt: e.receipt, outcome: e.outcome })
        }
        break
      }
      case 'proposed': {
        const idx = turn.invocations.length
        const callName = e.effect.calculation ? 'calculate' : e.effect.publication ? 'publish_text' : 'append_marker'
        const callArgs = e.effect.calculation ?? e.effect.publication ?? { marker: e.effect.marker }
        const pending = turn.pendingProcess.get(e.effect.id)
        turn.pendingProcess.delete(e.effect.id)
        turn.invocations.push({
          effectId: e.effect.id,
          callId: e.effect.callId,
          name: callName,
          args: safeJson(callArgs),
          receipt: pending?.receipt ?? '',
          outcome: pending?.outcome ?? 'pending',
        })
        turn.invocationById.set(e.effect.id, idx)
        break
      }
      case 'result': {
        const idx = turn.invocationById.get(e.id)
        if (idx !== undefined) {
          turn.invocations[idx]!.receipt = e.receipt
          turn.invocations[idx]!.outcome = 'ok'
        } else {
          turn.pendingProcess.set(e.id, { receipt: e.receipt, outcome: 'ok' })
        }
        break
      }
      case 'settling':
        turn.answerText = e.text
        break
      case 'completed':
        turn.answerSeq = e.seq
        turn.status = 'completed'
        break
      case 'blocked':
        turn.status = 'blocked'
        break
      case 'interrupted':
        turn.status = 'interrupted'
        break
      default:
        break
    }
  }

  for (const turn of turns.values()) {
    const nodeId = `turn:${sessionId}:${turn.branchId}:${turn.userSeq}`
    for (const seq of turn.seqs) seqToNodeId.set(seq, nodeId)
  }

  return { branches, branchItems, seqToNodeId, seqToTurn, seqToSynth }
}

export function buildSessionGraph(opts: {
  sessionId: string
  journal: SessionJournal
  cursorSeq: number
  branchFilter?: string
  snapshots?: readonly { snapshotId: string; stepNo?: number; createdAtMs?: number }[]
  sessionTainted?: boolean
  sessionLocalOnly?: boolean
}): SessionGraphResult {
  const events = opts.journal.events()
  const { branches, branchItems, seqToNodeId } = collectTurns(events, opts.sessionId)
  const latestSnapshotId = opts.snapshots && opts.snapshots.length > 0
    ? opts.snapshots.at(-1)!.snapshotId
    : null
  const sessionTaint: string[] = opts.sessionTainted ? ['external'] : []
  const sessionSensitivity: 'normal' | 'local-only' = opts.sessionLocalOnly ? 'local-only' : 'normal'

  // Determine which branches to include if branchFilter is provided.
  const allowedBranches = new Map<string, number>() // branchId -> max seq inclusive
  if (opts.branchFilter !== undefined) {
    let cur: string | null = opts.branchFilter
    let maxSeq = Number.POSITIVE_INFINITY
    const seen = new Set<string>()
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur)
      allowedBranches.set(cur, maxSeq)
      const br = branches.get(cur)
      if (!br || br.sourceBranchId === null) break
      maxSeq = br.parentSeq ?? Number.POSITIVE_INFINITY
      cur = br.sourceBranchId
    }
  }

  const nodes: SessionGraphNode[] = []
  const edges: SessionGraphEdge[] = []
  const firstNodeByBranch = new Map<string, string>()

  for (const [branchId, items] of branchItems.entries()) {
    if (opts.branchFilter !== undefined && !allowedBranches.has(branchId)) continue
    const maxSeq = allowedBranches.get(branchId) ?? Number.POSITIVE_INFINITY
    let prevNodeId: string | null = null
    let turnIndex = 0
    for (const item of items) {
      if (item.kind === 'synthesis') {
        const e = item.event
        if (e.seq > maxSeq) continue
        const nodeId = `synth:${opts.sessionId}:${e.targetBranch}:${e.seq}`
        const summary = clipPreview(e.summary, EXCERPT_CHARS)
        const node: SessionGraphNode = {
          nodeId,
          kind: 'synthesis',
          branchId: e.targetBranch,
          turnId: '',
          turnIndex,
          userSeq: e.seq,
          answerSeq: null,
          latestSeq: e.seq,
          status: 'synthesis',
          userPreview: summary.text,
          answerPreview: '',
          userTruncated: summary.truncated,
          answerTruncated: false,
          correctionCount: 0,
          toolCount: 0,
          toolFailedCount: 0,
          snapshotId: null,
          taintFlags: [...new Set([...e.taintFlags, ...sessionTaint])],
          sensitivity: e.sensitivity === 'local-only' || sessionSensitivity === 'local-only' ? 'local-only' : 'normal',
          synthesisMeta: {
            sourceBranch: e.sourceBranch,
            sourceSeqs: [...e.sourceSeqs],
            evidenceRefs: [...e.evidenceRefs],
          },
        }
        nodes.push(node)
        if (!firstNodeByBranch.has(branchId)) firstNodeByBranch.set(branchId, nodeId)
        if (prevNodeId !== null) edges.push({ fromNodeId: prevNodeId, toNodeId: nodeId, kind: 'trunk' })
        for (const srcSeq of e.sourceSeqs) {
          const fromNodeId = seqToNodeId.get(srcSeq)
          if (fromNodeId !== undefined) edges.push({ fromNodeId, toNodeId: nodeId, kind: 'synthesis' })
        }
        prevNodeId = nodeId
        continue
      }

      const t = item.turn
      if (t.userSeq > maxSeq) continue
      turnIndex += 1
      const nodeId = `turn:${opts.sessionId}:${t.branchId}:${t.userSeq}`
      const u = clipPreview(t.userText, EXCERPT_CHARS)
      const a = clipPreview(t.answerText, EXCERPT_CHARS)
      const failedCount = t.invocations.filter(inv => inv.outcome === 'error' || inv.outcome === 'unknown').length
      const br = branches.get(t.branchId)
      const node: SessionGraphNode = {
        nodeId,
        kind: 'turn',
        branchId: t.branchId,
        turnId: t.turnId,
        turnIndex,
        userSeq: t.userSeq,
        answerSeq: t.answerSeq,
        latestSeq: t.latestSeq,
        status: t.status,
        userPreview: u.text,
        answerPreview: a.text,
        userTruncated: u.truncated,
        answerTruncated: a.truncated,
        correctionCount: t.corrections.length,
        toolCount: t.invocations.length,
        toolFailedCount: failedCount,
        snapshotId: t.branchId === 'main' && t.status === 'completed' && t.latestSeq === br?.latestTurnSeq
          ? latestSnapshotId
          : turnIndex === 1 && br?.baseSnapshotId
            ? br.baseSnapshotId
            : null,
        taintFlags: [...sessionTaint],
        sensitivity: sessionSensitivity,
      }
      nodes.push(node)
      if (!firstNodeByBranch.has(branchId)) firstNodeByBranch.set(branchId, nodeId)
      if (prevNodeId !== null) edges.push({ fromNodeId: prevNodeId, toNodeId: nodeId, kind: 'trunk' })
      prevNodeId = nodeId
    }
  }

  const branchList: SessionGraphBranch[] = []
  const nodeIdSet = new Set(nodes.map(n => n.nodeId))
  for (const br of branches.values()) {
    if (opts.branchFilter !== undefined && !allowedBranches.has(br.branchId)) continue
    let parentNodeId: string | null = null
    if (br.sourceBranchId !== null && br.parentSeq !== null) {
      const candidate = br.anchorNodeId && nodeIdSet.has(br.anchorNodeId)
        ? br.anchorNodeId
        : seqToNodeId.get(br.parentSeq) ?? null
      parentNodeId = candidate && nodeIdSet.has(candidate) ? candidate : null
      const childNodeId = firstNodeByBranch.get(br.branchId)
      if (parentNodeId !== null && childNodeId !== undefined) {
        edges.push({ fromNodeId: parentNodeId, toNodeId: childNodeId, kind: 'fork' })
      }
    }
    branchList.push({ ...br, parentNodeId })
  }

  return {
    sessionId: opts.sessionId,
    cursorSeq: opts.cursorSeq,
    branches: branchList,
    nodes,
    edges,
  }
}

function fitBodyPayload(raw: SessionBodyPayload): SessionBodyPayload {
  let payload: SessionBodyPayload = raw
  let serialized = utf8Bytes(JSON.stringify(payload))
  if (serialized <= MAX_MESSAGE_BYTES) return payload

  // First shed trailing process entries.
  const procs = [...payload.process]
  let omitted = payload.omittedProcess
  while (procs.length > 0 && serialized > MAX_MESSAGE_BYTES) {
    procs.pop()
    omitted += 1
    payload = { ...payload, process: procs, omittedProcess: omitted, truncated: true }
    serialized = utf8Bytes(JSON.stringify(payload))
  }
  if (serialized <= MAX_MESSAGE_BYTES) return payload

  // Then tighten answer and user texts to fit strictly inside MAX_MESSAGE_BYTES.
  const budgetPerField = Math.max(256, Math.floor((MAX_MESSAGE_BYTES - 1024) / 2))
  const u = truncateUtf8Bytes(payload.userText, budgetPerField)
  const a = truncateUtf8Bytes(payload.answerText, budgetPerField)
  const corrs = payload.corrections.slice(0, 4).map(c => {
    const t = truncateUtf8Bytes(c.text, 1024)
    return { seq: c.seq, text: t.text, truncated: c.truncated || t.truncated }
  })
  return {
    ...payload,
    userText: u.text,
    userTruncated: payload.userTruncated || u.truncated,
    answerText: a.text,
    answerTruncated: payload.answerTruncated || a.truncated,
    corrections: corrs,
    truncated: true,
  }
}

export function readSessionBodies(opts: {
  sessionId: string
  journal: SessionJournal
  selectors: readonly { branchId: string; seq: number }[]
  cursor?: number
  limit?: number
}): SessionBodiesResult {
  const start = Math.max(0, Math.min(opts.selectors.length, opts.cursor ?? 0))
  const limit = Math.max(1, Math.min(MAX_BODY_LIMIT, opts.limit ?? MAX_BODY_LIMIT))
  const events = opts.journal.events()
  const { seqToTurn, seqToSynth } = collectTurns(events, opts.sessionId)

  const messages: Record<string, SessionBodyPayload> = {}
  let responseBytes = utf8Bytes(JSON.stringify({ sessionId: opts.sessionId, messages: {}, cursor: start, nextCursor: null, total: opts.selectors.length }))
  let count = 0
  let i = start
  let warning: string | undefined

  while (i < opts.selectors.length && count < limit) {
    const sel = opts.selectors[i]!
    const key = `${sel.branchId}:${sel.seq}`
    const synth = seqToSynth.get(sel.seq)
    const turn = seqToTurn.get(sel.seq)
    let payload: SessionBodyPayload | undefined

    if (synth && synth.targetBranch === sel.branchId) {
      const u = truncateUtf8Bytes(synth.summary, MAX_TEXT_BYTES)
      payload = {
        nodeId: `synth:${opts.sessionId}:${synth.targetBranch}:${synth.seq}`,
        branchId: synth.targetBranch,
        turnId: '',
        userSeq: synth.seq,
        answerSeq: null,
        kind: 'synthesis',
        userText: u.text,
        userTruncated: u.truncated,
        corrections: [],
        answerText: '',
        answerTruncated: false,
        process: [],
        omittedProcess: 0,
        truncated: u.truncated,
      }
    } else if (turn && turn.branchId === sel.branchId) {
      const u = truncateUtf8Bytes(turn.userText, MAX_TEXT_BYTES)
      const a = truncateUtf8Bytes(turn.answerText, MAX_TEXT_BYTES)
      const corrections = turn.corrections.map(c => {
        const t = truncateUtf8Bytes(c.text, MAX_TOOL_FIELD_BYTES)
        return { seq: c.seq, text: t.text, truncated: t.truncated }
      })
      const process: SessionBodyProcessItem[] = []
      let processBytes = 0
      let omittedProcess = 0
      for (const inv of turn.invocations) {
        if (process.length >= MAX_PROCESS_PER_MESSAGE) {
          omittedProcess += 1
          continue
        }
        const args = truncateUtf8Bytes(inv.args, MAX_TOOL_FIELD_BYTES)
        const rec = truncateUtf8Bytes(inv.receipt, MAX_TOOL_FIELD_BYTES)
        const item: SessionBodyProcessItem = {
          effectId: ownString(inv.effectId),
          callId: ownString(inv.callId),
          name: ownString(inv.name),
          ...(inv.batchId !== undefined ? { batchId: ownString(inv.batchId) } : {}),
          argsPreview: args.text,
          argsTruncated: args.truncated,
          receiptPreview: rec.text,
          receiptTruncated: rec.truncated,
          outcome: inv.outcome,
        }
        const itemBytes = utf8Bytes(JSON.stringify(item))
        if (processBytes + itemBytes > MAX_PROCESS_BYTES_PER_MESSAGE) {
          omittedProcess += 1
          continue
        }
        processBytes += itemBytes
        process.push(item)
      }
      payload = fitBodyPayload({
        nodeId: `turn:${opts.sessionId}:${turn.branchId}:${turn.userSeq}`,
        branchId: turn.branchId,
        turnId: ownString(turn.turnId),
        userSeq: turn.userSeq,
        answerSeq: turn.answerSeq,
        kind: 'turn',
        userText: u.text,
        userTruncated: u.truncated,
        corrections,
        answerText: a.text,
        answerTruncated: a.truncated,
        process,
        omittedProcess,
        truncated: u.truncated || a.truncated || omittedProcess > 0 || corrections.some(c => c.truncated)
          || process.some(p => p.argsTruncated || p.receiptTruncated),
      })
    }

    if (payload !== undefined) {
      const entryBytes = utf8Bytes(JSON.stringify(key)) + utf8Bytes(JSON.stringify(payload)) + 4
      if (count > 0 && responseBytes + entryBytes > MAX_RESPONSE_BYTES) {
        warning = 'response byte budget reached; fetch remaining pages via nextCursor'
        break
      }
      messages[key] = payload
      responseBytes += entryBytes
      count += 1
    }
    i += 1
  }

  return {
    sessionId: opts.sessionId,
    messages,
    cursor: start,
    nextCursor: i < opts.selectors.length ? i : null,
    total: opts.selectors.length,
    ...(warning !== undefined ? { warning } : {}),
  }
}

export function validateForkPoint(
  journal: SessionJournal,
  sourceBranch: string,
  atSeq: number,
): { ok: true } | { ok: false; message: string } {
  if (!journal.hasBranch(sourceBranch)) {
    return { ok: false, message: `sourceBranch "${sourceBranch}" does not exist` }
  }
  const head = journal.head()
  if (!Number.isSafeInteger(atSeq) || atSeq < 1 || atSeq > head) {
    return { ok: false, message: `atSeq ${atSeq} is out of range (1..${head})` }
  }
  const events = journal.events()
  const target = events[atSeq - 1]
  if (!target || target.kind !== 'completed') {
    return { ok: false, message: `atSeq ${atSeq} must reference a completed event` }
  }
  const projected = project(events.slice(0, atSeq), sourceBranch)
  if (!projected.some(n => n.seq === atSeq)) {
    return { ok: false, message: `atSeq ${atSeq} does not belong to branch "${sourceBranch}"` }
  }
  return { ok: true }
}

export function validateSynthesisSources(
  journal: SessionJournal,
  sourceBranch: string,
  sourceSeqs: readonly number[],
): { ok: true; inheritedTaint: string[]; inheritedSensitivity: 'normal' | 'local-only' } | { ok: false; message: string } {
  if (!journal.hasBranch(sourceBranch)) {
    return { ok: false, message: `sourceBranch "${sourceBranch}" does not exist` }
  }
  const events = journal.events()
  const taint = new Set<string>()
  let sensitivity: 'normal' | 'local-only' = 'normal'
  const branchProjected = new Set(project(events, sourceBranch).map(n => n.seq))
  const branchAcceptedSeqs = new Set(events.filter(e => e.kind === 'accepted' && e.branch === sourceBranch).map(e => e.seq))
  for (const seq of sourceSeqs) {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > events.length) {
      return { ok: false, message: `sourceSeq ${seq} is out of range` }
    }
    const ev = events[seq - 1]!
    if (ev.kind === 'erased' || ev.kind === 'tombstone') {
      return { ok: false, message: `sourceSeq ${seq} is erased or tombstoned` }
    }
    if (!branchProjected.has(seq) && !branchAcceptedSeqs.has(seq) && !(ev.kind === 'synthesis' && ev.targetBranch === sourceBranch)) {
      return { ok: false, message: `sourceSeq ${seq} does not belong to branch "${sourceBranch}"` }
    }
    if (ev.kind === 'synthesis') {
      for (const flag of ev.taintFlags) taint.add(flag)
      if (ev.sensitivity === 'local-only') sensitivity = 'local-only'
    }
    if (ev.kind === 'external') taint.add('external')
  }
  return { ok: true, inheritedTaint: [...taint], inheritedSensitivity: sensitivity }
}
