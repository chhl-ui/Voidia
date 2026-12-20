/**
 * Owner Protocol v2.1 → renderer 的直出推送契约（v2 原生帧，不再适配成旧 renderer 的 v1 形状）。
 *
 * - event:   durable 事件原样信封（kind = ev.kind，payload = ev.payload）
 * - delta:   ephemeral 文本增量
 * - ui:      ephemeral UI 负载（payload.type = tool.call / run.progress / action.card …）
 * - status:  客户端根据事件派生的相位（非服务端帧）
 * - approval.request / approval.resolved：snapshot / approval.pending 派生的审批记录
 * - query.result / owner/mutate.result / error / host：RPC 回执与客户端本地提示
 */

export type OwnerPhase = 'idle' | 'running' | 'awaiting-approval'

export interface V2EventPush {
  type: 'event'
  kind: string
  eventSeq: number
  sessionId?: string
  branchId?: string
  turnId?: string
  createdAtMs?: number
  payload: Record<string, unknown>
}

export interface V2DeltaPush {
  type: 'delta'
  text: string
  sessionId?: string
  branchId?: string
  turnId?: string
}

export interface V2UiPush {
  type: 'ui'
  sessionId?: string
  branchId?: string
  turnId?: string
  payload: Record<string, unknown>
}

export interface V2StatusPush {
  type: 'status'
  phase: OwnerPhase
}

export interface V2ApprovalRequestPush {
  type: 'approval.request'
  approvalId: string
  callId: string
  tool: string
  capabilities: string[]
  reason: string
  decisionSummary?: unknown
}

export interface V2ApprovalResolvedPush {
  type: 'approval.resolved'
  approvalId: string
  callId: string
}

export interface V2QueryResultPush {
  type: 'query.result'
  id: string
  what: string
  ok: boolean
  data?: unknown
  error?: { code: string; message: string }
}

export interface V2MutateResultPush {
  type: 'owner/mutate.result'
  id: string
  op: string
  ok: boolean
  data?: unknown
  receipt?: string
  error?: { code: string; message: string }
}

export interface V2ErrorPush {
  type: 'error'
  code: string
  message: string
}

export interface V2HostPush {
  type: 'host'
  text: string
}

export type V2Push =
  | V2EventPush
  | V2DeltaPush
  | V2UiPush
  | V2StatusPush
  | V2ApprovalRequestPush
  | V2ApprovalResolvedPush
  | V2QueryResultPush
  | V2MutateResultPush
  | V2ErrorPush
  | V2HostPush
