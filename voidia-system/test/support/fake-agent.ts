/** Shared fake agent fixtures for CLI/runtime command tests. */

export interface CountingFakeAgent {
  status: string
  followup(msg: unknown): void
  session: { id: string; append(type: string, data: unknown): void }
}

export interface CountingFakeState {
  agent: CountingFakeAgent
  followups: number
}

/** 宿主命令测试用：只计 followup 次数，session append 不写事件。 */
export function makeCountedFakeAgent(id: string): CountingFakeState {
  const state = { followups: 0, agent: undefined as unknown as CountingFakeAgent } as CountingFakeState
  state.agent = {
    status: 'idle',
    followup(): void { state.followups += 1 },
    session: { id, append(): void { /* 宿主命令不写会话事件 */ } },
  }
  return state
}

export interface FollowupRecord {
  id: string
  msg: unknown
}

export interface FollowupAgent {
  status: string
  followup(msg: unknown): void
}

/** /resume、/new 等命令测试用：按 session id 记录 followup 载荷。 */
export function makeFollowupAgent(id: string, record: FollowupRecord[]): FollowupAgent {
  return {
    status: 'idle',
    followup(msg: unknown): void { record.push({ id, msg }) },
  }
}
