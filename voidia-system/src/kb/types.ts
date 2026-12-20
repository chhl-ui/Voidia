/** 外部静态知识库 KB 类型定义（ADR-23 / P2-c）。 */

export type KbSourceTrust = 'owner' | 'local' | 'external'

export type KbEntryStatus = 'active' | 'conflicted' | 'superseded' | 'retracted'
export type KbRelationKind = 'supersedes' | 'retracts' | 'conflicts'

/**
 * M5-3：检索显式降权权重。冲突只是标注并适度降权；被替代/撤回的旧条目继续可见
 * （可追溯），但分数被压低并明确带状态与替代来源。
 */
export const KB_STATUS_WEIGHT: Readonly<Record<KbEntryStatus, number>> = Object.freeze({
  active: 1,
  conflicted: 0.6,
  superseded: 0.25,
  retracted: 0.1,
})

export interface KbRelation {
  relationId: string
  /** 新结论/撤回来源（supersedes/retracts），或冲突对中字典序较小的一方。 */
  fromUri: string
  /** 被替代/被撤回的旧条目，或冲突对中字典序较大的一方。 */
  toUri: string
  kind: KbRelationKind
  note: string
  createdAtMs: number
}

export interface KbStatusInfo {
  uri: string
  version: number
  status: KbEntryStatus
  weight: number
  /** 沿 supersedes/retracts 链走到的最终来源；active/仅冲突时为 null。 */
  replacementUri: string | null
  /** [当前 uri, 直接替代者, ..., 最终来源]；无替代/撤回关系时只有 [uri]。 */
  statusChain: string[]
  conflictsWith: string[]
}

export interface KbDocumentVersion {
  docId: string
  uri: string
  version: number
  title: string
  contentSha256: string
  sourceTrust: KbSourceTrust
  tags: string[]
  chunkCount: number
  byteLength: number
  createdAtMs: number
  isCurrent: boolean
  /** 旧库迁移产生的版本存根没有原文快照（content_text 为 NULL），必须如实标记。 */
  contentAvailable: boolean
}

export interface KbDocumentVersionDetail extends KbDocumentVersion {
  content: string | null
}

export interface KbDocument {
  docId: string
  uri: string
  title: string
  contentSha256: string
  sourceTrust: KbSourceTrust
  tags: string[]
  chunkCount: number
  byteLength: number
  updatedAtMs: number
  version: number
  status: KbEntryStatus
  weight: number
  replacementUri: string | null
  statusChain: string[]
  conflictsWith: string[]
}

export interface KbChunk {
  chunkId: string
  docId: string
  chunkIndex: number
  heading: string | null
  /** 页号（1 起）。纯文本/Markdown 无页概念时为 null；PDF 由提取器给出页起点。 */
  page: number | null
  text: string
  charStart: number
  charEnd: number
  tokenEstimate: number
}

/** 读取单块的返回：块本身 + 所属文档（引用与信任等级都要随内容一起给出）。 */
export interface KbChunkRef {
  chunk: KbChunk
  document: KbDocument
}

export interface KbIngestInput {
  uri: string
  title?: string
  content: string
  sourceTrust?: KbSourceTrust
  tags?: readonly string[]
  maxChunkChars?: number
  overlapChars?: number
  /**
   * 各页起始字符偏移（升序，第 1 页一般为 0）。PDF 提取器给出；纯文本不传。
   * 传入后每块带 1 起的页号，引用可回到「第几页第几段」。
   */
  pageStarts?: readonly number[]
}

export interface KbIngestResult {
  status: 'inserted' | 'updated' | 'unchanged'
  doc: KbDocument
}

/** 逐文件读取器：默认按 UTF-8 读文本；CLI 用它在导入时接上 PDF 文本层。 */
export type KbReadFile = (
  fullPath: string,
  relPosix: string,
) => { content: string; pageStarts?: readonly number[] }

export interface KbIngestDirectoryOptions {
  extensions?: readonly string[]
  sourceTrust?: KbSourceTrust
  tags?: readonly string[]
  pruneMissing?: boolean
  maxChunkChars?: number
  overlapChars?: number
  /** 覆盖默认的 `readFileSync(utf8)`；PDF 等二进制格式由调用方提供提取器。 */
  readFile?: KbReadFile
}

export interface KbIngestDirectoryResult {
  inserted: number
  updated: number
  unchanged: number
  removed: number
}

export interface KbSearchQuery {
  query: string
  limit?: number
  tags?: readonly string[]
  uriPrefix?: string
  allowedTrusts?: readonly KbSourceTrust[]
}

export interface KbSearchHit {
  chunkId: string
  docId: string
  uri: string
  title: string
  heading: string | null
  /** 页号（1 起）；无页概念为 null。 */
  page: number | null
  snippet: string
  text: string
  score: number
  sourceTrust: KbSourceTrust
  tags: string[]
  citation: string
  version: number
  status: KbEntryStatus
  weight: number
  replacementUri: string | null
  statusChain: string[]
  conflictsWith: string[]
}
