/**
 * R0 收口 · 历史 B1 证据治理。
 *
 * - OS 级访问限制：断开继承，只把历史证据根目录留给 SYSTEM / Administrators /
 *   当前登录用户（UAC 过滤令牌下 Administrators 仅为 deny-only，必须显式授当前用户）。
 *   只改 ACL，不写回任何历史 SQLite / 日志 / 哈希链。
 * - 对外脱敏副本：从原始证据只读派生摘要/白名单产物副本；原始 token 值只在内存里
 *   用于替换与零命中核对，永不写进返回值、报告或导出文件。
 *
 * 读回纪律：ACL 走 PowerShell Get-Acl 的结构化 JSON 读回，不信 icacls 的本地化文本；
 * 原始树与导出树的指纹都按路径逐文件 sha256 计算。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { redactSecrets } from './b1-evidence.mjs'

export const DEFAULT_B1_EVIDENCE_ROOT = 'C:/voidia-benchmark/b1-optical-20261215'
export const SYSTEM_SID = 'S-1-5-18'
export const ADMINISTRATORS_SID = 'S-1-5-32-544'
const FULL_CONTROL = 2032127
const READ_ACL_PS = [
  "$ErrorActionPreference='Stop'",
  '$root=$env:VOIDIA_ACL_ROOT',
  '$items=@(Get-Item -LiteralPath $root -Force) + @(Get-ChildItem -LiteralPath $root -Recurse -Force)',
  '$out=@()',
  'foreach($it in $items){',
  '  $a=Get-Acl -LiteralPath $it.FullName',
  '  $r=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object {',
  '    [pscustomobject]@{sid=$_.IdentityReference.Value;type=[int]$_.AccessControlType.value__;inherited=[bool]$_.IsInherited;rights=[int64]$_.FileSystemRights.value__;inheritFlags=[int]$_.InheritanceFlags.value__}',
  '  })',
  '  $out += [pscustomobject]@{path=$it.FullName;protected=[bool]$a.AreAccessRulesProtected;owner=$a.Owner;rules=@($r)}',
  '}',
  'ConvertTo-Json -InputObject $out -Compress -Depth 5',
].join('\n')

/** 对外副本的白名单产物：小而自证的历史结果，不含原始日志/SQLite。 */
export const B1_REDACTED_ARTIFACTS = [
  'baseline.json',
  'verification.json',
  'run1-success/REPORT.md',
  'run1-success/verification.json',
  'run1-success/workspace/out/result.json',
  'run1-success/workspace/out/report.md',
]

const toPosix = (p) => p.split(sep).join('/')
const sha256Hex = (value) => createHash('sha256').update(value).digest('hex')
const fromPosix = (root, rel) => join(root, ...rel.split('/'))
const canonical = (p) => {
  try { return realpathSync.native(p) } catch { return resolve(p) }
}

function findPwsh() {
  const pf = process.env.ProgramFiles ?? process.env.PROGRAMFILES ?? 'C:\\Program Files'
  for (const candidate of [join(pf, 'PowerShell', '7', 'pwsh.exe'), 'C:\\Program Files\\PowerShell\\7\\pwsh.exe']) {
    if (existsSync(candidate)) return candidate
  }
  return 'pwsh.exe'
}

function runPwsh(script, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key]
  }
  const r = spawnSync(findPwsh(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', env, timeout: 180000, maxBuffer: 64 * 1024 * 1024,
  })
  if (r.error) throw r.error
  if (r.status !== 0) {
    throw new Error(`pwsh failed rc=${r.status}: ${String((r.stderr ?? '') + (r.stdout ?? '')).slice(0, 500)}`)
  }
  return r.stdout ?? ''
}

