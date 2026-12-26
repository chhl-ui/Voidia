/**
 * voidia-desktop ↔ Voidia Owner Protocol v2.1 客户端（零依赖，CommonJS）。
 *
 * 这是桌面主进程唯一的数据通道：
 *   owner-v2.endpoint → named pipe → hello → snapshot → subscribe(event_seq)
 *   → durable event / ephemeral delta / rpc.ok|error
 *
 * 推送帧（v2 原生直出，契约见 src/shared/v2-push.ts）：
 *   durable event     → {type:'event', kind, eventSeq, sessionId?, turnId?, createdAtMs?, payload}（原样透传）
 *   ephemeral delta   → {type:'delta', text, sessionId?, turnId?}
 *   ephemeral ui      → {type:'ui', payload, sessionId?, turnId?}
 *   approval.pending  → {type:'approval.request'}（answer 时自动补全 v2 所需五元组）
 *   domain.query      → {type:'query.result'}
 *   domain.mutate     → {type:'owner/mutate.result'}
 *
 * 游标只保存在本进程内存里：断线重连从上次 eventSeq 续放；进程重启首次连接
 * 用 snapshot.cursorSeq 起订（不会跳过比快照更新的写者并发回放）。“先订阅后抓水位”
 * 的并发正确性由服务端保证，这里只遵循 expectedEpoch / afterSeq 契约。
 */

import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import * as net from 'node:net'
import * as fs from 'node:fs'

const OWNER_V2_ENDPOINT_FILE = 'owner-v2.endpoint'
const OWNER_V2_MAJOR = 2
const OWNER_V2_MINOR = 2
// Keep required baseline at v2.1 so v2.1/mock servers remain compatible.
const REQUIRED_CAPABILITIES = [
  'replay', 'snapshot', 'steer', 'approval', 'stop', 'verify',
  'domain-query', 'domain-mutate', 'state-patch', 'session-control',
  'context-xray', 'provenance', 'approval-summary',
  'policy-control', 'approval-grant',
]

/** dataRoot → {epoch, cursor}；模块内状态，进程重启自动丢弃。 */
const cursorByDataRoot = new Map()

class OwnerV2RpcError extends Error {
  code: string
  details: any
  constructor(code: any, message: any, details?: any) {
    super(message || String(code || 'rpc error'))
    this.name = 'OwnerV2RpcError'
    this.code = code || 'internal'
    this.details = details
  }
}

function encode(msg) {
  return JSON.stringify(msg) + '\n'
}

function lineParser(onLine, onError) {
  const decoder = new StringDecoder('utf8')
  let buf = ''
  return (chunk) => {
    buf += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (line === '') continue
      try { onLine(JSON.parse(line)) } catch { onError(line) }
    }
  }
}

function reconnectDelayMs(attempt) {
  return Math.min(Math.max(1, attempt), 5) * 1000
}

function readEndpoint(dataRoot) {
  const file = `${dataRoot}/${OWNER_V2_ENDPOINT_FILE}`
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!raw || typeof raw.pipe !== 'string' || raw.pipe === '') {
    throw new Error('owner-v2.endpoint 缺少 pipe 字段')
  }
  return raw
}

function clipText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

function normalizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return undefined
  const out = []
  for (const raw of attachments.slice(0, 16)) {
    if (!raw || typeof raw !== 'object') continue
    const p = typeof raw.path === 'string' ? raw.path.trim() : ''
    if (p === '') continue
    out.push({
      path: p,
      kind: typeof raw.kind === 'string' ? raw.kind : 'file',
      ...(typeof raw.name === 'string' && raw.name.trim() !== '' ? { name: raw.name.trim().slice(0, 180) } : {}),
      ...(typeof raw.mimeType === 'string' && raw.mimeType.trim() !== '' ? { mimeType: raw.mimeType.trim().slice(0, 80) } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

/**
 * 连接并完成握手/订阅。onPush 收到的全部是旧 renderer 可识别的 push 形状。
 * onClose 只在已经 ready 的连接断开时调用一次（main 负责重连）。
 */
function connectOwnerV2(dataRoot, onPush, onClose): Promise<any> {
  return new Promise<any>((resolve, reject) => {
    let endpoint
    try { endpoint = readEndpoint(dataRoot) } catch (e) { reject(e); return }

    const socket = net.connect(endpoint.pipe)
    let ready = false
    let settled = false
    let closeNotified = false
    let closing = false
    let epoch = 0
    let sessionId = ''
    let phase = 'idle'
    let activeTurnId = null
    let cursor = 0
    let synced = false
    let rpcSeq = 0
    let submitSeq = 0
    let steerSeq = 0
    let forkSeq = 0
    let synthSeq = 0
    let answerSeq = 0
    let localPatchSeq = 0
    let reconcileInFlight = false
    let serverCapabilities = new Set<string>()

    const rpcPending = new Map()
    const approvals = new Map()          // approvalId -> record
    const sawDeltaTurns = new Set()
    const syncedWaiters = []

    const emit = (push) => { try { onPush(push) } catch { /* UI error never breaks transport */ } }
    const host = (text) => { if (text) emit({ type: 'host', text: text.endsWith('\n') ? text : `${text}\n` }) }
    const emitError = (code, message) => emit({ type: 'error', code: code || 'internal', message: message || '未知错误' })
    const updateCursor = (seq) => {
      if (typeof seq !== 'number' || !Number.isFinite(seq)) return
      if (seq > cursor) {
        cursor = seq
        cursorByDataRoot.set(dataRoot, { epoch, cursor })
      }
    }

    function sendRpc(payload, timeoutMs = 30000): Promise<any> {
      if (closing || socket.destroyed) return Promise.reject(new Error('连接已关闭'))
      const rpcId = `d-${++rpcSeq}-${Date.now().toString(36)}`
      return new Promise<any>((resolveRpc, rejectRpc) => {
        const timer = setTimeout(() => {
          rpcPending.delete(rpcId)
          rejectRpc(new OwnerV2RpcError('timeout', `RPC ${payload.type || 'call'} 超时（${timeoutMs}ms）`))
        }, timeoutMs)
        rpcPending.set(rpcId, { resolve: resolveRpc, reject: rejectRpc, timer })
        try {
          socket.write(encode({ ...payload, rpcId }))
        } catch (e) {
          clearTimeout(timer)
          rpcPending.delete(rpcId)
          rejectRpc(e instanceof Error ? e : new Error(String(e)))
        }
      })
    }

    function emitApprovalRequest(rec) {
      emit({
        type: 'approval.request',
        sessionId: rec.sessionId,
        approvalId: rec.approvalId,
        callId: rec.callId,
        tool: rec.tool,
        capabilities: Array.isArray(rec.capabilities) ? rec.capabilities : [],
        reason: rec.reason || '',
        ...(rec.decisionSummary ? { decisionSummary: rec.decisionSummary } : {}),
      })
    }

    /**
     * Structured ephemeral UI events (`frame.kind === 'ui'`). Transient by contract:
     * a dropped frame never changes authoritative state, which stays queryable.
     */
    function handleUiPayload({payload, sessionId, turnId}) {
      if (!payload || typeof payload !== 'object') return
      emit({ type: 'ui', payload, sessionId, turnId })
    }

    function clearApproval(approvalId, notify = true) {
      const rec = approvals.get(approvalId)
      if (!rec) return
      approvals.delete(approvalId)
      if (notify && synced) emit({ type: 'approval.resolved', approvalId, callId: rec.callId })
    }

    function approvalFromSnapshot(sessionIdValue, p) {
      const summary = p && typeof p.decisionSummary === 'object' ? p.decisionSummary : undefined
      return {
        approvalId: String(p.approvalId || ''),
        callId: String(p.callId || p.approvalId || ''),
        sessionId: String(sessionIdValue || ''),
        turnId: String(p.turnId || ''),
        effectId: String(p.effectId || ''),
        argsDigest: String(p.argsDigest || ''),
        tool: String(p.tool || '未知工具'),
        capabilities: Array.isArray(p.capabilities) ? p.capabilities
          : (Array.isArray(summary?.scope) ? summary.scope : []),
        reason: typeof p.reason === 'string' ? p.reason : (summary?.reason || ''),
        decisionSummary: summary,
      }
    }

    function applySnapshot(snap, emitNew) {
      if (!snap || typeof snap !== 'object') return
      const live = new Set()
      for (const s of Array.isArray(snap.sessions) ? snap.sessions : []) {
        for (const p of Array.isArray(s.pendingApprovals) ? s.pendingApprovals : []) {
          const rec = approvalFromSnapshot(s.sessionId, p)
          if (rec.approvalId === '') continue
          live.add(rec.approvalId)
          if (!approvals.has(rec.approvalId)) {
            approvals.set(rec.approvalId, rec)
            if (emitNew) emitApprovalRequest(rec)
          }
        }
      }
      if (emitNew) {
        for (const [id, rec] of [...approvals]) {
          if (!live.has(id)) {
            approvals.delete(id)
            if (synced) emit({ type: 'approval.resolved', approvalId: id, callId: rec.callId })
          }
        }
      }
    }

    async function reconcileApprovals() {
      if (reconcileInFlight || closing) return
      reconcileInFlight = true
      try {
        const snap = await sendRpc({ type: 'snapshot' }, 8000)
        applySnapshot(snap, true)
      } catch { /* transient; 下一轮事件/重连继续对齐 */ } finally {
        reconcileInFlight = false
      }
    }

    function clearApprovalsForTurn(turnId) {
      for (const [id, rec] of [...approvals]) {
        if (rec.turnId !== '' && rec.turnId === turnId) clearApproval(id, true)
        else if (rec.turnId === '' && rec.turnId === turnId) clearApproval(id, true)
      }
    }

    function handleEvent(ev) {
      if (!ev || typeof ev !== 'object') return
      updateCursor(ev.eventSeq)
      const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {}
      const isCurrent = sessionId === '' || ev.sessionId === sessionId
      // v2 durable event 原样透传（不再适配成旧 renderer 的 push 形状）
      emit({
        type: 'event',
        kind: String(ev.kind || ''),
        eventSeq: ev.eventSeq,
        ...(ev.sessionId !== undefined ? { sessionId: String(ev.sessionId) } : {}),
        ...(ev.branchId !== undefined ? { branchId: String(ev.branchId) } : {}),
        ...(ev.turnId !== undefined ? { turnId: String(ev.turnId) } : {}),
        ...(ev.createdAtMs !== undefined ? { createdAtMs: ev.createdAtMs } : {}),
        payload: p,
      })
      switch (ev.kind) {
        case 'input.accepted': {
          if (isCurrent) {
            phase = 'running'
            emit({ type: 'status', phase })
          }
          break
        }
        case 'turn.started': {
          if (isCurrent) {
            activeTurnId = ev.turnId || null
            phase = 'running'
            emit({ type: 'status', phase })
          }
          break
        }
        case 'approval.pending': {
          const rec = {
            approvalId: String(p.approvalId || ''),
            callId: String(p.callId || p.approvalId || ''),
            sessionId: String(ev.sessionId || ''),
            turnId: String(p.turnId || ev.turnId || ''),
            effectId: String(p.effectId || ''),
            argsDigest: String(p.argsDigest || ''),
            tool: String(p.tool || '未知工具'),
            capabilities: Array.isArray(p.capabilities) ? p.capabilities : [],
            reason: String(p.reason || ''),
            decisionSummary: p.decisionSummary,
          }
          if (rec.approvalId !== '' && !approvals.has(rec.approvalId)) {
            approvals.set(rec.approvalId, rec)
            // 回放里的历史 approval.pending 不直接弹窗；snapshot / 重连 reconciliation 会给出当前待审批。
            if (synced) {
              emitApprovalRequest(rec)
              phase = 'awaiting-approval'
              emit({ type: 'status', phase })
            }
          }
          break
        }
        case 'effect.settled': {
          if (!isCurrent) break
          const effectId = String(p.effectId || '')
          if (effectId !== '') {
            for (const [id, rec] of [...approvals]) {
              if (rec.effectId === effectId) clearApproval(id, true)
            }
          }
          break
        }
        case 'turn.completed': {
          if (!isCurrent) break
          const turnId = String(ev.turnId || p.turnId || '')
          sawDeltaTurns.delete(turnId)
          clearApprovalsForTurn(turnId)
          if (activeTurnId === turnId) activeTurnId = null
          phase = approvals.size > 0 ? 'awaiting-approval' : 'idle'
          emit({ type: 'status', phase })
          break
        }
        case 'turn.interrupted': {
          if (!isCurrent) break
          const turnId = String(ev.turnId || '')
          sawDeltaTurns.delete(turnId)
          clearApprovalsForTurn(turnId)
          if (activeTurnId === turnId) activeTurnId = null
          phase = approvals.size > 0 ? 'awaiting-approval' : 'idle'
          emit({ type: 'status', phase })
          break
        }
        case 'turn.steered': {
          if (isCurrent) {
            phase = 'running'
            emit({ type: 'status', phase })
          }
          break
        }
        case 'branch.forked':
        case 'task.verified':
        case 'state.patch': {
          break
        }
        default:
          break
      }
    }

    function handleFrame(frame) {
      if (!frame || typeof frame !== 'object') return
      if (frame.type === 'rpc.ok' || frame.type === 'rpc.error') {
        const waiter = rpcPending.get(frame.rpcId)
        if (!waiter) return
        clearTimeout(waiter.timer)
        rpcPending.delete(frame.rpcId)
        if (frame.type === 'rpc.ok') waiter.resolve(frame.data)
        else waiter.reject(new OwnerV2RpcError(frame.code, frame.message, frame.details))
        return
      }
      if (frame.type === 'event') {
        handleEvent(frame.event)
        return
      }
      if (frame.type === 'cursor.advance') {
        updateCursor(frame.scannedSeq)
        return
      }
      if (frame.type === 'synced') {
        if (typeof frame.scannedSeq === 'number') updateCursor(frame.scannedSeq)
        synced = true
        for (const w of syncedWaiters.splice(0)) w()
        void reconcileApprovals()
        return
      }
      if (frame.type === 'ephemeral') {
        if (frame.kind === 'ui') {
          handleUiPayload(frame)
          return
        }
        if (frame.kind !== 'delta') return
        if (sessionId !== '' && frame.sessionId !== sessionId) return
        if (frame.turnId) sawDeltaTurns.add(frame.turnId)
        emit({
          type: 'delta',
          text: typeof frame.text === 'string' ? frame.text : '',
          ...(frame.sessionId !== undefined ? { sessionId: String(frame.sessionId) } : {}),
          ...(frame.turnId !== undefined ? { turnId: String(frame.turnId) } : {}),
        })
        return
      }
    }

    function mapQueryError(err) {
      return {
        code: err && err.code ? err.code : 'unavailable',
        message: err && err.message ? err.message : String(err || '查询失败'),
      }
    }

    // Match the renderer's per-domain request tracking. An older reply may still be
    // delivered to its caller, but must never redirect turn.submit or stop.
    const sessionReads = new Map<string,string>()
    function selectSession(id:string) {
      sessionReads.clear()
      sessionId = id
    }

    function query(id, what, args) {
      if (what === 'persona' || what === 'sessions') sessionReads.set(what,id)
      const payload = {
        type: 'domain.query',
        what: String(what || ''),
        ...(args && typeof args === 'object' ? { args } : {}),
      }
      sendRpc(payload, what === 'transcript' ? 30000 : 12000).then((wrapped) => {
        const data = wrapped && typeof wrapped === 'object' && Object.prototype.hasOwnProperty.call(wrapped, 'data')
          ? wrapped.data
          : wrapped
        if (sessionReads.has(what) && sessionReads.get(what) === id &&
            typeof data?.currentSessionId === 'string' && data.currentSessionId && data.currentSessionId !== sessionId) {
          selectSession(data.currentSessionId)
        }
        emit({ type: 'query.result', id, what, ok: true, data })
      }, (err) => {
        emit({ type: 'query.result', id, what, ok: false, error: mapQueryError(err) })
      })
    }

    function mutate(id, op, args) {
      const payload = {
        type: 'domain.mutate',
        op: String(op || ''),
        ...(args && typeof args === 'object' ? { args } : {}),
      }
      const timeoutMs = op === 'l3.draft' ? 180000 : op === 'evolution.reflect' ? 120000 : 30000
      sendRpc(payload, timeoutMs).then((wrapped) => {
        const data = wrapped && typeof wrapped === 'object' ? wrapped.data : undefined
        const receipt = wrapped && typeof wrapped === 'object' ? wrapped.receipt : ''
        if (op === 'persona.switch' && data && typeof data.sessionId === 'string' && data.sessionId !== '') {
          selectSession(data.sessionId)
        }
        emit({
          type: 'owner/mutate.result', id, op, ok: true, data,
          receipt: typeof receipt === 'string' ? receipt : '',
        })
      }, (err) => {
        emit({
          type: 'owner/mutate.result', id, op, ok: false,
          error: mapQueryError(err),
        })
      })
    }

    async function mutateQuiet(op, args, timeoutMs = 30000) {
      const wrapped = await sendRpc({
        type: 'domain.mutate',
        op,
        ...(args && typeof args === 'object' ? { args } : {}),
      }, timeoutMs)
      if (wrapped && typeof wrapped.receipt === 'string' && wrapped.receipt !== '') {
        host(wrapped.receipt)
      }
      return wrapped
    }

    function localPatch(domain, op, patch, receipt) {
      emit({
        type: 'state/patch',
        seq: -(++localPatchSeq),
        domain,
        op,
        patch,
        receipt,
        ts: Date.now(),
      })
    }

    async function answerApproval(callId, input, options: any = {}) {
      const rec = [...approvals.values()].find((r) => r.callId === callId || r.approvalId === callId)
      if (!rec) {
        emitError('stale-approval', '当前没有待审批请求')
        return false
      }
      const decisions = new Set(['allow-once', 'allow-session', 'allow-grant', 'deny'])
      let decision
      if (typeof input === 'boolean') decision = input ? 'allow-once' : 'deny'
      else if (typeof input === 'string' && decisions.has(input)) decision = input
      else {
        emitError('bad-request', '非法审批决策')
        return false
      }
      const allow = decision !== 'deny'
      const feedback = options && typeof options.feedback === 'string' && options.feedback.trim() !== ''
        ? options.feedback.trim()
        : undefined
      const ttlMs = options && typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.floor(options.ttlMs)
        : undefined
      const narrowedScope = options && typeof options.narrowedScope === 'string' && options.narrowedScope.trim() !== ''
        ? options.narrowedScope.trim()
        : undefined
      try {
        await sendRpc({
          type: 'approval.answer',
          sessionId: rec.sessionId,
          requestId: `desk-approval-${Date.now().toString(36)}-${++answerSeq}`,
          expectedEpoch: epoch,
          approvalId: rec.approvalId,
          turnId: rec.turnId,
          effectId: rec.effectId,
          argsDigest: rec.argsDigest,
          allow,
          decision,
          ...(ttlMs === undefined ? {} : { ttlMs }),
          ...(feedback === undefined ? {} : { feedback }),
          ...(narrowedScope === undefined ? {} : { narrowedScope }),
        }, 15000)
        clearApproval(rec.approvalId, true)
        phase = 'running'
        emit({ type: 'status', phase })
        return true
      } catch (err) {
        emitError(err && err.code ? err.code : 'internal', err && err.message ? err.message : String(err))
        if (err && (err.code === 'stale-approval' || err.code === 'request-conflict')) clearApproval(rec.approvalId, true)
        return false
      }
    }

    function abort(throwOnError = false) {
      return sendRpc({ type: 'stop', level: 'S1', ...(sessionId ? { sessionId } : {}) }, 15000).then(() => {
        phase = 'idle'
        emit({ type: 'status', phase })
      }, (err) => {
        emitError(err && err.code ? err.code : 'internal', err && err.message ? err.message : String(err))
        if (throwOnError) throw err
      })
    }

    function status() {
      emit({ type: 'status', phase })
    }

    async function taskForSessionOrId(ref) {
      const wrapped = await sendRpc({ type: 'domain.query', what: 'tasks' }, 12000)
      const data = wrapped && typeof wrapped === 'object' ? wrapped.data : undefined
      const target = ref || (data && data.boundTaskId)
      if (!target) throw new Error('当前会话没有绑定任务，请显式给 taskId')
      const task = Array.isArray(data?.tasks) ? data.tasks.find((t) => t.id === target) : undefined
      if (!task) throw new Error(`找不到任务：${target}`)
      return task
    }

    async function queryData(what, args?) {
      const wrapped = await sendRpc({ type: 'domain.query', what, ...(args === undefined ? {} : { args }) }, 12000)
      return wrapped && typeof wrapped === 'object' ? wrapped.data : undefined
    }

    async function resolveSkillRef(ref) {
      if (ref === '') throw new Error('缺少技能 id（先跑 /skill list）')
      const d = await queryData('skills')
      const all = Array.isArray(d?.skills) ? d.skills : []
      const exact = all.find((s) => s && s.id === ref)
      if (exact) return exact
      const hits = all.filter((s) => s && typeof s.id === 'string' && s.id.startsWith(ref))
      if (hits.length === 0) throw new Error(`没有匹配 ${ref} 的技能（/skill list --all 查看全部）`)
      if (hits.length > 1) throw new Error(`${ref} 匹配到 ${hits.length} 条，请多写几位：${hits.map((s) => String(s.id).slice(0, 12)).join(', ')}`)
      return hits[0]
    }

    async function handleSlash(text, throwOnError = false) {
      const m = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/)
      if (!m) return null
      const command = `/${m[1]}`
      const arg = (m[2] || '').trim()
      try {
        switch (command) {
          case '/abort': {
            await abort(throwOnError)
            return null
          }
          case '/new': {
            const r = await sendRpc({ type: 'session.new', expectedEpoch: epoch }, 30000)
            if (!r?.sessionId) throw new Error('服务端未返回新会话')
            if (r && typeof r.sessionId === 'string') {
              selectSession(r.sessionId)
              phase = 'idle'
              emit({ type: 'status', phase })
              localPatch('persona', 'session.new', { activeSessionId: sessionId }, `已新建会话 ${sessionId}`)
            }
            return r?.sessionId ?? null
          }
          case '/switch': {
            if (arg === '') throw new Error('用法：/switch <sessionId>')
            const r = await sendRpc({ type: 'session.switch', expectedEpoch: epoch, sessionId: arg }, 15000)
            selectSession(arg)
            phase = 'idle'
            emit({ type: 'status', phase })
            localPatch('persona', 'session.switch', { activeSessionId: sessionId, switched: r?.switched !== false }, `已切到会话 ${sessionId}`)
            return sessionId
          }
          case '/task': {
            if (arg === '') { host('用法：/task <目标>'); return null }
            await mutateQuiet('task.create', { objective: arg })
            return null
          }
          case '/task-approve': {
            await mutateQuiet('task.approve', arg === '' ? {} : { taskId: arg })
            return null
          }
          case '/task-bind': {
            if (arg === '') { host('用法：/task-bind <taskId>'); return null }
            await mutateQuiet('task.bind', { taskId: arg })
            return null
          }
          case '/tasks': {
            const d = await queryData('tasks')
            const tasks = Array.isArray(d?.tasks) ? d.tasks : []
            const closed = new Set(['done', 'cancelled', 'stopped-by-owner'])
            const rows = arg.includes('--all') ? tasks : tasks.filter((t) => !closed.has(t.phase))
            host(rows.length === 0
              ? '没有任务'
              : rows.map((t) => `${t.id}\t${t.phase}\t${clipText(t.title ?? '', 60)}`).join('\n'))
            return null
          }
          case '/budget': {
            if (arg === '') { host('用法：/budget <JSON>（如 {"maxUsd":5}）'); return null }
            let budget
            try { budget = JSON.parse(arg) } catch { throw new Error('预算必须是合法 JSON 对象') }
            if (!budget || typeof budget !== 'object' || Array.isArray(budget)) throw new Error('预算必须是 JSON 对象')
            await mutateQuiet('task.budget', { budget })
            return null
          }
          case '/step-retry': {
            const parts = arg.split(/\s+/).filter(Boolean)
            if (parts.length !== 2) { host('用法：/step-retry <taskId> <stepNo>'); return null }
            await mutateQuiet('task.retry-step', { taskId: parts[0], stepNo: Number(parts[1]) })
            return null
          }
          case '/step-end': {
            const parts = arg.split(/\s+/).filter(Boolean)
            if (parts.length !== 3) { host('用法：/step-end <taskId> <stepNo> <succeeded|failed>'); return null }
            const st = (parts[2] === 'ok' || parts[2] === 'succeeded') ? 'succeeded'
              : (parts[2] === 'fail' || parts[2] === 'failed') ? 'failed' : ''
            if (st === '') { host('状态只能是 succeeded / failed'); return null }
            await mutateQuiet('task.end-step', { taskId: parts[0], stepNo: Number(parts[1]), status: st })
            return null
          }
          case '/skill': {
            const parts = arg.split(/\s+/).filter(Boolean)
            const head = parts[0]
            const sub = head === undefined || head.startsWith('-') ? 'list' : head
            if (sub === 'list') {
              const d = await queryData('skills')
              const all = Array.isArray(d?.skills) ? d.skills : []
              const rest = parts.slice(1)
              const allFlag = rest.includes('--all')
              const phase = rest.find((x) => ['candidate', 'active', 'retired', 'rejected'].includes(x))
              const rows = allFlag ? all : phase === undefined ? all.filter((s) => s.phase === 'candidate') : all.filter((s) => s.phase === phase)
              host(rows.length === 0
                ? (allFlag || phase !== undefined ? '技能库为空' : '没有待评估的候选（/skill list --all 看全部）')
                : rows.map((s) => `${String(s.id).slice(0, 12)}\t${s.phase}\t${s.title}`).join('\n'))
              return null
            }
            if (sub === 'show') {
              const s = await resolveSkillRef(parts[1] ?? '')
              const lines = [
                `${s.title}（${String(s.id).slice(0, 12)}）`,
                `   相位：${s.phase}   提议者：${s.proposedBy?.kind ?? '—'}`,
                `   何时用：${s.trigger ?? ''}`,
                ...(Array.isArray(s.steps) ? s.steps.map((step, i) => `   ${i + 1}) ${step}`) : []),
                ...(Array.isArray(s.pitfalls) && s.pitfalls.length > 0 ? [`   注意：${s.pitfalls.join('；')}`] : []),
                ...(Array.isArray(s.sourceRefs) && s.sourceRefs.length > 0 ? [`   来源：${s.sourceRefs.join(', ')}`] : []),
                ...(s.retireReason ? [`   退役理由：${s.retireReason}`] : []),
              ]
              host(lines.join('\n'))
              return null
            }
            if (sub === 'eval') {
              const ref = parts[1] ?? ''
              const verdict = parts[2] ?? ''
              const basis = parts.slice(3).join(' ').trim()
              if (!['adopt', 'reject', 'needs-work'].includes(verdict) || basis === '') {
                host('用法：/skill eval <id> adopt|reject|needs-work <依据>')
                return null
              }
              const s = await resolveSkillRef(ref)
              await mutateQuiet('skill.eval', { skillId: s.id, expectedRevision: s.revision ?? 1, verdict, basis })
              return null
            }
            if (['adopt', 'reject', 'retire', 'restore'].includes(sub)) {
              const s = await resolveSkillRef(parts[1] ?? '')
              const reason = parts.slice(2).join(' ').trim()
              if (sub !== 'adopt' && reason === '') {
                host(`用法：/skill ${sub} <id> <理由>（理由必填）`)
                return null
              }
              if (sub === 'adopt') {
                await mutateQuiet('skill.adopt', { skillId: s.id, expectedRevision: s.revision ?? 1 })
              } else {
                await mutateQuiet(`skill.${sub}`, { skillId: s.id, expectedRevision: s.revision ?? 1, reason })
              }
              return null
            }
            host('用法：/skill [list [--all|active|retired|rejected] | show <id> | eval <id> adopt|reject|needs-work <依据> | adopt|reject|retire|restore <id> [理由]]')
            return null
          }
          case '/mode': {
            const parts = arg.split(/\s+/).filter(Boolean)
            if (parts.length === 0) {
              const d = await queryData('policy.effective')
              if (!d) { host('策略信息不可用'); return null }
              host(`当前模式：${d.mode ?? '—'}（scope=${d.executionScope ?? '—'}，approval=${d.approvalPolicy ?? '—'}${d.sandboxActive === false ? '，脱沙箱' : ''}）`)
              return null
            }
            const mode = parts[0].toLowerCase()
            if (!['plan', 'standard', 'auto', 'host-full'].includes(mode)) {
              host('用法：/mode <plan|standard|auto|host-full> [strict|balanced|autonomous]')
              return null
            }
            let approval
            if (mode === 'host-full' && parts[1] !== undefined) {
              approval = parts[1].toLowerCase()
              if (!['strict', 'balanced', 'autonomous'].includes(approval)) {
                host('host-full 的审批策略仅可选 strict / balanced / autonomous')
                return null
              }
            }
            await mutateQuiet('policy.mode', { mode, ...(approval ? { approval } : {}) })
            return null
          }
          case '/policy': {
            const d = await queryData('policy.effective')
            if (!d) { host('策略信息不可用'); return null }
            const locks = d.securityLocks ?? {}
            const perm = d.permissions ?? {}
            const net = perm.net ?? {}
            const layers = Array.isArray(d.readonlyLayers) && d.readonlyLayers.length > 0 ? d.readonlyLayers.join(' / ') : '无'
            const roots = Array.isArray(locks.localOnlyRoots) ? locks.localOnlyRoots : []
            const hosts = Array.isArray(net.allowHosts) ? net.allowHosts : []
            const overrides = Array.isArray(d.envOverrides) ? d.envOverrides : []
            host([
              `有效策略：${d.mode ?? '—'} · scope=${d.executionScope ?? '—'} · approval=${d.approvalPolicy ?? '—'} · 沙箱=${d.sandboxActive === false ? '关' : '开'}`,
              `默认模式：${d.defaultMode ?? perm.defaultMode ?? 'standard'} · 工具面：${d.surfaceProfile ?? 'auto'}`,
              `只读叠压：${layers}`,
              `安全锁：local-only=${locks.localOnly === true ? '开启' : '关闭'} · taint:external=${locks.tainted === true ? '开启' : '关闭'} · localOnlyRoots=${roots.length} 项`,
              ...roots.map((r) => `  ${r}`),
              `出网白名单：${hosts.length > 0 ? hosts.join(', ') : '（空）'} · allowPublicReadInAuto=${net.allowPublicReadInAuto === true} · taintOnWebHit=${net.taintOnWebHit === true}`,
              ...(overrides.length > 0 ? [`envOverrides：${overrides.join(', ')}`] : []),
            ].join('\n'))
            return null
          }
          case '/grants': {
            const d = await queryData('grants')
            const list = Array.isArray(d?.grants) ? d.grants : []
            if (list.length === 0) { host('当前没有活跃授权'); return null }
            host(list.map((g) => {
              const scope = g.sessionId ? `会话 ${g.sessionId}` : '全局'
              const expiry = g.expiresAt ? `到期 ${new Date(g.expiresAt).toLocaleString()}` : '不过期'
              return `${g.grantId}\t${g.capability}\t${g.origin ?? 'unknown'}\t${scope}\t${expiry}`
            }).join('\n'))
            return null
          }
          case '/revoke': {
            if (arg === '') { host('用法：/revoke <grantId>（/grants 查看可用授权）'); return null }
            await mutateQuiet('grant.revoke', { grantId: arg })
            return null
          }
          case '/sandbox': {
            const alias = {
              view: 'plan', read: 'plan', 'read-only': 'plan',
              edit: 'standard', workspace: 'standard', 'workspace-write': 'standard',
              full: 'host-full', danger: 'host-full', 'danger-full-access': 'host-full',
            }
            if (arg === '') {
              const d = await queryData('policy.effective')
              host(`当前模式：${d?.mode ?? '（未设置）'}（scope=${d?.executionScope ?? '—'}，approval=${d?.approvalPolicy ?? '—'}）；/sandbox 为 /mode 兼容别名（view→plan / edit→standard / full→host-full）`)
              return null
            }
            const mode = alias[arg.toLowerCase()]
            if (!mode) { host('用法：/sandbox <view|edit|full>（兼容别名，底层转调 /mode）'); return null }
            await mutateQuiet('policy.mode', { mode })
            return null
          }
          case '/undo': {
            const tasksData = await queryData('tasks')
            const allTasks = Array.isArray(tasksData?.tasks) ? tasksData.tasks : []
            const boundTask = tasksData?.boundTaskId ? allTasks.find((t) => t.id === tasksData.boundTaskId) : undefined
            const fallback = boundTask ?? allTasks.filter((t) => t.phase === 'active' || t.phase === 'blocked' || t.phase === 'paused').slice(-1)[0]
            if (!fallback) { host('当前无绑定或活跃任务，无法查询/执行工作区撤销'); return null }
            if (arg === '') {
              const d = await queryData('snapshots', { taskId: fallback.id })
              const snaps = Array.isArray(d?.snapshots) ? d.snapshots : []
              const irrev = Array.isArray(d?.irreversibleActions) ? d.irreversibleActions : []
              if (snaps.length === 0) { host(`任务 ${fallback.id} 尚无工作区快照锚点`); return null }
              const lines = [`任务 ${fallback.id} 工作区快照锚点（共 ${snaps.length} 条）：`]
              for (const s of snaps) {
                const stepLabel = s.stepNo === null || s.stepNo === undefined ? '-' : `#${s.stepNo}`
                const paths = Array.isArray(s.affectedPaths) ? s.affectedPaths.slice(0, 3).join(', ') : ''
                lines.push(`  ${s.snapshotId}  step=${stepLabel}  kind=${s.kind}  backend=${s.backend}  tool=${s.toolName}${paths ? `  [${paths}]` : ''}`)
              }
              if (irrev.length > 0) {
                lines.push(`警告：已记录 ${irrev.length} 项外部不可逆动作（跨过它们的回退将被硬拒绝）：`)
                for (const a of irrev) lines.push(`  ! step #${a.stepNo} [${a.toolName}] ${a.actionSummary}`)
              }
              lines.push('用法：/undo <stepNo|snapshotId> [原因]')
              host(lines.join('\n'))
              return null
            }
            const spaceIdx = arg.indexOf(' ')
            const token = (spaceIdx < 0 ? arg : arg.slice(0, spaceIdx)).trim()
            const reason = spaceIdx < 0 ? '' : arg.slice(spaceIdx + 1).trim()
            const isStep = /^[1-9]\d*$/.test(token)
            await mutateQuiet('workspace.undo', {
              taskId: fallback.id,
              ...(isStep ? { stepNo: Number(token) } : { snapshotId: token }),
              ...(reason !== '' ? { reason } : {}),
            }, 120000)
            return null
          }
          case '/verify-clean': {
            await mutateQuiet('task.verify-clean', { raw: arg }, 600000)
            return null
          }
          case '/cost': {
            const d = await queryData('cost')
            if (!d) { host('费用库未配置'); return null }
            const cap = d.capUsd === null || d.capUsd === undefined ? '无上限' : `$${Number(d.capUsd).toFixed(2)}`
            host(`累计 $${Number(d.totalUsd ?? 0).toFixed(4)} / 上限 ${cap} · 今日 $${Number(d.todayUsd ?? 0).toFixed(4)} · 闸门：${d.gate?.ok === false ? `已拦（${d.gate.message ?? ''}）` : '正常'}`)
            return null
          }
          case '/persona': {
            if (arg === '') {
              const d = await queryData('persona')
              const presets = Array.isArray(d?.presets) ? d.presets.map((p) => typeof p === 'string' ? p : p?.id ?? p?.name ?? '').filter(Boolean) : []
              host(`当前人格：${d?.active ?? '—'}（可选：${presets.join(' / ') || '—'}）`)
              return null
            }
            const wrapped = await mutateQuiet('persona.switch', { preset: arg })
            const nextSid = wrapped?.data?.sessionId
            if (typeof nextSid === 'string' && nextSid !== '') {
              selectSession(nextSid)
              phase = 'idle'
              emit({ type: 'status', phase })
            }
            return null
          }
          case '/clock': {
            const mode = arg === '' ? 'status' : arg.split(/\s+/)[0]
            await mutateQuiet('clock.run', { mode })
            return null
          }
          case '/forget-session': {
            const yes = arg.includes('--yes')
            const ids = arg.replace(/--yes/g, '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean)
            if (ids.length === 0) { host('用法：/forget-session <id,...> [--yes]'); return null }
            const wrapped = await mutateQuiet('sessions.purge', { ids })
            const plan = wrapped?.data
            if (!yes) return null
            if (!plan || typeof plan.fingerprint !== 'string' || plan.deleted === true) return null
            await mutateQuiet('sessions.purge', { ids, confirm: true, fingerprint: plan.fingerprint }, 60000)
            return null
          }
          case '/accept': {
            const task = await taskForSessionOrId(arg)
            await mutateQuiet('task.accept', { taskId: task.id, expectedRevision: task.revision })
            return null
          }
          case '/reject': {
            if (arg === '') { host('用法：/reject <理由>'); return null }
            const task = await taskForSessionOrId('')
            await mutateQuiet('task.reject', { taskId: task.id, expectedRevision: task.revision, reason: arg })
            return null
          }
          case '/cancel': {
            const task = await taskForSessionOrId(arg)
            await mutateQuiet('task.cancel', { taskId: task.id, expectedRevision: task.revision })
            return null
          }
          case '/correct': {
            const i = arg.indexOf(' ')
            if (i < 0) { host('用法：/correct <factId> <新内容>'); return null }
            await mutateQuiet('memory.correct', { factId: arg.slice(0, i).trim(), object: arg.slice(i + 1).trim() })
            return null
          }
          case '/forget': {
            const yes = arg.includes('--yes')
            const ids = arg.replace(/--yes/g, '').split(',').map((x) => x.trim()).filter(Boolean)
            if (ids.length === 0 || !yes) { host('用法：/forget <id,...> --yes'); return null }
            await mutateQuiet('memory.forget', { ids, confirm: true })
            return null
          }
          case '/effort': {
            if (arg === '') {
              const r = await sendRpc({ type: 'domain.query', what: 'model' }, 12000)
              const d = r?.data
              host(`当前思考强度：${d?.reasoningEffort ?? '—'}（可选 off / low / high / max）`)
              return null
            }
            await mutateQuiet('model.effort', { effort: arg })
            return null
          }
          case '/route': {
            if (arg === '') {
              const r = await sendRpc({ type: 'domain.query', what: 'model' }, 12000)
              const d = r?.data
              host(`当前路由：${d?.routing?.mode ?? '—'}`)
              return null
            }
            await mutateQuiet('model.route', { mode: arg })
            return null
          }
          case '/model': {
            const r = await sendRpc({ type: 'domain.query', what: 'model' }, 12000)
            const d = r?.data
            if (arg === '') {
              host(`当前模型预设：${d?.profile ?? '—'} · ${d?.model ?? '—'} · 上下文 ${d?.contextWindow ?? '—'}`)
              return null
            }
            const profiles = Array.isArray(d?.profiles) ? d.profiles : []
            const ids = profiles
              .map((p: unknown) => (typeof p === 'string' ? p : p && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string' ? (p as { id: string }).id : ''))
              .filter((p: string) => p !== '')
            if (ids.length > 0 && !ids.includes(arg)) {
              host(`未知模型预设：${arg}（可选：${ids.join(' / ')}）`)
              return null
            }
            await mutateQuiet('model.select', { profile: arg })
            return null
          }
          case '/memory': {
            if (arg === '') { host('用法：/memory <检索词>'); return null }
            const r = await sendRpc({ type: 'domain.query', what: 'memory', args: { query: arg } }, 12000)
            const hits = Array.isArray(r?.data?.hits) ? r.data.hits : []
            host(hits.length === 0 ? '无命中' : hits.slice(0, 10).map((h) => `${h.id ?? ''}\t${h.kind ?? ''}\t${clipText(h.text ?? '', 120)}`).join('\n'))
            return null
          }
          case '/sessions': {
            if (arg === 'prune' || arg.startsWith('prune ')) {
              const parts = arg.split(/\s+/).filter(Boolean).slice(1)
              const yes = parts.includes('--yes')
              const days = parts.find((x) => /^\d+$/.test(x))
              const payload = { ...(days === undefined ? {} : { days }) }
              if (!yes) {
                await mutateQuiet('sessions.prune', payload)
                return null
              }
              // --yes：先拿预览里的 fingerprint，再确认执行（与桌面「清空回收站」同一 confirm 协议）。
              const preview = await sendRpc({ type: 'domain.mutate', op: 'sessions.prune', args: payload }, 30000)
              const plan = preview?.data
              if (plan && typeof plan.fingerprint === 'string' && plan.fingerprint !== '' && plan.deleted === false) {
                await mutateQuiet('sessions.prune', { ...payload, confirm: true, fingerprint: plan.fingerprint }, 60000)
              } else if (preview && typeof preview.receipt === 'string' && preview.receipt !== '') {
                host(preview.receipt)
              }
              return null
            }
            const r = await sendRpc({ type: 'domain.query', what: 'sessions' }, 12000)
            const sessions = Array.isArray(r?.data?.sessions) ? r.data.sessions : []
            host(sessions.length === 0 ? '没有会话' : sessions.slice(0, 20).map((s) => `${s.sessionId}\t${clipText(s.title ?? s.preview ?? '', 60)}`).join('\n'))
            return null
          }
          case '/intent': {
            const parts = arg.split(/\s+/).filter(Boolean)
            if (parts[0] === 'cancel') {
              const keys = parts.slice(1).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean)
              if (keys.length === 0) { host('用法：/intent cancel <id,...>'); return null }
              for (const key of keys) await mutateQuiet('intent.cancel', { intentId: key })
              return null
            }
            const r = await sendRpc({ type: 'domain.query', what: 'intents', args: arg.includes('all') ? { all: true } : {} }, 12000)
            const intents = Array.isArray(r?.data?.intents) ? r.data.intents : []
            host(intents.length === 0
              ? '没有待触发意图'
              : intents.map((it) => `${it.intentId}\t${it.status ?? ''}\t${clipText(it.action ?? '', 80)}`).join('\n'))
            return null
          }
          case '/mcp': {
            const r = await sendRpc({ type: 'domain.query', what: 'mcp' }, 12000)
            const d = r?.data
            host(`MCP：启用 ${d?.servers?.filter?.((s) => s.enabled).length ?? 0} / 共 ${d?.servers?.length ?? 0} 个（工具 ${d?.totalTools ?? 0}）`)
            return null
          }
          case '/dispatch': {
            const tokens = arg.split(/\s+/).filter(Boolean)
            let mode = 'fg'
            let explicitTask = ''
            const restTokens = []
            for (let i = 0; i < tokens.length; i += 1) {
              const tk = tokens[i]
              if (tk === '--bg') mode = 'bg'
              else if (tk === '--relay') mode = 'relay'
              else if (tk === '--task') {
                const next = tokens[i + 1]
                if (next === undefined) { host('--task 需要一个任务 id'); return null }
                explicitTask = next
                i += 1
              } else if (tk.startsWith('--')) { host(`未知选项 ${tk}；用法：/dispatch [--bg|--relay] [--task <id>] <任务>`); return null }
              else restTokens.push(tk)
            }
            const prompt = restTokens.join(' ').trim()
            if (prompt === '') { host('用法：/dispatch [--bg|--relay] [--task <id>] <任务>'); return null }
            if (mode === 'bg') {
              await mutateQuiet('bg.submit', { prompt, ...(explicitTask !== '' ? { taskId: explicitTask } : {}) }, 60000)
              return null
            }
            if (mode === 'relay') {
              let taskId = explicitTask
              if (taskId === '') {
                const d = await queryData('tasks')
                taskId = typeof d?.boundTaskId === 'string' ? d.boundTaskId : ''
              }
              if (taskId === '') {
                const created = await mutateQuiet('task.create', { objective: prompt })
                const newId = created?.data?.task?.id ?? created?.data?.id
                if (typeof newId === 'string' && newId !== '') taskId = newId
              }
              await mutateQuiet('bg.relay', { prompt, ...(taskId !== '' ? { taskId } : {}) }, 60000)
              return null
            }
            await mutateQuiet('task.dispatch', { task: prompt, ...(explicitTask !== '' ? { taskId: explicitTask } : {}) }, 300000)
            return null
          }
          case '/bg': {
            const parts = arg.split(/\s+/).filter(Boolean)
            if (parts[0] === 'cancel') {
              if (parts[1] === undefined) { host('用法：/bg cancel <jobId>'); return null }
              await mutateQuiet('bg.cancel', { jobId: parts[1] })
              return null
            }
            const d = await queryData('background')
            const jobs = Array.isArray(d?.jobs) ? d.jobs : []
            host(jobs.length === 0
              ? '没有后台作业'
              : jobs.map((j) => `${j.jobId}\t${j.status}\t${clipText(j.prompt ?? '', 60)}`).join('\n'))
            return null
          }
          default:
            throw new Error(`未知命令或 v2 客户端暂不支持：${command}`)
        }
      } catch (err) {
        emitError(err && err.code ? err.code : 'bad-request', err && err.message ? err.message : String(err))
        if (throwOnError) throw err
        return null
      }
    }

    function sendPrompt(text, attachments, throwOnError = false, branch = undefined) {
      if (typeof text !== 'string') return Promise.resolve(null)
      if (text.trim() === '') return Promise.resolve(null)
      if (text.trim().startsWith('/')) return handleSlash(text.trim(),throwOnError)
      if (sessionId === '') {
        emitError('unavailable', '当前没有可用会话，无法发送')
        emit({ type: 'status', phase: 'idle' })
        if (throwOnError) return Promise.reject(new Error('当前没有可用会话，无法发送'))
        return Promise.resolve(null)
      }
      const requestId = `desk-${Date.now().toString(36)}-${++submitSeq}`
      const atts = normalizeAttachments(attachments)
      const branchTrimmed = typeof branch === 'string' && branch.trim() !== '' ? branch.trim() : undefined
      const payload = {
        type: 'turn.submit',
        sessionId,
        requestId,
        expectedEpoch: epoch,
        text,
        ...(branchTrimmed !== undefined ? { branch: branchTrimmed } : {}),
        ...(atts === undefined ? {} : { attachments: atts }),
      }
      // A single pipe read can contain both rpc.ok and turn.completed. The
      // completion event must win even if the promise continuation runs later.
      phase = 'running'
      emit({ type: 'status', phase })
      return sendRpc(payload, 30000).catch((err) => {
        emitError(err && err.code ? err.code : 'internal', err && err.message ? err.message : String(err))
        phase = 'idle'
        emit({ type: 'status', phase })
        if (throwOnError) throw err
        return null
      })
    }

    async function steer(text) {
      if (typeof text !== 'string' || text.trim() === '') throw new Error('纠偏内容不能为空')
      if (sessionId === '') throw new Error('当前没有可用会话')
      let targetTurnId = activeTurnId
      if (!targetTurnId) {
        const snap = await sendRpc({ type: 'snapshot' }, 8000)
        const cur = Array.isArray(snap?.sessions) ? snap.sessions.find((s) => s && s.sessionId === sessionId) : null
        targetTurnId = cur?.activeTurnId || null
        if (targetTurnId) activeTurnId = targetTurnId
      }
      if (!targetTurnId) throw new Error('当前没有运行中的回合可纠偏')
      return sendRpc({
        type: 'turn.steer',
        sessionId,
        requestId: `desk-steer-${Date.now().toString(36)}-${++steerSeq}`,
        expectedEpoch: epoch,
        expectedTurnId: targetTurnId,
        text: text.trim(),
      }, 15000)
    }

    function forkSession(params) {
      const targetSid = typeof params?.sessionId === 'string' && params.sessionId.trim() !== '' ? params.sessionId.trim() : sessionId
      if (targetSid === '') return Promise.reject(new Error('当前没有可用会话'))
      return sendRpc({
        type: 'session.fork',
        sessionId: targetSid,
        requestId: params.requestId || `desk-fork-${Date.now().toString(36)}-${++forkSeq}`,
        expectedEpoch: epoch,
        sourceBranch: params.sourceBranch,
        atSeq: params.atSeq,
        mode: params.mode || 'readonly-think',
        ...(params.newBranchId ? { newBranchId: params.newBranchId } : {}),
        ...(params.anchorNodeId ? { anchorNodeId: params.anchorNodeId } : {}),
        ...(params.quoteText ? { quoteText: params.quoteText } : {}),
        ...(params.initialPrompt ? { initialPrompt: params.initialPrompt } : {}),
      }, 30000)
    }

    async function sessionGraph(params = undefined) {
      const targetSid = typeof params?.sessionId === 'string' && params.sessionId.trim() !== '' ? params.sessionId.trim() : sessionId
      if (targetSid === '') return null
      if (!serverCapabilities.has('dag-fork')) return null
      const res = await sendRpc({
        type: 'session.graph',
        sessionId: targetSid,
        ...(params?.branchFilter ? { branchFilter: params.branchFilter } : {}),
      }, 15000)
      if (!res || typeof res !== 'object' || !Array.isArray(res.nodes) || !Array.isArray(res.branches)) {
        return null
      }
      return res
    }

    function sessionBodies(params) {
      const targetSid = typeof params?.sessionId === 'string' && params.sessionId.trim() !== '' ? params.sessionId.trim() : sessionId
      if (targetSid === '') return Promise.reject(new Error('当前没有可用会话'))
      return sendRpc({
        type: 'session.bodies',
        sessionId: targetSid,
        selectors: params.selectors,
        ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      }, 30000)
    }

    function synthesizeBranch(params) {
      const targetSid = typeof params?.sessionId === 'string' && params.sessionId.trim() !== '' ? params.sessionId.trim() : sessionId
      if (targetSid === '') return Promise.reject(new Error('当前没有可用会话'))
      return sendRpc({
        type: 'branch.synthesize',
        sessionId: targetSid,
        requestId: params.requestId || `desk-synth-${Date.now().toString(36)}-${++synthSeq}`,
        expectedEpoch: epoch,
        sourceBranch: params.sourceBranch,
        sourceSeqs: params.sourceSeqs,
        targetBranch: params.targetBranch,
        summary: params.summary,
        ...(Array.isArray(params.evidenceRefs) ? { evidenceRefs: params.evidenceRefs } : {}),
      }, 30000)
    }

    function canvasLayoutGet(params) {
      if (!serverCapabilities.has('canvas-layout')) return Promise.resolve(null)
      return sendRpc({
        type: 'canvas.layout.get',
        workspaceKey: params.workspaceKey,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      }, 15000)
    }

    function canvasLayoutPatch(params) {
      if (!serverCapabilities.has('canvas-layout')) return Promise.resolve(null)
      return sendRpc({
        type: 'canvas.layout.patch',
        workspaceKey: params.workspaceKey,
        ...(typeof params.expectedUpdatedAtMs === 'number' ? { expectedUpdatedAtMs: params.expectedUpdatedAtMs } : {}),
        ops: params.ops,
      }, 15000)
    }

    function canvasLayoutReset(params) {
      if (!serverCapabilities.has('canvas-layout')) return Promise.resolve(null)
      return sendRpc({
        type: 'canvas.layout.reset',
        workspaceKey: params.workspaceKey,
        scope: params.scope,
      }, 15000)
    }

    async function resolveBranchDrift(params) {
      if (!serverCapabilities.has('workspace-drift')) {
        throw new OwnerV2RpcError('unsupported-capability', '服务端未启用 workspace-drift 能力')
      }
      const targetSid = typeof params?.sessionId === 'string' && params.sessionId.trim() !== '' ? params.sessionId.trim() : sessionId
      return sendRpc({
        type: 'branch.drift.resolve',
        ...(targetSid !== '' ? { sessionId: targetSid } : {}),
        branchId: params.branchId,
        action: params.action,
        ...(typeof params.createWorktree === 'boolean' ? { createWorktree: params.createWorktree } : {}),
        ...(typeof params.reason === 'string' && params.reason.trim() !== '' ? { reason: params.reason.trim() } : {}),
      }, 60000)
    }

    async function cleanupBranchWorktree(params) {
      if (!serverCapabilities.has('workspace-drift')) {
        throw new OwnerV2RpcError('unsupported-capability', '服务端未启用 workspace-drift 能力')
      }
      const targetSid = typeof params?.sessionId === 'string' && params.sessionId.trim() !== '' ? params.sessionId.trim() : sessionId
      return sendRpc({
        type: 'branch.worktree.cleanup',
        ...(targetSid !== '' ? { sessionId: targetSid } : {}),
        branchId: params.branchId,
      }, 30000)
    }

    async function draftPropose(params) {
      if (!serverCapabilities.has('draft-cards')) {
        throw new OwnerV2RpcError('unsupported-capability', '服务端未启用 draft-cards 能力')
      }
      const targetSid = typeof params?.sessionId === 'string' && params.sessionId.trim() !== '' ? params.sessionId.trim() : sessionId
      if (targetSid === '') throw new OwnerV2RpcError('bad-request', '当前无活跃会话，无法起草方案')
      return sendRpc({
        type: 'draft.propose',
        sessionId: targetSid,
        requestId: randomUUID(),
        expectedEpoch: epoch,
        goal: params.goal,
        ...(params.contextHint ? { contextHint: params.contextHint } : {}),
        ...(params.workspaceKey ? { workspaceKey: params.workspaceKey } : {}),
        ...(params.sourceBranch ? { sourceBranch: params.sourceBranch } : {}),
        ...(params.atSeq !== undefined ? { atSeq: params.atSeq } : {}),
      }, 60000)
    }

    async function draftConfirm(params) {
      if (!serverCapabilities.has('draft-cards')) {
        throw new OwnerV2RpcError('unsupported-capability', '服务端未启用 draft-cards 能力')
      }
      const targetSid = typeof params?.sessionId === 'string' && params.sessionId.trim() !== '' ? params.sessionId.trim() : sessionId
      if (targetSid === '') throw new OwnerV2RpcError('bad-request', '当前无活跃会话，无法确认草案')
      return sendRpc({
        type: 'draft.confirm',
        sessionId: targetSid,
        requestId: randomUUID(),
        expectedEpoch: epoch,
        nodeId: params.nodeId,
        ...(params.workspaceKey ? { workspaceKey: params.workspaceKey } : {}),
        ...(params.forkMode ? { forkMode: params.forkMode } : {}),
        ...(params.promptOverride ? { promptOverride: params.promptOverride } : {}),
      }, 30000)
    }

    async function draftDismiss(params) {
      if (!serverCapabilities.has('draft-cards')) {
        throw new OwnerV2RpcError('unsupported-capability', '服务端未启用 draft-cards 能力')
      }
      return sendRpc({
        type: 'draft.dismiss',
        nodeId: params.nodeId,
        ...(params.workspaceKey ? { workspaceKey: params.workspaceKey } : {}),
        ...(params.reason ? { reason: params.reason } : {}),
      }, 15000)
    }

    async function lineageImpact(params = undefined) {
      if (!serverCapabilities.has('lineage-canvas')) return null
      return sendRpc({
        type: 'lineage.impact',
        ...(params?.taskId ? { taskId: params.taskId } : {}),
        ...(params?.workspaceKey ? { workspaceKey: params.workspaceKey } : {}),
        ...(params?.currentParams ? { currentParams: params.currentParams } : {}),
      }, 20000)
    }

    async function lineageRecompute(params) {
      if (!serverCapabilities.has('lineage-canvas')) {
        throw new OwnerV2RpcError('unsupported-capability', '服务端未启用 lineage-canvas 能力')
      }
      return sendRpc({
        type: 'lineage.recompute',
        target: params.target,
        command: params.command,
        ...(params.taskId ? { taskId: params.taskId } : {}),
        ...(typeof params.keepIsolated === 'boolean' ? { keepIsolated: params.keepIsolated } : {}),
        ...(typeof params.timeoutMs === 'number' ? { timeoutMs: params.timeoutMs } : {}),
      }, Math.min(300000, (typeof params.timeoutMs === 'number' ? params.timeoutMs : 120000) + 15000))
    }

    function close() {
      if (closing) return
      closing = true
      try { socket.destroy() } catch { /* already closed */ }
    }

    async function setup() {
      const hello = await sendRpc({
        type: 'hello',
        major: OWNER_V2_MAJOR,
        minor: OWNER_V2_MINOR,
        capabilities: REQUIRED_CAPABILITIES,
      }, 8000)
      if (!hello || typeof hello !== 'object' || hello.major !== OWNER_V2_MAJOR) {
        throw new Error('Owner v2 握手响应无效')
      }
      const caps = new Set<string>(Array.isArray(hello.capabilities) ? hello.capabilities : [])
      serverCapabilities = caps
      const missing = REQUIRED_CAPABILITIES.filter((c) => !caps.has(c))
      if (missing.length > 0) throw new Error(`Owner v2 服务端缺少能力：${missing.join(', ')}`)
      epoch = Number(hello.epoch)
      const saved = cursorByDataRoot.get(dataRoot)

      // 当前会话：persona 查询最有权威（包括双频道切到 priestess 后的 currentSessionId）。
      try {
        const persona = await sendRpc({ type: 'domain.query', what: 'persona' }, 8000)
        const sid = persona?.data?.currentSessionId
        if (typeof sid === 'string' && sid !== '') sessionId = sid
      } catch { /* unavailable persona store => fall back below */ }
      if (sessionId === '' && Array.isArray(hello.visibleSessions) && hello.visibleSessions.length > 0) {
        sessionId = String(hello.visibleSessions[0])
      }

      const snap = await sendRpc({ type: 'snapshot' }, 8000)
      if (snap && typeof snap === 'object') {
        if (typeof snap.epoch === 'number' && snap.epoch !== epoch) epoch = snap.epoch
        const currentSnap = Array.isArray(snap.sessions) ? snap.sessions.find((s) => s && s.sessionId === sessionId) : null
        if (currentSnap && typeof currentSnap.activeTurnId === 'string' && currentSnap.activeTurnId !== '') {
          activeTurnId = currentSnap.activeTurnId
        }
        const anyActive = Array.isArray(snap.sessions) && snap.sessions.some((s) => s && s.activeTurnId)
        applySnapshot(snap, true)
        phase = approvals.size > 0 ? 'awaiting-approval' : (anyActive ? 'running' : 'idle')
      }
      const savedValid = saved !== undefined
        && saved.epoch === epoch
        && Number.isFinite(saved.cursor)
        && saved.cursor >= Number(hello.retentionFloor || 0)
        && saved.cursor <= Number(hello.highWaterSeq || 0)
      const startSeq = savedValid ? saved.cursor : Number(snap && snap.cursorSeq) || 0
      cursor = startSeq
      cursorByDataRoot.set(dataRoot, { epoch, cursor })
      synced = false
      await sendRpc({ type: 'subscribe', afterSeq: startSeq, expectedEpoch: epoch }, 8000)
      await new Promise<void>((resolveSync, rejectSync) => {
        if (synced) { resolveSync(); return }
        const timer = setTimeout(() => rejectSync(new Error('等待 synced 超时')), 10000)
        syncedWaiters.push(() => { clearTimeout(timer); resolveSync() })
      }).catch(() => { /* synced 可能已到但回调关闭；不因超时丢弃已建立订阅 */ })
    }

    socket.once('connect', async () => {
      socket.on('error', () => { /* close 收尾；此处避免未捕获 error 事件 */ })
      socket.on('data', lineParser(handleFrame, () => emitError('bad-request', '服务端发来非法 JSON 行')))
      socket.on('close', () => {
        for (const p of rpcPending.values()) { clearTimeout(p.timer); p.reject(new Error('连接已关闭')) }
        rpcPending.clear()
        if (!settled) {
          settled = true
          reject(new Error('Owner v2 握手完成前连接关闭'))
          return
        }
        if (ready && !closeNotified && !closing) {
          closeNotified = true
          try { onClose() } catch { /* observer error */ }
        }
      })
      try {
        await setup()
        if (settled) return
        settled = true
        ready = true
        resolve({
          sendPrompt,
          steer,
          forkSession,
          sessionGraph,
          sessionBodies,
          synthesizeBranch,
          canvasLayoutGet,
          canvasLayoutPatch,
          canvasLayoutReset,
          resolveBranchDrift,
          cleanupBranchWorktree,
          lineageImpact,
          lineageRecompute,
          draftPropose,
          draftConfirm,
          draftDismiss,
          answer: (callId, input, options) => { void answerApproval(callId, input, options) },
          status,
          query,
          mutate,
          purgeHistory: async args => (await sendRpc({type:'domain.mutate',op:'sessions.purge',args},120000)).data,
          abort,
          close,
          socket,
          getSessionId: () => sessionId,
          getEpoch: () => epoch,
          getCapabilities: () => [...serverCapabilities],
        })
      } catch (err) {
        if (!settled) {
          settled = true
          reject(err instanceof Error ? err : new Error(String(err)))
        }
        try { socket.destroy() } catch { /* ignore */ }
      }
    })
    socket.once('error', (err) => {
      if (!ready && !settled) {
        settled = true
        reject(err)
      }
    })
  })
}

function __resetCursorMemoryForTests() { cursorByDataRoot.clear() }

export {
  OWNER_V2_ENDPOINT_FILE,
  OWNER_V2_MAJOR,
  OWNER_V2_MINOR,
  REQUIRED_CAPABILITIES,
  OwnerV2RpcError,
  encode,
  lineParser,
  reconnectDelayMs,
  readEndpoint,
  connectOwnerV2,
  __resetCursorMemoryForTests,
}
