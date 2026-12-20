/**
 * 后台挂起动作卡与未授权事件共享数据结构契约（叶子类型模块，
 * 消除 `src/runtime/background-actors.ts <-> src/exploration/*` 循环依赖）。
 */
export interface BackgroundActionCard {
  cardId: string
  taskId: string
  sessionId: string
  tool: string
  capabilities: readonly string[]
  reason: string
  phase: 'blocked'
  createdAtMs: number
}

export interface BackgroundUnauthorizedEvent {
  sessionId: string
  callId: string
  tool: string
  capabilities: readonly string[]
  reason: string
  decisionKind: 'ask' | 'deny'
}