/** 递归列出证据树；拒绝符号链接/ junction，避免 ACL 或导出越过根。 */
function listEvidenceTree(root) {
  const resolved = resolve(root)
  if (!existsSync(resolved)) throw new Error(`evidence root missing: ${resolved}`)
  if (!lstatSync(resolved).isDirectory()) throw new Error(`evidence root is not a directory: ${resolved}`)
  const files = []
  let dirCount = 0
  const walk = (dirAbs, relBase) => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      const rel = relBase === '' ? e.name : `${relBase}/${e.name}`
      const abs = join(dirAbs, e.name)
      if (e.isSymbolicLink()) throw new Error(`symlink/reparse entry refused: ${rel}`)
      if (e.isDirectory()) {
        dirCount++
        walk(abs, rel)
      } else if (e.isFile()) {
        files.push({ path: rel, abs })
      } else {
        throw new Error(`unsupported filesystem entry refused: ${rel}`)
      }
    }
  }
  walk(resolved, '')
  return { files, dirCount }
}

/** 原始树指纹：按 posix 相对路径排序后对 "<path>\\0<bytes>\\0<sha256>\\n" 取 sha256。 */
export function digestSourceTree(root) {
  const { files, dirCount } = listEvidenceTree(root)
  const out = files.map((f) => {
    const buf = readFileSync(f.abs)
    return { path: f.path, bytes: buf.length, sha256: sha256Hex(buf) }
  })
  const h = createHash('sha256')
  for (const f of out) h.update(`${f.path}\0${f.bytes}\0${f.sha256}\n`)
  return {
    digest: h.digest('hex'),
    fileCount: out.length,
    dirCount,
    totalBytes: out.reduce((n, f) => n + f.bytes, 0),
    files: out,
  }
}

/**
 * 从所有 native-sessions/*.sqlite 的 observation receipt 中收集临时 daemon token。
 * 返回值只留在内存中用于替换/扫描；调用方不得打印或落盘。
 */
export function collectKnownTokens(root) {
  const { files } = listEvidenceTree(root)
  const tokens = new Set()
  let dbCount = 0
  for (const f of files) {
    if (!/(^|\/)native-sessions\/[^/]+\.sqlite$/.test(f.path)) continue
    dbCount++
    const db = new DatabaseSync(f.abs, { readOnly: true })
    try {
      const rows = db.prepare(
        "select p.payload as payload from session_events e join payloads p on p.seq = e.seq where e.kind = 'observation'",
      ).all()
      for (const row of rows) {
        let payload
        try { payload = JSON.parse(typeof row.payload === 'string' ? row.payload : String(row.payload ?? '')) } catch { continue }
        const receiptText = typeof payload?.receipt === 'string'
          ? payload.receipt
          : payload?.receipt == null ? '' : JSON.stringify(payload.receipt)
        for (const m of receiptText.matchAll(/"token"\s*:\s*"([^"]+)"/g)) {
          if (m[1].length >= 8) tokens.add(m[1])
        }
      }
    } finally { db.close() }
  }
  if (dbCount === 0) throw new Error('no native-session sqlite found to establish the known-token set')
  return [...tokens].sort()
}

export function redactWithTokens(text, tokens) {
  let out = String(text)
  for (const t of [...tokens].sort((a, b) => b.length - a.length)) {
    if (t) out = out.split(t).join('[REDACTED]')
  }
  return redactSecrets(out)
}

function redactValueDeep(value, tokens) {
  if (typeof value === 'string') return redactWithTokens(value, tokens)
  if (Array.isArray(value)) return value.map((v) => redactValueDeep(v, tokens))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValueDeep(v, tokens)]))
  }
  return value
}

/** 检查文本里是否仍有已知 token 值，或未被替换的 token/Bearer/API-key 赋值形态。 */
export function scanForSecrets(text, tokens) {
  let knownTokenHits = 0
  for (const t of tokens) {
    if (!t) continue
    let from = 0
    for (;;) {
      const i = text.indexOf(t, from)
      if (i < 0) break
      knownTokenHits++
      from = i + t.length
    }
  }
  const patterns = [
    /"(?:[A-Za-z0-9_-]*token)"\s*:\s*"(?!\[REDACTED\])[^"]{8,}"/gi,
    /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{16,}/gi,
    /(?:x-api-key|api[_-]?key)\s*[:=]\s*["']?(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{16,}/gi,
  ]
  let patternHits = 0
  for (const re of patterns) patternHits += [...text.matchAll(re)].length
  return { knownTokenHits, patternHits }
}

