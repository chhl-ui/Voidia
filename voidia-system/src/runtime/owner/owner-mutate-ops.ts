/**
 * Owner v2 直操领域处理器：`model.*`、`kb.*`、`mcp.*`（由 `owner-mutate.ts` 委托）。
 *
 * 与 `owner-mutate-extra.ts` 同构：固定所有者通道，绝不进入模型工具面，
 * 单向依赖 `owner-mutate-types.ts` 与 `owner-mutate-args.ts`（零文件循环，AB6）。
 */
import { isAbsolute, resolve } from 'node:path'
import { isWithin, realpathBestEffort } from '../../authority/paths.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import { ingestPathToKbAsync, type KbSourceTrust } from '../../kb/index.ts'
import {
  applyMcpPreset,
  listMcpPresets,
  removeMcpServer,
  toggleMcpServer,
  upsertMcpServer,
} from '../guards/mcp-registry.ts'
import type { OwnerMutateRequest, OwnerMutateResultPush } from '../owner-protocol.ts'
import { listProfiles, readProfile, resolveProfile, writeProfile } from '../providers/model-profile.ts'
import type { RouteMode } from '../providers/route-controller.ts'
import { mutateError, optionalStr, requireBool, requireStr } from './owner-mutate-args.ts'
import type { OwnerMutateCommit, OwnerMutateDeps } from './owner-mutate-types.ts'

const VALID_EFFORTS = ['off', 'low', 'high', 'max'] as const
type EffortLevel = (typeof VALID_EFFORTS)[number]
const EFFORT_LABEL: Record<EffortLevel, string> = {
  off: '关闭',
  low: '轻量',
  high: '深度',
  max: '极限',
}

export async function handleOwnerMutateDomainOps(
  req: OwnerMutateRequest,
  args: Record<string, unknown>,
  deps: OwnerMutateDeps,
  commit: OwnerMutateCommit,
): Promise<OwnerMutateResultPush | undefined> {
  switch (req.op) {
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
    default:
      return undefined
  }
}
