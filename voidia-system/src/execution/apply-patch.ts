/**
 * Parser and applier for the Codex/DSH `apply_patch` wire format.
 * Kept dependency-free so the native `apply_patch` builtin can expose
 * multi-hunk edits in one model turn (the B0 R04 run needed 9 separate
 * `edit` calls where DSH used 2 `apply_patch` calls).
 */

export interface ApplyPatchHunk {
  readonly oldLines: readonly string[]
  readonly newLines: readonly string[]
}

export type ParsedApplyPatchOp =
  | { kind: 'add'; path: string; addLines: readonly string[] }
  | { kind: 'update'; path: string; moveTo?: string; hunks: readonly ApplyPatchHunk[] }
  | { kind: 'delete'; path: string }

function fail(detail: string): never {
  throw new Error(`apply_patch: ${detail}`)
}

function isOperationHeader(line: string): boolean {
  return line.startsWith('*** Add File:') || line.startsWith('*** Update File:') || line.startsWith('*** Delete File:')
}

export function parseApplyPatch(input: string): ParsedApplyPatchOp[] {
  if (typeof input !== 'string' || input.trim() === '') fail('input must be a non-empty string')
  const lines = input.replace(/\r\n/g, '\n').split('\n')
  const begin = lines.findIndex((line) => line.trim() === '*** Begin Patch')
  const end = lines.findIndex((line, index) => index > begin && line.trim() === '*** End Patch')
  if (begin < 0 || end < 0) fail('missing *** Begin Patch / *** End Patch markers')
  let endLine = end
  while (endLine > begin + 1 && lines[endLine - 1] === '') endLine -= 1

  const ops: ParsedApplyPatchOp[] = []
  let i = begin + 1
  while (i < endLine) {
    const line = lines[i]!
    if (line === '') { i += 1; continue }
    if (line.startsWith('*** Add File:')) {
      const path = line.slice('*** Add File:'.length).trim()
      if (path === '') fail('empty Add File path')
      i += 1
      const addLines: string[] = []
      while (i < endLine && !isOperationHeader(lines[i]!)) {
        const body = lines[i]!
        if (body === '') { i += 1; continue }
        if (!body.startsWith('+')) fail(`Add File lines must start with +: ${body.slice(0, 80)}`)
        addLines.push(body.slice(1))
        i += 1
      }
      ops.push({ kind: 'add', path, addLines })
      continue
    }
    if (line.startsWith('*** Delete File:')) {
      const path = line.slice('*** Delete File:'.length).trim()
      if (path === '') fail('empty Delete File path')
      i += 1
      while (i < endLine && !isOperationHeader(lines[i]!)) {
        if (lines[i] !== '') fail('Delete File does not accept body lines')
        i += 1
      }
      ops.push({ kind: 'delete', path })
      continue
    }
    if (line.startsWith('*** Update File:')) {
      const path = line.slice('*** Update File:'.length).trim()
      if (path === '') fail('empty Update File path')
      i += 1
      let moveTo: string | undefined
      if (i < endLine && lines[i]!.startsWith('*** Move to:')) {
        moveTo = lines[i]!.slice('*** Move to:'.length).trim()
        if (moveTo === '') fail('empty Move to path')
        i += 1
      }
      const hunks: ApplyPatchHunk[] = []
      let oldLines: string[] = []
      let newLines: string[] = []
      const flush = () => {
        if (oldLines.length === 0 && newLines.length === 0) return
        if (oldLines.length === 0) fail('an update hunk needs at least one context or - line')
        hunks.push({ oldLines, newLines })
        oldLines = []
        newLines = []
      }
      while (i < endLine && !isOperationHeader(lines[i]!)) {
        const hunkLine = lines[i]!
        if (hunkLine.startsWith('@@')) { flush(); i += 1; continue }
        if (hunkLine.trim() === '*** End of File') { i += 1; continue }
        if (hunkLine.startsWith('*** Move to:')) {
          if (moveTo !== undefined || hunks.length > 0 || oldLines.length > 0 || newLines.length > 0) {
            fail('*** Move to: must immediately follow *** Update File:')
          }
          moveTo = hunkLine.slice('*** Move to:'.length).trim()
          if (moveTo === '') fail('empty Move to path')
          i += 1
          continue
        }
        if (hunkLine.startsWith(' ')) {
          const text = hunkLine.slice(1)
          oldLines.push(text)
          newLines.push(text)
        } else if (hunkLine.startsWith('-')) {
          oldLines.push(hunkLine.slice(1))
        } else if (hunkLine.startsWith('+')) {
          newLines.push(hunkLine.slice(1))
        } else if (hunkLine === '') {
          oldLines.push('')
          newLines.push('')
        } else {
          fail(`invalid hunk line: ${hunkLine.slice(0, 100)}`)
        }
        i += 1
      }
      flush()
      if (hunks.length === 0 && moveTo === undefined) fail('Update File has no hunks')
      ops.push({ kind: 'update', path, hunks, ...(moveTo === undefined ? {} : { moveTo }) })
      continue
    }
    fail(`unexpected line before next file operation: ${line.slice(0, 100)}`)
  }
  if (ops.length === 0) fail('patch contains no file operations')
  return ops
}

function findBlock(text: string, block: string): number {
  let from = 0
  for (;;) {
    const index = text.indexOf(block, from)
    if (index < 0) return -1
    const beforeOk = index === 0 || text[index - 1] === '\n'
    const after = index + block.length
    const afterOk = after === text.length || text[after] === '\n'
    if (beforeOk && afterOk) return index
    from = index + 1
  }
}

export function applyHunksToText(text: string, hunks: readonly ApplyPatchHunk[]): string {
  const hadCrlf = text.includes('\r\n')
  let current = hadCrlf ? text.replace(/\r\n/g, '\n') : text
  for (const hunk of hunks) {
    const oldBlock = hunk.oldLines.join('\n')
    const newBlock = hunk.newLines.join('\n')
    const index = findBlock(current, oldBlock)
    if (index < 0) throw new Error(`apply_patch: hunk not found (${oldBlock.split('\n')[0]?.slice(0, 100) ?? ''})`)
    current = current.slice(0, index) + newBlock + current.slice(index + oldBlock.length)
  }
  return hadCrlf ? current.replace(/\n/g, '\r\n') : current
}

export function addFileText(lines: readonly string[]): string {
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}
