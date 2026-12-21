/**
 * 所有者控制面板确定性直操处理器（`owner/mutate`，ADR-14 / P2-a）：
 *
 * 将控制面板发起的结构化直操（任务阶段、记忆钉住、专注静默、人格切换、技能采用/退役）
 * 以固定 `{ kind: 'owner' }` actor 原子写入对应 Store，并通过回调发出：
 * 1. `onPatch` → `state/patch`（单调 seq 增量状态同步）；
 * 2. `onReceipt` → Tier 2 `[owner-ui]` 同步回执（让后续对话感知状态变化）。
 *
 * 硬边界：本模块绝不向模型工具面注册任何入口。
 */
import { purgeOwnerSessions } from './owner-purge.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import { isAbsolute, join, resolve } from 'node:path'
import type { AuditLog } from '../../audit/index.ts'
import type { Authority } from '../../authority/index.ts'
import { isWithin, realpathBestEffort } from '../../authority/paths.ts'
import type { DeviceTwinRegistry } from '../../devices/index.ts'
import { ingestPathToKbAsync, type KbSourceTrust, type KbStore } from '../../kb/index.ts'
import type { Ledger, TaskId, TaskSnapshot } from '../../ledger/index.ts'
import type { MemoryStore } from '../../memory/index.ts'
import { correctFlow, forgetFlow } from '../../memory/forget-flow.ts'
import type { PersonaStore } from '../../persona/index.ts'
import type { PriestessNoteStore, SilenceBudget } from '../../proactive/index.ts'
import type { MetaAssetGraph, SkillId, SkillSnapshot, SkillStore } from '../../skills/index.ts'
import { sweepMetaAssetMetabolism } from '../evolution/rsi-diagnosis.ts'
import {
  promoteBranchArtifact,
  type ExplorationRunner,
  type ExplorationStore,
} from '../../exploration/index.ts'
import { checkBackgroundTarget, createBoundTask, submitOwnerRelay } from './owner-relay.ts'
import type { WorkspaceUndoService } from '../execution/workspace-undo.ts'
import type { EvolutionRuntimeResult } from '../boot/evolution-wiring.ts'
import type { EpisodeRecorder, EpisodeStore } from '../evolution/episode-recorder.ts'
import { captureSanitizedPrivateEpisodes } from '../evolution/episode-sanitize.ts'
import { findPromotableSkills, proposeSkillPromotion } from '../cognition/skill-meta-bridge.ts'
import { recordTaskOutcomeFeedback } from '../cognition/task-outcome-feedback.ts'
import { handleOwnerMutateExtra } from './owner-mutate-extra.ts'
import {
  approveL3PluginAsset, disableL3PluginAsset, runL3PluginFactory,
  type L3DraftRequest, type L3FactoryResult,
} from '../guards/l3-plugin-factory.ts'
import { validateL3PluginManifest } from '../guards/l3-plugin-contract.ts'
import type { MetaAssetInjection } from '../context/meta-asset-inject.ts'
import type { RouteController, RouteMode } from '../providers/route-controller.ts'
import type { PersonaChannelSwitchResult } from './persona-channels.ts'
import { listProfiles, readProfile, resolveProfile, writeProfile } from '../providers/model-profile.ts'
import type { McpRuntimeHandle } from '../boot/mcp-wiring.ts'
import { applyMcpPreset, listMcpPresets, removeMcpServer, toggleMcpServer, upsertMcpServer } from '../guards/mcp-registry.ts'
import {
  ownerMutateErrorPush, ownerMutateResultPush,
  type MutateErrorCode, type OwnerMutateRequest, type OwnerMutateResultPush, type StatePatchDomain,
} from '../owner-protocol.ts'

import { classifyCaughtError, mutateError, optionalStr, requireBool, requireStr, resolveRevision } from './owner-mutate-args.ts'
import type { OwnerMutateAgentRegistry, OwnerMutateDeps, OwnerMutatePatch } from './owner-mutate-types.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export type { OwnerMutateAgentRegistry, OwnerMutateDeps, OwnerMutatePatch } from './owner-mutate-types.ts'

const OWNER = { kind: 'owner' } as const

const VALID_EFFORTS = ['off', 'low', 'high', 'max'] as const
type EffortLevel = (typeof VALID_EFFORTS)[number]
const EFFORT_LABEL: Record<EffortLevel, string> = {
  off: '关闭',
  low: '轻量',
  high: '深度',
  max: '极限',
}

