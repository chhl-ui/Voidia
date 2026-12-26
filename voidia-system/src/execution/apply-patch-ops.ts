/**
 * `apply_patch` 补丁操作解析（从 `src/authority/classify.ts` 下沉）。
 *
 * K2a 分类（`src/authority/classify.ts`）与工作区写前快照
 * （`src/runtime/execution/workspace-undo-targets.ts`）共用同一解析器，避免两套实现漂移。
 */
import { raise } from '../authority/errors.ts'

export interface ApplyPatchOp {
  kind: 'add' | 'update' | 'delete'
  path: string
  moveTo?: string
}

/**
 * 解析 Codex `apply_patch` 的全部操作目标路径（Stage 2 工具补齐 3）。
 * 任何畸形/空路径/缺定界符/无操作补丁一律抛 INVALID_INPUT（fail-closed）。
 */
export function parseApplyPatchOps(input: string): ApplyPatchOp[] {
  if (typeof input !== 'string' || input.trim() === '') {
    raise('INVALID_INPUT', 'apply_patch: input must be a non-empty string')
  }
  const lines = input.split(/\r?\n/)
  const beginIdx = lines.findIndex((l) => l.trim() === '*** Begin Patch')
  const endIdx = lines.findIndex((l, i) => i > beginIdx && l.trim() === '*** End Patch')
  if (beginIdx < 0 || endIdx < 0) {
    raise('INVALID_INPUT', 'apply_patch: missing *** Begin Patch / *** End Patch markers')
  }
  const ops: ApplyPatchOp[] = []
  for (let i = beginIdx + 1; i < endIdx; i += 1) {
    const line = lines[i]!
    if (line.startsWith('*** Add File:')) {
      const p = line.slice('*** Add File:'.length).trim()
      if (p === '') raise('INVALID_INPUT', 'apply_patch: empty Add File path')
      ops.push({ kind: 'add', path: p })
    } else if (line.startsWith('*** Update File:')) {
      const p = line.slice('*** Update File:'.length).trim()
      if (p === '') raise('INVALID_INPUT', 'apply_patch: empty Update File path')
      const op: ApplyPatchOp = { kind: 'update', path: p }
      const next = lines[i + 1]
      if (next !== undefined && next.startsWith('*** Move to:')) {
        const dest = next.slice('*** Move to:'.length).trim()
        if (dest === '') raise('INVALID_INPUT', 'apply_patch: empty Move to path')
        op.moveTo = dest
        i += 1
      }
      ops.push(op)
    } else if (line.startsWith('*** Delete File:')) {
      const p = line.slice('*** Delete File:'.length).trim()
      if (p === '') raise('INVALID_INPUT', 'apply_patch: empty Delete File path')
      ops.push({ kind: 'delete', path: p })
    } else if (line.startsWith('*** Move to:')) {
      raise('INVALID_INPUT', 'apply_patch: *** Move to: must immediately follow *** Update File:')
    }
  }
  if (ops.length === 0) {
    raise('INVALID_INPUT', 'apply_patch: patch contains no file operations')
  }
  return ops
}
