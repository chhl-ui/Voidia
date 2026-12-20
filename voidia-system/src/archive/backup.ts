/**
 * 加密增量灾备快照与一键完整复活演练（ADR-17 / P3-d）：
 *
 * - **AES-256-GCM + scrypt**：零外部依赖加密封装；口令错误或密文任意字节篡改
 *   在 `decipher.final()` 立刻 fail-closed 报错；
 * - **VACUUM INTO 一致快照**：热备不丢 WAL 未合并页，先验证全部事件链完整性再加密入档；
 * - **真正增量去重**：与 `baseSnapshotId` 逐库对比 `sha256`，未变化库复用基线加密块
 *   （记 `reusedFrom`），避免多日全量重复落盘；
 * - **`runDisasterRecoveryDrill`**：自动化执行「加密备份 → 全新隔离目录还原 → 逐库核对行数
 *   与全部哈希链 → 核验 RTO」。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
} from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AuditLog } from '../audit/index.ts'
import { verifyChainRows } from '../chain/index.ts'
import { EmotionStore } from '../emotion/index.ts'
import { Ledger } from '../ledger/index.ts'
import { MemoryStore } from '../memory/index.ts'
import { PersonaStore } from '../persona/index.ts'
import { MetaAssetGraph, SkillStore } from '../skills/index.ts'

const MAGIC = Buffer.from('VOIDIABK01', 'ascii')
const SALT_LEN = 16
const IV_LEN = 12
const TAG_LEN = 16
const BACKUP_FORMAT = 1

export const ALL_BACKUP_DBS: readonly string[] = [
  'memory.sqlite',
  'core.sqlite',
  'persona.sqlite',
  'skills.sqlite',
  'emotion.sqlite',
  'kb.sqlite',
  'proactive.sqlite',
  'reminders.sqlite',
  'cost.sqlite',
  'meta-assets.sqlite',
  'exploration.sqlite',
  'episodes.sqlite',
  'owner-v2.sqlite',
  'canvas-layout.sqlite',
]

/** 非 SQLite 但属于「全局后悔药」可恢复能力的快照载荷目录（M3 复检 P1-1）。 */
const BACKUP_PAYLOAD_DIRS: readonly string[] = ['workspace-snapshots']

/** 原生会话日志目录：per-session SQLite，与 owner-v2 事件互相引用，必须随备份/归档走。 */
export const NATIVE_SESSIONS_DIR = 'native-sessions'

export function listNativeSessionFiles(dataRoot: string): string[] {
  const dir = join(dataRoot, NATIVE_SESSIONS_DIR)
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.sqlite'))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * 校验会话日志的哈希链。在线会话持有 EXCLUSIVE 锁时读不到，调用方只在
 * 离线副本（VACUUM INTO 产物 / 还原后的文件）上调用，异常直接抛出。
 */
export function verifySessionChain(dbPath: string): BackupChainStatus {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const rows = db
      .prepare('SELECT seq, prev_hash, hash, kind, digest FROM session_events ORDER BY seq')
      .all() as unknown as Array<{ seq: number; prev_hash: string; hash: string; kind: string; digest: string }>
    const v = verifyChainRows(rows, (r) => ({ seq: r.seq, kind: r.kind, digest: r.digest }))
    return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
  } finally {
    db.close()
  }
}

/** 还原后的会话库校验：先让 SQLite 回放可能存在的热日志并做 integrity_check，再验哈希链。 */
export function verifyRestoredSessionDb(dbPath: string): BackupChainStatus {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const row = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown> | undefined
    const verdict = String(row === undefined ? '' : Object.values(row)[0])
    if (verdict !== 'ok') {
      throw new Error(`integrity_check=${verdict || 'empty'}`)
    }
  } finally {
    db.close()
  }
  return verifySessionChain(dbPath)
}

function collectPayloadFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return []
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch { return }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue
      const full = join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile()) out.push(full)
    }
  }
  walk(rootDir)
  return out.sort()
}

function safeManifestKey(key: string): string {
  const norm = key.replace(/\\/g, '/')
  if (norm === '' || norm.startsWith('/') || isAbsolute(key) || norm.split('/').includes('..')) {
    throw new Error(`backup: 非法清单键 ${key}`)
  }
  return norm
}

/**
 * M1–M3 加固：计数清单从手写白名单改为按实际库结构动态枚举。
 *
 * 旧 `TABLE_GROUPS` 只覆盖主要事件/状态表，漏了 memory_events/mem_turns、
 * core 的 task_steps/task_bindings/audit_*、kb/proactive/reminders/cost 的
 * 全部表；以后新增表也会继续静默漏掉。这里用 `PRAGMA table_list` 取所有逻辑表
 * （普通表 + FTS 虚拟表），排除 sqlite_* 内部表与 FTS shadow 表（data/idx/...）。
 */