function normalizeRules(rules) {
  const list = Array.isArray(rules) ? rules : rules ? [rules] : []
  return list.map((r) => ({
    sid: String(r.sid),
    type: Number(r.type),
    inherited: r.inherited === true,
    rights: Number(r.rights),
    inheritFlags: Number(r.inheritFlags ?? 0),
  }))
}

/** 结构化 ACL 读回（Path 为绝对路径；relative 为相对证据根的 posix 路径，根为 ''）。 */
export function inspectAclTree(root) {
  if (process.platform !== 'win32') throw new Error('Windows ACL readback only')
  const resolved = canonical(root)
  const out = runPwsh(READ_ACL_PS, { VOIDIA_ACL_ROOT: resolved })
  let parsed
  try { parsed = JSON.parse(out.trim()) } catch { throw new Error(`ACL readback JSON parse failed: ${out.slice(0, 200)}`) }
  const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
  if (list.length === 0) throw new Error('ACL readback returned no items')
  return list.map((item) => {
    const itemPath = canonical(String(item.path))
    return {
      path: itemPath,
      relative: toPosix(relative(resolved, itemPath)),
      protected: item.protected === true,
      owner: String(item.owner ?? ''),
      rules: normalizeRules(item.rules),
    }
  })
}

export function getCurrentUserSid() {
  const sid = runPwsh('[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value').trim()
  if (!/^S-1-5-\d+(?:-\d+)+$/.test(sid)) throw new Error(`unexpected current user SID: ${sid.slice(0, 80)}`)
  return sid
}

function auditAclItems(items, root, userSid) {
  const resolved = canonical(root)
  const allowed = [SYSTEM_SID, ADMINISTRATORS_SID, userSid]
  const allowedSet = new Set(allowed)
  const expectedSids = [...allowedSet].sort()
  const problems = []
  const rootItem = items.find((i) => canonical(i.path).toLowerCase() === resolved.toLowerCase())
  if (!rootItem) problems.push('root_missing_from_readback')
  for (const item of items) {
    const sids = [...new Set(item.rules.map((r) => r.sid))].sort()
    if (JSON.stringify(sids) !== JSON.stringify(expectedSids)) {
      problems.push(`unexpected_sids:${item.relative || '.'}:${sids.join(',')}`)
    }
    for (const r of item.rules) {
      if (r.type !== 0) problems.push(`deny_ace:${item.relative || '.'}:${r.sid}`)
      if (!allowedSet.has(r.sid)) problems.push(`disallowed_sid:${item.relative || '.'}:${r.sid}`)
      if (r.rights !== FULL_CONTROL) problems.push(`rights_not_full_control:${item.relative || '.'}:${r.sid}`)
    }
    if (item === rootItem) {
      if (!item.protected) problems.push('root_inheritance_not_protected')
      if (item.rules.some((r) => r.inherited)) problems.push('root_still_has_inherited_ace')
    } else {
      if (item.protected) problems.push(`unexpected_child_protected:${item.relative || '.'}`)
      if (item.rules.some((r) => !r.inherited)) problems.push(`child_has_explicit_ace:${item.relative || '.'}`)
    }
  }
  return {
    ok: problems.length === 0,
    root: toPosix(resolved),
    owner: rootItem?.owner ?? null,
    currentUserSid: userSid,
    allowedSids: allowed,
    itemCount: items.length,
    rootProtected: rootItem?.protected === true,
    rootExplicitRules: rootItem ? rootItem.rules.length : 0,
    problems: [...new Set(problems)],
  }
}

