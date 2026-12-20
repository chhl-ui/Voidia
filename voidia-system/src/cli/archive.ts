/**
 * V1-12 导出/导入（归档）。
 *
 * 验收原文：「导出后导入全新安装，记忆、人格设定和任务历史逐项核对一致。」
 *
 * 设计决定：
 *
 * 1. **`VACUUM INTO` 而不是复制文件**。SQLite 在 WAL 模式下，`-wal` 里可能还有未合并
 *    的页，直接 `copyFile` 会得到一个落后于真实状态的库——症状是「导入后少了几条最近的
 *    记忆」，而且不报错。`VACUUM INTO` 由 SQLite 自己保证副本一致。
 * 2. **动态枚举数据根下的全部 sqlite 库 + `native-sessions/*.sqlite`**。旧版手写白名单
 *    只搬 9 个库，proactive / reminders / cost / owner-v2 / canvas-layout 与原生会话日志
 *    全被静默漏掉，而自检只核对自己搬走的库，永远发现不了。现在按目录实际内容搬，
 *    新增库无需再改清单。
 * 3. **sha256 钉住内容**。manifest 里记每个库副本的哈希，导入前逐个核对；
 *    归档在传输/存放期间被动过（哪怕是尾部追加一个字节）就拒绝，不拿坏数据覆盖真实记忆。
 * 4. **拒绝覆盖**。导出到非空目录、导入到已有库的位置，默认都拒绝——
 *    这两个方向都不可逆，宁可让调用方显式清场。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  NATIVE_SESSIONS_DIR,
  listBackupTables,
  listNativeSessionFiles,
  verifyRestoredSessionDb,
  verifySessionChain,
} from '../archive/backup.ts'
import { AuditLog } from '../audit/index.ts'
import { EmotionStore } from '../emotion/index.ts'
import { Ledger } from '../ledger/index.ts'
import { MemoryStore } from '../memory/index.ts'
import { PersonaStore } from '../persona/index.ts'
import { MetaAssetGraph, SkillStore } from '../skills/index.ts'

/** 归档格式版本。将来改结构时靠它拒绝旧归档，而不是让它在半懂不懂的状态下导进来。 */
const ARCHIVE_FORMAT = 1

/**
 * 人格设定的快照。
 *
 * 为什么是整份 profile 文件而不是只抽 persona.prefix：人设嵌在 DSH profile 的
 * `agent-preset` 插件配置里（一段多行 YAML 块），抽出来需要 YAML 解析 + 回写，
 * 而回写一旦格式漂移就会让人设失效。整份复制 + 哈希比对，把「有没有变」变成可判定的，
 * 再由人决定要不要采用。
 */
export interface PersonaSnapshot {
  /** 归档内的相对路径，固定为 `persona/cordis.patch.yml`。 */
  file: string
  sha256: string
  bytes: number
  /** 导出时的来源路径，导入时作为默认落点。 */
  sourcePath: string
}

export interface ChainStatus {
  ok: boolean
  brokenAtSeq?: number
}

export interface ArchiveManifest {
  format: number
  exportedAtMs: number
  counts: Record<string, number>
  sha256: Record<string, string>
  chain: {
    memory: ChainStatus
    core: ChainStatus
    persona?: ChainStatus
    skills?: ChainStatus
    emotion?: ChainStatus
    metaAssets?: ChainStatus
  }
  persona: PersonaSnapshot | null
}

export interface ExportResult {
  outDir: string
  counts: Record<string, number>
  sha256: Record<string, string>
  persona: PersonaSnapshot | null
}

export interface ImportResult {
  dataRoot: string
  counts: Record<string, number>
  persona: { written: boolean; path: string } | null
}

const sha256File = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex')