export function listBackupTables(dbPath: string): string[] {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 5000')
    const rows = db.prepare('PRAGMA table_list').all() as Array<{ schema: string; name: string; type: string }>
    return rows
      .filter((r) => r.schema === 'main' && (r.type === 'table' || r.type === 'virtual'))
      .map((r) => r.name)
      .filter((name) => !name.startsWith('sqlite_'))
      .sort()
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

export interface BackupFileEntry {
  dbName: string
  encFile: string
  sha256: string
  bytes: number
  /** 缺省（旧 manifest）视为数据库条目；`payload` 为 workspace-snapshots 等目录载荷。 */
  kind?: 'db' | 'payload'
  reusedFrom?: string
}

export interface BackupChainStatus {
  ok: boolean
  brokenAtSeq?: number
}

export interface BackupManifest {
  format: number
  snapshotId: string
  baseSnapshotId?: string
  createdAtMs: number
  files: Record<string, BackupFileEntry>
  counts: Record<string, number>
  chains: Record<string, BackupChainStatus>
}

export interface BackupCreateResult {
  snapshotId: string
  snapshotDir: string
  manifest: BackupManifest
  writtenFiles: string[]
  reusedFiles: string[]
}

export interface BackupRestoreResult {
  snapshotId: string
  targetDataRoot: string
  restoredFiles: string[]
  counts: Record<string, number>
  chains: Record<string, BackupChainStatus>
}

export interface DisasterRecoveryDrillResult {
  ok: boolean
  snapshotId: string
  elapsedMs: number
  rtoLimitMs: number
  withinRto: boolean
  restoredFiles: string[]
  counts: Record<string, number>
  chains: Record<string, BackupChainStatus>
}

function sha256Bytes(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
}

function requirePassphrase(passphrase: string): string {
  if (typeof passphrase !== 'string' || passphrase.length < 4) {
    throw new Error('backup: 加密口令长度至少 4 个字符')
  }
  return passphrase
}

export function encryptBytes(plain: Uint8Array, passphrase: string): Buffer {
  const pass = requirePassphrase(passphrase)
  const salt = randomBytes(SALT_LEN)
  const iv = randomBytes(IV_LEN)
  const key = scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([MAGIC, salt, iv, tag, enc])
}

export function decryptBytes(blob: Uint8Array, passphrase: string): Buffer {
  const pass = requirePassphrase(passphrase)
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob)
  const headerLen = MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN
  if (buf.length < headerLen) {
    throw new Error('backup: 密文帧长度非法')
  }
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('backup: 密文魔数不匹配（非 VOIDIABK01 格式）')
  }
  let pos = MAGIC.length
  const salt = buf.subarray(pos, pos + SALT_LEN); pos += SALT_LEN
  const iv = buf.subarray(pos, pos + IV_LEN); pos += IV_LEN
  const tag = buf.subarray(pos, pos + TAG_LEN); pos += TAG_LEN
  const ciphertext = buf.subarray(pos)

  const key = scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 })
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function vacuumInto(srcPath: string, destPath: string, busyTimeoutMs = 5000): void {
  const db = new DatabaseSync(srcPath)
  try {
    db.exec(`PRAGMA busy_timeout = ${String(busyTimeoutMs)}`)
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }
}

