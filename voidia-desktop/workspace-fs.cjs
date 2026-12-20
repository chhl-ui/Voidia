/**
 * 工作区文件浏览器、产物预览与多模态收件箱主进程服务（零外部依赖）。
 *
 * 安全不变量：
 * 1. 所有浏览、预览、外部打开、目标落盘路径均经 `resolveInsideWorkspace` 收敛在
 *    `workspaceRoot` 内（`realpathSync` 防符号链接穿越与 `..` 逃逸）。
 * 2. 拖入/选择的外部文件落盘至 `<workspaceRoot>/.voidia-inbox/YYYY-MM-DD/<去冲突名>`，
 *    已在工作区内的文件直接原路径引用不重复拷贝；剪贴板图片校验真实文件魔数后落盘。
 * 3. 图片预览与文本预览均有明确字节上限，不放宽渲染进程 CSP（只返回 `data:` URI）。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const zlib = require('node:zlib')

const INBOX_DIR = '.voidia-inbox'
const MAX_STAGE_FILE_BYTES = 100 * 1024 * 1024
const MAX_STAGE_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_PREVIEW_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_PREVIEW_TEXT_BYTES = 256 * 1024
const MAX_CSV_PREVIEW_ROWS = 200
const MAX_SEARCH_SCAN = 3000
const MAX_SEARCH_RESULTS = 120

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', '.turbo', '__pycache__', '.venv'])

const IMAGE_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
}

const MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

const CODE_LANG_BY_EXT = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.cjs': 'javascript',
  '.mjs': 'javascript',
  '.py': 'python',
  '.json': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.xml': 'xml',
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.sql': 'sql',
  '.sh': 'bash',
  '.bash': 'bash',
  '.ps1': 'powershell',
  '.cmd': 'batch',
  '.bat': 'batch',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.txt': 'text',
  '.log': 'text',
  '.ini': 'ini',
  '.cfg': 'ini',
  '.env': 'text',
  '.zmx': 'text',
  '.tex': 'latex',
  '.bib': 'bibtex',
}

function toPosix(rel) {
  return rel.split(path.sep).join('/')
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function realpathBestEffort(p) {
  const resolved = path.resolve(p)
  try {
    return fs.realpathSync(resolved)
  } catch {
    const missing = []
    let cur = resolved
    while (true) {
      const parent = path.dirname(cur)
      if (parent === cur) return resolved
      missing.unshift(path.basename(cur))
      cur = parent
      try {
        return path.join(fs.realpathSync(cur), ...missing)
      } catch {
        // 继续向上找已存在祖先
      }
    }
  }
}

function isSubPath(rootReal, targetReal) {
  const r = normCase(rootReal)
  const t = normCase(targetReal)
  if (r === t) return true
  const prefix = r.endsWith(path.sep) ? r : r + path.sep
  return t.startsWith(prefix)
}

/** 将相对或绝对路径收敛到 workspaceRoot 内，越界直接抛错。 */
function resolveInsideWorkspace(workspaceRoot, rawPath = '') {
  const rootReal = realpathBestEffort(workspaceRoot)
  const input = typeof rawPath === 'string' ? rawPath.trim() : ''
  const candidate = input === ''
    ? rootReal
    : path.isAbsolute(input)
      ? path.resolve(input)
      : path.resolve(rootReal, input)
  const targetReal = realpathBestEffort(candidate)
  if (!isSubPath(rootReal, targetReal)) {
    throw new Error(`路径超出工作区边界：${input || candidate}`)
  }
  const rel = path.relative(rootReal, targetReal)
  return {
    rootReal,
    absPath: targetReal,
    relPath: rel === '' ? '' : toPosix(rel),
  }
}

function classifyExt(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  if (ext in IMAGE_EXT_MIME) return 'image'
  if (ext === '.md' || ext === '.markdown') return 'markdown'
  if (ext === '.csv' || ext === '.tsv') return 'csv'
  if (ext === '.json') return 'json'
  if (ext === '.pdf') return 'pdf'
  if (ext === '.docx') return 'docx'
  if (ext === '.xlsx') return 'xlsx'
  if (ext in CODE_LANG_BY_EXT) return 'code'
  return 'binary'
}