export function createOwnerMutate(
  deps: OwnerMutateDeps,
): (req: OwnerMutateRequest) => Promise<OwnerMutateResultPush> {
  const commit = (
    req: OwnerMutateRequest,
    domain: StatePatchDomain,
    patch: unknown,
    data: unknown,
    receipt: string,
  ): OwnerMutateResultPush => {
    const ts = Date.now()
    try {
      deps.onPatch?.({ domain, op: req.op, patch, receipt, ts })
    } catch (error) {
      console.error(`[voidia] owner-mutate onPatch failed: ${formatUnknownError(error)}`)
    }
    try {
      deps.onReceipt?.(deps.currentSessionId(), receipt)
    } catch (error) {
      console.error(`[voidia] owner-mutate onReceipt failed: ${formatUnknownError(error)}`)
    }
    return ownerMutateResultPush(req.id, req.op, data, receipt)
  }

  const requireLedger = (): Ledger => {
    if (deps.ledger === undefined) throw mutateError('unavailable', '未配置任务账本')
    return deps.ledger
  }

  const requireTask = (ledger: Ledger, taskId: string): TaskSnapshot => {
    const snap = ledger.get(taskId as TaskId)
    if (snap === null) throw mutateError('bad-request', `任务不存在：${taskId}`)
    return snap
  }

  const requireSkill = (skills: SkillStore, skillId: string): SkillSnapshot => {
    const snap = skills.get(skillId as SkillId)
    if (snap === undefined) throw mutateError('bad-request', `技能不存在：${skillId}`)
    return snap
  }

  return async (req: OwnerMutateRequest): Promise<OwnerMutateResultPush> => {
    const args = req.args ?? {}
    try {
      switch (req.op) {
        case 'task.activate': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.activate(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已激活 (active, rev=${task.revision})`)
        }
        case 'task.pause': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.pause(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已暂停 (paused, rev=${task.revision})`)
        }
        case 'task.resume': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.resume(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已恢复执行 (active, rev=${task.revision})`)
        }
        case 'task.unblock': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.unblock(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已由博士解除阻塞并恢复 active (rev=${task.revision})`)
        }
        case 'task.cancel': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.cancel(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          try { deps.episodeRecorder?.finalizeTaskOutcome(task.id, 'cancelled') } catch { /* 观测收敛失败不影响取消 */ }
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已取消 (cancelled, rev=${task.revision})`)
        }
        case 'task.accept': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const task = ledger.ownerAccept({ id: cur.id, revision: resolveRevision(args, cur.revision) })
          try { deps.metaAssetInjection?.recordTaskOutcome(task.id, true, deps.currentSessionId()) } catch { /* 归因失败不影响验收 */ }
          try { deps.episodeRecorder?.finalizeTaskOutcome(task.id, 'pass') } catch { /* 观测收敛失败不影响验收 */ }
          recordTaskOutcomeFeedback(deps, task.id, 'accept', `任务 ${task.id} 验收通过`)
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 已验收通过 (done, rev=${task.revision})`)
        }
        case 'task.reject': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const reason = requireStr(args, 'reason')
          const task = ledger.ownerReject({ id: cur.id, revision: resolveRevision(args, cur.revision) }, reason)
          try { deps.metaAssetInjection?.recordTaskOutcome(task.id, false, deps.currentSessionId()) } catch { /* 归因失败不影响驳回 */ }
          try { deps.episodeRecorder?.finalizeTaskOutcome(task.id, 'fail') } catch { /* 观测收敛失败不影响驳回 */ }
          recordTaskOutcomeFeedback(deps, task.id, 'reject', reason)
          return commit(req, 'tasks', { task }, { task }, `任务「${task.title}」(${task.id}) 被验收驳回，退回 active（原因：${reason}）`)
        }
        case 'task.bind': {
          const ledger = requireLedger()
          const cur = requireTask(ledger, requireStr(args, 'taskId'))
          const sid = optionalStr(args, 'sessionId') ?? deps.currentSessionId()
          if (sid.trim() === '') throw mutateError('bad-request', 'task.bind 需要非空 sessionId（当前无活跃会话）')
          const task = ledger.bindSession(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) }, sid)
          return commit(req, 'tasks', { task, sessionId: sid }, { task, sessionId: sid }, `任务「${task.title}」(${task.id}) 已绑定至会话 ${sid}`)
        }
        case 'task.create': {
          const ledger = requireLedger()
          const objective = requireStr(args, 'objective').trim()
          const sid = optionalStr(args, 'sessionId') ?? deps.currentSessionId()
          if (sid.trim() === '') throw mutateError('bad-request', 'task.create 需要非空 sessionId（当前无活跃会话）')
          const task = createBoundTask(ledger, sid, objective)
          return commit(
            req,
            'tasks',
            { task, sessionId: sid },
            { task, sessionId: sid },
            `已开任务 ${task.id}（${task.phase}，已绑定会话 ${sid}）`,
          )
        }
        case 'task.dispatch': {
          if (deps.dispatchTask === undefined) throw mutateError('unavailable', '分派器未配置')
          const task = requireStr(args, 'task')
          const taskId = optionalStr(args, 'taskId')
          if (taskId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(taskId)) {
            throw mutateError('bad-request', 'args.taskId 只允许 1..64 位字母、数字、下划线或连字符')
          }
          if (deps.currentSessionId().trim() === '') {
            throw mutateError('bad-request', 'task.dispatch 需要非空会话（当前无活跃会话）')
          }
          const outcomes = await deps.dispatchTask(task, taskId)
          const first = outcomes[0]
          if (first === undefined) throw mutateError('internal', '分派器未返回任何结果')
          const receipt = first.ok
            ? `已分派给 worker ${first.sessionId}，只回摘要（${first.summary.length} 字）`
            : `分派 ${first.taskId} 失败：${first.error ?? '未知错误'}`
          return commit(req, 'runs', { outcomes }, { outcomes }, receipt)
        }
        case 'memory.pin': {
          if (deps.memory === undefined) throw mutateError('unavailable', '记忆库未配置')
          const factId = requireStr(args, 'factId')
          const reason = optionalStr(args, 'reason')
          deps.memory.pinFact({ actor: 'owner', factId, ...(reason === undefined ? {} : { reason }) })
          const receipt = `记忆条目 ${factId} 已由博士永久钉住 (pinned=true)`
          return commit(req, 'memory', { factId, pinned: true }, { factId, pinned: true }, receipt)
        }
        case 'memory.unpin': {
          if (deps.memory === undefined) throw mutateError('unavailable', '记忆库未配置')
          const factId = requireStr(args, 'factId')
          const reason = optionalStr(args, 'reason')
          deps.memory.unpinFact({ actor: 'owner', factId, ...(reason === undefined ? {} : { reason }) })
          const receipt = `记忆条目 ${factId} 已解除永久钉住 (pinned=false)`
          return commit(req, 'memory', { factId, pinned: false }, { factId, pinned: false }, receipt)
        }
        case 'memory.correct': {
          if (deps.memory === undefined) throw mutateError('unavailable', '记忆库未配置')
          const factId = requireStr(args, 'factId')
          const object = requireStr(args, 'object')
          const res = correctFlow({ store: deps.memory, factId, object })
          return commit(
            req,
            'memory',
            { factId, newFactId: res.newFactId ?? null },
            res,
            res.message,
          )
        }
        case 'sessions.purge': {
          const plan = purgeOwnerSessions(deps,args)
          if (!plan.deleted) return ownerMutateResultPush(req.id,req.op,plan,'删除预览')
          return commit(req,'memory',{count:plan.count},plan,'已清除 ' + plan.count + ' 个会话的历史记录')
        }
        case 'memory.forget': {
          if (deps.memory === undefined) throw mutateError('unavailable', '记忆库未配置')
          if (args.confirm !== true) throw mutateError('bad-request', 'memory.forget 需要 confirm=true（已确认删除）')
          const ids = Array.isArray(args.ids)
            ? args.ids.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
            : []
          if (ids.length === 0) throw mutateError('bad-request', 'memory.forget 需要非空 ids 数组')
          const res = forgetFlow({
            store: deps.memory,
            ...(deps.auditLog === undefined ? {} : { audit: deps.auditLog }),
            ...(deps.dataRoot === undefined || deps.dataRoot === ''
              ? {}
              : { sessionsRoot: join(deps.dataRoot, 'dsh-home', 'sessions') }),
            ids,
            confirm: true,
          })
          if (!res.ok) throw mutateError('bad-request', res.message)
          return commit(req, 'memory', { ids }, res, res.message)
        }
        case 'silence.focus': {
          if (deps.silenceBudget === undefined) throw mutateError('unavailable', '统一沉默预算未配置')
          const active = requireBool(args, 'active')
          deps.silenceBudget.setFocusSilent(active)
          const snapshot = deps.silenceBudget.snapshot()
          const receipt = active
            ? '专注静默模式已开启（非承诺类主动打扰与唤醒暂停）'
            : '专注静默模式已关闭（恢复正常主动节流）'
          return commit(req, 'silence', { focusSilent: active, snapshot }, { focusSilent: active, snapshot }, receipt)
        }
        case 'persona.switch': {
          if (deps.persona === undefined) throw mutateError('unavailable', '人格库未配置')
          const preset = requireStr(args, 'preset')
          if (deps.switchPersonaChannel !== undefined) {
            const switched = await deps.switchPersonaChannel(preset)
            const receipt = switched.created
              ? `已切入「${switched.active}」独立频道（新建会话 ${switched.sessionId}）`
              : `已切入「${switched.active}」独立频道（会话 ${switched.sessionId}）`
            return commit(req, 'persona', switched, switched, receipt)
          }
          const active = deps.persona.switchTo(OWNER, preset)
          const receipt = `人格预设已切换为「${active}」`
          return commit(req, 'persona', { active }, { active }, receipt)
        }
        case 'skill.adopt': {
          if (deps.skills === undefined) throw mutateError('unavailable', '技能库未配置')
          const cur = requireSkill(deps.skills, requireStr(args, 'skillId'))
          const skill = deps.skills.adopt(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) })
          return commit(req, 'skills', { skill }, { skill }, `技能「${skill.title}」(${skill.id}) 已采用 (active, rev=${skill.revision})`)
        }
        case 'skill.retire': {
          if (deps.skills === undefined) throw mutateError('unavailable', '技能库未配置')
          const cur = requireSkill(deps.skills, requireStr(args, 'skillId'))
          const reason = requireStr(args, 'reason')
          const skill = deps.skills.retire(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) }, reason)
          return commit(req, 'skills', { skill }, { skill }, `技能「${skill.title}」(${skill.id}) 已退役（原因：${reason}）`)
        }
        case 'taint.clear': {
          if (deps.authority === undefined) throw mutateError('unavailable', '授权器未配置')
          const sid = optionalStr(args, 'sessionId') ?? deps.currentSessionId()
          if (sid === '') throw mutateError('bad-request', '缺少非空 sessionId')
          const taintId = optionalStr(args, 'taintId')
          const cleared = deps.authority.clearSessionTaint(OWNER, sid, taintId)
          const remaining = deps.authority.sessionTaintsOf(sid).length
          const patchPayload = { sessionId: sid, cleared, remaining, tainted: remaining > 0 }
          const receipt = `会话 ${sid} 已解除 ${cleared} 条外部污点标记（剩余 ${remaining} 条）`
          return commit(req, 'security', patchPayload, patchPayload, receipt)
        }
        case 'note.read': {
          if (deps.priestessNotes === undefined) throw mutateError('unavailable', '普瑞赛斯留言库未配置')
          const active = deps.persona?.activePreset()
            ?? optionalStr(args, 'activePersona')
            ?? 'prts'
          const noteId = optionalStr(args, 'noteId')
          const res = deps.priestessNotes.unlockForPersona(active, noteId)
          if (!res.unlocked) {
            throw mutateError('forbidden', res.hint)
          }
          const receipt = `博士已解锁并阅读普瑞赛斯留言 ${res.notes.length} 条`
          return commit(req, 'proactive', { notes: res.notes }, { notes: res.notes }, receipt)
        }
        case 'note.dismiss': {
          if (deps.priestessNotes === undefined) throw mutateError('unavailable', '普瑞赛斯留言库未配置')
          const note = deps.priestessNotes.dismiss(requireStr(args, 'noteId'))
          const receipt = `普瑞赛斯留言 ${note.noteId} 已忽略`
          return commit(req, 'proactive', { noteId: note.noteId, status: note.status }, { note }, receipt)
        }
        case 'asset.approve': {
          if (deps.metaAssets === undefined) throw mutateError('unavailable', '演进资产图谱未配置')
          const assetId = requireStr(args, 'assetId')
          const cur = deps.metaAssets.get(assetId)
          if (cur === undefined) throw mutateError('bad-request', `演进资产不存在：${assetId}`)
          if (cur.kind === 'cordis-plugin' && cur.sourceRefs.some(ref => ref.startsWith('l3-staging:'))) {
            throw mutateError('bad-request', '请通过扩展插件面板审批或停用，确保版本校验和工具注销')
          }
          const basis = optionalStr(args, 'basis')
          const auditLog = deps.auditLog ?? deps.authority?.auditLog
          const asset = deps.metaAssets.approveAndActivate(
            OWNER,
            { id: cur.id, revision: resolveRevision(args, cur.revision) },
            {
              ...(auditLog === undefined ? {} : { auditLog }),
              ...(basis === undefined ? {} : { basis }),
            },
          )
          const receipt = `演进资产「${asset.title}」(${asset.id}) 已由博士批准生效 (active, rev=${asset.revision})`
          return commit(req, 'skills', { asset }, { asset }, receipt)
        }
        case 'asset.rollback': {
          if (deps.metaAssets === undefined) throw mutateError('unavailable', '演进资产图谱未配置')
          const assetId = requireStr(args, 'assetId')
          const cur = deps.metaAssets.get(assetId)
          if (cur === undefined) throw mutateError('bad-request', `演进资产不存在：${assetId}`)
          if (cur.kind === 'cordis-plugin' && cur.sourceRefs.some(ref => ref.startsWith('l3-staging:'))) {
            throw mutateError('bad-request', '请通过扩展插件面板审批或停用，确保版本校验和工具注销')
          }
          const reason = requireStr(args, 'reason')
          const asset = deps.metaAssets.rollback(OWNER, { id: cur.id, revision: resolveRevision(args, cur.revision) }, reason)
          const receipt = `演进资产「${asset.title}」(${asset.id}) 已回滚退役（原因：${reason}）`
          return commit(req, 'skills', { asset }, { asset }, receipt)
        }
        case 'asset.sweep': {
          if (deps.metaAssets === undefined) throw mutateError('unavailable', '演进资产图谱未配置')
          const dryRun = args.dryRun === true
          const sweep = sweepMetaAssetMetabolism(deps.metaAssets, { dryRun })
          const appliedCount = sweep.entries.filter((e) => e.applied).length
          const receipt = dryRun
            ? `演进资产代谢预演（dry-run）：待处理 ${sweep.entries.length} 项`
            : `演进资产代谢完成：共检查 ${sweep.entries.length} 项，已执行 ${appliedCount} 项`
          return commit(req, 'skills', { sweep }, { sweep }, receipt)
        }
        case 'evolution.capture': {
          if (deps.episodes === undefined) throw mutateError('unavailable', 'EpisodeStore 未配置')
          const episodeIds = Array.isArray(args.episodeIds)
            ? args.episodeIds.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
            : undefined
          const domain = optionalStr(args, 'domain')
          const result = captureSanitizedPrivateEpisodes({
            source: deps.episodes,
            target: deps.episodes,
            ...(episodeIds !== undefined && episodeIds.length > 0 ? { episodeIds } : {}),
            ...(domain === undefined ? {} : { domain }),
            onlyRepairChains: episodeIds === undefined || episodeIds.length === 0,
          })
          const receipt = `已脱敏采收 ${result.writtenCount} 条真实经验入进化池（跳过已存在 ${result.skippedExisting} 条，零私有原文泄露）`
          return commit(req, 'skills', { capture: { writtenCount: result.writtenCount, skippedExisting: result.skippedExisting } }, { result }, receipt)
        }
        case 'evolution.reflect': {
          if (deps.runEvolutionReflect === undefined) throw mutateError('unavailable', '异步反事实反思器未配置')
          const maxProposals = typeof args.maxProposals === 'number' && Number.isFinite(args.maxProposals)
            ? Math.max(1, Math.min(6, Math.floor(args.maxProposals)))
            : undefined
          const maxBudgetUsd = typeof args.maxBudgetUsd === 'number' && Number.isFinite(args.maxBudgetUsd) && args.maxBudgetUsd > 0
            ? args.maxBudgetUsd
            : undefined
          const reflect = await deps.runEvolutionReflect({
            ...(maxProposals === undefined ? {} : { maxProposals }),
            ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
          })
          const receipt = reflect.llmCalled
            ? `反事实反思完成（${reflect.model}）：分析 ${reflect.analyzedEpisodes} 条非私有样本，生成 ${reflect.proposalsCreated} 条候选（Critique 筛除 ${reflect.critiqueDroppedCount} 条，花费 \$${reflect.spentUsd.toFixed(4)}）`
            : `未调用模型（非私有可用样本 ${reflect.analyzedEpisodes} 条，或受预算限制：${reflect.abortReason ?? '无显著对照/瓶颈'}）`
          return commit(req, 'skills', { reflect }, { reflect }, receipt)
        }
        case 'evolution.sync-skills': {
          if (deps.skills === undefined || deps.metaAssets === undefined) {
            throw mutateError('unavailable', '技能库或演进资产图谱未配置')
          }
          const skillId = optionalStr(args, 'skillId')
          const targets = skillId !== undefined
            ? [skillId]
            : findPromotableSkills(deps.skills, deps.metaAssets).map((s) => s.id)
          const promoted = []
          for (const id of targets) {
            promoted.push(proposeSkillPromotion(deps.skills, deps.metaAssets, id, OWNER))
          }
          const receipt = `已将 ${promoted.length} 条活跃技能升级为演进资产候选（等待门禁评估）`
          return commit(req, 'skills', { promoted }, { promoted }, receipt)
        }
        case 'plugins.toggle': {
          if (!deps.plugins) throw mutateError('unavailable', '插件管理器未配置')
          const id = requireStr(args, 'pluginId')
          const enabled = requireBool(args, 'enabled')
          let plugin
          try { plugin = deps.plugins.toggle(id, enabled) }
          catch (error) { throw mutateError('bad-request', formatUnknownError(error)) }
          const needsRestart = (plugin.state !== 'disabled') !== enabled
          const payload = { plugin, needsRestart }
          const receipt = needsRestart
            ? `已保存，重启服务后${enabled ? '启用' : '停用'}工具插件「${plugin.title}」`
            : `工具插件「${plugin.title}」配置与当前启动设置一致`
          return commit(req, 'plugins', payload, payload, receipt)
        }
        case 'plugins.package': {
          if (!deps.plugins) throw mutateError('unavailable','插件管理器未配置')
          const pluginId = requireStr(args,'pluginId')
          const action = requireStr(args,'action')
          const expected = resolveRevision(args,-1)
          if (expected < 0) throw mutateError('bad-request','请提供 expectedRevision')
          const result = await deps.plugins.packages.change(action,pluginId,expected,args.manifest)
          const message = new Map([
            ['install','已安装，启用后需重启服务'],['enable','已启用，重启服务后加载'],
            ['disable','已停用'],['rollback','已回退，启用后需重启服务'],['uninstall','已卸载'],
          ]).get(action)
          return commit(req,'plugins',result,result,`组合插件 ${pluginId} v${result.version} ${message}`)
        }
        case 'plugins.stage': {
          if (!deps.dataRoot || !deps.metaAssets) throw mutateError('unavailable', '演进资产图谱或数据根未配置')
          const parsed = validateL3PluginManifest(args.manifest)
          if (!parsed.ok) throw mutateError('bad-request', parsed.error)
          const { manifest } = parsed
          if (!manifest.apiVersion) throw mutateError('bad-request', '缺少 Native 插件 apiVersion')
          const indexTs = args.indexTs
          const indexTestTs = args.indexTestTs
          if (typeof indexTs !== 'string' || typeof indexTestTs !== 'string') throw mutateError('bad-request', '缺少插件源码或测试')
          const result = await runL3PluginFactory({
            dataRoot: deps.dataRoot, metaAssets: deps.metaAssets,
            request: { pluginId: manifest.id, title: manifest.name, specification: manifest.description, maxRepairRounds: 0,
              capabilities: ['compute'], sourceDomains: ['owner-import'] },
            generator: { model: 'owner-import', generateBundle: async () => ({
              manifestJson: JSON.stringify(manifest), indexTs, indexTestTs,
            }) },
          })
          if (!result.ok) throw mutateError('bad-request', result.error)
          const payload = { assetId: result.asset.id, codeSha256: result.codeSha256 }
          return commit(req, 'plugins', payload, payload, `「${manifest.name}」已通过隔离测试，等待审阅`)
        }
        case 'l3.draft': {
          if (deps.runL3Draft === undefined) {
            throw mutateError('unavailable', 'L3 插件工厂未配置')
          }
          const pluginId = requireStr(args, 'pluginId')
          const title = requireStr(args, 'title')
          const specification = requireStr(args, 'specification')
          const capabilities = Array.isArray(args.capabilities)
            ? args.capabilities.map((c) => String(c).trim()).filter(Boolean)
            : undefined
          if (capabilities?.some(c => c !== 'compute')) throw mutateError('bad-request', '仅支持 compute，其他能力请使用 MCP')
          const result = await deps.runL3Draft({
            pluginId,
            title,
            specification,
            ...(capabilities === undefined || capabilities.length === 0 ? {} : { capabilities }),
          })
          if (!result.ok) {
            throw mutateError('bad-request', `L3 插件草案生成失败（修复 ${result.repairRoundsUsed} 轮）：${result.error}`)
          }
          const receipt = `L3 插件草案「${result.manifest.name}」(${result.manifest.toolName}) 已通过隔离测试，等待审阅`
          return commit(req, 'plugins', { assetId: result.asset.id }, { result }, receipt)
        }
        case 'l3.approve': {
          if (deps.metaAssets === undefined || deps.dataRoot === undefined || deps.dataRoot.trim() === '') {
            throw mutateError('unavailable', '演进资产图谱或数据根未配置')
          }
          const assetId = requireStr(args, 'assetId')
          const basis = optionalStr(args, 'basis')
          const expectedRevision = args.expectedRevision === undefined ? undefined : resolveRevision(args, 0)
          const res = approveL3PluginAsset({
            dataRoot: deps.dataRoot,
            metaAssets: deps.metaAssets,
            assetId,
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            ...(basis === undefined ? {} : { basis }),
          })
          const needsRestart = !!res.manifest.apiVersion
          const receipt = needsRestart
            ? `已批准「${res.asset.title}」，重启服务后注册隔离工具，调用仍需授权`
            : `已归档「${res.asset.title}」，旧版同进程插件不会加载，请迁移到纯计算接口或 MCP`
          const payload = { asset: res.asset, needsRestart }
          return commit(req, 'plugins', payload, { ...payload, managedDir: res.managedDir }, receipt)
        }
        case 'l3.disable': {
          if (deps.metaAssets === undefined || deps.dataRoot === undefined || deps.dataRoot.trim() === '') {
            throw mutateError('unavailable', '演进资产图谱或数据根未配置')
          }
          const assetId = requireStr(args, 'assetId')
          const reason = optionalStr(args, 'reason')
          const expectedRevision = args.expectedRevision === undefined ? undefined : resolveRevision(args, 0)
          const res = disableL3PluginAsset({
            dataRoot: deps.dataRoot,
            metaAssets: deps.metaAssets,
            assetId,
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            ...(reason === undefined ? {} : { reason }),
          })
          await deps.plugins?.revoke(assetId)
          const payload = { asset: res.asset, needsRestart: false }
          return commit(req, 'plugins', payload, payload, `插件「${res.asset.title}」已退役`)
        }
        case 'device.confirm': {
          if (deps.devices === undefined) throw mutateError('unavailable', '设备 Digital Twin 未配置')
          const deviceId = requireStr(args, 'deviceId')
          const rawDesired = args.desiredState
          if (rawDesired === null || typeof rawDesired !== 'object' || Array.isArray(rawDesired)) {
            throw mutateError('bad-request', 'args.desiredState 必须是对象')
          }
          const confirmation = deps.devices.issueConfirmation(OWNER, deviceId, rawDesired as Record<string, unknown>)
          const receipt = `已为高危设备 ${deviceId} 签发一次性状态确认令牌`
          return commit(
            req,
            'devices',
            { deviceId, token: confirmation.token, expiresAtMs: confirmation.expiresAtMs },
            { confirmation },
            receipt,
          )
        }
        case 'device.safe-reset': {
          if (deps.devices === undefined) throw mutateError('unavailable', '设备 Digital Twin 未配置')
          const deviceId = requireStr(args, 'deviceId')
          const reason = optionalStr(args, 'reason') ?? 'owner-safe-reset'
          const device = await deps.devices.forceSafeState(OWNER, deviceId, reason)
          const receipt = `设备 ${deviceId} 已执行安全态复位（${reason}）`
          return commit(req, 'devices', { device }, { device }, receipt)
        }
        case 'model.effort': {
          const effort = requireStr(args, 'effort') as EffortLevel
          if (!(VALID_EFFORTS as readonly string[]).includes(effort)) {
            throw mutateError('bad-request', `未知思考强度：${effort}（可选 off / low / high / max）`)
          }
          const activeProfile = deps.dataRoot !== undefined && deps.dataRoot !== ''
            ? readProfile(deps.dataRoot)
            : resolveProfile('deepseek')
          const sid = deps.currentSessionId()
          const agent = deps.agents?.get?.(sid)
          if (args.sessionId !== undefined) {
            if (args.sessionId !== sid) throw mutateError('conflict', '会话已切换，请重新选择思考强度')
            if (!sid || !agent?.model?.select) throw mutateError('unavailable', '当前会话不支持调节思考强度')
            if (agent.status && agent.status !== 'idle') throw mutateError('conflict', '请等当前回合结束后调节思考强度')
          }
          const cur = agent?.model?.current?.()
          const provider = cur?.provider ?? 'deepseek-official'
          const model = cur?.model
            ?? (activeProfile.model !== '' ? activeProfile.model : (readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash'))
          agent?.model?.select?.({ provider, model, reasoningEffort: effort })
          const routing = deps.routeController?.snapshot(sid)
          const payload = {
            sessionId: sid,
            profile: activeProfile.id,
            profileLabel: activeProfile.label,
            contextWindow: activeProfile.contextWindow,
            model,
            reasoningEffort: effort,
            needsRestart: false,
            ...(routing === undefined ? {} : { routing }),
          }
          const receipt = `思考强度已切换为「${EFFORT_LABEL[effort]}」(${effort})，下一轮立即生效`
          return commit(req, 'model', payload, payload, receipt)
        }
        case 'model.select': {
          const profileArg = optionalStr(args, 'profile')
          const modelArg = optionalStr(args, 'model')
          const effortArg = optionalStr(args, 'reasoningEffort') as EffortLevel | undefined
          if (profileArg === undefined && modelArg === undefined && effortArg === undefined) {
            throw mutateError('bad-request', 'model.select 至少需要 args.profile、args.model 或 args.reasoningEffort 之一')
          }
          if (profileArg !== undefined && !listProfiles().some((p) => p.id === profileArg)) {
            throw mutateError('bad-request', `未知的模型预设：${profileArg}`)
          }
          if (effortArg !== undefined && !(VALID_EFFORTS as readonly string[]).includes(effortArg)) {
            throw mutateError('bad-request', `未知思考强度：${effortArg}`)
          }
          const prevProfile = deps.dataRoot !== undefined && deps.dataRoot !== ''
            ? readProfile(deps.dataRoot)
            : resolveProfile('deepseek')
          const nextProfile = profileArg !== undefined
            ? (deps.dataRoot !== undefined && deps.dataRoot !== ''
              ? writeProfile(deps.dataRoot, profileArg)
              : resolveProfile(profileArg))
            : prevProfile
          const needsRestart = profileArg !== undefined && nextProfile.id !== prevProfile.id
          const sid = deps.currentSessionId()
          const agent = deps.agents?.get?.(sid)
          const cur = agent?.model?.current?.()
          let targetModel = modelArg
            ?? (nextProfile.model !== ''
              ? nextProfile.model
              : (cur?.model ?? (readVoidiaEnv(process.env, 'VOIDIA_LLM_MODEL') ?? 'deepseek-flash')))
          const targetEffort = (effortArg ?? cur?.reasoningEffort ?? 'high') as EffortLevel
          // A custom provider is a per-session override. Explicitly choosing the active
          // built-in profile (e.g. /model deepseek) must leave that override rather than
          // silently keeping cur.provider and just relabelling the model.
          const leaveCustom = profileArg !== undefined && !needsRestart && cur?.provider?.startsWith('custom-') === true
          if (leaveCustom) {
            if (deps.routeController === undefined) throw mutateError('unavailable', '路由控制器未配置')
            const mode = nextProfile.id === 'strata' ? 'local' : 'cloud'
            const res = deps.routeController.setMode(sid, mode, agent, { source: 'owner-mutate' })
            if (!res.ok) throw mutateError('bad-request', res.message)
            targetModel = modelArg ?? res.snapshot.model
            if (modelArg !== undefined || effortArg !== undefined) {
              agent?.model?.select?.({
                provider: res.snapshot.provider,
                model: targetModel,
                reasoningEffort: targetEffort,
              })
            }
          } else if (!needsRestart || modelArg !== undefined || effortArg !== undefined) {
            agent?.model?.select?.({
              provider: cur?.provider ?? 'deepseek-official',
              model: targetModel,
              reasoningEffort: targetEffort,
            })
          }
          const routing = deps.routeController?.snapshot(sid)
          const payload = {
            profile: nextProfile.id,
            profileLabel: nextProfile.label,
            contextWindow: nextProfile.contextWindow,
            model: targetModel,
            reasoningEffort: targetEffort,
            needsRestart,
            ...(routing === undefined ? {} : { routing }),
          }
          const receipt = needsRestart
            ? `已切换模型预设为「${nextProfile.label}」(需重启服务生效)`
            : `已切换模型路由为 ${targetModel} / 思考「${EFFORT_LABEL[targetEffort] ?? targetEffort}」(下一轮生效)`
          return commit(req, 'model', payload, payload, receipt)
        }
        case 'model.connect':
        case 'model.route': {
          if (deps.routeController === undefined) {
            throw mutateError('unavailable', '路由控制器未配置')
          }
          const sid = deps.currentSessionId()
          const agent = deps.agents?.get?.(sid)
          if ((req.op === 'model.connect' || args.sessionId !== undefined) && args.sessionId !== sid) {
            throw mutateError('conflict', '会话已切换，请重新选择模型')
          }
          if (args.sessionId !== undefined && (!agent?.model?.select || !sid)) {
            throw mutateError('unavailable', '当前会话不支持切换模型')
          }
          if (agent?.status && agent.status !== 'idle') throw mutateError('conflict', '请等当前回合结束后切换模型')
          if (req.op === 'model.connect') {
            if (!deps.modelProviders || !agent) throw mutateError('unavailable', '当前会话不支持自定义服务商')
            const item = deps.modelProviders.connect(args)
            const routing = deps.routeController.selectProvider(sid, item.id, item.model, agent)
            const payload = { model: item.model, contextWindow: item.contextWindow, routing, needsRestart: false }
            return commit(req, 'model', payload, payload, '已切换到 ' + item.model + '，下一条消息生效')
          }
          const modeRaw = requireStr(args, 'mode').toLowerCase()
          if (modeRaw !== 'auto' && modeRaw !== 'local' && modeRaw !== 'cloud') {
            throw mutateError('bad-request', `未知路由模式：${modeRaw}（可选 auto / local / cloud）`)
          }
          const res = deps.routeController.setMode(sid, modeRaw as RouteMode, agent, { source: 'owner-mutate' })
          if (!res.ok) {
            throw mutateError('bad-request', res.message)
          }
          const activeProfile = deps.dataRoot !== undefined && deps.dataRoot !== ''
            ? readProfile(deps.dataRoot)
            : resolveProfile('deepseek')
          const cur = agent?.model?.current?.()
          const payload = {
            profile: activeProfile.id,
            profileLabel: activeProfile.label,
            contextWindow: activeProfile.contextWindow,
            model: res.snapshot.model,
            reasoningEffort: cur?.reasoningEffort ?? 'high',
            needsRestart: false,
            routing: res.snapshot,
          }
          return commit(req, 'model', payload, payload, res.message)
        }
        case 'bg.cancel': {
          if (deps.backgroundActors === undefined) throw mutateError('unavailable', '后台 Actor 池未配置')
          const jobId = requireStr(args, 'jobId')
          checkBackgroundTarget(deps, args, jobId, 'cancel')
          const ok = deps.backgroundActors.cancel(jobId)
          if (!ok) throw mutateError('bad-request', `无法取消后台作业：${jobId}（不存在或已终态）`)
          const job = deps.backgroundActors.get(jobId)
          return commit(req, 'background', { job }, { job }, `后台作业 ${jobId} 已取消`)
        }
        case 'bg.resume': {
          if (deps.backgroundActors === undefined) throw mutateError('unavailable', '后台 Actor 池未配置')
          const jobId = requireStr(args, 'jobId')
          checkBackgroundTarget(deps, args, jobId, 'resume')
          const prompt = optionalStr(args, 'prompt')
          const approveActionCard = args.approveActionCard === undefined ? undefined : requireBool(args, 'approveActionCard')
          const unblockTask = args.unblockTask === undefined ? undefined : requireBool(args, 'unblockTask')
          let grantTtlMs: number | null | undefined
          if (args.grantTtlMs !== undefined) {
            if (args.grantTtlMs === null) {
              grantTtlMs = null
            } else if (typeof args.grantTtlMs === 'number' && Number.isFinite(args.grantTtlMs) && args.grantTtlMs > 0) {
              grantTtlMs = args.grantTtlMs
            } else {
              throw mutateError('bad-request', 'args.grantTtlMs 必须是正数或 null')
            }
          }
          const job = deps.backgroundActors.resume(jobId, {
            ...(prompt === undefined ? {} : { prompt }),
            ...(approveActionCard === undefined ? {} : { approveActionCard }),
            ...(unblockTask === undefined ? {} : { unblockTask }),
            ...(grantTtlMs === undefined ? {} : { grantTtlMs }),
          })
          return commit(req, 'background', { job }, { job }, `后台作业 ${jobId} 已恢复排队执行（task=${job.taskId}）`)
        }
        case 'bg.relay': {
          const job = submitOwnerRelay(deps, requireLedger(), args)
          return commit(req, 'background', { job }, { job }, `长程接力已提交（任务 ${job.taskId}）`)
        }
        case 'run.steer': {
          if (deps.explorationRunner === undefined) throw mutateError('unavailable', '探索编排器未配置')
          const runId = requireStr(args, 'runId')
          const branchId = requireStr(args, 'branchId')
          const instruction = requireStr(args, 'instruction')
          const steer = deps.explorationRunner.steerBranch(runId, branchId, instruction, { actor: 'owner' })
          const status = deps.explorationRunner.getRunStatus(runId)
          return commit(
            req,
            'runs',
            { steer, run: status?.run },
            { steer, run: status?.run },
            `已向探索分支 ${runId}/${branchId} 发送中段引导（${steer.mode}）`,
          )
        }
        case 'run.prune': {
          if (deps.explorationRunner === undefined) throw mutateError('unavailable', '探索编排器未配置')
          const runId = requireStr(args, 'runId')
          const branchId = requireStr(args, 'branchId')
          const reason = optionalStr(args, 'reason')
          const branch = deps.explorationRunner.pruneBranch(runId, branchId, reason)
          const status = deps.explorationRunner.getRunStatus(runId)
          return commit(
            req,
            'runs',
            { branch, run: status?.run },
            { branch, run: status?.run },
            `已剪枝探索分支 ${runId}/${branchId}`,
          )
        }
        case 'run.promote': {
          if (deps.explorationStore === undefined || deps.workspace === undefined || deps.workspace.trim() === '') {
            throw mutateError('unavailable', '探索存储或工作区未配置')
          }
          const ledger = requireLedger()
          if (deps.authority === undefined) throw mutateError('unavailable', '授权器未配置')
          const authority = deps.authority
          const runId = requireStr(args, 'runId')
          const branchId = requireStr(args, 'branchId')
          const sourcePath = requireStr(args, 'sourcePath')
          const destRelPath = optionalStr(args, 'destRelPath')
          const requireFormula = args.requireFormula === true
          const requireRepro = args.requireRepro === true
          const requireVerification = args.requireVerification === undefined
            ? true
            : requireBool(args, 'requireVerification')
          const overwrite = args.overwrite === true
          const finalizeRun = args.finalizeRun === undefined ? true : requireBool(args, 'finalizeRun')
          const repro = (args.repro !== undefined && typeof args.repro === 'object' && !Array.isArray(args.repro))
            ? (args.repro as Record<string, unknown>)
            : undefined
          const result = promoteBranchArtifact(
            {
              store: deps.explorationStore,
              ledger,
              authority,
              workspace: deps.workspace,
              ...(deps.metaAssetInjection === undefined ? {} : { metaAssetInjection: deps.metaAssetInjection }),
              ...(deps.workspaceUndo === undefined ? {} : {
                onBeforePromoteWrite: (info) => { deps.workspaceUndo!.capturePromoteSnapshot(info) },
              }),
            },
            {
              runId,
              branchId,
              sourcePath,
              ...(destRelPath === undefined ? {} : { destRelPath }),
              actor: OWNER,
              requireFormula,
              requireRepro,
              requireVerification,
              ...(repro === undefined ? {} : { repro: repro as never }),
              overwrite,
              finalizeRun,
            },
          )
          return commit(
            req,
            'runs',
            { promotion: result },
            { promotion: result },
            `已将探索分支 ${runId}/${branchId} 产物晋升至 ${result.destPath}`,
          )
        }
        case 'kb.ingest': {
          if (deps.kb === undefined) throw mutateError('unavailable', '知识库未配置')
          const rawPath = requireStr(args, 'path')
          let candidate: string
          if (isAbsolute(rawPath)) {
            candidate = resolve(rawPath)
          } else {
            if (deps.workspace === undefined || deps.workspace.trim() === '') {
              throw mutateError('bad-request', '相对路径需要已配置工作区，请传绝对路径')
            }
            candidate = resolve(deps.workspace, rawPath)
          }
          const realTarget = realpathBestEffort(candidate)
          const protectedRoots = [
            ...(deps.authority?.protectedRootPaths() ?? []),
            ...(deps.dataRoot !== undefined && deps.dataRoot.trim() !== '' ? [deps.dataRoot] : []),
          ]
          for (const rawProt of protectedRoots) {
            const realProt = realpathBestEffort(rawProt)
            if (isWithin(realTarget, realProt) || isWithin(realProt, realTarget)) {
              throw mutateError('forbidden', `禁止导入受保护目录或其祖先目录：${rawPath}`)
            }
          }
          const rawTrust = optionalStr(args, 'sourceTrust') ?? 'external'
          if (rawTrust !== 'external' && rawTrust !== 'local' && rawTrust !== 'owner') {
            throw mutateError('bad-request', `无效的 sourceTrust：${rawTrust}（仅允许 external / local / owner）`)
          }
          const sourceTrust: KbSourceTrust = rawTrust
          let tags: string[] = []
          if (Array.isArray(args.tags)) {
            tags = args.tags.map((t) => String(t).trim()).filter(Boolean)
          } else if (typeof args.tags === 'string') {
            tags = args.tags.split(',').map((t) => t.trim()).filter(Boolean)
          } else if (args.tags !== undefined) {
            throw mutateError('bad-request', 'args.tags 必须是字符串数组或逗号分隔字符串')
          }
          const includePdf = args.includePdf === undefined ? true : requireBool(args, 'includePdf')
          const pruneMissing = args.pruneMissing === undefined ? false : requireBool(args, 'pruneMissing')

          let summary
          try {
            summary = await ingestPathToKbAsync(deps.kb, {
              targetPath: realTarget,
              sourceTrust,
              tags,
              includePdf,
              pruneMissing,
              ...(deps.extractPdf === undefined ? {} : { extractPdf: deps.extractPdf }),
            })
          } catch (err) {
            throw mutateError('bad-request', formatUnknownError(err))
          }

          const allDocs = deps.kb.listDocuments()
          const totalDocs = allDocs.length
          const totalChunks = allDocs.reduce((sum, d) => sum + d.chunkCount, 0)
          const payload = { ...summary, totalDocs, totalChunks }
          const receipt = summary.kind === 'file'
            ? `已导入文献「${summary.doc?.title ?? rawPath}」（${summary.inserted > 0 ? '新增' : summary.updated > 0 ? '更新' : '未变'} · ${summary.doc?.chunkCount ?? 0} 块 · trust=${sourceTrust}）`
            : `已同步目录至文献库（新增 ${summary.inserted}、更新 ${summary.updated}、未变 ${summary.unchanged}、清理 ${summary.removed} · trust=${sourceTrust}）`
          return commit(req, 'kb', payload, payload, receipt)
        }
        case 'kb.remove': {
          if (deps.kb === undefined) throw mutateError('unavailable', '知识库未配置')
          const uri = requireStr(args, 'uri')
          const removed = deps.kb.removeByUri(uri)
          if (!removed) {
            throw mutateError('bad-request', `知识库中不存在该文献：${uri}`)
          }
          const allDocs = deps.kb.listDocuments()
          const payload = {
            uri,
            removed: true,
            totalDocs: allDocs.length,
            totalChunks: allDocs.reduce((sum, d) => sum + d.chunkCount, 0),
          }
          return commit(req, 'kb', payload, payload, `已从文献库移除：${uri}`)
        }
        case 'mcp.add-preset': {
          if (deps.dataRoot === undefined || deps.dataRoot === '') {
            throw mutateError('unavailable', '未配置数据根目录')
          }
          const presetId = requireStr(args, 'presetId')
          const enabled = args.enabled === undefined ? false : requireBool(args, 'enabled')
          const serverName = typeof args.serverName === 'string' && args.serverName.trim() !== ''
            ? args.serverName.trim()
            : undefined
          let applied
          try {
            applied = applyMcpPreset(deps.dataRoot, presetId, {
              enabled,
              ...(serverName === undefined ? {} : { serverName }),
            })
          } catch (err) {
            throw mutateError('bad-request', formatUnknownError(err))
          }
          const snap = deps.mcp?.snapshot() ?? {
            servers: applied.servers,
            presets: listMcpPresets(),
            totalConnected: 0,
            totalTools: 0,
          }
          const payload = { ...snap, restartRequired: enabled }
          const receipt = enabled
            ? `已添加并启用 MCP 预置「${applied.entry.serverName}」（重启服务后建立连接）`
            : `已添加 MCP 预置「${applied.entry.serverName}」（当前未启用，可随时开启）`
          return commit(req, 'mcp', payload, payload, receipt)
        }
        case 'mcp.toggle': {
          if (deps.dataRoot === undefined || deps.dataRoot === '') {
            throw mutateError('unavailable', '未配置数据根目录')
          }
          const serverName = requireStr(args, 'serverName')
          const enabled = requireBool(args, 'enabled')
          try {
            toggleMcpServer(deps.dataRoot, serverName, enabled)
          } catch (err) {
            throw mutateError('bad-request', formatUnknownError(err))
          }
          const snap = deps.mcp?.snapshot() ?? {
            servers: [],
            presets: listMcpPresets(),
            totalConnected: 0,
            totalTools: 0,
          }
          const payload = { ...snap, restartRequired: true }
          const receipt = enabled
            ? `已启用外部 MCP「${serverName}」（重启服务后连接并注册工具）`
            : `已停用外部 MCP「${serverName}」（重启服务后生效）`
          return commit(req, 'mcp', payload, payload, receipt)
        }
        case 'mcp.upsert': {
          if (deps.dataRoot === undefined || deps.dataRoot === '') {
            throw mutateError('unavailable', '未配置数据根目录')
          }
          const entryInput = (args.entry !== undefined && typeof args.entry === 'object' && args.entry !== null)
            ? args.entry
            : args
          let servers
          try {
            servers = upsertMcpServer(deps.dataRoot, entryInput)
          } catch (err) {
            throw mutateError('bad-request', formatUnknownError(err))
          }
          const name = String((entryInput as { serverName?: unknown }).serverName ?? '')
          const snap = deps.mcp?.snapshot() ?? {
            servers,
            presets: listMcpPresets(),
            totalConnected: 0,
            totalTools: 0,
          }
          const payload = { ...snap, restartRequired: true }
          return commit(req, 'mcp', payload, payload, `已保存外部 MCP「${name}」（重启服务后生效）`)
        }
        case 'mcp.remove': {
          if (deps.dataRoot === undefined || deps.dataRoot === '') {
            throw mutateError('unavailable', '未配置数据根目录')
          }
          const serverName = requireStr(args, 'serverName')
          try {
            removeMcpServer(deps.dataRoot, serverName)
          } catch (err) {
            throw mutateError('bad-request', formatUnknownError(err))
          }
          const snap = deps.mcp?.snapshot() ?? {
            servers: [],
            presets: listMcpPresets(),
            totalConnected: 0,
            totalTools: 0,
          }
          const payload = { ...snap, restartRequired: true }
          return commit(req, 'mcp', payload, payload, `已移除外部 MCP「${serverName}」（重启服务后生效）`)
        }
        case 'workspace.undo': {
          if (deps.workspaceUndo === undefined || deps.ledger === undefined) {
            throw mutateError('unavailable', '工作区撤销服务未配置')
          }
          const explicitTaskId = optionalStr(args, 'taskId') as TaskId | undefined
          const boundTask = explicitTaskId === undefined
            ? deps.ledger.taskForSession(deps.currentSessionId())
            : undefined
          const targetTaskId = explicitTaskId ?? boundTask?.id
          if (targetTaskId === undefined) {
            throw mutateError('bad-request', '当前会话未绑定任务，请传入 args.taskId')
          }
          const snapshotId = optionalStr(args, 'snapshotId')
          const rawStepNo = args.stepNo
          const stepNo = typeof rawStepNo === 'number' && Number.isInteger(rawStepNo) && rawStepNo > 0
            ? rawStepNo
            : undefined
          if (snapshotId === undefined && stepNo === undefined) {
            throw mutateError('bad-request', 'workspace.undo 需要提供 args.snapshotId 或正整数 args.stepNo')
          }
          const reason = optionalStr(args, 'reason')
          const res = deps.workspaceUndo.performUndo(
            { kind: 'owner' },
            {
              taskId: targetTaskId,
              ...(snapshotId === undefined ? {} : { snapshotId }),
              ...(stepNo === undefined ? {} : { stepNo }),
              ...(reason === undefined ? {} : { reason }),
            },
          )
          if (!res.ok) {
            const errCode = res.code === 'NOT_FOUND' ? 'bad-request' : 'conflict'
            throw mutateError(errCode, res.message)
          }
          const payload = {
            taskId: targetTaskId,
            targetSnapshot: res.targetSnapshot,
            preUndoSnapshotId: res.preUndoSnapshotId,
            undoRecord: res.undoRecord,
            restoredCount: res.restoredCount,
            deletedCount: res.deletedCount,
          }
          return commit(req, 'tasks', payload, payload, res.message)
        }
        default:
          return (await handleOwnerMutateExtra(req, args, deps, commit))
            ?? ownerMutateErrorPush(req.id, req.op, 'bad-request', `未知的直操指令：${req.op}`)
      }
    } catch (error) {
      const mapped = classifyCaughtError(error)
      return ownerMutateErrorPush(req.id, req.op, mapped.code, mapped.message)
    }
  }
}
