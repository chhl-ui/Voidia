/**
 * 权限治理 Phase 1 · Owner v2 策略与授权直操（独立文件，避免向冻结的 `owner-mutate.ts` 追加行数）。
 *
 * 操作：`policy.mode`、`grant.issue`、`grant.revoke`、`permissions.update`。
 * 全部固定 `{ kind: 'owner' }` 语义（由 owner 通道入口决定），授权风控仍委托库层
 * `Authority.issueGrant`（isCapabilityGrantable + R4/full-host/污点校验）。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  isApprovalPolicy,
  isCapabilityGrantable,
  isPermissionMode,
  POLICY_MODE_TABLE,
} from '../../authority/index.ts'
import { observeFile, replaceFile } from '../../execution/files.ts'
import { parseVoidiaConfig } from '../config/voidia-config.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import type { OwnerMutateRequest, OwnerMutateResultPush } from '../owner-protocol.ts'
import { mutateError, optionalStr, requireStr } from './owner-mutate-args.ts'
import type { OwnerMutateDeps } from './owner-mutate-types.ts'

export type OwnerPolicyMutateCommit = (
  req: OwnerMutateRequest,
  domain: 'security',
  patch: unknown,
  data: unknown,
  receipt: string,
) => OwnerMutateResultPush

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function parseExpiresAt(args: Record<string, unknown>): number | null {
  if (args.expiresAt === undefined) {
    if (args.ttlMs !== undefined) {
      if (typeof args.ttlMs !== 'number' || !Number.isFinite(args.ttlMs) || args.ttlMs <= 0) {
        throw mutateError('bad-request', 'args.ttlMs 必须是正数')
      }
      return Date.now() + Math.floor(args.ttlMs)
    }
    return null
  }
  if (args.expiresAt === null) return null
  if (typeof args.expiresAt !== 'number' || !Number.isFinite(args.expiresAt) || args.expiresAt <= 0) {
    throw mutateError('bad-request', 'args.expiresAt 必须是正数或 null')
  }
  return Math.floor(args.expiresAt)
}

export async function handleOwnerMutatePolicy(
  req: OwnerMutateRequest,
  args: Record<string, unknown>,
  deps: OwnerMutateDeps,
  commit: OwnerPolicyMutateCommit,
): Promise<OwnerMutateResultPush | undefined> {
  switch (req.op) {
    case 'policy.mode': {
      const sid = deps.currentSessionId()
      if (sid.trim() === '') throw mutateError('bad-request', 'policy.mode 需要当前会话')
      const raw = requireStr(args, 'mode').toLowerCase()
      if (!isPermissionMode(raw)) {
        throw mutateError('bad-request', `未知模式 ${raw}；可选 plan / standard / auto / host-full`)
      }
      const base = POLICY_MODE_TABLE[raw]
      let approval = base.approval
      if (raw === 'host-full' && args.approval !== undefined) {
        if (!isApprovalPolicy(args.approval) || args.approval === 'unattended') {
          throw mutateError('bad-request', 'host-full 仅可临时切换 approval 为 strict / balanced / autonomous')
        }
        approval = args.approval
      }
      const session = deps.agents?.get?.(sid)?.session
      if (session?.append === undefined) {
        throw mutateError('unavailable', '当前会话不支持切换策略模式（无活跃会话对象）')
      }
      const persist = raw !== 'host-full'
      session.append('policyMode', {
        scope: base.scope,
        approval,
        persist,
      })
      const payload = { sessionId: sid, mode: raw, scope: base.scope, approval, persist }
      return commit(
        req,
        'security',
        payload,
        payload,
        `会话 ${sid} 权限模式已切到 ${raw}（${base.scope}/${approval}${persist ? '' : '，不跨重启'}）`,
      )
    }
    case 'grant.issue': {
      const authority = deps.authority
      if (authority === undefined) throw mutateError('unavailable', '授权器未配置')
      const capability = requireStr(args, 'capability')
      if (!isCapabilityGrantable(capability)) {
        throw mutateError('bad-request', `该能力不可签发授权：${capability}`)
      }
      const sessionId = optionalStr(args, 'sessionId')
      const expiresAt = parseExpiresAt(args)
      try {
        const grantId = authority.issueGrant({
          subject: 'model',
          capability,
          expiresAt,
          ...(sessionId === undefined ? {} : { sessionId }),
          origin: 'owner-manual',
        })
        const payload = { grantId, capability, expiresAt, sessionId: sessionId ?? null, origin: 'owner-manual' }
        return commit(req, 'security', payload, payload, `已签发授权 ${grantId}：${capability}`)
      } catch (error) {
        throw mutateError('bad-request', formatUnknownError(error))
      }
    }
    case 'grant.revoke': {
      const authority = deps.authority
      if (authority === undefined) throw mutateError('unavailable', '授权器未配置')
      const grantId = requireStr(args, 'grantId')
      const reason = optionalStr(args, 'reason') ?? 'owner-revoked'
      try {
        authority.revokeGrant(grantId, reason)
      } catch (error) {
        throw mutateError('bad-request', formatUnknownError(error))
      }
      const payload = { grantId, reason }
      return commit(req, 'security', payload, payload, `已吊销授权 ${grantId}：${reason}`)
    }
    case 'permissions.update': {
      const dataRoot = deps.dataRoot
      if (dataRoot === undefined || dataRoot.trim() === '') {
        throw mutateError('unavailable', '未配置数据根目录')
      }
      const configPath = join(dataRoot, 'voidia.config.json')
      let file: ReturnType<typeof observeFile> | undefined
      let raw: Record<string, unknown> = {}
      if (existsSync(configPath)) {
        file = observeFile(configPath)
        try {
          const parsed = JSON.parse(file.text) as unknown
          if (!isPlainObject(parsed)) throw new Error('config root must be an object')
          raw = parsed
        } catch (error) {
          throw mutateError('bad-request', `现有配置解析失败：${formatUnknownError(error)}`)
        }
      }
      if (args.permissions !== undefined) {
        if (!isPlainObject(args.permissions)) throw mutateError('bad-request', 'args.permissions 必须是对象')
        const prev = isPlainObject(raw.permissions) ? raw.permissions : {}
        const nextPerm: Record<string, unknown> = { ...prev }
        if (args.permissions.defaultMode !== undefined) nextPerm.defaultMode = args.permissions.defaultMode
        if (args.permissions.rules !== undefined) nextPerm.rules = args.permissions.rules
        if (args.permissions.net !== undefined) {
          if (!isPlainObject(args.permissions.net)) throw mutateError('bad-request', 'args.permissions.net 必须是对象')
          nextPerm.net = { ...(isPlainObject(prev.net) ? prev.net : {}), ...args.permissions.net }
        }
        for (const key of Object.keys(args.permissions)) {
          if (key !== 'defaultMode' && key !== 'rules' && key !== 'net') {
            throw mutateError('bad-request', `permissions 不接受字段：${key}`)
          }
        }
        raw.permissions = nextPerm
      }
      if (args.tools !== undefined) {
        if (!isPlainObject(args.tools)) throw mutateError('bad-request', 'args.tools 必须是对象')
        const prev = isPlainObject(raw.tools) ? raw.tools : {}
        const nextTools: Record<string, unknown> = { ...prev }
        for (const key of Object.keys(args.tools)) {
          if (!['surface', 'disabledGroups', 'computerUse', 'hostBridges'].includes(key)) {
            throw mutateError('bad-request', `tools 不接受字段：${key}`)
          }
          if ((key === 'computerUse' || key === 'hostBridges') && !isPlainObject(args.tools[key])) {
            throw mutateError('bad-request', `args.tools.${key} 必须是对象`)
          }
          if (key === 'computerUse') {
            nextTools[key] = { ...(isPlainObject(prev[key]) ? prev[key] as Record<string, unknown> : {}), ...(args.tools[key] as Record<string, unknown>) }
          } else if (key === 'hostBridges') {
            const prevHB = isPlainObject(prev.hostBridges) ? prev.hostBridges : {}
            const nextHB: Record<string, unknown> = { ...prevHB }
            for (const [bridge, value] of Object.entries(args.tools.hostBridges as Record<string, unknown>)) {
              if (!isPlainObject(value)) throw mutateError('bad-request', `args.tools.hostBridges.${bridge} 必须是对象`)
              nextHB[bridge] = {
                ...(isPlainObject(prevHB[bridge]) ? prevHB[bridge] as Record<string, unknown> : {}),
                ...value,
              }
            }
            nextTools.hostBridges = nextHB
          } else {
            nextTools[key] = args.tools[key]
          }
        }
        raw.tools = nextTools
      }
      let validated
      try {
        validated = parseVoidiaConfig(raw)
      } catch (error) {
        throw mutateError('bad-request', formatUnknownError(error))
      }
      try {
        const text = JSON.stringify(raw, null, 2) + '\n'
        if (file !== undefined) replaceFile(configPath, file.version, text)
        else writeFileSync(configPath, text, { flag: 'wx', flush: true })
      } catch (error) {
        throw mutateError('internal', `写入配置失败：${formatUnknownError(error)}`)
      }
      const payload = {
        needsRestart: true,
        configPath,
        permissions: validated.permissions,
        tools: validated.tools,
      }
      return commit(req, 'security', payload, payload, `权限配置已更新（重启后生效）：${configPath}`)
    }
    default:
      return undefined
  }
}
