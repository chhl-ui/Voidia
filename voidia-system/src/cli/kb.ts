/**
 * `voidia kb`：所有者通道的外部文献库维护命令（导入 / 列表 / 检索）。
 *
 * 分工：
 * - 导入是**所有者动作**，只在 CLI；模型面只有 `voidia_kb_search` / `voidia_kb_read_chunk` 两个只读工具。
 * - 默认把导入材料标成 `external`（命中即给会话打外部污点）。明确信任的本地手册可传 `--trust local|owner`。
 * - `.md` / `.txt` 零依赖；PDF 走 `--pdf` + 本机 python + pypdf（只在导入时用，运行时不依赖 python）。
 *
 * 库路径优先级：`--db` > `VOIDIA_KB_DB` > `<VOIDIA_DATA_ROOT>/kb.sqlite`。
 *
 * 用法：
 *   prts kb ingest <目录或文件> [--db 路径] [--trust external|local|owner] [--tags a,b] [--prune] [--pdf]
 *   prts kb list   [--db 路径]
 *   prts kb search <查询> [--db 路径] [--limit 8]
 */
import { formatUnknownError } from '../core/error-text.ts'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { KbStore, ingestPathToKb, type KbSourceTrust } from '../kb/index.ts'
import { readVoidiaEnv } from '../core/env-compat.ts'

interface Flags {
  db?: string
  trust?: KbSourceTrust
  tags: string[]
  prune: boolean
  pdf: boolean
  limit: number
  note?: string
  by?: string
}

function parseTrust(value: unknown): KbSourceTrust {
  const v = String(value ?? '').trim()
  if (v === 'owner' || v === 'local' || v === 'external') return v
  throw new Error(`--trust 只能是 owner / local / external（收到 ${v || '空'}）`)
}

function splitTags(value: unknown): string[] {
  return String(value ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '')
}

function parseArgs(argv: string[]): { rest: string[]; flags: Flags } {
  const rest: string[] = []
  const flags: Flags = { tags: [], prune: false, pdf: false, limit: 8 }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!
    if (a === '--db') { flags.db = argv[++i]; continue }
    if (a.startsWith('--db=')) { flags.db = a.slice(5); continue }
    if (a === '--prune') { flags.prune = true; continue }
    if (a === '--pdf') { flags.pdf = true; continue }
    if (a === '--trust') { flags.trust = parseTrust(argv[++i]); continue }
    if (a.startsWith('--trust=')) { flags.trust = parseTrust(a.slice(8)); continue }
    if (a === '--tags') { flags.tags.push(...splitTags(argv[++i])); continue }
    if (a.startsWith('--tags=')) { flags.tags.push(...splitTags(a.slice(7))); continue }
    if (a === '--limit') { flags.limit = Number(argv[++i]); continue }
    if (a.startsWith('--limit=')) { flags.limit = Number(a.slice(8)); continue }
    if (a === '--note') { flags.note = argv[++i] ?? ''; continue }
    if (a.startsWith('--note=')) { flags.note = a.slice(7); continue }
    if (a === '--by') { flags.by = argv[++i] ?? ''; continue }
    if (a.startsWith('--by=')) { flags.by = a.slice(5); continue }
    rest.push(a)
  }
  return { rest, flags }
}

function resolveDbPath(explicit?: string): string {
  if (explicit !== undefined && explicit !== '') return resolve(explicit)
  const env = readVoidiaEnv(process.env, 'VOIDIA_KB_DB')
  if (env !== undefined && env !== '') return resolve(env)
  const root = readVoidiaEnv(process.env, 'VOIDIA_DATA_ROOT')
  if (root === undefined || root === '') {
    throw new Error('prts kb: 无法确定知识库路径——传 --db，或设置 VOIDIA_KB_DB / VOIDIA_DATA_ROOT')
  }
  return join(resolve(root), 'kb.sqlite')
}

function ingestCommand(rest: string[], flags: Flags): number {
  const target = rest[0]
  if (target === undefined || target === '') {
    console.error('用法：prts kb ingest <目录或文件> [--db 路径] [--trust external|local|owner] [--tags a,b] [--prune] [--pdf]')
    return 2
  }
  const root = resolve(target)
  if (!existsSync(root)) {
    console.error(`voidia kb ingest: 路径不存在 ${root}`)
    return 2
  }
  const dbPath = resolveDbPath(flags.db)
  const trust = flags.trust ?? 'external'

  const kb = KbStore.open(dbPath)
  try {
    const out = ingestPathToKb(kb, {
      targetPath: root,
      sourceTrust: trust,
      tags: flags.tags,
      includePdf: flags.pdf,
      pruneMissing: flags.prune,
    })
    if (out.kind === 'file') {
      if (out.pruneSkipped) {
        console.log('提示：单文件导入模式不执行 --prune，不会清理同目录其他已入库文档。')
      }
      const statusLabel = out.inserted > 0 ? '新增' : out.updated > 0 ? '更新' : '未变'
      console.log(`导入完成（单文件 · ${statusLabel}，trust=${trust}）：${out.doc?.chunkCount ?? 0} 块 → ${dbPath}`)
    } else {
      console.log(
        `导入完成（trust=${trust}）：新增 ${out.inserted}、更新 ${out.updated}、`
        + `未变 ${out.unchanged}、清理 ${out.removed} → ${dbPath}`,
      )
    }
    if (out.usedPdf || (out.kind === 'directory' && flags.pdf)) {
      console.log('PDF 文本层由本机 python + pypdf 提取（页号已写入分块）。')
    }
    return 0
  } catch (err) {
    console.error(`voidia kb ingest: ${formatUnknownError(err)}`)
    return 2
  } finally {
    kb.close()
  }
}