function countIn(dbPath: string, table: string): number {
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

function verifyChainForDb(dbName: string, dbPath: string): BackupChainStatus | undefined {
  if (dbName === 'memory.sqlite') {
    const m = MemoryStore.open(dbPath)
    try {
      const v = m.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { m.close() }
  }
  if (dbName === 'core.sqlite') {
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
  if (dbName === 'persona.sqlite') {
    const s = PersonaStore.open(dbPath)
    try {
      const v = s.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { s.close() }
  }
  if (dbName === 'skills.sqlite') {
    const s = SkillStore.open(dbPath)
    try {
      const v = s.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { s.close() }
  }
  if (dbName === 'emotion.sqlite') {
    const s = EmotionStore.open(dbPath)
    try {
      const v = s.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { s.close() }
  }
  if (dbName === 'meta-assets.sqlite') {
    const s = MetaAssetGraph.open(dbPath)
    try {
      const v = s.verifyChain()
      return v.ok ? { ok: true } : { ok: false, brokenAtSeq: v.brokenAtSeq }
    } finally { s.close() }
  }
  return undefined
}

export function createEncryptedBackup(input: {
  dataRoot: string
  backupRoot: string
  passphrase: string
  baseSnapshotId?: string
  snapshotId?: string
  nowMs?: number
}): BackupCreateResult {
  const dataRoot = resolve(input.dataRoot)
  const backupRoot = resolve(input.backupRoot)
  const passphrase = requirePassphrase(input.passphrase)
  const createdAtMs = input.nowMs ?? Date.now()
  const snapshotId = input.snapshotId ?? `snap-${createdAtMs}-${randomUUID().slice(0, 8)}`
  const snapshotDir = join(backupRoot, snapshotId)

  if (existsSync(snapshotDir)) {
    throw new Error(`backup: 快照目录已存在 ${snapshotDir}`)
  }

  let baseManifest: BackupManifest | undefined
  if (input.baseSnapshotId !== undefined) {
    const basePath = join(backupRoot, input.baseSnapshotId, 'backup.manifest.json')
    if (!existsSync(basePath)) {
      throw new Error(`backup: 基线快照不存在 ${basePath}`)
    }
    baseManifest = JSON.parse(readFileSync(basePath, 'utf8')) as BackupManifest
  }

  mkdirSync(backupRoot, { recursive: true })
  const stageDir = mkdtempSync(join(backupRoot, '.stage-'))
  const files: Record<string, BackupFileEntry> = {}
  const counts: Record<string, number> = {}
  const chains: Record<string, BackupChainStatus> = {}
  const writtenFiles: string[] = []
  const reusedFiles: string[] = []

  try {
    mkdirSync(snapshotDir, { recursive: true })
    let foundAny = false

    for (const dbName of ALL_BACKUP_DBS) {
      const srcPath = join(dataRoot, dbName)
      if (!existsSync(srcPath)) continue
      foundAny = true

      const cleanCopy = join(stageDir, dbName)
      vacuumInto(srcPath, cleanCopy)

      const chain = verifyChainForDb(dbName, cleanCopy)
      if (chain !== undefined) {
        chains[dbName] = chain
        if (!chain.ok) {
          throw new Error(`backup: 拒绝打包已断裂的事件链 ${dbName} (seq=${String(chain.brokenAtSeq)})`)
        }
      }

      for (const t of listBackupTables(cleanCopy)) counts[t] = countIn(cleanCopy, t)

      const rawBytes = readFileSync(cleanCopy)
      const sha256 = sha256Bytes(rawBytes)
      const encFile = `${dbName}.enc`

      const baseEntry = baseManifest?.files[dbName]
      const originSnap = baseEntry?.reusedFrom ?? input.baseSnapshotId
      const baseEncExists = originSnap !== undefined
        && baseEntry?.sha256 === sha256
        && existsSync(join(backupRoot, originSnap, baseEntry.encFile))

      if (baseEncExists && originSnap !== undefined && baseEntry !== undefined) {
        files[dbName] = {
          dbName,
          encFile: baseEntry.encFile,
          sha256,
          bytes: rawBytes.length,
          reusedFrom: originSnap,
        }
        reusedFiles.push(dbName)
      } else {
        const encrypted = encryptBytes(rawBytes, passphrase)
        const destEnc = join(snapshotDir, encFile)
        const tmpEnc = `${destEnc}.tmp`
        writeFileSync(tmpEnc, encrypted)
        renameSync(tmpEnc, destEnc)
        files[dbName] = {
          dbName,
          encFile,
          sha256,
          bytes: rawBytes.length,
        }
        writtenFiles.push(dbName)
      }
    }

    if (!foundAny) {
      throw new Error(`backup: ${dataRoot} 下未找到任何可备份数据库`)
    }

    // 非 SQLite 载荷（workspace-snapshots / native-sessions）：只加密文件，
    // 不把明文路径写入文件内容；恢复时写回同相对路径。未变化的载荷按 sha256 复用基线密文块。
    const encryptPayloadFile = (key: string, absPath: string): void => {
      const rawBytes = readFileSync(absPath)
      const sha256 = sha256Bytes(rawBytes)
      const baseEntry = baseManifest?.files[key]
      const originSnap = baseEntry?.reusedFrom ?? input.baseSnapshotId
      const baseEncExists = originSnap !== undefined
        && baseEntry?.sha256 === sha256
        && existsSync(join(backupRoot, originSnap, baseEntry.encFile))
      if (baseEncExists && originSnap !== undefined && baseEntry !== undefined) {
        files[key] = {
          ...baseEntry,
          dbName: key,
          kind: 'payload',
          bytes: rawBytes.length,
          reusedFrom: originSnap,
        }
        reusedFiles.push(key)
        return
      }
      const encFile = `payload-${sha256Bytes(Buffer.from(key)).slice(0, 12)}-${sha256.slice(0, 12)}.enc`
      const encrypted = encryptBytes(rawBytes, passphrase)
      const destEnc = join(snapshotDir, encFile)
      const tmpEnc = `${destEnc}.tmp`
      writeFileSync(tmpEnc, encrypted)
      renameSync(tmpEnc, destEnc)
      files[key] = { dbName: key, encFile, sha256, bytes: rawBytes.length, kind: 'payload' }
      writtenFiles.push(key)
    }

    for (const dirName of BACKUP_PAYLOAD_DIRS) {
      const root = join(dataRoot, dirName)
      for (const abs of collectPayloadFiles(root)) {
        encryptPayloadFile(safeManifestKey(relative(dataRoot, abs).split(sep).join('/')), abs)
      }
    }

    // 原生会话日志（native-sessions/*.sqlite）。在线会话持有 EXCLUSIVE 锁时 VACUUM INTO
    // 会 SQLITE_BUSY，退化为原始文件 + `-journal` 热拷贝（恢复时会回放并做完整性与链校验）。
    for (const name of listNativeSessionFiles(dataRoot)) {
      const srcPath = join(dataRoot, NATIVE_SESSIONS_DIR, name)
      const relKey = `${NATIVE_SESSIONS_DIR}/${name}`
      const stagedCopy = join(stageDir, NATIVE_SESSIONS_DIR, name)
      mkdirSync(dirname(stagedCopy), { recursive: true })
      let hotCopy = false
      try {
        vacuumInto(srcPath, stagedCopy, 300)
      } catch {
        // 在线会话独占锁导致 VACUUM INTO 失败：退化为原始文件 + `-journal` 热拷贝。
        hotCopy = true
        rmSync(stagedCopy, { force: true })
        copyFileSync(srcPath, stagedCopy)
        const journalSrc = `${srcPath}-journal`
        if (existsSync(journalSrc)) copyFileSync(journalSrc, `${stagedCopy}-journal`)
      }
      if (!hotCopy) {
        const chain = verifySessionChain(stagedCopy)
        chains[relKey] = chain
        if (!chain.ok) {
          throw new Error(`backup: 拒绝打包已断裂的会话链 ${relKey} (seq=${String(chain.brokenAtSeq)})`)
        }
      }
      encryptPayloadFile(relKey, stagedCopy)
      if (hotCopy) {
        const stagedJournal = `${stagedCopy}-journal`
        if (existsSync(stagedJournal)) encryptPayloadFile(`${relKey}-journal`, stagedJournal)
      }
    }

    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      snapshotId,
      ...(input.baseSnapshotId === undefined ? {} : { baseSnapshotId: input.baseSnapshotId }),
      createdAtMs,
      files,
      counts,
      chains,
    }
    const manifestPath = join(snapshotDir, 'backup.manifest.json')
    const tmpManifest = `${manifestPath}.tmp`
    writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2), 'utf8')
    renameSync(tmpManifest, manifestPath)

    return { snapshotId, snapshotDir, manifest, writtenFiles, reusedFiles }
  } catch (error) {
    rmSync(snapshotDir, { recursive: true, force: true })
    throw error
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

export function restoreEncryptedBackup(input: {
  backupRoot: string
  snapshotId: string
  targetDataRoot: string
  passphrase: string
  force?: boolean
}): BackupRestoreResult {
  const backupRoot = resolve(input.backupRoot)
  const targetDataRoot = resolve(input.targetDataRoot)
  const passphrase = requirePassphrase(input.passphrase)

  const manifestPath = join(backupRoot, input.snapshotId, 'backup.manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`backup: 快照 manifest 不存在 ${manifestPath}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest
  if (manifest.format !== BACKUP_FORMAT) {
    throw new Error(`backup: 不兼容的备份格式 ${String(manifest.format)}`)
  }

  if (existsSync(targetDataRoot) && readdirSync(targetDataRoot).length > 0 && input.force !== true) {
    throw new Error(`backup: 目标目录非空 ${targetDataRoot}（传 force=true 允许覆盖）`)
  }
  mkdirSync(targetDataRoot, { recursive: true })

  // 先全部解密并核对哈希到 staging 目录，避免坏密文/错口令污染 targetDataRoot。
  const stageDir = mkdtempSync(join(targetDataRoot, '.restore-stage-'))
  const restoredFiles: string[] = []
  const counts: Record<string, number> = {}
  const chains: Record<string, BackupChainStatus> = {}

  try {
    for (const [key, entry] of Object.entries(manifest.files)) {
      const sourceSnapshot = entry.reusedFrom ?? manifest.snapshotId
      const encPath = join(backupRoot, sourceSnapshot, entry.encFile)
      if (!existsSync(encPath)) {
        throw new Error(`backup: 缺少密文块 ${encPath}`)
      }
      const plain = decryptBytes(readFileSync(encPath), passphrase)
      const actualSha = sha256Bytes(plain)
      if (actualSha !== entry.sha256 || plain.length !== entry.bytes) {
        throw new Error(`backup: 还原核验失败 ${key}（sha256 或字节数不匹配）`)
      }
      const safeKey = safeManifestKey(key)
      const staged = join(stageDir, safeKey)
      mkdirSync(dirname(staged), { recursive: true })
      writeFileSync(staged, plain)
    }

    const restoredSessionDbs: Array<{ key: string; dest: string }> = []
    for (const [key, entry] of Object.entries(manifest.files)) {
      const isPayload = entry.kind === 'payload' || key.startsWith('workspace-snapshots/')
      const safeKey = safeManifestKey(key)
      const staged = join(stageDir, safeKey)
      const dest = join(targetDataRoot, safeKey)
      mkdirSync(dirname(dest), { recursive: true })
      renameSync(staged, dest)
      restoredFiles.push(safeKey)
      if (isPayload) {
        if (safeKey.startsWith(`${NATIVE_SESSIONS_DIR}/`) && safeKey.endsWith('.sqlite')) {
          restoredSessionDbs.push({ key, dest })
        }
        continue
      }

      for (const t of listBackupTables(dest)) {
        const got = countIn(dest, t)
        counts[t] = got
        const want = manifest.counts[t]
        if (want !== undefined && want >= 0 && got !== want) {
          throw new Error(`backup: 还原行数核对失败 ${t}（期望 ${want}，实际 ${got}）`)
        }
      }

      const chain = verifyChainForDb(key, dest)
      if (chain !== undefined) {
        chains[key] = chain
        if (!chain.ok) {
          throw new Error(`backup: 还原后链校验失败 ${key} (seq=${String(chain.brokenAtSeq)})`)
        }
      }
    }

    // 会话库最后统一校验：热拷贝的 `-journal` 必须先全部就位，SQLite 才能回放后再验链。
    for (const { key, dest } of restoredSessionDbs) {
      let chain: BackupChainStatus
      try {
        chain = verifyRestoredSessionDb(dest)
      } catch (err) {
        throw new Error(`backup: 还原后会话库校验失败 ${key}：${err instanceof Error ? err.message : String(err)}`)
      }
      chains[key] = chain
      if (!chain.ok) {
        throw new Error(`backup: 还原后会话链校验失败 ${key} (seq=${String(chain.brokenAtSeq)})`)
      }
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }

  return {
    snapshotId: manifest.snapshotId,
    targetDataRoot,
    restoredFiles,
    counts,
    chains,
  }
}

export function runDisasterRecoveryDrill(input: {
  dataRoot: string
  workDir: string
  passphrase: string
  rtoLimitMs?: number
}): DisasterRecoveryDrillResult {
  const startMs = Date.now()
  const rtoLimitMs = input.rtoLimitMs ?? 600_000
  const workDir = resolve(input.workDir)
  mkdirSync(workDir, { recursive: true })
  const backupRoot = join(workDir, 'backup-vault')
  const restoreRoot = join(workDir, `restore-${startMs}-${randomUUID().slice(0, 6)}`)

  const created = createEncryptedBackup({
    dataRoot: input.dataRoot,
    backupRoot,
    passphrase: input.passphrase,
  })
  const restored = restoreEncryptedBackup({
    backupRoot,
    snapshotId: created.snapshotId,
    targetDataRoot: restoreRoot,
    passphrase: input.passphrase,
  })

  const elapsedMs = Math.max(0, Date.now() - startMs)
  const chainsOk = Object.values(restored.chains).every((c) => c.ok)
  const withinRto = elapsedMs <= rtoLimitMs

  return {
    ok: chainsOk && withinRto,
    snapshotId: created.snapshotId,
    elapsedMs,
    rtoLimitMs,
    withinRto,
    restoredFiles: restored.restoredFiles,
    counts: restored.counts,
    chains: restored.chains,
  }
}
