/**
 * Owner Protocol v2: versioned RPC & durable event-stream wire contracts.
 *
 * Thin facade re-exporting all wire types, strict decoder, transport helpers,
 * endpoint reader, pipe name generator, and approval decision summary builder.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  OWNER_V2_ENDPOINT_FILE,
  type OwnerV2ApprovalDecisionSummary,
  type OwnerV2EndpointInfo,
} from './owner-v2-protocol-types.ts'

export { encode, lineParser, listenPipe, pipeConnect } from '../../supervisor/protocol.ts'
export * from './owner-v2-protocol-types.ts'
export * from './owner-v2-protocol-decode.ts'

export function readOwnerV2Endpoint(dataRoot: string): OwnerV2EndpointInfo | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, OWNER_V2_ENDPOINT_FILE), 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const o = raw as Record<string, unknown>
    if (
      typeof o.version !== 'string' || o.version === ''
      || typeof o.pipe !== 'string' || o.pipe === ''
      || typeof o.pid !== 'number' || !Number.isInteger(o.pid) || o.pid <= 0
      || typeof o.startedAt !== 'number' || !Number.isFinite(o.startedAt)
      || o.engine !== 'native'
    ) {
      return undefined
    }
    return {
      version: o.version,
      pipe: o.pipe,
      pid: o.pid,
      startedAt: o.startedAt,
      engine: 'native',
    }
  } catch {
    return undefined
  }
}

export function ownerV2PipeName(): string {
  return `\\\\.\\pipe\\voidia-owner-v2-${randomUUID().replace(/-/g, '')}`
}

/**
 * 30 秒人类拍板摘要：只包含让所有者当场决定「允许这一次 / 拒绝」所需的字段，
 * 不复制模型转述，不包含持久授权承诺。随 `approval.pending` 载荷与快照一起传递。
 */
export function buildApprovalDecisionSummary(info: {
  tool: string
  reason: string
  capabilities: readonly string[]
  argsDigest: string
  stepNo: number
  taskRevision: number
  riskTier?: string
  grantable?: boolean
  narrowedScope?: string
}): OwnerV2ApprovalDecisionSummary {
  const flat = info.reason.replace(/\s+/g, ' ').trim()
  return {
    headline: `允许 ${info.tool || '未知工具'} 执行这一步？`,
    // The exact, bounded input and selected target must be visible before desktop dispatch.
    reason: info.tool === 'voidia_computer_use' ? info.reason : flat.length <= 240 ? flat : `${flat.slice(0, 239)}…`,
    scope: [...info.capabilities],
    consequence: '仅批准这一次调用，不产生持久授权；拒绝则本次调用不执行。',
    digestShort: info.argsDigest.slice(0, 16),
    stepNo: info.stepNo,
    taskRevision: info.taskRevision,
    ...(info.riskTier === undefined ? {} : { riskTier: info.riskTier }),
    ...(info.grantable === undefined ? {} : { grantable: info.grantable }),
    ...(info.narrowedScope === undefined ? {} : { narrowedScope: info.narrowedScope }),
  }
}
