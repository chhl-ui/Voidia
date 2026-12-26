/** ledger.ts 的验收检查 item 判定（文件存在性 / sha256）。 */
import type { DatabaseSync } from 'node:sqlite'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { sha256File } from '../chain/index.ts'
import { blockingArtifactProblems, isStructuredDeliverablePath, verifyArtifact } from '../artifacts/index.ts'
import { raise } from './errors.ts'
import type { CheckSpec, EvidenceRecord, TaskId } from './types.ts'

interface EvidenceProblem {
  code: 'EVIDENCE_MISSING' | 'ARTIFACT_INVALID'
  detail: string
}

/** 检查每个路径最后登记的版本。没有登记证据的 Owner 任务仍可人工验收。 */
export function checkEvidence(records: readonly EvidenceRecord[], checkStructure = false): EvidenceProblem | undefined {
  const latest = new Map(records.map(e => [resolve(e.artifactPath), e.sha256]))
  for (const [path, digest] of latest) {
    if (!existsSync(path)) return { code: 'EVIDENCE_MISSING', detail: 'missing evidence (' + path + ')' }
    try {
      if (!statSync(path).isFile()) throw Error('not a file')
      if (checkStructure && isStructuredDeliverablePath(path)) {
        const errors = blockingArtifactProblems(verifyArtifact(path))
        if (errors.length) {
          const details = errors.slice(0, 5).map(p => '[' + p.code + '] ' + p.detail).join('; ')
          return { code: 'ARTIFACT_INVALID', detail: 'structured deliverable failed validation (' + path + '): ' + details }
        }
      }
      if (sha256File(path) !== digest) {
        return { code: 'ARTIFACT_INVALID', detail: 'ARTIFACT_STALE: ' + path + ' 已变化，请核对后重新登记证据。' }
      }
    } catch {
      return { code: 'ARTIFACT_INVALID', detail: 'ARTIFACT_STALE: 无法读取交付文件 ' + path }
    }
  }
  return undefined
}

/** 以最后一次声明作为证据集合的边界。备注和计费不会替换送审版本。 */
export function finalEvidenceProblem(db: DatabaseSync, id: TaskId, records: EvidenceRecord[]): EvidenceProblem | undefined {
  const changed = db.prepare(`
    SELECT 1 FROM ledger_events WHERE task_id = ? AND kind = 'evidence.added'
      AND revision > (SELECT max(revision) FROM ledger_events WHERE task_id = ? AND kind = 'task.done-claimed')
    LIMIT 1`).get(id, id)
  if (changed) return { code: 'ARTIFACT_INVALID', detail: 'ARTIFACT_STALE: 声明完成后证据已更新，请重新提交。' }
  return checkEvidence(records)
}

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
      try {
        if (!statSync(p).isFile()) return { check, ok: false, detail: `file-sha256 失败: 非普通文件 ${p}` }
        const ok = sha256File(p) === check.sha256
        return { check, ok, detail: ok ? `file-sha256 ok: ${p}` : `file-sha256 失败: 哈希不匹配 ${p}` }
      } catch {
        return { check, ok: false, detail: `file-sha256 失败: 无法读取文件 ${p}` }
      }
    }
    default:
      raise('INVALID_INPUT', `unknown check kind: ${String((check as { kind?: unknown })?.kind)}`)
  }
}