function listCommand(flags: Flags): number {
  const dbPath = resolveDbPath(flags.db)
  if (!existsSync(dbPath)) {
    console.error(`voidia kb list: 知识库不存在 ${dbPath}（先运行 prts kb ingest <目录>）`)
    return 2
  }
  const kb = KbStore.open(dbPath)
  try {
    const docs = kb.listDocuments()
    if (docs.length === 0) {
      console.log('知识库为空。用 prts kb ingest <目录> 导入。')
      return 0
    }
    for (const d of docs) {
      console.log(`${d.sourceTrust.padEnd(8)} v${d.version} [${d.status}] ${String(d.chunkCount).padStart(5)} 块  ${d.uri}`)
    }
    console.log(`共 ${docs.length} 篇文档 → ${dbPath}`)
    return 0
  } finally {
    kb.close()
  }
}

function searchCommand(rest: string[], flags: Flags): number {
  const query = rest.join(' ').trim()
  if (query === '') {
    console.error('用法：prts kb search <查询> [--db 路径] [--limit 8]')
    return 2
  }
  const dbPath = resolveDbPath(flags.db)
  if (!existsSync(dbPath)) {
    console.error(`voidia kb search: 知识库不存在 ${dbPath}`)
    return 2
  }
  const kb = KbStore.open(dbPath)
  try {
    const hits = kb.search({ query, limit: Number.isFinite(flags.limit) ? flags.limit : 8 })
    if (hits.length === 0) {
      console.log(`没有命中「${query}」。`)
      return 0
    }
    for (const h of hits) {
      const page = h.page === null ? '' : ` [p.${h.page}]`
      const head = h.heading === null ? '' : ` > ${h.heading}`
      const state = h.status === 'active'
        ? ''
        : ` [status=${h.status}${h.replacementUri === null ? '' : ` → ${h.replacementUri}`}]`
      console.log(`${h.citation}${page} [source_trust=${h.sourceTrust}]${state} ${h.title}${head}`)
      console.log(`  ${h.snippet}`)
    }
    return 0
  } finally {
    kb.close()
  }
}

function openExisting(dbPath: string, commandName: string): KbStore | undefined {
  if (!existsSync(dbPath)) {
    console.error(`voidia kb ${commandName}: 知识库不存在 ${dbPath}（先运行 prts kb ingest <目录>）`)
    return undefined
  }
  return KbStore.open(dbPath)
}

function historyCommand(rest: string[], flags: Flags): number {
  const uri = (rest[0] ?? '').trim()
  if (uri === '') {
    console.error('用法：prts kb history <uri> [--db 路径]')
    return 2
  }
  const kb = openExisting(resolveDbPath(flags.db), 'history')
  if (kb === undefined) return 2
  try {
    const versions = kb.listVersions(uri)
    if (versions.length === 0) {
      console.log(`没有版本记录：${uri}`)
      return 0
    }
    for (const v of versions) {
      console.log(
        `v${v.version}${v.isCurrent ? ' [current]' : ''} sha=${v.contentSha256.slice(0, 16)}… `
        + `trust=${v.sourceTrust} title=${v.title} content=${v.contentAvailable ? 'available' : 'unavailable(stub)'}`,
      )
    }
    return 0
  } finally {
    kb.close()
  }
}

function relationCommand(kind: 'supersede' | 'retract' | 'conflict', rest: string[], flags: Flags): number {
  const argumentsOk = kind === 'retract'
    ? rest.length >= 1 && (flags.by !== undefined && flags.by !== '' || rest.length >= 2)
    : rest.length >= 2
  if (!argumentsOk) {
    const usage = kind === 'supersede'
      ? 'prts kb supersede <old-uri> <new-uri> [--note 文本] [--db 路径]'
      : kind === 'retract'
        ? 'prts kb retract <target-uri> --by <by-uri> [--note 文本] [--db 路径]'
        : 'prts kb conflict <uri-a> <uri-b> [--note 文本] [--db 路径]'
    console.error(`用法：${usage}`)
    return 2
  }
  const kb = openExisting(resolveDbPath(flags.db), kind)
  if (kb === undefined) return 2
  try {
    let rel
    if (kind === 'supersede') rel = kb.supersede(rest[0]!, rest[1]!, flags.note ?? '')
    else if (kind === 'retract') rel = kb.retract(rest[0]!, String(flags.by ?? rest[1] ?? ''), flags.note ?? '')
    else rel = kb.annotateConflict(rest[0]!, rest[1]!, flags.note ?? '')
    console.log(`${rel.kind}：${rel.fromUri} → ${rel.toUri}${rel.note === '' ? '' : `（${rel.note}）`}`)
    return 0
  } catch (err) {
    console.error(`voidia kb ${kind}: ${formatUnknownError(err)}`)
    return 2
  } finally {
    kb.close()
  }
}

export function kbCommand(argv: string[]): number {
  const sub = argv[0]
  const { rest, flags } = parseArgs(argv.slice(1))
  if (sub === 'ingest') return ingestCommand(rest, flags)
  if (sub === 'list') return listCommand(flags)
  if (sub === 'search') return searchCommand(rest, flags)
  if (sub === 'history') return historyCommand(rest, flags)
  if (sub === 'supersede') return relationCommand('supersede', rest, flags)
  if (sub === 'retract') return relationCommand('retract', rest, flags)
  if (sub === 'conflict') return relationCommand('conflict', rest, flags)
  console.error('usage: voidia kb <ingest <dir-or-file>|list|search <query>|history <uri>|supersede <old> <new>|retract <target> --by <by>|conflict <a> <b>> [--db 路径] [--trust ...] [--tags a,b] [--prune] [--pdf] [--note 文本]')
  return 2
}
