/** ledger.ts 的验收检查 item 判定（文件存在性 / sha256）。 */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { sha256hex } from '../chain/index.ts'
import { raise } from './errors.ts'
import type { CheckSpec } from './types.ts'

export interface CheckResult {
  check: CheckSpec
  ok: boolean
  detail: string
}

export function runCheck(check: CheckSpec): CheckResult {
  switch (check?.kind) {
    case 'file-exists': {
      if (!isAbsolute(check.path)) raise('INVALID_INPUT', 'check.path must be absolute')
      const p = resolve(check.path)
      const ok = existsSync(p)
      return { check, ok, detail: ok ? `file-exists ok: ${p}` : `file-exists 失败: 文件不存在 ${p}` }
    }
    case 'file-sha256': {
      if (!isAbsolute(check.path)) raise('INVALID_INPUT', 'check.path must be absolute')
      const p = resolve(check.path)
      if (!existsSync(p)) {
        return { check, ok: false, detail: `file-sha256 失败: 文件不存在 ${p}` }
      }
      const actual = sha256hex(readFileSync(p))
      const ok = actual === check.sha256
      return { check, ok, detail: ok ? `file-sha256 ok: ${p}` : `file-sha256 失败: 哈希不匹配 ${p}` }
    }
    default:
      raise('INVALID_INPUT', `unknown check kind: ${String((check as { kind?: unknown })?.kind)}`)
  }
}
