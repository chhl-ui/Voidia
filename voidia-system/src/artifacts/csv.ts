import type { ArtifactProblem } from './xlsx.ts'

export interface CsvVerifyStats {
  rowCount: number
  columnCount: number
  headerBlankCount: number
}

/** Count logical records, but report the starting physical line of a bad record.
 * Scan once without materializing rows or copying data fields into the tool result. */
export function inspectCsv(text: string, problems: ArtifactProblem[]): CsvVerifyStats {
  const stats = { rowCount: 0, columnCount: 0, headerBlankCount: 0 }
  let line = 1, recordLine = 1, fieldStart = 0, columns = 0
  let quoted = false, closed = false
  let mismatches = 0
  const limit = 10
  function finishRecord() {
    stats.rowCount++
    if (stats.rowCount === 1) {
      stats.columnCount = columns
      if (stats.headerBlankCount) problems.push({
        code: 'csv-blank-header', detail: 'CSV 表头存在 ' + stats.headerBlankCount + ' 个空单元格',
      })
    } else if (columns !== stats.columnCount) {
      mismatches++
      if (mismatches <= limit) problems.push({
        code: 'csv-column-mismatch',
        detail: '第 ' + recordLine + ' 行列数 (' + columns + ') 与表头列数 (' + stats.columnCount + ') 不一致',
      })
    }
    columns = 0
  }

  for (let i = 0; i <= text.length; i++) {
    const ch = text[i]
    const newline = ch === '\r' || ch === '\n'
    if (quoted) {
      if (ch === undefined) {
        problems.push({ code: 'csv-unclosed-quote', detail: '第 ' + recordLine + ' 行开始的记录有未闭合的引号' })
        break
      }
      if (ch === '"') {
        if (text[i + 1] === '"') i++
        else { quoted = false; closed = true }
      } else if (newline) {
        if (ch === '\r' && text[i + 1] === '\n') i++
        line++
      }
      continue
    }
    if (ch === '"' && i === fieldStart) {
      quoted = true
      continue
    }
    if (ch !== undefined && ch !== ',' && !newline) {
      if (ch !== '"' && !closed) continue
      problems.push({ code: 'csv-invalid-quote', detail: '第 ' + line + ' 行第 ' + (columns + 1) + ' 列引号位置错误' })
      break
    }

    // Preserve the existing blank-line policy, but an explicitly quoted "" is a field.
    const blankLine = columns === 0 && ch !== ',' && !closed && !text.slice(fieldStart, i).trim()
    if (!blankLine) {
      columns++
      if (!stats.rowCount) {
        const header = closed ? text.slice(fieldStart + 1, i - 1) : text.slice(fieldStart, i)
        if (!header.trim()) stats.headerBlankCount++
      }
      if (ch !== ',') finishRecord()
    }
    if (newline) {
      if (ch === '\r' && text[i + 1] === '\n') i++
      recordLine = ++line
    }
    fieldStart = i + 1
    closed = false
  }
  if (mismatches > limit) problems.push({
    code: 'csv-column-mismatch', detail: '共 ' + mismatches + ' 条记录列数不一致，仅列出前 ' + limit + ' 条',
  })
  if (!stats.rowCount && !problems.some(p => p.code === 'csv-invalid-quote' || p.code === 'csv-unclosed-quote')) {
    problems.push({ code: 'csv-empty', detail: 'CSV 文件为空' })
  }
  return stats
}