/** 只读审计当前 ACL 是否已经达到 R0 锁定状态（不做任何写操作）。 */
export function auditAclLock(root, options = {}) {
  const resolved = canonical(root)
  const items = options.items ?? inspectAclTree(resolved)
  const userSid = options.userSid ?? getCurrentUserSid()
  return auditAclItems(items, resolved, userSid)
}

/**
 * 施加 R0 ACL 锁定并结构化读回；已处于锁定状态时为只读幂等返回。
 * 只改历史证据根目录自身的 DACL（断继承 + 显式 FullControl 给三个 SID），
 * 子项原先全是继承 ACE，因此会自动继承新 DACL；任何子项带显式/受保护 ACL 会先拒绝。
 */
export function lockEvidenceAcl(root, options = {}) {
  if (process.platform !== 'win32') throw new Error('Windows ACL lock only')
  const resolved = canonical(root)
  const now = options.now ?? new Date()
  const before = inspectAclTree(resolved)
  const userSid = options.userSid ?? getCurrentUserSid()
  const already = auditAclItems(before, resolved, userSid)
  if (already.ok) {
    return { ...already, alreadyLocked: true, lockedAt: null, before: null, checks: { alreadyLocked: true } }
  }
  const explicitBefore = before.reduce((n, i) => n + i.rules.filter((r) => !r.inherited).length, 0)
  const protectedBefore = before.filter((i) => i.protected).length
  if (explicitBefore > 0 || protectedBefore > 0) {
    const err = new Error(`ACL precondition failed: ${explicitBefore} explicit ACE(s), ${protectedBefore} protected item(s)`)
    err.code = 'ACL_PRECONDITION'
    throw err
  }
  const treeBefore = digestSourceTree(resolved)
  const args = [
    resolved, '/inheritance:r', '/grant:r',
    `*${SYSTEM_SID}:(OI)(CI)F`, `*${ADMINISTRATORS_SID}:(OI)(CI)F`, `*${userSid}:(OI)(CI)F`,
    '/C', '/Q',
  ]
  const r = spawnSync('icacls.exe', args, { encoding: 'utf8', timeout: 120000 })
  if (r.error) throw r.error
  if (r.status !== 0) {
    const err = new Error(`icacls failed rc=${r.status}: ${String((r.stdout ?? '') + (r.stderr ?? '')).slice(0, 500)}`)
    err.code = 'ICACLS_FAILED'
    throw err
  }
  const after = inspectAclTree(resolved)
  const audit = auditAclItems(after, resolved, userSid)
  if (!audit.ok) {
    const err = new Error(`ACL verification failed: ${audit.problems.join('; ')}`)
    err.code = 'ACL_VERIFY_FAILED'
    throw err
  }
  const treeAfter = digestSourceTree(resolved)
  if (treeAfter.digest !== treeBefore.digest) throw new Error('source tree changed while locking ACL')
  const sample = listEvidenceTree(resolved).files[0]
  if (sample) readFileSync(sample.abs)
  return {
    ...audit,
    alreadyLocked: false,
    lockedAt: now.toISOString(),
    before: {
      itemCount: before.length,
      explicitAceCount: explicitBefore,
      protectedItemCount: protectedBefore,
      uniqueSids: [...new Set(before.flatMap((i) => i.rules.map((x) => x.sid)))].sort(),
    },
    sourceDigestBefore: treeBefore.digest,
    sourceDigestAfter: treeAfter.digest,
    checks: {
      inheritanceProtectedAtRoot: true,
      descendantsInheritOnly: true,
      onlyAllowedSids: true,
      fullControlForOwner: true,
      currentUserCanRead: true,
      sourceTreeByteIdentical: true,
    },
  }
}

function outputFiles(root) {
  const { files } = listEvidenceTree(root)
  return files.map((f) => f.path).sort()
}