function detectImageSignature(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png'
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') {
    return 'image/gif'
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  return null
}

function readImageDimensions(buf, mime) {
  try {
    if (mime === 'image/png' && buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    if (mime === 'image/gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    }
    if (mime === 'image/jpeg' && buf.length >= 4) {
      let off = 2
      while (off + 8 < buf.length) {
        if (buf[off] !== 0xff) { off += 1; continue }
        const marker = buf[off + 1]
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          off += 2
          continue
        }
        const len = buf.readUInt16BE(off + 2)
        if (len < 2 || off + 2 + len > buf.length) break
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
          || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) }
        }
        off += 2 + len
      }
    }
    if (mime === 'image/webp' && buf.length >= 30) {
      const chunk = buf.subarray(12, 16).toString('ascii')
      if (chunk === 'VP8X') {
        const w = 1 + buf.readUIntLE(24, 3)
        const h = 1 + buf.readUIntLE(27, 3)
        return { width: w, height: h }
      }
      if (chunk === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      }
      if (chunk === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
      }
    }
  } catch { /* ignore malformed dimensions */ }
  return null
}

function dateStamp(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function timeStamp(now = new Date()) {
  const h = String(now.getHours()).padStart(2, '0')
  const m = String(now.getMinutes()).padStart(2, '0')
  const s = String(now.getSeconds()).padStart(2, '0')
  return `${h}${m}${s}`
}

function sanitizeFileName(rawName) {
  const base = path.basename(String(rawName || 'file'))
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '_')
    .trim()
  return base || 'file'
}