const countIn = (dbPath: string, table: string): number => {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 5000')
    const quoted = `"${table.replace(/"/g, '""')}"`
    return (db.prepare(`SELECT COUNT(*) c FROM ${quoted}`).get() as { c: number }).c
  } catch {
    return -1
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

/**
 * 用 SQLite 自己的 `VACUUM INTO` 生成一致副本。
 * 源库必须以读写方式打开——只读连接上 VACUUM 会被拒绝。
 */
const vacuumInto = (srcPath: string, destPath: string, busyTimeoutMs = 5000): void => {
  const db = new DatabaseSync(srcPath)
  try {
    db.exec(`PRAGMA busy_timeout = ${String(busyTimeoutMs)}`)
    // 路径里的单引号要翻倍转义，否则 Windows 用户名带引号时会语法错误。
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`)
  } finally { db.close() }
}

const isDirEmpty = (p: string): boolean => !existsSync(p) || readdirSync(p).length === 0

function verifyCoreChain(dbPath: string): ChainStatus {
  if (countIn(dbPath, 'ledger_events') >= 0) {
    const ledger = Ledger.open(dbPath, { readOnly: true })
    try {
      const v = ledger.verifyChain()
      if (!v.ok) return { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { ledger.close() }
  }
  if (countIn(dbPath, 'audit_events') >= 0) {
    const audit = AuditLog.open(dbPath, { readOnly: true })
    try {
      const v = audit.verifyChain()
      if (!v.ok) return { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { audit.close() }
  }
  return { ok: true }
}

function verifySingleChain(
  dbPath: string,
  openStore: (p: string) => { verifyChain(): { ok: boolean; brokenAtSeq?: number }; close(): void },
): ChainStatus {
  const store = openStore(dbPath)
  try {
    const v = store.verifyChain()
    return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
  } finally { store.close() }
}

const CHAINED_STORE_OPENERS: Record<
  string,
  (p: string) => { verifyChain(): { ok: boolean; brokenAtSeq?: number }; close(): void }
> = {
  'memory.sqlite': (p) => MemoryStore.open(p),
  'persona.sqlite': (p) => PersonaStore.open(p),
  'skills.sqlite': (p) => SkillStore.open(p),
  'emotion.sqlite': (p) => EmotionStore.open(p),
  'meta-assets.sqlite': (p) => MetaAssetGraph.open(p),
}

/** 有哈希链的库返回校验结果；无链库（kb / exploration / episodes / proactive / reminders / cost / owner-v2 / canvas-layout）返回 undefined。 */
function verifyChainedByDbName(dbName: string, dbPath: string): ChainStatus | undefined {
  if (dbName === 'core.sqlite') return verifyCoreChain(dbPath)
  const openStore = CHAINED_STORE_OPENERS[dbName]
  if (openStore === undefined) return undefined
  return verifySingleChain(dbPath, openStore)
}

export function exportArchive(input: {
  dataRoot: string
  outDir: string
  force?: boolean
  /** 人格设定来源（DSH profile 的 cordis.patch.yml）。不传或文件不存在则不导出人格。 */
  personaPath?: string
}): ExportResult {
  const memorySrc = join(input.dataRoot, 'memory.sqlite')
  const coreSrc = join(input.dataRoot, 'core.sqlite')
  if (!existsSync(memorySrc) && !existsSync(coreSrc)) {
    throw new Error(`导出失败：${input.dataRoot} 下既没有 memory.sqlite 也没有 core.sqlite`)
  }
  if (!isDirEmpty(input.outDir)) {
    if (input.force !== true) {
      throw new Error(`导出失败：目标目录已存在且非空 ${input.outDir}（用 --force 覆盖其中的同名文件）`)
    }
  } else {
    mkdirSync(input.outDir, { recursive: true })
  }

  const counts: Record<string, number> = {}
  const sha256: Record<string, string> = {}
  const chainResults: Record<string, ChainStatus> = {}

  // 按数据根实际内容枚举全部 sqlite 库（按名排序保证清单确定性）。
  const dbFiles = readdirSync(input.dataRoot, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.sqlite'))
    .map((e) => e.name)
    .sort()
  for (const dbName of dbFiles) {
    const srcPath = join(input.dataRoot, dbName)
    const destPath = join(input.outDir, dbName)
    vacuumInto(srcPath, destPath)
    const chain = verifyChainedByDbName(dbName, destPath)
    if (chain !== undefined) chainResults[dbName] = chain
    for (const t of listBackupTables(destPath)) counts[t] = countIn(destPath, t)
    // 哈希必须取**最终**状态：上面的链校验会以可写连接打开库，SQLite 会在这时把 WAL
    // checkpoint 回主库，早算一步就会得到一个和落地文件对不上的哈希
    // （症状是导出自检通过、导入时 sha 校验失败）。
    sha256[dbName] = sha256File(destPath)
  }

  // 原生会话日志（native-sessions/*.sqlite）：与 owner-v2 事件互相引用，必须随归档走。
  // 在线会话持有 EXCLUSIVE 锁时 VACUUM INTO 会 SQLITE_BUSY，退化为原始文件 + `-journal`
  // 热拷贝（导入时会回放并做完整性与哈希链校验）。
  for (const name of listNativeSessionFiles(input.dataRoot)) {
    const srcPath = join(input.dataRoot, NATIVE_SESSIONS_DIR, name)
    const relKey = `${NATIVE_SESSIONS_DIR}/${name}`
    const destPath = join(input.outDir, NATIVE_SESSIONS_DIR, name)
    mkdirSync(dirname(destPath), { recursive: true })
    let hotCopy = false
    try {
      vacuumInto(srcPath, destPath, 300)
    } catch {
      // 在线会话独占锁导致 VACUUM INTO 失败：退化为原始文件 + `-journal` 热拷贝。
      hotCopy = true
      rmSync(destPath, { force: true })
      copyFileSync(srcPath, destPath)
      const journalSrc = `${srcPath}-journal`
      const journalDest = `${destPath}-journal`
      if (existsSync(journalSrc)) copyFileSync(journalSrc, journalDest)
      else rmSync(journalDest, { force: true })
    }
    if (!hotCopy) {
      const chain = verifySessionChain(destPath)
      if (!chain.ok) {
        throw new Error(`导出失败：会话链已断裂 ${relKey} (seq=${String(chain.brokenAtSeq)})`)
      }
    }
    sha256[relKey] = sha256File(destPath)
    if (hotCopy && existsSync(`${destPath}-journal`)) {
      sha256[`${relKey}-journal`] = sha256File(`${destPath}-journal`)
    }
  }

  // 人格快照：整份 profile 文件复制进归档。人设嵌在其中的 agent-preset.persona 里，
  // 单独抽出来需要 YAML 解析 + 回写，格式一漂移人设就失效；整份存 + 哈希比对更稳。
  let persona: PersonaSnapshot | null = null
  if (input.personaPath !== undefined && existsSync(input.personaPath)) {
    const destDir = join(input.outDir, 'persona')
    mkdirSync(destDir, { recursive: true })
    const dest = join(destDir, 'cordis.patch.yml')
    copyFileSync(input.personaPath, dest)
    persona = {
      file: 'persona/cordis.patch.yml',
      sha256: sha256File(dest),
      bytes: readFileSync(dest).length,
      sourcePath: input.personaPath,
    }
  }

  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT,
    exportedAtMs: Date.now(),
    counts,
    sha256,
    chain: {
      memory: chainResults['memory.sqlite'] ?? { ok: true },
      core: chainResults['core.sqlite'] ?? { ok: true },
      ...(chainResults['persona.sqlite'] === undefined ? {} : { persona: chainResults['persona.sqlite'] }),
      ...(chainResults['skills.sqlite'] === undefined ? {} : { skills: chainResults['skills.sqlite'] }),
      ...(chainResults['emotion.sqlite'] === undefined ? {} : { emotion: chainResults['emotion.sqlite'] }),
      ...(chainResults['meta-assets.sqlite'] === undefined ? {} : { metaAssets: chainResults['meta-assets.sqlite'] }),
    },
    persona,
  }
  writeFileSync(join(input.outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { outDir: input.outDir, counts, sha256, persona }
}

export function importArchive(input: {
  archiveDir: string
  dataRoot: string
  force?: boolean
  /** 人格落点；不传则用 manifest 记录的 sourcePath。 */
  personaPath?: string
  /** 目标人格已存在且内容不同时，是否允许覆盖。默认拒绝。 */
  forcePersona?: boolean
}): ImportResult {
  const manifestPath = join(input.archiveDir, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error(`导入失败：${manifestPath} 不存在`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ArchiveManifest
  if (manifest.format !== ARCHIVE_FORMAT) {
    throw new Error(`导入失败：归档格式 ${String(manifest.format)} 与本版 ${ARCHIVE_FORMAT} 不兼容`)
  }

  // 先核对再落地：哈希不符时一个字节都不写，避免留下半份归档。
  for (const [name, expect] of Object.entries(manifest.sha256)) {
    const p = join(input.archiveDir, name)
    if (!existsSync(p)) throw new Error(`导入失败：归档缺少 ${name}`)
    const actual = sha256File(p)
    if (actual !== expect) {
      throw new Error(`导入失败：${name} 的 sha256 校验不通过（归档已损坏或被改动）`)
    }
  }

  // 目标库已存在就拒绝——覆盖真实记忆不可逆。
  for (const name of Object.keys(manifest.sha256)) {
    const dest = join(input.dataRoot, name)
    if (existsSync(dest) && input.force !== true) {
      throw new Error(`导入失败：${dest} 已存在（用 --force 覆盖，或换一个空的 dataRoot）`)
    }
  }

  mkdirSync(input.dataRoot, { recursive: true })
  for (const name of Object.keys(manifest.sha256)) {
    const dest = join(input.dataRoot, name)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(input.archiveDir, name), dest)
  }

  // 导入后逐项核对：条数对不上就是失败，不返回「大概成功」。
  const counts: Record<string, number> = {}
  const sessionDbs: Array<{ key: string; dest: string }> = []
  for (const key of Object.keys(manifest.sha256)) {
    if (key.startsWith(`${NATIVE_SESSIONS_DIR}/`)) {
      if (key.endsWith('.sqlite')) sessionDbs.push({ key, dest: join(input.dataRoot, key) })
      continue
    }
    const destPath = join(input.dataRoot, key)
    if (!existsSync(destPath)) continue
    for (const t of listBackupTables(destPath)) {
      const got = countIn(destPath, t)
      counts[t] = got
      const want = manifest.counts[t]
      // `-1` = 导出时源库里没有这张表（旧版本装的库）。这种情况跳过核对：
      // 新库会把表建出来、计数为 0，与 -1 比会把一次正常迁移判成失败。
      if (want !== undefined && want >= 0 && want !== got) {
        throw new Error(`导入后核对失败：${t} 期望 ${want} 条，实际 ${got} 条`)
      }
    }
    const chain = verifyChainedByDbName(key, destPath)
    if (chain !== undefined && !chain.ok) {
      throw new Error(`导入后核对失败：${key} 事件链在第 ${String(chain.brokenAtSeq)} 条断裂`)
    }
  }

  // 会话库最后统一校验：热拷贝的 `-journal` 必须先全部落位，SQLite 才能回放后再验链。
  for (const { key, dest } of sessionDbs) {
    let chain: ChainStatus
    try {
      chain = verifyRestoredSessionDb(dest)
    } catch (err) {
      throw new Error(`导入后核对失败：${key} 校验失败（${err instanceof Error ? err.message : String(err)}）`)
    }
    if (!chain.ok) {
      throw new Error(`导入后核对失败：${key} 事件链在第 ${String(chain.brokenAtSeq)} 条断裂`)
    }
  }

  // 人格：全新安装（目标不存在）才写；已存在且内容不同则拒绝，除非显式 forcePersona。
  // 这里刻意不做「合并」——YAML 合并的语义复杂，改错了人设会静默变形。
  let personaResult: { written: boolean; path: string } | null = null
  const snap = manifest.persona
  if (snap !== null) {
    const src = join(input.archiveDir, snap.file)
    if (!existsSync(src)) throw new Error(`导入失败：归档缺少人格文件 ${snap.file}`)
    if (sha256File(src) !== snap.sha256) {
      throw new Error('导入失败：人格文件的 sha256 校验不通过（归档已损坏或被改动）')
    }
    const target = input.personaPath ?? snap.sourcePath
    if (existsSync(target)) {
      if (sha256File(target) === snap.sha256) {
        personaResult = { written: false, path: target }
      } else if (input.forcePersona === true) {
        copyFileSync(src, target)
        personaResult = { written: true, path: target }
      } else {
        throw new Error(`导入失败：人格文件已存在且内容不同 ${target}（用 --force-persona 覆盖）`)
      }
    } else {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(src, target)
      personaResult = { written: true, path: target }
    }
  }

  return { dataRoot: input.dataRoot, counts, persona: personaResult }
}