/**
 * 写对外可分发脱敏摘要副本。目录必须不存在且不能在源树内；写完自检零命中；
 * 异常会清掉半成品目录。返回对象只含计数/摘要，不含任何 token 值。
 */
export function createRedactedEvidenceExport({ sourceRoot, outRoot, aclReport, replaySummary, now = new Date() }) {
  const src = resolve(sourceRoot)
  const dst = resolve(outRoot)
  if (!aclReport || aclReport.ok !== true) throw new Error('ACL report is not ok; lock the historical evidence first')
  if (existsSync(dst)) {
    const err = new Error(`export directory already exists: ${dst}`)
    err.code = 'EXPORT_DIR_EXISTS'
    throw err
  }
  const relOut = relative(src, dst)
  if (relOut === '' || (!relOut.startsWith('..') && !isAbsolute(relOut))) {
    throw new Error('export output must not be inside the source evidence root')
  }
  const tokens = collectKnownTokens(src)
  if (tokens.length === 0) {
    const err = new Error('no known native-session token values found; refusing to export an unverifiable redaction')
    err.code = 'NO_KNOWN_TOKENS'
    throw err
  }
  const sourceBefore = digestSourceTree(src)
  let replay = replaySummary
  if (replay === undefined) replay = JSON.parse(readFileSync(join(src, 'replay-summary.json'), 'utf8'))
  const replaySafe = redactValueDeep(replay, tokens)
  const aclSafe = redactValueDeep(aclReport, tokens)
  const { generatedAt: replayGeneratedAt, ...replayRest } = replaySafe
  const summaryOut = {
    schema: 'voidia.b1-redacted-summary.v1',
    generatedAt: now.toISOString(),
    replayGeneratedAt: replayGeneratedAt ?? null,
    sourceEvidence: 'b1-optical-20261215',
    sourceTreeDigest: sourceBefore.digest,
    ...replayRest,
    rawHistoricalEvidenceUnchanged: replaySafe.rawHistoricalEvidenceUnchanged === true,
    rawHistoricalEvidenceDistribution: 'restricted (SYSTEM/Administrators/owner only); raw files are not included',
  }
  const files = new Map()
  files.set('summary.json', `${JSON.stringify(summaryOut, null, 2)}\n`)
  files.set('acl-report.json', `${JSON.stringify(aclSafe, null, 2)}\n`)
  const includedArtifacts = []
  const missingArtifacts = []
  for (const rel of B1_REDACTED_ARTIFACTS) {
    const abs = fromPosix(src, rel)
    if (!existsSync(abs)) { missingArtifacts.push(rel); continue }
    files.set(`artifacts/${rel}`, redactWithTokens(readFileSync(abs, 'utf8'), tokens))
    includedArtifacts.push(rel)
  }
  files.set('README.md', [
    '# VOIDIA B1 历史证据 · 对外脱敏副本（2026-12-16）',
    '',
    '本目录是 `C:/voidia-benchmark/b1-optical-20261215/` 的对外可分发脱敏摘要副本，',
    '由 `scripts/export-b1-evidence-redacted.mjs` 生成。原始目录含临时 Zemax daemon',
    'bearer token，已通过 OS ACL 限制为仅 SYSTEM / Administrators / 本机 Administrator 可读；',
    '**不要分发原始目录**。',
    '',
    '## 内容',
    '- `summary.json`：离线重放摘要（run1-success / run2-attempt-limit 计数、失败场景与观测）。',
    '- `acl-report.json`：原始目录 ACL 的结构化读回与锁定校验结果。',
    '- `secret-scan.json`：本副本的 token 扫描结果（已知原始 token 值与敏感模式零命中）。',
    '- `manifest.json`：本副本文件哈希 + 原始证据树指纹。',
    '- `artifacts/`：经脱敏的原始基准、验证与交付物副本（白名单，' + includedArtifacts.length + ' 个）。',
    '',
    '## 边界',
    '- 未复制原始 SQLite、原始日志、原始 run.json；它们仍在受限原始目录，只读保留。',
    '- 原始证据中未发现模型供应商 API key；本副本不包含任何凭证。',
    '- 已知 token 值数量：' + tokens.length + '；本副本扫描：零命中。',
    '- 源树指纹按 `<posix-relpath>\\0<bytes>\\0<sha256>\\n` 排序后取 sha256；见 `manifest.json.source`。',
    '',
  ].join('\n'))

  mkdirSync(dst)
  try {
    const writeOut = (rel, text) => {
      const abs = fromPosix(dst, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, text, 'utf8')
    }
    for (const [rel, text] of files) writeOut(rel, text)
    let knownTokenHits = 0
    let patternHits = 0
    for (const text of files.values()) {
      const s = scanForSecrets(text, tokens)
      knownTokenHits += s.knownTokenHits
      patternHits += s.patternHits
    }
    if (knownTokenHits > 0 || patternHits > 0) {
      throw new Error(`redaction self-check failed: knownTokenHits=${knownTokenHits} patternHits=${patternHits}`)
    }
    const scanReport = {
      schema: 'voidia.b1-secret-scan.v1',
      scannedAt: now.toISOString(),
      filesScanned: files.size + 1,
      knownTokenValuesChecked: tokens.length,
      knownTokenValueLengths: [...new Set(tokens.map((t) => t.length))].sort((a, b) => a - b),
      knownTokenHits: 0,
      patternHits: 0,
      ok: true,
      patterns: [
        'json token assignment (unredacted)',
        'Bearer token (unredacted)',
        'x-api-key/api_key assignment (unredacted)',
      ],
    }
    writeOut('secret-scan.json', `${JSON.stringify(scanReport, null, 2)}\n`)
    for (const rel of outputFiles(dst)) {
      const s = scanForSecrets(readFileSync(fromPosix(dst, rel), 'utf8'), tokens)
      if (s.knownTokenHits > 0 || s.patternHits > 0) throw new Error(`export post-write scan hit in ${rel}`)
    }
    const sourceAfter = digestSourceTree(src)
    if (sourceAfter.digest !== sourceBefore.digest) throw new Error('source evidence tree changed during export')
    const outFiles = digestSourceTree(dst).files.filter((f) => f.path !== 'manifest.json')
    const manifest = {
      schema: 'voidia.b1-redacted-manifest.v1',
      exportedAt: now.toISOString(),
      generator: 'scripts/export-b1-evidence-redacted.mjs',
      source: {
        root: toPosix(src),
        digest: sourceBefore.digest,
        digestAfterExport: sourceAfter.digest,
        digestAlgorithm: 'sha256 of sorted "<posix-relpath>\\0<bytes>\\0<sha256>\\n"',
        fileCount: sourceBefore.fileCount,
        totalBytes: sourceBefore.totalBytes,
      },
      aclReport: { ok: true, rootProtected: aclSafe.rootProtected === true, itemCount: aclSafe.itemCount },
      artifacts: { included: includedArtifacts, missing: missingArtifacts },
      knownTokenValuesRedacted: tokens.length,
      files: outFiles.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })),
    }
    writeOut('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`)
    for (const rel of outputFiles(dst)) {
      const s = scanForSecrets(readFileSync(fromPosix(dst, rel), 'utf8'), tokens)
      if (s.knownTokenHits > 0 || s.patternHits > 0) throw new Error(`final export scan hit in ${rel}`)
    }
    return {
      ok: true,
      outRoot: toPosix(dst),
      knownTokenCount: tokens.length,
      secretScan: scanReport,
      sourceDigest: sourceBefore.digest,
      fileCount: outputFiles(dst).length,
      missingArtifacts,
    }
  } catch (e) {
    try { rmSync(dst, { recursive: true, force: true }) } catch { /* 保留原始异常 */ }
    throw e
  }
}
