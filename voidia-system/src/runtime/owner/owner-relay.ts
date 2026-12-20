/** 只供 owner 通道使用。桌面请求携带会话和任务快照，换频道或绑定变化时拒绝旧操作。 */
import type { Ledger, TaskId } from '../../ledger/index.ts'
import { MAX_CHECKPOINT_LIST } from '../../ledger/ledger-schema.ts'
import { mutateError, optionalStr, requireBool, requireStr } from './owner-mutate-args.ts'
import type { OwnerMutateDeps } from './owner-mutate-types.ts'

const OWNER = { kind: 'owner' } as const

export function createBoundTask(ledger: Ledger, sid: string, objective: string) {
  if (ledger.taskForSession(sid)) throw mutateError('conflict', '当前会话已有任务，请刷新后继续')
  const created = ledger.create(OWNER, {
    title: objective.length > 60 ? `${objective.slice(0, 60)}…` : objective,
    objective,
    acceptance: { kind: 'owner-confirm' },
  })
  const active = ledger.activate(OWNER, { id: created.id, revision: created.revision })
  return ledger.bindSession(OWNER, { id: active.id, revision: active.revision }, sid)
}

export function checkBackgroundTarget(
  deps: OwnerMutateDeps, args: Record<string, unknown>, jobId: string, action: 'cancel' | 'resume',
) {
  if (args.sessionId === undefined) return
  const sid = deps.currentSessionId()
  const job = deps.backgroundActors?.get(jobId)
  if (!sid || args.sessionId !== sid || job?.parentSessionId !== sid) {
    throw mutateError('conflict', '会话或作业已变化，请刷新后重试')
  }
  if (action === 'resume') {
    const task = deps.ledger?.taskForSession(sid)
    if (task?.id !== job.taskId || (task.phase !== 'active' && task.phase !== 'blocked')) {
      throw mutateError('conflict', '当前任务无法恢复接力，请检查任务状态')
    }
    if (job.actionCard?.cardId !== args.cardId || !!job.actionCard !== (args.approveActionCard === true)) {
      throw mutateError('conflict', '审批请求已变化，请重新核对权限')
    }
  }
}

export function submitOwnerRelay(deps: OwnerMutateDeps, ledger: Ledger, args: Record<string, unknown>) {
  if (!deps.backgroundActors) throw mutateError('unavailable', '后台 Actor 池未配置')
  const prompt = requireStr(args, 'prompt')
  const explicitTaskId = optionalStr(args, 'taskId')
  const create = args.createTask !== undefined && requireBool(args, 'createTask')
  const sid = deps.currentSessionId()
  const scoped = args.sessionId !== undefined
  if (!sid || ((create || scoped) && args.sessionId !== sid)) {
    throw mutateError('conflict', '会话已切换，请重新打开长程接力')
  }
  const bound = ledger.taskForSession(sid)
  if (create && (bound || explicitTaskId)) throw mutateError('conflict', '已有任务，请刷新后继续')
  if (scoped && !create && (!bound || bound.id !== explicitTaskId)) {
    throw mutateError('conflict', '当前会话的任务已变化，请刷新后重试')
  }
  const target = explicitTaskId ? ledger.get(explicitTaskId as TaskId) : bound
  if (!create && !target) throw mutateError('bad-request', '需要一个已激活的任务')
  if (target && target.phase !== 'active') throw mutateError('bad-request', '请先将任务恢复为进行中')
  const { maxEpochs, hardConstraints } = args
  if (maxEpochs !== undefined && (typeof maxEpochs !== 'number' || !Number.isInteger(maxEpochs) || maxEpochs < 1 || maxEpochs > 32)) {
    throw mutateError('bad-request', '接力上限须为 1 到 32 的整数')
  }
  if (hardConstraints !== undefined && (!Array.isArray(hardConstraints)
    || hardConstraints.some(c => typeof c !== 'string' || !c.trim()))) {
    throw mutateError('bad-request', '每条约束都需要填写内容')
  }
  const objective = target?.objective.trim() || prompt
  const constraints: string[] = (hardConstraints ?? []).map((c: string) => c.trim())
  if (scoped || hardConstraints === undefined) constraints.unshift(objective)
  const existing = target && ledger.latestCheckpoint(target.id)
  if (new Set([...(existing?.hardConstraints ?? []), ...constraints]).size > MAX_CHECKPOINT_LIST) {
    throw mutateError('bad-request', `含目标和已有约束最多 ${MAX_CHECKPOINT_LIST} 条`)
  }
  const task = target ?? createBoundTask(ledger, sid, prompt)
  return deps.backgroundActors.submitRelay({
    taskId: task.id, prompt, parentSessionId: sid, hardConstraints: [...new Set(constraints)],
    ...(maxEpochs === undefined ? {} : { maxEpochs }),
  })
}
