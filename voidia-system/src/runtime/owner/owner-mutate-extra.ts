/**
 * Owner v2 直操的补充处理器（`owner-mutate.ts` 的 default 分支委托到这里）。
 *
 * 单独成文件的原因：`owner-mutate.ts` 在 AB10 行数门禁里是冻结存量（只许降不许涨），
 * 而桌面端补齐 `/task-approve` `/budget` `/step-*` `/skill eval|reject|restore`
 * `/sandbox` `/intent cancel` `/clock` `/sessions prune` `/dispatch --bg` `/verify-clean`
 * 需要新的直操入口。参数校验与回执风格与主干一致：固定 `{ kind: 'owner' }` actor，
 * 绝不进入模型工具面。
 */
import { join } from 'node:path'
import type { TaskId, TaskSnapshot } from '../../ledger/index.ts'
import type { SkillSnapshot } from '../../skills/index.ts'
import type {
  OwnerMutateRequest,
  OwnerMutateResultPush,
} from '../owner-protocol.ts'
import { ownerMutateResultPush } from '../owner-protocol.ts'
import { listSessions } from '../cognition/session-table.ts'
import { parsePruneDays, resolveRetentionDays, summarizeSessions } from '../cognition/session-retention.ts'
import { mutateError, optionalStr, requireStr, resolveRevision } from './owner-mutate-args.ts'
import { purgeOwnerSessions } from './owner-purge.ts'
import type { OwnerMutateCommit, OwnerMutateDeps } from './owner-mutate-types.ts'
import { policyModePayloadForSandboxMode } from '../native/policy-mode.ts'
import { handleOwnerMutatePolicy } from './owner-mutate-policy.ts'

export type { OwnerMutateCommit } from './owner-mutate-types.ts'

const OWNER = { kind: 'owner' } as const

const SANDBOX_MODE_ALIAS: Record<string, 'read-only' | 'workspace-write' | 'danger-full-access'> = {
  view: 'read-only',
  'read-only': 'read-only',
  仅可查看: 'read-only',
  edit: 'workspace-write',
  'workspace-write': 'workspace-write',
  工作区内修改: 'workspace-write',
  full: 'danger-full-access',
  'danger-full-access': 'danger-full-access',
  完全权限: 'danger-full-access',
}

const SKILL_VERDICTS = ['adopt', 'reject', 'needs-work'] as const

function requireTask(deps: OwnerMutateDeps, rawId: unknown): TaskSnapshot {
  if (typeof rawId !== 'string' || rawId.trim() === '') {
    throw mutateError('bad-request', '缺少非空字符串参数 args.taskId')
  }
  const ledger = deps.ledger
  if (ledger === undefined) throw mutateError('unavailable', '未配置任务账本')
  let snap: TaskSnapshot | null | undefined
  try {
    snap = ledger.get(rawId.trim() as TaskId)
  } catch (error) {
    throw mutateError('bad-request', `任务不存在：${rawId}（${error instanceof Error ? error.message : String(error)}）`)
  }
  if (snap === null || snap === undefined) throw mutateError('bad-request', `任务不存在：${rawId}`)
  return snap
}

function requireSkill(deps: OwnerMutateDeps, rawId: unknown): SkillSnapshot {
  if (typeof rawId !== 'string' || rawId.trim() === '') {
    throw mutateError('bad-request', '缺少非空字符串参数 args.skillId')
  }
  if (deps.skills === undefined) throw mutateError('unavailable', '技能库未配置')
  const snap = deps.skills.get(rawId.trim() as never)
  if (snap === undefined) throw mutateError('bad-request', `技能不存在：${rawId}`)
  return snap
}

function positiveInt(raw: unknown, name: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw mutateError('bad-request', `args.${name} 必须是正整数`)
  }
  return raw
}

