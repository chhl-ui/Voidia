import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'

export const ZERO_HASH = '0'.repeat(64)

/** 键按字典序递归排序的 JSON；undefined 值的键与 JSON.stringify 一样被丢弃。 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) {
    return `[${(value as unknown[]).map((item) => canonicalJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

export function sha256hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

const FILE_HASH_CHUNK_BYTES = 1 << 20

/** 整文件 sha256：按块流式读取，避免大文件整块缓冲；全仓唯一实现。 */
export function sha256File(path: string): string {
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(FILE_HASH_CHUNK_BYTES)
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null)
      if (read <= 0) break
      hash.update(chunk.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/** JSONL 只追加事件链的哈希公式：`sha256(`${prevHash}\n${canonicalJson(body)}`)`。 */
export function jsonlChainHash(prevHash: string, body: Record<string, unknown>): string {
  return sha256hex(`${prevHash}\n${canonicalJson(body)}`)
}

/** 参与哈希计算的事件字段（prev_hash/hash 自身除外）。 */
export interface HashableEvent {
  seq: number
  task_id: string
  revision: number
  kind: string
  actor: unknown
  payload: unknown
  ts: number
}

export function eventHash(e: HashableEvent, prevHash: string): string {
  const { seq, task_id, revision, kind, actor, payload, ts } = e
  return sha256hex(prevHash + canonicalJson({ seq, task_id, revision, kind, actor, payload, ts }))
}