function pickUniquePath(dir, fileName) {
  const safe = sanitizeFileName(fileName)
  const ext = path.extname(safe)
  const stem = ext ? safe.slice(0, -ext.length) : safe
  let candidate = path.join(dir, safe)
  let n = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem}-${n}${ext}`)
    n += 1
  }
  return candidate
}

function buildFileMeta(rootReal, absPath, copied = false) {
  const st = fs.statSync(absPath)
  const relPath = toPosix(path.relative(rootReal, absPath))
  const name = path.basename(absPath)
  const ext = path.extname(name).toLowerCase()
  const kind = classifyExt(absPath)
  const mime = IMAGE_EXT_MIME[ext] ?? null
  let width = null
  let height = null
  let previewUrl = null
  if (kind === 'image' && ext !== '.svg' && st.size <= MAX_PREVIEW_IMAGE_BYTES) {
    try {
      const buf = fs.readFileSync(absPath)
      const sigMime = detectImageSignature(buf) || mime
      const dims = sigMime ? readImageDimensions(buf, sigMime) : null
      if (dims) { width = dims.width; height = dims.height }
      if (sigMime && st.size <= 4 * 1024 * 1024) {
        previewUrl = `data:${sigMime};base64,${buf.toString('base64')}`
      }
    } catch { /* ignore preview build failure */ }
  }
  return {
    name,
    ext,
    kind,
    mime,
    size: st.size,
    mtimeMs: st.mtimeMs,
    absPath,
    relPath,
    copied,
    ...(width !== null ? { width, height } : {}),
    ...(previewUrl !== null ? { previewUrl } : {}),
  }
}

/**
 * 批量暂存文件：
 * - 已在工作区内的文件（且未显式指定搬到别的子目录）直接原路径引用不拷贝；
 * - 工作区外的文件拷贝到 `.voidia-inbox/YYYY-MM-DD/`（或指定目标子目录），重名自动加序号。
 */
function stageFiles(workspaceRoot, sourcePaths, opts = {}) {
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) {
    return { ok: false, error: '未提供要导入的文件' }
  }
  const rootReal = realpathBestEffort(workspaceRoot)
  fs.mkdirSync(rootReal, { recursive: true })
  const now = opts.now instanceof Date ? opts.now : new Date()
  const targetDir = typeof opts.targetRelDir === 'string' && opts.targetRelDir.trim() !== ''
    ? resolveInsideWorkspace(rootReal, opts.targetRelDir).absPath
    : path.join(rootReal, INBOX_DIR, dateStamp(now))

  const files = []
  const errors = []
  for (const raw of sourcePaths) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const srcReal = realpathBestEffort(raw.trim())
    if (!fs.existsSync(srcReal)) {
      errors.push(`文件不存在：${raw}`)
      continue
    }
    let st
    try { st = fs.statSync(srcReal) } catch (e) { errors.push(`无法读取：${raw}`); continue }
    if (!st.isFile()) {
      errors.push(`暂只支持文件导入，已跳过目录：${path.basename(srcReal)}`)
      continue
    }
    const kind = classifyExt(srcReal)
    const limit = kind === 'image' ? MAX_STAGE_IMAGE_BYTES : MAX_STAGE_FILE_BYTES
    if (st.size > limit) {
      errors.push(`${path.basename(srcReal)} 超过大小上限（${Math.round(limit / 1024 / 1024)} MiB）`)
      continue
    }

    const inside = isSubPath(rootReal, srcReal)
    if (inside && !opts.targetRelDir) {
      files.push(buildFileMeta(rootReal, srcReal, false))
      continue
    }
    if (inside && normCase(path.dirname(srcReal)) === normCase(targetDir)) {
      files.push(buildFileMeta(rootReal, srcReal, false))
      continue
    }
    fs.mkdirSync(targetDir, { recursive: true })
    const dest = pickUniquePath(targetDir, path.basename(srcReal))
    fs.copyFileSync(srcReal, dest)
    files.push(buildFileMeta(rootReal, realpathBestEffort(dest), true))
  }
  return {
    ok: files.length > 0,
    files,
    ...(errors.length > 0 ? { errors } : {}),
    ...(files.length === 0 ? { error: errors[0] || '没有可导入的有效文件' } : {}),
  }
}

/** 剪贴板图片 base64 落盘到 `.voidia-inbox/YYYY-MM-DD/paste-*.<ext>`。 */
function saveClipboardImage(workspaceRoot, payload = {}) {
  const rawB64 = typeof payload.base64 === 'string' ? payload.base64.replace(/^data:[^;]+;base64,/, '').trim() : ''
  const declaredMime = typeof payload.mimeType === 'string' ? payload.mimeType.toLowerCase().trim() : ''
  if (!rawB64) return { ok: false, error: '剪贴板图片数据为空' }
  if (declaredMime && !(declaredMime in MIME_EXT)) {
    return { ok: false, error: `不支持的图片类型：${declaredMime}` }
  }
  let buf
  try {
    buf = Buffer.from(rawB64, 'base64')
  } catch {
    return { ok: false, error: '剪贴板图片编码无效' }
  }
  if (buf.length === 0) return { ok: false, error: '剪贴板图片为空' }
  if (buf.length > MAX_STAGE_IMAGE_BYTES) {
    return { ok: false, error: `图片超过 ${Math.round(MAX_STAGE_IMAGE_BYTES / 1024 / 1024)} MiB 上限` }
  }
  const detectedMime = detectImageSignature(buf)
  if (!detectedMime) {
    return { ok: false, error: '图片签名无效（仅接受 PNG/JPEG/WebP/GIF）' }
  }
  const ext = MIME_EXT[detectedMime] || '.png'
  const rootReal = realpathBestEffort(workspaceRoot)
  const now = payload.now instanceof Date ? payload.now : new Date()
  const inboxDir = path.join(rootReal, INBOX_DIR, dateStamp(now))
  fs.mkdirSync(inboxDir, { recursive: true })
  const baseName = typeof payload.name === 'string' && payload.name.trim() !== ''
    ? sanitizeFileName(payload.name.trim())
    : `paste-${timeStamp(now)}-${crypto.randomBytes(2).toString('hex')}${ext}`
  const finalName = path.extname(baseName) ? baseName : `${baseName}${ext}`
  const dest = pickUniquePath(inboxDir, finalName)
  fs.writeFileSync(dest, buf)
  const meta = buildFileMeta(rootReal, realpathBestEffort(dest), true)
  return { ok: true, file: meta }
}

/** 列举目录（或按 query 在当前子树搜索）。 */
function listDirectory(workspaceRoot, relPath = '', opts = {}) {
  try {
    const resolved = resolveInsideWorkspace(workspaceRoot, relPath)
    if (!fs.existsSync(resolved.absPath)) {
      return { ok: false, error: `目录不存在：${resolved.relPath || '/'}` }
    }
    const st = fs.statSync(resolved.absPath)
    if (!st.isDirectory()) {
      return { ok: false, error: `不是目录：${resolved.relPath}` }
    }
    const showHidden = opts.showHidden === true
    const sortBy = opts.sortBy === 'name' ? 'name' : 'mtime'
    const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : ''

    const shouldSkip = (name, isDir) => {
      if (isDir && IGNORED_DIRS.has(name)) return true
      if (!showHidden && name.startsWith('.') && name !== INBOX_DIR) return true
      return false
    }

    const entries = []
    let truncated = false

    if (query !== '') {
      let scanned = 0
      const stack = [resolved.absPath]
      while (stack.length > 0 && entries.length < MAX_SEARCH_RESULTS && scanned < MAX_SEARCH_SCAN) {
        const dir = stack.pop()
        let dirents
        try { dirents = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
        for (const d of dirents) {
          scanned += 1
          if (scanned > MAX_SEARCH_SCAN) { truncated = true; break }
          const isDir = d.isDirectory()
          if (shouldSkip(d.name, isDir)) continue
          const full = path.join(dir, d.name)
          const rel = toPosix(path.relative(resolved.rootReal, full))
          if (isDir) stack.push(full)
          if (d.name.toLowerCase().includes(query) || rel.toLowerCase().includes(query)) {
            let info
            try { info = fs.statSync(full) } catch { continue }
            entries.push({
              name: d.name,
              relPath: rel,
              absPath: full,
              isDir,
              kind: isDir ? 'dir' : classifyExt(full),
              ext: isDir ? '' : path.extname(d.name).toLowerCase(),
              size: isDir ? 0 : info.size,
              mtimeMs: info.mtimeMs,
            })
            if (entries.length >= MAX_SEARCH_RESULTS) { truncated = true; break }
          }
        }
      }
    } else {
      let dirents
      try { dirents = fs.readdirSync(resolved.absPath, { withFileTypes: true }) } catch (e) {
        return { ok: false, error: `读取目录失败：${e.message}` }
      }
      for (const d of dirents) {
        const isDir = d.isDirectory()
        if (shouldSkip(d.name, isDir)) continue
        const full = path.join(resolved.absPath, d.name)
        let info
        try { info = fs.statSync(full) } catch { continue }
        entries.push({
          name: d.name,
          relPath: toPosix(path.relative(resolved.rootReal, full)),
          absPath: full,
          isDir,
          kind: isDir ? 'dir' : classifyExt(full),
          ext: isDir ? '' : path.extname(d.name).toLowerCase(),
          size: isDir ? 0 : info.size,
          mtimeMs: info.mtimeMs,
        })
      }
    }

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      if (sortBy === 'name') return a.name.localeCompare(b.name, 'zh-CN')
      return b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name, 'zh-CN')
    })

    const parts = resolved.relPath === '' ? [] : resolved.relPath.split('/')
    const breadcrumbs = [{ name: path.basename(resolved.rootReal) || 'workspace', relPath: '' }]
    for (let i = 0; i < parts.length; i++) {
      breadcrumbs.push({ name: parts[i], relPath: parts.slice(0, i + 1).join('/') })
    }

    return {
      ok: true,
      workspaceRoot: resolved.rootReal,
      relPath: resolved.relPath,
      parentRelPath: parts.length > 0 ? parts.slice(0, -1).join('/') : null,
      breadcrumbs,
      entries,
      truncated,
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 轻量 RFC-4180 CSV/TSV 解析器（支持引号内分隔符与双引号转义）。 */
function parseCsvRows(text, delimiter = ',', maxRows = MAX_CSV_PREVIEW_ROWS + 1) {
  const rows = []
  let row = []
  let cell = ''
  let inQuotes = false
  let i = 0
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  while (i < src.length) {
    const ch = src[i]
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 2; continue }
        inQuotes = false
        i += 1
        continue
      }
      cell += ch
      i += 1
      continue
    }
    if (ch === '"') { inQuotes = true; i += 1; continue }
    if (ch === delimiter) { row.push(cell); cell = ''; i += 1; continue }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i += 2
      else i += 1
      row.push(cell)
      cell = ''
      if (row.length > 1 || row[0] !== '') rows.push(row)
      row = []
      if (rows.length >= maxRows) return rows
      continue
    }
    cell += ch
    i += 1
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell)
    if (row.length > 1 || row[0] !== '') rows.push(row)
  }
  return rows
}

function decodeXmlEntities(str) {
  return String(str)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function openZipMinimal(buf) {
  if (buf.length < 22) throw new Error('ZIP 文件过短')
  let eocd = -1
  const minOff = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('无效 ZIP/OOXML 归档')
  const total = buf.readUInt16LE(eocd + 10)
  const cdOff = buf.readUInt32LE(eocd + 16)
  const entries = new Map()
  let ptr = cdOff
  for (let idx = 0; idx < total; idx++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) break
    const method = buf.readUInt16LE(ptr + 10)
    const compSize = buf.readUInt32LE(ptr + 20)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const cmtLen = buf.readUInt16LE(ptr + 32)
    const locOff = buf.readUInt32LE(ptr + 42)
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8').replace(/\\/g, '/')
    entries.set(name, { method, compSize, locOff })
    ptr += 46 + nameLen + extraLen + cmtLen
  }
  return {
    readText(name) {
      const e = entries.get(name.replace(/^\/+/, ''))
      if (!e) return null
      if (e.locOff + 30 > buf.length || buf.readUInt32LE(e.locOff) !== 0x04034b50) return null
      const nLen = buf.readUInt16LE(e.locOff + 26)
      const xLen = buf.readUInt16LE(e.locOff + 28)
      const start = e.locOff + 30 + nLen + xLen
      const raw = buf.subarray(start, start + e.compSize)
      if (e.method === 0) return raw.toString('utf8')
      if (e.method === 8) return zlib.inflateRawSync(raw).toString('utf8')
      return null
    },
  }
}

function inspectPdfBuf(buf) {
  const text = buf.toString('latin1')
  const version = text.match(/^%PDF-(\d+\.\d+)/)?.[1] ?? ''
  const hasEof = /%%EOF\b/.test(text.slice(Math.max(0, text.length - 1024)))
  const pageCount = (text.match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length
  const streamCount = (text.match(/\bstream\r?\n/g) ?? []).length
  const title = text.match(/\/Title\s*\(([^)]{1,120})\)/)?.[1] ?? null
  return {
    summary: `PDF v${version || '?'} · ${pageCount} 页 · ${streamCount} 个流${title ? ` · 《${title}》` : ''}`,
    structure: { version, pageCount, streamCount, hasEof, ...(title ? { title } : {}) },
  }
}

function inspectDocxBuf(buf) {
  const zip = openZipMinimal(buf)
  const xml = zip.readText('word/document.xml')
  if (!xml) return { summary: '无效 .docx（缺少 word/document.xml）', structure: {} }
  const paragraphs = [...xml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)]
  const headings = []
  const sampleParagraphs = []
  for (const pm of paragraphs) {
    const pXml = pm[0]
    const style = pXml.match(/<w:pStyle\b[^>]*\bw:val="([^"]+)"/)?.[1] ?? ''
    const txt = [...pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => decodeXmlEntities(m[1] ?? '')).join('').trim()
    if (!txt) continue
    if (/^(?:Heading|标题|[Hh]\d)/i.test(style) || /<w:outlineLvl\b/.test(pXml)) {
      if (headings.length < 30) headings.push(txt)
    } else if (sampleParagraphs.length < 8) {
      sampleParagraphs.push(txt.slice(0, 200))
    }
  }
  const tables = []
  for (const tm of xml.matchAll(/<w:tbl\b[\s\S]*?<\/w:tbl>/g)) {
    const rows = [...tm[0].matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)]
    const headers = []
    if (rows.length > 0) {
      for (const cell of rows[0][0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)) {
        const txt = [...cell[0].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => decodeXmlEntities(m[1] ?? '')).join('').trim()
        headers.push(txt)
        if (headers.length >= 20) break
      }
    }
    tables.push({ rows: rows.length, headers })
  }
  return {
    summary: `DOCX · ${paragraphs.length} 段 · ${headings.length} 个标题 · ${tables.length} 张表格`,
    structure: { paragraphCount: paragraphs.length, headings, tableCount: tables.length, tables, sampleParagraphs },
  }
}

function inspectXlsxBuf(buf) {
  const zip = openZipMinimal(buf)
  const wbXml = zip.readText('xl/workbook.xml')
  if (!wbXml) return { summary: '无效 .xlsx（缺少 xl/workbook.xml）', structure: {} }
  const relsXml = zip.readText('xl/_rels/workbook.xml.rels')
  const ssXml = zip.readText('xl/sharedStrings.xml')
  const shared = []
  if (ssXml) {
    for (const si of ssXml.matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)) {
      const parts = []
      for (const t of (si[1] ?? '').matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)) {
        parts.push(decodeXmlEntities(t[1] ?? ''))
      }
      shared.push(parts.join(''))
    }
  }
  const relMap = new Map()
  if (relsXml) {
    for (const m of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const attrs = m[1] ?? ''
      const id = attrs.match(/\bId="([^"]+)"/)?.[1]
      const target = attrs.match(/\bTarget="([^"]+)"/)?.[1]
      if (id && target) {
        const clean = target.replace(/^\/+/, '')
        relMap.set(id, clean.startsWith('xl/') ? clean : `xl/${clean}`)
      }
    }
  }
  const sheets = []
  for (const m of wbXml.matchAll(/<(?:\w+:)?sheet\b([^>]*?)\/?>/g)) {
    const attrs = m[1] ?? ''
    const name = decodeXmlEntities(attrs.match(/\bname="([^"]+)"/)?.[1] ?? `Sheet${sheets.length + 1}`)
    const rid = attrs.match(/\br:id="([^"]+)"/)?.[1]
    const entry = (rid ? relMap.get(rid) : null) ?? `xl/worksheets/sheet${sheets.length + 1}.xml`
    const xml = zip.readText(entry)
    if (!xml) { sheets.push({ name, rows: 0, columns: 0, headers: [] }); continue }
    const rowMatches = [...xml.matchAll(/<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g)]
    const headers = []
    if (rowMatches.length > 0) {
      for (const cm of rowMatches[0][1].matchAll(/<(?:\w+:)?c\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?c>/g)) {
        const cAttrs = cm[1] ?? ''
        const cBody = cm[2] ?? ''
        const t = cAttrs.match(/\bt="([^"]+)"/)?.[1] ?? ''
        let val = ''
        if (t === 'inlineStr') {
          val = decodeXmlEntities(cBody.match(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/)?.[1] ?? '')
        } else {
          const rawV = cBody.match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1] ?? ''
          val = t === 's' ? (shared[Number(rawV)] ?? '') : decodeXmlEntities(rawV)
        }
        headers.push(val)
        if (headers.length >= 20) break
      }
    }
    sheets.push({ name, rows: rowMatches.length, columns: headers.length, headers })
  }
  return {
    summary: `XLSX · ${sheets.length} 个工作表：${sheets.map((s) => `${s.name}(${s.rows}行)`).join('、')}`,
    structure: { sheetCount: sheets.length, sheets },
  }
}

function readBoundedText(absPath, size) {
  const truncated = size > MAX_PREVIEW_TEXT_BYTES
  const len = Math.min(size, MAX_PREVIEW_TEXT_BYTES)
  const fd = fs.openSync(absPath, 'r')
  try {
    const buf = Buffer.alloc(len)
    const n = fs.readSync(fd, buf, 0, len, 0)
    const slice = buf.subarray(0, n)
    const text = (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf
      ? slice.subarray(3) : slice).toString('utf8')
    return { text, truncated }
  } finally {
    fs.closeSync(fd)
  }
}

/** 预览工作区内单个文件（只读、有界）。 */
function previewFile(workspaceRoot, relPath) {
  try {
    const resolved = resolveInsideWorkspace(workspaceRoot, relPath)
    if (!fs.existsSync(resolved.absPath)) {
      return { ok: false, error: `文件不存在：${resolved.relPath}` }
    }
    const st = fs.statSync(resolved.absPath)
    if (!st.isFile()) return { ok: false, error: '只能预览文件，不支持预览目录' }
    const name = path.basename(resolved.absPath)
    const ext = path.extname(name).toLowerCase()
    const kind = classifyExt(resolved.absPath)
    const base = {
      ok: true,
      name,
      ext,
      kind,
      relPath: resolved.relPath,
      absPath: resolved.absPath,
      size: st.size,
      mtimeMs: st.mtimeMs,
    }

    if (kind === 'image') {
      if (st.size > MAX_PREVIEW_IMAGE_BYTES) {
        return { ...base, tooLarge: true, summary: `图片过大（${(st.size / 1024 / 1024).toFixed(1)} MiB），请用系统默认程序打开` }
      }
      const buf = fs.readFileSync(resolved.absPath)
      const mime = ext === '.svg' ? 'image/svg+xml' : (detectImageSignature(buf) || IMAGE_EXT_MIME[ext] || 'image/png')
      const dims = mime === 'image/svg+xml' ? null : readImageDimensions(buf, mime)
      return {
        ...base,
        mime,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        summary: dims ? `${mime} · ${dims.width} × ${dims.height}` : mime,
      }
    }

    if (kind === 'markdown') {
      const { text, truncated } = readBoundedText(resolved.absPath, st.size)
      return { ...base, text, truncated, lines: text.split(/\r?\n/).length }
    }

    if (kind === 'csv') {
      const { text, truncated } = readBoundedText(resolved.absPath, st.size)
      const delim = ext === '.tsv' ? '\t' : ','
      const allRows = parseCsvRows(text, delim, MAX_CSV_PREVIEW_ROWS + 2)
      const headers = allRows[0] ?? []
      const dataRows = allRows.slice(1, MAX_CSV_PREVIEW_ROWS + 1)
      const totalLines = text.split(/\r?\n/).filter((l) => l.trim() !== '').length
      return {
        ...base,
        text,
        truncated: truncated || allRows.length > MAX_CSV_PREVIEW_ROWS + 1,
        table: { headers, rows: dataRows, totalRows: Math.max(0, totalLines - 1), shownRows: dataRows.length },
        summary: `${ext === '.tsv' ? 'TSV' : 'CSV'} · ${Math.max(0, totalLines - 1)} 行 · ${headers.length} 列`,
      }
    }

    if (kind === 'json') {
      const { text, truncated } = readBoundedText(resolved.absPath, st.size)
      let pretty = text
      let summary = `JSON · ${st.size} 字节`
      if (!truncated) {
        try {
          const parsed = JSON.parse(text)
          pretty = JSON.stringify(parsed, null, 2)
          if (Array.isArray(parsed)) summary = `JSON 数组 · ${parsed.length} 项`
          else if (parsed && typeof parsed === 'object') summary = `JSON 对象 · ${Object.keys(parsed).length} 键`
        } catch (e) {
          summary = `JSON 语法异常：${e.message}`
        }
      }
      return { ...base, text: pretty, rawText: text, truncated, summary, lang: 'json', lines: pretty.split(/\r?\n/).length }
    }

    if (kind === 'code') {
      const { text, truncated } = readBoundedText(resolved.absPath, st.size)
      return { ...base, text, truncated, lang: CODE_LANG_BY_EXT[ext] || 'text', lines: text.split(/\r?\n/).length }
    }

    if (kind === 'pdf' || kind === 'docx' || kind === 'xlsx') {
      if (st.size > 50 * 1024 * 1024) {
        return { ...base, summary: '文档体积超过 50 MiB，跳过结构探针，请用系统程序打开', structure: {} }
      }
      const buf = fs.readFileSync(resolved.absPath)
      const info = kind === 'pdf' ? inspectPdfBuf(buf)
        : kind === 'docx' ? inspectDocxBuf(buf)
          : inspectXlsxBuf(buf)
      return { ...base, summary: info.summary, structure: info.structure }
    }

    return { ...base, summary: `二进制文件（${ext || '无扩展名'}），可点击右上角用系统程序打开` }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

module.exports = {
  INBOX_DIR,
  MAX_STAGE_FILE_BYTES,
  MAX_STAGE_IMAGE_BYTES,
  MAX_PREVIEW_IMAGE_BYTES,
  MAX_PREVIEW_TEXT_BYTES,
  resolveInsideWorkspace,
  classifyExt,
  detectImageSignature,
  readImageDimensions,
  stageFiles,
  saveClipboardImage,
  listDirectory,
  previewFile,
  parseCsvRows,
}
