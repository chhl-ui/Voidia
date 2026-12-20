/**
 * 外部静态知识库 KB（ADR-23 / P2-c）：
 *
 * 与对话记忆库（`memory.sqlite`）物理隔离：
 * - 独立库文件 `kb.sqlite`（WAL + `busy_timeout = 5000` + `foreign_keys = ON`）；
 * - 文档按 `uri` 增量更新：内容/元数据 sha256 未变时跳过重建；更新时同步清理并重建 FTS5 trigram；
 * - **无时间衰减、无访问计数副作用**：静态技术手册/文献不会随时间老化，且 479 题对话检索门禁完全不受影响；
 * - 命中携带统一引用标识（`[kb:<uri>#chunk-<n>]`）与显式 `sourceTrust` 标记。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { sha256hex } from '../chain/index.ts'
import { chunkDocument } from './chunker.ts'
import type {
  KbChunk,
  KbChunkRef,
  KbDocument,
  KbDocumentVersion,
  KbDocumentVersionDetail,
  KbEntryStatus,
  KbIngestDirectoryOptions,
  KbIngestDirectoryResult,
  KbIngestInput,
  KbIngestResult,
  KbRelation,
  KbRelationKind,
  KbSearchHit,
  KbSearchQuery,
  KbSourceTrust,
  KbStatusInfo,
} from './types.ts'
import { KB_STATUS_WEIGHT } from './types.ts'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kb_documents (
  doc_id          TEXT PRIMARY KEY,
  uri             TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL,
  content_sha256  TEXT NOT NULL,
  source_trust    TEXT NOT NULL DEFAULT 'local' CHECK (source_trust IN ('owner','local','external')),
  tags_json       TEXT NOT NULL DEFAULT '[]',
  chunk_count     INTEGER NOT NULL DEFAULT 0,
  byte_length     INTEGER NOT NULL DEFAULT 0,
  updated_at_ms   INTEGER NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  rowid           INTEGER PRIMARY KEY AUTOINCREMENT,
  chunk_id        TEXT NOT NULL UNIQUE,
  doc_id          TEXT NOT NULL REFERENCES kb_documents(doc_id) ON DELETE CASCADE,
  chunk_index     INTEGER NOT NULL,
  heading         TEXT,
  page            INTEGER,
  body            TEXT NOT NULL,
  char_start      INTEGER NOT NULL,
  char_end        INTEGER NOT NULL,
  token_estimate  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks(doc_id, chunk_index);

CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts_chunks USING fts5(body, tokenize='trigram');

CREATE TABLE IF NOT EXISTS kb_document_versions (
  doc_id          TEXT NOT NULL,
  version         INTEGER NOT NULL,
  uri             TEXT NOT NULL,
  title           TEXT NOT NULL,
  content_sha256  TEXT NOT NULL,
  source_trust    TEXT NOT NULL,
  tags_json       TEXT NOT NULL DEFAULT '[]',
  chunk_count     INTEGER NOT NULL DEFAULT 0,
  byte_length     INTEGER NOT NULL DEFAULT 0,
  content_text    TEXT,
  created_at_ms   INTEGER NOT NULL,
  PRIMARY KEY (doc_id, version)
);
CREATE INDEX IF NOT EXISTS idx_kb_document_versions_uri ON kb_document_versions(uri, version);

CREATE TABLE IF NOT EXISTS kb_relations (
  relation_id     TEXT PRIMARY KEY,
  from_uri        TEXT NOT NULL,
  to_uri          TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('supersedes','retracts','conflicts')),
  note            TEXT NOT NULL DEFAULT '',
  created_at_ms   INTEGER NOT NULL,
  UNIQUE (from_uri, to_uri, kind)
);
CREATE INDEX IF NOT EXISTS idx_kb_relations_to ON kb_relations(to_uri);
CREATE INDEX IF NOT EXISTS idx_kb_relations_from ON kb_relations(from_uri);
`

const VALID_TRUSTS = new Set<KbSourceTrust>(['owner', 'local', 'external'])
const DEFAULT_EXTENSIONS = ['.md', '.txt']
const SKIP_DIRS = new Set(['.git', 'node_modules'])
const MAX_SNIPPET_CHARS = 240

interface DocRow {
  doc_id: string
  uri: string
  title: string
  content_sha256: string
  source_trust: KbSourceTrust
  tags_json: string
  chunk_count: number
  byte_length: number
  updated_at_ms: number
  version: number
}

interface VersionRow {
  doc_id: string
  version: number
  uri: string
  title: string
  content_sha256: string
  source_trust: KbSourceTrust
  tags_json: string
  chunk_count: number
  byte_length: number
  content_text: string | null
  created_at_ms: number
}

interface RelationRow {
  relation_id: string
  from_uri: string
  to_uri: string
  kind: KbRelationKind
  note: string
  created_at_ms: number
}

interface ChunkJoinRow {
  chunk_id: string
  doc_id: string
  chunk_index: number
  heading: string | null
  page: number | null
  body: string
  uri: string
  title: string
  source_trust: KbSourceTrust
  tags_json: string
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`)
}

function stableDocId(uri: string): string {
  return `kbdoc-${createHash('sha256').update(uri, 'utf8').digest('hex').slice(0, 24)}`
}

function stableChunkId(docId: string, chunkIndex: number): string {
  return `${docId}#c${chunkIndex}`
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags) || tags.length === 0) return []
  const uniq = new Set<string>()
  for (const t of tags) {
    if (typeof t === 'string') {
      const trimmed = t.trim()
      if (trimmed !== '') uniq.add(trimmed)
    }
  }
  return [...uniq].sort()
}

function mapDocRow(r: DocRow, status: KbStatusInfo): KbDocument {
  return {
    docId: r.doc_id,
    uri: r.uri,
    title: r.title,
    contentSha256: r.content_sha256,
    sourceTrust: r.source_trust,
    tags: JSON.parse(r.tags_json) as string[],
    chunkCount: r.chunk_count,
    byteLength: r.byte_length,
    updatedAtMs: r.updated_at_ms,
    version: r.version,
    status: status.status,
    weight: status.weight,
    replacementUri: status.replacementUri,
    statusChain: status.statusChain,
    conflictsWith: status.conflictsWith,
  }
}

function mapRelationRow(r: RelationRow): KbRelation {
  return {
    relationId: r.relation_id,
    fromUri: r.from_uri,
    toUri: r.to_uri,
    kind: r.kind,
    note: r.note,
    createdAtMs: r.created_at_ms,
  }
}

function mapVersionRow(r: VersionRow, currentVersion: number | undefined): KbDocumentVersion {
  return {
    docId: r.doc_id,
    uri: r.uri,
    version: r.version,
    title: r.title,
    contentSha256: r.content_sha256,
    sourceTrust: r.source_trust,
    tags: JSON.parse(r.tags_json) as string[],
    chunkCount: r.chunk_count,
    byteLength: r.byte_length,
    createdAtMs: r.created_at_ms,
    isCurrent: currentVersion !== undefined && r.version === currentVersion,
    contentAvailable: r.content_text !== null,
  }
}

function extractQueryTokens(rawQuery: string): string[] {
  const cleaned = rawQuery.trim()
  if (cleaned === '') return []
  const parts = cleaned
    .split(/[\s,.;:!?()[\]{}<>"'`~@#$%^&*+=|\\/\-，。；：！？（）【】《》“”‘’、]+/)
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p !== '')
  const uniq = new Set<string>(parts)
  if (uniq.size === 0) {
    uniq.add(cleaned.toLowerCase())
  }
  return [...uniq].slice(0, 24)
}

function countOccurrences(haystackLower: string, needleLower: string): number {
  if (needleLower === '' || haystackLower === '') return 0
  let count = 0
  let pos = 0
  while (count < 5) {
    const idx = haystackLower.indexOf(needleLower, pos)
    if (idx < 0) break
    count += 1
    pos = idx + needleLower.length
  }
  return count
}

function buildSnippet(text: string, tokens: readonly string[]): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= MAX_SNIPPET_CHARS) return flat

  const lower = flat.toLowerCase()
  let firstIdx = -1
  for (const tok of tokens) {
    const idx = lower.indexOf(tok)
    if (idx >= 0 && (firstIdx < 0 || idx < firstIdx)) firstIdx = idx
  }
  if (firstIdx < 0) {
    return `${flat.slice(0, MAX_SNIPPET_CHARS - 3)}...`
  }

  const start = Math.max(0, firstIdx - 60)
  const end = Math.min(flat.length, start + MAX_SNIPPET_CHARS)
  const prefix = start > 0 ? '...' : ''
  const suffix = end < flat.length ? '...' : ''
  return `${prefix}${flat.slice(start, end)}${suffix}`
}

function dirUriPrefix(dirPath: string): string {
  const resolved = resolve(dirPath).replace(/\\/g, '/').replace(/\/+$/, '')
  return `kb-dir://${resolved}/`
}

export class KbStore {
  private readonly db: DatabaseSync
  private readonly now: () => number

  private constructor(db: DatabaseSync, now: () => number) {
    this.db = db
    this.now = now
  }

  static open(dbPath: string, opts: { now?: () => number } = {}): KbStore {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(SCHEMA)
        // 旧库补列：`CREATE TABLE IF NOT EXISTS` 不会给已存在的表加列。
        // 页号是 T2-a 新增的引用维度，旧库升级后必须能读到 page（null = 无页概念）。
        const cols = db.prepare('PRAGMA table_info(kb_chunks)').all() as Array<{ name: string }>
        if (!cols.some((c) => c.name === 'page')) {
          db.exec('ALTER TABLE kb_chunks ADD COLUMN page INTEGER')
        }
        // M5-3 版本演进：旧 kb_documents 补 version 列，并为已有文档回填版本存根
        //（旧库没有原文快照，content_text 保持 NULL → contentAvailable=false）。
        const docCols = db.prepare('PRAGMA table_info(kb_documents)').all() as Array<{ name: string }>
        if (!docCols.some((c) => c.name === 'version')) {
          db.exec('ALTER TABLE kb_documents ADD COLUMN version INTEGER NOT NULL DEFAULT 1')
        }
        db.exec(`
          INSERT OR IGNORE INTO kb_document_versions
            (doc_id, version, uri, title, content_sha256, source_trust, tags_json,
             chunk_count, byte_length, content_text, created_at_ms)
          SELECT doc_id, version, uri, title, content_sha256, source_trust, tags_json,
                 chunk_count, byte_length, NULL, updated_at_ms
            FROM kb_documents
        `)
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      return new KbStore(db, opts.now ?? (() => Date.now()))
    } catch (err) {
      try { db.close() } catch { /* ignore */ }
      throw err
    }
  }

  close(): void {
    this.db.close()
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  }

  private deleteDocChunksAndFts(docId: string): void {
    // 必须先按 rowid 清 kb_fts_chunks 再删 kb_chunks，避免 FTS5 残存孤儿 rowid。
    this.db.prepare(
      'DELETE FROM kb_fts_chunks WHERE rowid IN (SELECT rowid FROM kb_chunks WHERE doc_id = ?)',
    ).run(docId)
    this.db.prepare('DELETE FROM kb_chunks WHERE doc_id = ?').run(docId)
  }

  /** M5-3：由 relations 计算每条文档的显式生命周期状态与权重（只读派生，无缓存表）。 */
  private computeStatuses(): Map<string, KbStatusInfo> {
    const docs = this.db.prepare('SELECT uri, version FROM kb_documents').all() as Array<{ uri: string; version: number }>
    const relationRows = this.db.prepare(
      'SELECT * FROM kb_relations ORDER BY created_at_ms ASC, relation_id ASC',
    ).all() as unknown as RelationRow[]
    const replacementByTarget = new Map<string, KbRelation>()
    const conflicts = new Map<string, Set<string>>()
    for (const row of relationRows) {
      const rel = mapRelationRow(row)
      if (rel.kind === 'conflicts') {
        const a = conflicts.get(rel.fromUri) ?? new Set<string>()
        a.add(rel.toUri)
        conflicts.set(rel.fromUri, a)
        const b = conflicts.get(rel.toUri) ?? new Set<string>()
        b.add(rel.fromUri)
        conflicts.set(rel.toUri, b)
      } else if (!replacementByTarget.has(rel.toUri)) {
        replacementByTarget.set(rel.toUri, rel)
      }
    }
    const out = new Map<string, KbStatusInfo>()
    for (const doc of docs) {
      const chain = [doc.uri]
      const seen = new Set([doc.uri])
      let cursor = doc.uri
      let sawRetract = false
      let cycle = false
      for (;;) {
        const rel = replacementByTarget.get(cursor)
        if (rel === undefined) break
        if (seen.has(rel.fromUri)) { cycle = true; break }
        seen.add(rel.fromUri)
        chain.push(rel.fromUri)
        if (rel.kind === 'retracts') sawRetract = true
        cursor = rel.fromUri
      }
      const conflictList = [...(conflicts.get(doc.uri) ?? [])].sort()
      const status: KbEntryStatus = cycle
        ? 'conflicted'
        : sawRetract
          ? 'retracted'
          : chain.length > 1
            ? 'superseded'
            : conflictList.length > 0 ? 'conflicted' : 'active'
      out.set(doc.uri, {
        uri: doc.uri,
        version: doc.version,
        status,
        weight: KB_STATUS_WEIGHT[status],
        replacementUri: chain.length > 1 ? chain[chain.length - 1] : null,
        statusChain: chain,
        conflictsWith: conflictList,
      })
    }
    return out
  }

  private docFromRow(row: DocRow, statuses?: Map<string, KbStatusInfo>): KbDocument {
    const status = (statuses ?? this.computeStatuses()).get(row.uri)
    if (status === undefined) {
      return mapDocRow(row, {
        uri: row.uri, version: row.version, status: 'active', weight: KB_STATUS_WEIGHT.active,
        replacementUri: null, statusChain: [row.uri], conflictsWith: [],
      })
    }
    return mapDocRow(row, status)
  }

  /** 增量摄入单篇文档：内容与元数据 sha256 一致时零写入跳过。 */
  ingest(input: KbIngestInput): KbIngestResult {
    if (typeof input?.uri !== 'string' || input.uri.trim() === '') {
      throw new Error('kb: uri must be a non-empty string')
    }
    if (typeof input.content !== 'string') {
      throw new Error('kb: content must be a string')
    }
    const uri = input.uri.trim()
    const sourceTrust: KbSourceTrust = input.sourceTrust ?? 'local'
    if (!VALID_TRUSTS.has(sourceTrust)) {
      throw new Error(`kb: invalid sourceTrust ${String(sourceTrust)}`)
    }
    const title = (typeof input.title === 'string' && input.title.trim() !== '')
      ? input.title.trim()
      : (basename(uri) || uri)
    const tags = normalizeTags(input.tags)
    const tagsJson = JSON.stringify(tags)
    const byteLength = Buffer.byteLength(input.content, 'utf8')
    const contentSha256 = sha256hex(Buffer.from(input.content, 'utf8'))

    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM kb_documents WHERE uri = ?').get(uri) as DocRow | undefined
      if (
        existing !== undefined
        && existing.content_sha256 === contentSha256
        && existing.title === title
        && existing.source_trust === sourceTrust
        && existing.tags_json === tagsJson
      ) {
        return { status: 'unchanged' as const, doc: this.docFromRow(existing) }
      }

      const nowMs = this.now()
      const docId = existing?.doc_id ?? stableDocId(uri)
      const previousVersion = existing === undefined
        ? ((this.db.prepare('SELECT MAX(version) AS v FROM kb_document_versions WHERE doc_id = ?').get(docId) as
          | { v: number | null }
          | undefined)?.v ?? 0)
        : existing.version
      const version = previousVersion + 1
      const chunks = chunkDocument(input.content, {
        maxChunkChars: input.maxChunkChars,
        overlapChars: input.overlapChars,
        pageStarts: input.pageStarts,
      })

      if (existing !== undefined) {
        this.deleteDocChunksAndFts(docId)
        this.db.prepare(
          `UPDATE kb_documents
              SET title = ?, content_sha256 = ?, source_trust = ?, tags_json = ?,
                  chunk_count = ?, byte_length = ?, updated_at_ms = ?, version = ?
            WHERE doc_id = ?`,
        ).run(title, contentSha256, sourceTrust, tagsJson, chunks.length, byteLength, nowMs, version, docId)
      } else {
        this.db.prepare(
          `INSERT INTO kb_documents
            (doc_id, uri, title, content_sha256, source_trust, tags_json, chunk_count, byte_length, updated_at_ms, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(docId, uri, title, contentSha256, sourceTrust, tagsJson, chunks.length, byteLength, nowMs, version)
      }

      // 版本演进：每次 inserted/updated 都留下不可变版本行（含原文快照）；unchanged 不写。
      this.db.prepare(
        `INSERT OR REPLACE INTO kb_document_versions
          (doc_id, version, uri, title, content_sha256, source_trust, tags_json,
           chunk_count, byte_length, content_text, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        docId, version, uri, title, contentSha256, sourceTrust, tagsJson,
        chunks.length, byteLength, input.content, nowMs,
      )

      const insertChunk = this.db.prepare(
        `INSERT INTO kb_chunks
          (chunk_id, doc_id, chunk_index, heading, page, body, char_start, char_end, token_estimate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertFts = this.db.prepare('INSERT INTO kb_fts_chunks(rowid, body) VALUES (?, ?)')

      for (const c of chunks) {
        const res = insertChunk.run(
          stableChunkId(docId, c.chunkIndex),
          docId,
          c.chunkIndex,
          c.heading,
          c.page,
          c.text,
          c.charStart,
          c.charEnd,
          c.tokenEstimate,
        )
        insertFts.run(res.lastInsertRowid, c.text)
      }

      const updatedRow = this.db.prepare('SELECT * FROM kb_documents WHERE doc_id = ?').get(docId) as unknown as DocRow
      return {
        status: existing === undefined ? ('inserted' as const) : ('updated' as const),
        doc: this.docFromRow(updatedRow),
      }
    })
  }

  /** 递归增量同步目录，可配合 `pruneMissing` 清理该目录下已删除文件的索引。 */
  ingestDirectory(dirPath: string, opts: KbIngestDirectoryOptions = {}): KbIngestDirectoryResult {
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
      throw new Error(`kb: directory does not exist: ${dirPath}`)
    }
    const extSet = new Set(
      (opts.extensions ?? DEFAULT_EXTENSIONS).map((e) => e.trim().toLowerCase()),
    )
    const rootResolved = resolve(dirPath)
    const prefix = dirUriPrefix(rootResolved)
    const seenUris = new Set<string>()
    const result: KbIngestDirectoryResult = { inserted: 0, updated: 0, unchanged: 0, removed: 0 }

    const walk = (cur: string): void => {
      const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      for (const ent of entries) {
        if (SKIP_DIRS.has(ent.name)) continue
        const full = join(cur, ent.name)
        if (ent.isDirectory()) {
          walk(full)
          continue
        }
        if (!ent.isFile()) continue
        const ext = extname(ent.name).toLowerCase()
        if (!extSet.has(ext)) continue
        const relPosix = relative(rootResolved, full).replace(/\\/g, '/')
        const uri = `${prefix}${relPosix}`
        seenUris.add(uri)
        const read = opts.readFile === undefined
          ? { content: readFileSync(full, 'utf8') }
          : opts.readFile(full, relPosix)
        const out = this.ingest({
          uri,
          title: relPosix,
          content: read.content,
          ...(read.pageStarts === undefined ? {} : { pageStarts: read.pageStarts }),
          sourceTrust: opts.sourceTrust,
          tags: opts.tags,
          maxChunkChars: opts.maxChunkChars,
          overlapChars: opts.overlapChars,
        })
        result[out.status] += 1
      }
    }
    walk(rootResolved)

    if (opts.pruneMissing === true) {
      const existing = this.db.prepare('SELECT uri FROM kb_documents WHERE uri LIKE ? ESCAPE \'\\\'')
        .all(`${escapeLike(prefix)}%`) as Array<{ uri: string }>
      for (const row of existing) {
        if (!seenUris.has(row.uri)) {
          if (this.removeByUri(row.uri)) result.removed += 1
        }
      }
    }

    return result
  }

  removeByUri(uri: string): boolean {
    return this.tx(() => {
      const row = this.db.prepare('SELECT doc_id FROM kb_documents WHERE uri = ?').get(uri) as { doc_id: string } | undefined
      if (row === undefined) return false
      this.deleteDocChunksAndFts(row.doc_id)
      this.db.prepare('DELETE FROM kb_relations WHERE from_uri = ? OR to_uri = ?').run(uri, uri)
      this.db.prepare('DELETE FROM kb_documents WHERE doc_id = ?').run(row.doc_id)
      return true
    })
  }

  getByUri(uri: string): KbDocument | null {
    const row = this.db.prepare('SELECT * FROM kb_documents WHERE uri = ?').get(uri) as DocRow | undefined
    return row === undefined ? null : this.docFromRow(row)
  }

  /** M5-3：文档全部历史版本（升序）。旧库迁移的版本存根 contentAvailable=false。 */
  listVersions(uri: string): KbDocumentVersion[] {
    const current = this.db.prepare('SELECT version FROM kb_documents WHERE uri = ?').get(uri) as { version: number } | undefined
    const rows = this.db.prepare(
      'SELECT * FROM kb_document_versions WHERE uri = ? ORDER BY version ASC',
    ).all(uri) as unknown as VersionRow[]
    return rows.map((r) => mapVersionRow(r, current?.version))
  }

  /** 取指定版本；旧库存根/不存在的版本返回 null content，但版本元数据仍返回。 */
  getVersion(uri: string, version: number): KbDocumentVersionDetail | null {
    const row = this.db.prepare(
      'SELECT * FROM kb_document_versions WHERE uri = ? AND version = ?',
    ).get(uri, version) as VersionRow | undefined
    if (row === undefined) return null
    const current = this.db.prepare('SELECT version FROM kb_documents WHERE uri = ?').get(uri) as { version: number } | undefined
    return { ...mapVersionRow(row, current?.version), content: row.content_text }
  }

  listRelations(): KbRelation[] {
    const rows = this.db.prepare(
      'SELECT * FROM kb_relations ORDER BY created_at_ms ASC, relation_id ASC',
    ).all() as unknown as RelationRow[]
    return rows.map(mapRelationRow)
  }

  getStatus(uri: string): KbStatusInfo | null {
    const exists = this.db.prepare('SELECT 1 AS ok FROM kb_documents WHERE uri = ?').get(uri)
    if (exists === undefined) return null
    return this.computeStatuses().get(uri) ?? null
  }

  listStatuses(): KbStatusInfo[] {
    return [...this.computeStatuses().values()].sort((a, b) => a.uri.localeCompare(b.uri))
  }

  private addRelation(kind: KbRelationKind, fromUri: string, toUri: string, note: string): KbRelation {
    const clean = (value: string, field: string): string => {
      const s = typeof value === 'string' ? value.trim() : ''
      if (s === '') throw new Error(`kb: ${field} must be a non-empty uri`)
      return s
    }
    const from = clean(fromUri, 'fromUri')
    const to = clean(toUri, 'toUri')
    if (from === to) throw new Error('kb: relation uri must not be the same')
    const cleanNote = String(note ?? '').trim().slice(0, 2000)
    return this.tx(() => {
      const fromDoc = this.db.prepare('SELECT 1 AS ok FROM kb_documents WHERE uri = ?').get(from)
      if (fromDoc === undefined) throw new Error(`kb: document not found: ${from}`)
      const toDoc = this.db.prepare('SELECT 1 AS ok FROM kb_documents WHERE uri = ?').get(to)
      if (toDoc === undefined) throw new Error(`kb: document not found: ${to}`)
      const existing = this.db.prepare(
        'SELECT * FROM kb_relations WHERE from_uri = ? AND to_uri = ? AND kind = ?',
      ).get(from, to, kind) as RelationRow | undefined
      if (existing !== undefined) return mapRelationRow(existing)

      if (kind !== 'conflicts') {
        // 一个旧条目只能有一个直接替代/撤回来源，保证传播链线性确定。
        const prior = this.db.prepare(
          "SELECT * FROM kb_relations WHERE to_uri = ? AND kind IN ('supersedes','retracts')",
        ).get(to) as RelationRow | undefined
        if (prior !== undefined) {
          throw new Error(`kb: target ${to} already has a ${prior.kind} relation from ${prior.from_uri}`)
        }
        // 环检测：从本边的来源 from 沿既有替代链向上走；走到 to 即形成环。
        const seen = new Set<string>([from, to])
        let cursor = from
        for (;;) {
          const rel = this.db.prepare(
            "SELECT * FROM kb_relations WHERE to_uri = ? AND kind IN ('supersedes','retracts') LIMIT 1",
          ).get(cursor) as RelationRow | undefined
          if (rel === undefined) break
          if (rel.from_uri === to) throw new Error('kb: relation would create a cycle')
          if (seen.has(rel.from_uri)) break
          seen.add(rel.from_uri)
          cursor = rel.from_uri
        }
      }
      const relationId = `kbrel-${createHash('sha256')
        .update(`${kind}\0${from}\0${to}`, 'utf8').digest('hex').slice(0, 24)}`
      this.db.prepare(
        `INSERT INTO kb_relations (relation_id, from_uri, to_uri, kind, note, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(relationId, from, to, kind, cleanNote, this.now())
      return mapRelationRow(
        this.db.prepare('SELECT * FROM kb_relations WHERE relation_id = ?').get(relationId) as unknown as RelationRow,
      )
    })
  }

  /** 新结论 newUri 替代旧条目 oldUri（from=newUri → to=oldUri，旧条目显式降权）。 */
  supersede(oldUri: string, newUri: string, note = ''): KbRelation {
    return this.addRelation('supersedes', String(newUri ?? '').trim(), String(oldUri ?? '').trim(), note)
  }

  /** 新结论 byUri 证伪/撤回 targetUri。撤回沿替代链传播。 */
  retract(targetUri: string, byUri: string, note = ''): KbRelation {
    return this.addRelation('retracts', String(byUri ?? '').trim(), String(targetUri ?? '').trim(), note)
  }

  /** 双向冲突标注（字典序定向存储，查询时双向可见）。 */
  annotateConflict(uriA: string, uriB: string, note = ''): KbRelation {
    const a = String(uriA ?? '').trim()
    const b = String(uriB ?? '').trim()
    if (a === b) throw new Error('kb: conflict uri must not be the same')
    const [from, to] = a < b ? [a, b] : [b, a]
    return this.addRelation('conflicts', from, to, note)
  }

  hasDocuments(): boolean {
    return this.db.prepare('SELECT 1 FROM kb_documents LIMIT 1').get() !== undefined
  }

  listDocuments(): KbDocument[] {
    const rows = this.db.prepare('SELECT * FROM kb_documents ORDER BY uri ASC').all() as unknown as DocRow[]
    const statuses = this.computeStatuses()
    return rows.map((r) => this.docFromRow(r, statuses))
  }

  chunksForDoc(docId: string): KbChunk[] {
    const rows = this.db.prepare('SELECT * FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index ASC').all(docId) as Array<{
      chunk_id: string
      doc_id: string
      chunk_index: number
      heading: string | null
      page: number | null
      body: string
      char_start: number
      char_end: number
      token_estimate: number
    }>
    return rows.map((r) => ({
      chunkId: r.chunk_id,
      docId: r.doc_id,
      chunkIndex: r.chunk_index,
      heading: r.heading,
      page: r.page,
      text: r.body,
      charStart: r.char_start,
      charEnd: r.char_end,
      tokenEstimate: r.token_estimate,
    }))
  }

  /**
   * 按 chunkId 或引用串（`[kb:uri#chunk-N]` / `uri#chunk-N`）读回单块原文与所属文档。
   * 返回 null 表示块不存在（被重新导入后旧 chunkId 会失效——引用过期要说清楚，不返回别的内容）。
   */
  getChunk(chunkId: string): KbChunkRef | null {
    type ChunkRow = {
      chunk_id: string
      doc_id: string
      chunk_index: number
      heading: string | null
      page: number | null
      body: string
      char_start: number
      char_end: number
      token_estimate: number
    }
    let row = this.db.prepare('SELECT * FROM kb_chunks WHERE chunk_id = ?').get(chunkId) as ChunkRow | undefined
    if (row === undefined) {
      let ref = chunkId.trim()
      const bracket = /^\[(?:kb:)?([^\]]+)\]$/i.exec(ref)
      if (bracket !== null) {
        ref = bracket[1].trim()
      } else if (/^kb:(?:kb:\/\/|kb-dir:\/\/)/i.test(ref)) {
        ref = ref.slice(3)
      }
      const match = /^(.+)#chunk-(\d+)$/.exec(ref)
      if (match !== null) {
        const uri = match[1]
        const chunkIndex = Number(match[2])
        if (Number.isSafeInteger(chunkIndex) && chunkIndex >= 0) {
          row = this.db.prepare(
            'SELECT c.* FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id WHERE d.uri = ? AND c.chunk_index = ?',
          ).get(uri, chunkIndex) as ChunkRow | undefined
        }
      } else if (ref !== '' && !ref.includes('#')) {
        row = this.db.prepare(
          'SELECT c.* FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id WHERE d.uri = ? AND c.chunk_index = 0',
        ).get(ref) as ChunkRow | undefined
      }
    }
    if (row === undefined) return null
    const doc = this.db.prepare('SELECT * FROM kb_documents WHERE doc_id = ?').get(row.doc_id) as DocRow | undefined
    if (doc === undefined) return null
    return {
      chunk: {
        chunkId: row.chunk_id,
        docId: row.doc_id,
        chunkIndex: row.chunk_index,
        heading: row.heading,
        page: row.page,
        text: row.body,
        charStart: row.char_start,
        charEnd: row.char_end,
        tokenEstimate: row.token_estimate,
      },
      document: this.docFromRow(doc),
    }
  }

  /**
   * 纯只读静态知识库检索（无时间衰减、无访问计数写回）：
   * 合并 FTS5 trigram（≥ 3 字符词）与 LIKE 精确子串（补齐 1–2 字中文、标题与章节标题）。
   */
  search(query: KbSearchQuery): KbSearchHit[] {
    const tokens = extractQueryTokens(query.query)
    if (tokens.length === 0) return []

    const limit = Math.max(1, Math.min(100, Math.floor(query.limit ?? 8)))
    const candidateCap = Math.max(limit * 8, 64)
    const longTokens = tokens.filter((t) => t.length >= 3)
    const byChunkId = new Map<string, ChunkJoinRow>()

    if (longTokens.length > 0) {
      const ftsMatch = longTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
      const ftsRows = this.db.prepare(
        `SELECT c.chunk_id, c.doc_id, c.chunk_index, c.heading, c.page, c.body,
                d.uri, d.title, d.source_trust, d.tags_json
           FROM kb_fts_chunks
           JOIN kb_chunks c ON c.rowid = kb_fts_chunks.rowid
           JOIN kb_documents d ON d.doc_id = c.doc_id
          WHERE kb_fts_chunks MATCH ?
          ORDER BY bm25(kb_fts_chunks)
          LIMIT ?`,
      ).all(ftsMatch, candidateCap) as unknown as ChunkJoinRow[]
      for (const r of ftsRows) byChunkId.set(r.chunk_id, r)
    }

    // 标题/章节/短词（< 3 字符）兜底召回：FTS5 trigram 对 1–2 字中文返回 0 命中且不索引 title
    const likeTokens = tokens.slice(0, 12)
    const likeClauses = likeTokens.map(
      () => "(c.body LIKE ? ESCAPE '\\' OR COALESCE(c.heading, '') LIKE ? ESCAPE '\\' OR d.title LIKE ? ESCAPE '\\')",
    )
    const likeParams = likeTokens.flatMap((t) => {
      const pat = `%${escapeLike(t)}%`
      return [pat, pat, pat]
    })
    const likeRows = this.db.prepare(
      `SELECT c.chunk_id, c.doc_id, c.chunk_index, c.heading, c.page, c.body,
              d.uri, d.title, d.source_trust, d.tags_json
         FROM kb_chunks c
         JOIN kb_documents d ON d.doc_id = c.doc_id
        WHERE (${likeClauses.join(' OR ')})
        ORDER BY d.uri ASC, c.chunk_index ASC
        LIMIT ?`,
    ).all(...likeParams, candidateCap) as unknown as ChunkJoinRow[]
    for (const r of likeRows) byChunkId.set(r.chunk_id, r)

    const filterTags = normalizeTags(query.tags)
    const allowedTrusts = query.allowedTrusts === undefined ? null : new Set(query.allowedTrusts)
    const uriPrefix = query.uriPrefix?.trim()
    const statuses = this.computeStatuses()

    const scored: Array<{ chunkIndex: number; hit: KbSearchHit }> = []
    for (const row of byChunkId.values()) {
      if (uriPrefix !== undefined && uriPrefix !== '' && !row.uri.startsWith(uriPrefix)) continue
      if (allowedTrusts !== null && !allowedTrusts.has(row.source_trust)) continue
      const rowTags = JSON.parse(row.tags_json) as string[]
      if (filterTags.length > 0 && !filterTags.every((t) => rowTags.includes(t))) continue
      const entryStatus = statuses.get(row.uri)
      if (entryStatus === undefined) continue

      const bodyLower = row.body.toLowerCase()
      const titleLower = row.title.toLowerCase()
      const headingLower = (row.heading ?? '').toLowerCase()

      let matchedDistinct = 0
      let score = 0
      for (const tok of tokens) {
        const bodyHits = countOccurrences(bodyLower, tok)
        const titleHits = countOccurrences(titleLower, tok)
        const headingHits = countOccurrences(headingLower, tok)
        if (bodyHits > 0 || titleHits > 0 || headingHits > 0) {
          matchedDistinct += 1
        }
        score += bodyHits * 0.5 + titleHits * 3 + headingHits * 2
      }
      if (matchedDistinct === 0) continue

      const coverage = matchedDistinct / tokens.length
      // M5-3：冲突/被替代/被撤回的条目显式降权；active 权重 1 保持既有分数口径。
      const finalScore = Number(((coverage * 10 + score) * entryStatus.weight).toFixed(6))
      scored.push({
        chunkIndex: row.chunk_index,
        hit: {
          chunkId: row.chunk_id,
          docId: row.doc_id,
          uri: row.uri,
          title: row.title,
          heading: row.heading,
          page: row.page,
          snippet: buildSnippet(row.body, tokens),
          text: row.body,
          score: finalScore,
          sourceTrust: row.source_trust,
          tags: rowTags,
          citation: `[kb:${row.uri}#chunk-${row.chunk_index}]`,
          version: entryStatus.version,
          status: entryStatus.status,
          weight: entryStatus.weight,
          replacementUri: entryStatus.replacementUri,
          statusChain: entryStatus.statusChain,
          conflictsWith: entryStatus.conflictsWith,
        },
      })
    }

    scored.sort((a, b) =>
      b.hit.score - a.hit.score
      || a.hit.uri.localeCompare(b.hit.uri)
      || a.chunkIndex - b.chunkIndex,
    )
    return scored.slice(0, limit).map((s) => s.hit)
  }
}

/** 格式化统一静态知识库检索引用块（含 `citation` 与 `source_trust` 标记）。 */
export function formatKbCitationsBlock(hits: readonly KbSearchHit[], maxChars?: number): string {
  if (hits.length === 0) return ''
  const limit = maxChars !== undefined && Number.isFinite(maxChars) && maxChars > 0
    ? Math.floor(maxChars)
    : Number.POSITIVE_INFINITY
  const blocks: string[] = []
  let total = 0

  for (const hit of hits) {
    const head = hit.heading ? ` > ${hit.heading}` : ''
    const page = hit.page === null ? '' : ` [p.${hit.page}]`
    const state = hit.status !== 'active'
      ? ` [status=${hit.status}${hit.replacementUri === null ? '' : ` → ${hit.replacementUri}`}]`
      : ''
    const entry = `${hit.citation}${page} [source_trust=${hit.sourceTrust}]${state} ${hit.title}${head}\n${hit.snippet}`
    const sep = blocks.length > 0 ? 2 : 0
    if (total + sep + entry.length > limit) break
    blocks.push(entry)
    total += sep + entry.length
  }
  return blocks.join('\n\n')
}
