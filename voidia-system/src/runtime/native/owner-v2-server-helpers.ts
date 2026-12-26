/**
 * owner-v2-server.ts 的传输层小工具：常量、effect 摘要与非枚举错误码映射。
 */
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import type { Effect } from '../../engine/contracts.ts'
import type { OwnerV2ErrorCode } from './owner-v2-protocol.ts'

export const MAX_COALESCED_TEXT_CHARS = 16 * 1024
export const DEFAULT_HIGH_WATER_BYTES = 64 * 1024
export const DEFAULT_PAGE_SIZE = 50

export function effectArgsDigest(effect: Effect): string {
  if (effect.publication) return sha256hex(canonicalJson({ tool: 'publish_text', publication: effect.publication }))
  if (effect.calculation) return sha256hex(canonicalJson({ tool: 'calculate', calculation: effect.calculation }))
  return sha256hex(canonicalJson({ tool: 'append_marker', marker: effect.marker }))
}

export function effectToolName(effect: Effect): string {
  if (effect.publication) return 'publish_text'
  if (effect.calculation) return 'calculate'
  return 'append_marker'
}

export function domainErrorCode(code: string): OwnerV2ErrorCode {
  switch (code) {
    case 'bad-request':
    case 'unavailable':
    case 'conflict':
    case 'forbidden':
    case 'session-not-visible':
    case 'internal':
      return code
    default:
      return 'internal'
  }
}