export async function handleOwnerMutateExtra(
  req: OwnerMutateRequest,
  args: Record<string, unknown>,
  deps: OwnerMutateDeps,
  commit: OwnerMutateCommit,
): Promise<OwnerMutateResultPush | undefined> {
  switch (req.op) {
    case 'task.approve': {
      const ledger = deps.ledger
      if (ledger === undefined) throw mutateError('unavailable', '未配置任务账本')
      const sid = deps.currentSessionId()
      if (args.sessionId !== undefined && args.sessionId !== sid) {
        throw mutateError('conflict', '当前会话已切换，请重新确认草稿')
      }
      const explicit = optionalStr(args, 'taskId')
      const pointed = explicit ?? (sid === '' ? undefined : deps.draftTaskForSession?.(sid))
      if (pointed === undefined || pointed === '') {
        throw mutateError('bad-request', '本会话没有待批准的任务。用法：/task-approve <taskId>')
      }
      const cur = requireTask(deps, pointed)
      if (cur.phase !== 'draft') {
        throw mutateError('bad-request', `任务 ${cur.id} 处于 '${cur.phase}'，不是 draft，无需批准`)
      }
      if (sid.trim() === '') throw mutateError('bad-request', 'task.approve 需要非空会话')
      const bound = ledger.bindSession(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) }, sid)
      const active = ledger.activate(OWNER, { id: bound.id, revision: bound.revision })
      return commit(
        req,
        'tasks',
        { task: active, sessionId: sid },
        { task: active, sessionId: sid },
        `已批准任务 ${active.id}（${active.phase}），已绑定本会话`,
      )
    }
    case 'task.budget': {
      const ledger = deps.ledger
      if (ledger === undefined) throw mutateError('unavailable', '未配置任务账本')
      const explicit = optionalStr(args, 'taskId')
      const bound = explicit === undefined ? ledger.taskForSession(deps.currentSessionId()) : undefined
      const targetId = explicit ?? bound?.id
      if (targetId === undefined) throw mutateError('bad-request', '本会话没有进行中的任务，请显式给 taskId')
      const cur = requireTask(deps, targetId)
      const budget = args.budget
      if (budget === null || typeof budget !== 'object' || Array.isArray(budget)) {
        throw mutateError('bad-request', 'args.budget 必须是 JSON 对象')
      }
      const next = ledger.setBudget({ id: cur.id, revision: resolveRevision(args, cur.revision) }, budget as never)
      return commit(req, 'tasks', { task: next }, { task: next }, `任务「${next.title}」(${next.id}) 预算已更新 (rev=${next.revision})`)
    }
    case 'task.retry-step': {
      const ledger = deps.ledger
      if (ledger === undefined) throw mutateError('unavailable', '未配置任务账本')
      const cur = requireTask(deps, requireStr(args, 'taskId'))
      const stepNo = positiveInt(args.stepNo, 'stepNo')
      ledger.retryUnknownStep(OWNER, cur.id, stepNo)
      const next = requireTask(deps, cur.id)
      return commit(req, 'tasks', { task: next }, { task: next }, `任务 ${cur.id} 步骤 ${stepNo} 已重开（unknown → started）`)
    }
    case 'task.end-step': {
      const ledger = deps.ledger
      if (ledger === undefined) throw mutateError('unavailable', '未配置任务账本')
      const cur = requireTask(deps, requireStr(args, 'taskId'))
      const stepNo = positiveInt(args.stepNo, 'stepNo')
      const status = args.status
      if (status !== 'succeeded' && status !== 'failed') {
        throw mutateError('bad-request', 'args.status 必须是 succeeded 或 failed')
      }
      ledger.endStep(OWNER, cur.id, stepNo, { status })
      const next = requireTask(deps, cur.id)
      return commit(req, 'tasks', { task: next }, { task: next }, `任务 ${cur.id} 步骤 ${stepNo} 已结束（${status}）`)
    }
    case 'task.verify-clean': {
      if (deps.verifyClean === undefined) throw mutateError('unavailable', 'Clean-Room 盲验未配置')
      const raw = optionalStr(args, 'raw') ?? ''
      const outcome = await deps.verifyClean({ raw, sessionId: deps.currentSessionId() })
      if (!outcome.ok) throw mutateError(outcome.code, outcome.message)
      const data = {
        taskId: outcome.taskId,
        verdict: outcome.result.verdict,
        sessionId: outcome.result.sessionId,
        reproVerified: outcome.result.reproVerified,
        evidenceCount: outcome.result.evidenceCount,
        summary: outcome.result.summary,
        ruling: outcome.ruling,
        task: outcome.task,
      }
      const receipt = outcome.messages.join('\n').slice(0, 1500)
      return commit(req, 'tasks', { task: outcome.task, verifyClean: data }, data, receipt)
    }
    case 'skill.eval': {
      if (deps.skills === undefined) throw mutateError('unavailable', '技能库未配置')
      const cur = requireSkill(deps, requireStr(args, 'skillId'))
      const verdict = args.verdict
      if (typeof verdict !== 'string' || !(SKILL_VERDICTS as readonly string[]).includes(verdict)) {
        throw mutateError('bad-request', 'args.verdict 必须是 adopt / reject / needs-work')
      }
      const basis = requireStr(args, 'basis')
      const skill = deps.skills.evaluate(
        OWNER,
        { id: cur.id, revision: resolveRevision(args, cur.revision) },
        { verdict: verdict as (typeof SKILL_VERDICTS)[number], basis },
      )
      return commit(req, 'skills', { skill }, { skill }, `已记录评估「${skill.title}」→ ${verdict}（相位仍是 ${skill.phase}）`)
    }
    case 'skill.reject':
    case 'skill.restore': {
      if (deps.skills === undefined) throw mutateError('unavailable', '技能库未配置')
      const cur = requireSkill(deps, requireStr(args, 'skillId'))
      const reason = requireStr(args, 'reason')
      const ref = { id: cur.id, revision: resolveRevision(args, cur.revision) }
      const skill = req.op === 'skill.reject'
        ? deps.skills.reject(OWNER, ref, reason)
        : deps.skills.restore(OWNER, ref, reason)
      const verb = req.op === 'skill.reject' ? '已拒绝' : '已恢复'
      return commit(req, 'skills', { skill }, { skill }, `${verb}「${skill.title}」（${skill.phase}）：${reason}`)
    }
    case 'sandbox.set': {
      const sid = deps.currentSessionId()
      if (sid.trim() === '') throw mutateError('bad-request', '当前没有可用会话')
      const rawMode = requireStr(args, 'mode')
      const mode = SANDBOX_MODE_ALIAS[rawMode] ?? SANDBOX_MODE_ALIAS[rawMode.toLowerCase()]
      if (mode === undefined) throw mutateError('bad-request', `未知沙箱档位 ${rawMode}；用法：/sandbox <view|edit|full>`)
      const session = deps.agents?.get?.(sid)?.session
      if (session?.append === undefined) throw mutateError('unavailable', '当前会话不支持切换沙箱档位（无活跃会话对象）')
      session.append('policyMode', policyModePayloadForSandboxMode(mode))
      const payload = { sessionId: sid, mode }
      return commit(req, 'security', payload, payload, `会话 ${sid} 沙箱档位已切到 ${mode}（fs 工具立即生效）`)
    }
    case 'intent.cancel': {
      if (deps.memory === undefined) throw mutateError('unavailable', '记忆库未配置')
      const key = requireStr(args, 'intentId')
      const all = deps.memory.listIntents()
      const hit = all.find((r) => r.intentId === key) ?? all.find((r) => r.intentId.startsWith(key))
      if (hit === undefined) throw mutateError('bad-request', `未找到意图 ${key}`)
      deps.memory.cancelIntent({ actor: 'owner', intentId: hit.intentId })
      return commit(req, 'memory', { intentId: hit.intentId }, { intentId: hit.intentId, action: hit.action }, `已取消意图 ${hit.intentId}：${hit.action}`)
    }
    case 'bg.submit': {
      const ledger = deps.ledger
      if (ledger === undefined) throw mutateError('unavailable', '未配置任务账本')
      if (deps.backgroundActors === undefined) throw mutateError('unavailable', '后台 Actor 池未配置')
      const gate = deps.costBlocked?.()
      if (gate !== undefined) throw mutateError('conflict', gate)
      const prompt = requireStr(args, 'prompt')
      const explicitTaskId = optionalStr(args, 'taskId')
      const sid = deps.currentSessionId()
      if (sid.trim() === '') throw mutateError('bad-request', 'bg.submit 需要非空会话')
      let target: TaskSnapshot
      if (explicitTaskId !== undefined) {
        target = requireTask(deps, explicitTaskId)
        if (target.phase !== 'active') {
          throw mutateError('bad-request', `任务 ${target.id} 当前处于 '${target.phase}'，必须是 'active'`)
        }
      } else {
        const bound = ledger.taskForSession(sid)
        if (bound !== undefined) {
          if (bound.phase !== 'active') {
            throw mutateError('bad-request', `当前会话绑定任务 ${bound.id} 处于 '${bound.phase}'，请先恢复 active 或显式传 taskId`)
          }
          target = bound
        } else {
          const created = ledger.create(OWNER, {
            title: prompt.length > 60 ? `${prompt.slice(0, 60)}…` : prompt,
            objective: prompt,
            acceptance: { kind: 'owner-confirm' },
          })
          target = ledger.activate(OWNER, { id: created.id, revision: created.revision })
        }
      }
      const job = deps.backgroundActors.submit({ taskId: target.id, prompt, parentSessionId: sid })
      return commit(
        req,
        'background',
        { job },
        { job },
        `已提交后台任务：job=${job.jobId} · task=${job.taskId} · session=${job.sessionId}（状态：${job.status}）`,
      )
    }
    case 'clock.run': {
      const mode = optionalStr(args, 'mode') ?? 'status'
      if (mode === 'log') {
        let records: ReturnType<NonNullable<OwnerMutateDeps['auditLog']>['query']> = []
        if (deps.auditLog !== undefined) {
          try { records = deps.auditLog.query({ kinds: ['clock.fired'], limit: 10 }) } catch { records = [] }
        } else {
          throw mutateError('unavailable', '审计日志未配置，读不到时钟历史')
        }
        const lines: string[] = []
        for (const r of records) {
          const event = r.event as unknown
          if (event === null || typeof event !== 'object') continue
          const e = event as { kind?: unknown; reasonKind?: unknown; text?: unknown }
          if (e.kind !== 'clock.fired') continue
          const reasonKind = typeof e.reasonKind === 'string' ? e.reasonKind : '?'
          const text = typeof e.text === 'string' ? e.text : ''
          lines.push(`${new Date(r.ts).toLocaleString()} · ${reasonKind} — ${text}`)
        }
        const receipt = lines.length === 0 ? '还没有主动开口的记录' : lines.join('\n')
        return ownerMutateResultPush(req.id, req.op, { mode, lines }, receipt)
      }
      if (deps.clock === undefined) throw mutateError('unavailable', '时钟未启用（VOIDIA_CLOCK=off 或上下文未提供）')
      if (mode === 'tick') {
        const fired = await deps.clock.tick()
        const lines = fired.length === 0
          ? ['这一次没有可投递的到期项（或刚被节流/闸门挡住）']
          : fired.map((r) => `已投递：${r.kind} — ${r.text}`)
        return ownerMutateResultPush(req.id, req.op, { mode, fired }, lines.join('\n'))
      }
      const s = deps.clock.stats()
      const lines = [
        `时钟：tick ${s.ticks} · 开口 ${s.fired} · 跳过 ${s.skipped} · 连续未回应 ${s.unanswered}`,
        `失败 ${s.failures}${s.stopped ? '（已自停，重启进程恢复）' : ''}`,
        `上次开口：${s.lastFiredAtMs === null ? '从未' : new Date(s.lastFiredAtMs).toLocaleString()}`,
        ...(s.lastReason === null ? [] : [`上次理由：${s.lastReason.kind} — ${s.lastReason.text}`]),
      ]
      return ownerMutateResultPush(req.id, req.op, { mode, stats: s }, lines.join('\n'))
    }
    case 'sessions.prune': {
      const dataRoot = deps.dataRoot
      if (dataRoot === undefined || dataRoot === '' || deps.memory === undefined || deps.auditLog === undefined || deps.agents?.get === undefined) {
        throw mutateError('unavailable', '会话清理服务未配置')
      }
      const policy = resolveRetentionDays()
      const rawDays = args.days === undefined ? undefined : String(args.days)
      const parsed = parsePruneDays(rawDays, policy.days)
      if ('error' in parsed) throw mutateError('bad-request', `${parsed.error}（用法：/sessions prune [天数] [--yes]）`)
      const entries = listSessions({
        sessionsRoot: join(dataRoot, 'dsh-home', 'sessions'),
        agents: deps.agents as never,
      })
      const usage = summarizeSessions(entries, Date.now(), parsed.days)
      if (usage.expired.length === 0) {
        return ownerMutateResultPush(
          req.id,
          req.op,
          { days: parsed.days, expired: [] },
          `没有超过 ${parsed.days} 天未写入的空闲会话可清理（共 ${usage.onDisk} 个磁盘会话，在用 ${usage.live} 个不参与）`,
        )
      }
      const plan = purgeOwnerSessions(deps, {
        ids: usage.expired,
        ...(args.confirm === true ? { confirm: true, fingerprint: args.fingerprint } : {}),
      })
      if (!plan.deleted) {
        return ownerMutateResultPush(
          req.id,
          req.op,
          { ...plan, days: parsed.days },
          `删除计划（未执行）：${usage.expired.length} 个会话超过 ${parsed.days} 天未写入（${plan.bytes}B；记忆级联 turns ${plan.turns} / facts ${plan.facts}）；确认执行：/sessions prune ${parsed.days} --yes`,
        )
      }
      return commit(req, 'memory', { count: plan.count }, plan, `按 ${parsed.days} 天保留期清理：删成 ${plan.count} 个会话`)
    }
    default:
      return await handleOwnerMutatePolicy(req, args, deps, commit as never)
  }
}
