/**
 * 工作区文件浏览器、产物预览与多模态收件箱主进程服务（零外部依赖）。
 *
 * 安全不变量：
 * 1. 浏览、预览与外部打开经 resolveInsideWorkspace 收敛到 workspaceRoot。
 * 2. 桌面所有者写操作逐级检查真实目录、链接与受保护根（包括 dataRoot）。
 *    附件默认复制到 .voidia-inbox，文件栏显式指定目标目录，空字符串表示根目录。
 * 3. 图片、文档与文本预览均限制字节数。账本证据先逐级排除链接、受保护根和工作区外路径，只比对本次预览的完整字节。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'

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
  if (ext === '.docx' || ext === '.doc') return 'docx'
  if (ext === '.xlsx' || ext === '.xls') return 'xlsx'
  if (ext === '.pptx' || ext === '.ppt') return 'pptx'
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
function stageFiles(workspaceRoot, sourcePaths, opts: any = {}) {
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) {
    return { ok: false, error: '未提供要导入的文件' }
  }
  fs.mkdirSync(workspaceRoot, { recursive:true })
  const rootReal = fs.realpathSync.native(workspaceRoot)
  const now = opts.now instanceof Date ? opts.now : new Date()
  const targeted = opts.targetRelDir!==undefined
  const protectedRoots = (opts.protectedRoots ?? []).map(canonicalProtectedPath)
  let targetDir:string
  try {
    targetDir = targeted ? checkedPath(rootReal,opts.targetRelDir,protectedRoots,true)
      : path.join(rootReal,INBOX_DIR,dateStamp(now))
    if (!targeted) {
      for (const dir of [path.dirname(targetDir),targetDir]) {
        if (fs.lstatSync(dir,{throwIfNoEntry:false})?.isSymbolicLink() || protectedRoots.some(p=>isSubPath(p,dir))) throw Error('收件箱路径不可用')
      }
    }
  } catch (error) { return {ok:false,error:error.message} }

  const files = []
  const errors = []
  for (const raw of sourcePaths) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    let srcReal:string
    try { srcReal = fs.realpathSync.native(raw.trim()) } catch { errors.push('文件不存在：'+raw); continue }
    if (protectedRoots.some(p=>isSubPath(p,srcReal))) {
      errors.push('不能导入受保护目录中的文件')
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
    if (inside && !targeted) {
      files.push(buildFileMeta(rootReal, srcReal, false))
      continue
    }
    if (inside && normCase(path.dirname(srcReal)) === normCase(targetDir)) {
      files.push(buildFileMeta(rootReal, srcReal, false))
      continue
    }
    try {
      if (!targeted) fs.mkdirSync(targetDir,{recursive: true})
      const dir = checkedPath(rootReal,toPosix(path.relative(rootReal,targetDir)),protectedRoots,true)
      const dest = pickUniquePath(dir,path.basename(srcReal))
      fs.copyFileSync(srcReal,dest,fs.constants.COPYFILE_EXCL)
      files.push(buildFileMeta(rootReal,dest,true))
    } catch (error) { errors.push(error.message) }
  }
  return {
    ok: files.length > 0,
    files,
    ...(errors.length > 0 ? { errors } : {}),
    ...(files.length === 0 ? { error: errors[0] || '没有可导入的有效文件' } : {}),
  }
}

/** 剪贴板图片 base64 落盘到 `.voidia-inbox/YYYY-MM-DD/paste-*.<ext>`。 */
function saveClipboardImage(workspaceRoot, payload: any = {}, protectedRoots:string[]=[]) {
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
  try {
    fs.mkdirSync(workspaceRoot,{recursive:true})
    const rootReal=fs.realpathSync.native(workspaceRoot)
    const now=payload.now instanceof Date ? payload.now : new Date()
    const protectedPaths=protectedRoots.map(canonicalProtectedPath)
    const rel=payload.targetRelDir ?? INBOX_DIR+'/'+dateStamp(now)
    if(payload.targetRelDir==null){
      for(const part of [INBOX_DIR,rel]){
        const folder=path.join(rootReal,part)
        if(protectedPaths.some(p=>isSubPath(p,folder)))throw Error('收件箱路径不可用')
        if(!fs.existsSync(folder))fs.mkdirSync(folder)
        checkedPath(rootReal,part,protectedPaths,true)
      }
    }
    const dir=checkedPath(rootReal,rel,protectedPaths,true)
    const baseName = typeof payload.name === 'string' && payload.name.trim() !== ''
      ? sanitizeFileName(payload.name.trim())
      : `paste-${timeStamp(now)}-${crypto.randomBytes(2).toString('hex')}${ext}`
    const finalName = path.extname(baseName) ? baseName : `${baseName}${ext}`
    const dest=pickUniquePath(dir,validName(finalName))
    fs.writeFileSync(dest,buf,{flag:'wx'})
    return {ok:true,file:buildFileMeta(rootReal,dest,true)}
  }catch(e){return {ok:false,error:e.message}}
}

function directoryInfo(resolved: ReturnType<typeof resolveInsideWorkspace>) {
  const parts = resolved.relPath === '' ? [] : resolved.relPath.split('/')
  const breadcrumbs = [{ name: path.basename(resolved.rootReal) || 'workspace', relPath: '' }]
  for (let i = 0; i < parts.length; i++) {
    breadcrumbs.push({ name: parts[i], relPath: parts.slice(0, i + 1).join('/') })
  }
  return {
    workspaceRoot: resolved.rootReal, relPath: resolved.relPath, breadcrumbs,
    parentRelPath: parts.length > 0 ? parts.slice(0, -1).join('/') : null,
  }
}

function skipEntry(name: string, isDir: boolean, showHidden: boolean) {
  if (isDir && IGNORED_DIRS.has(name)) return true
  return !showHidden && name.startsWith('.') && name !== INBOX_DIR
}

/** 最近修改是只读视图。异步广度优先扫描，排序后才限条数，避免漏掉子目录的新文件。 */
async function listRecentFiles(workspaceRoot: string, relPath = '', opts: {query?: string} = {}) {
  try {
    const resolved = resolveInsideWorkspace(workspaceRoot, relPath)
    const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : ''
    const dirs = [resolved.absPath]
    const entries = []
    let scanned = 0
    let truncated = false
    scan: for (const dir of dirs) {
      try {
        const handle = await fs.promises.opendir(dir)
        for await (const d of handle) {
          if (++scanned > MAX_SEARCH_SCAN) { truncated = true; break scan }
          if (d.isSymbolicLink() || skipEntry(d.name, d.isDirectory(), false)) continue
          const full = path.join(dir, d.name)
          if (d.isDirectory()) { dirs.push(full); continue }
          const rel = toPosix(path.relative(resolved.rootReal, full))
          if (!d.isFile() || !rel.toLowerCase().includes(query)) continue
          const st = await fs.promises.lstat(full).catch(() => null)
          if (!st?.isFile()) continue
          entries.push({
            name: d.name, relPath: rel, isDir: false, kind: classifyExt(full),
            ext: path.extname(d.name).toLowerCase(), size: st.size, mtimeMs: st.mtimeMs,
          })
        }
      } catch (error) {
        if (dir === resolved.absPath) throw error
        truncated = true
      }
    }
    entries.sort((a,b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath,'zh-CN'))
    return { ok: true, ...directoryInfo(resolved), entries: entries.slice(0, MAX_SEARCH_RESULTS),
      truncated: truncated || entries.length > MAX_SEARCH_RESULTS }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 列举目录（或按 query 在当前子树搜索）。 */
function listDirectory(workspaceRoot, relPath = '', opts: any = {}) {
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

    const shouldSkip = (name, isDir) => skipEntry(name, isDir, showHidden)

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
          if (d.isSymbolicLink()) continue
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
        if (d.isSymbolicLink()) continue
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

    return {
      ok: true,
      ...directoryInfo(resolved),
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

// Desktop owner operations only. Every component is checked before touching it.
// Reject links (including dangling junctions), aliases and the protected data / program roots.
function validName(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length>255 || value.trim()!==value
    || /[<>:"/\\|?*\x00-\x1f]|[.]$|^[.]|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(value)
    || IGNORED_DIRS.has(value.toLowerCase())) throw Error('请输入有效名称，不能包含路径、保留名或隐藏目录')
  return value
}

function canonicalProtectedPath(file:string):string {
  try { return fs.realpathSync.native(file) } catch {
    const parent = path.dirname(file)
    return parent===file ? file : path.join(canonicalProtectedPath(parent),path.basename(file))
  }
}

function checkedPath(root:string, rel:unknown, protectedRoots:string[], directory=false) {
  if (typeof rel!=='string' || (!directory && !rel)) throw Error('无效的工作区路径')
  let current = root
  const parts = rel ? rel.split('/') : []
  for (const [index,part] of parts.entries()) {
    if (index!==0 || part!==INBOX_DIR) validName(part)
    current = path.join(current,part)
    if (fs.lstatSync(current).isSymbolicLink()) throw Error('不能使用链接或链接指向的文件')
  }
  const real = fs.realpathSync.native(current)
  if (path.relative(real,current) || !isSubPath(root,real)) throw Error('路径已变化或越出工作区')
  if (protectedRoots.some(p=>isSubPath(p,real) || (!directory && isSubPath(real,p)))) throw Error('受保护的路径')
  if (directory && !fs.statSync(real).isDirectory()) throw Error('目标文件夹不存在')
  return real
}

function textFile(name:string) {
  return ['code','json','markdown','csv'].includes(classifyExt(name))
}

function textVersion(bytes:Buffer) {
  if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) return undefined
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function validateText(text:unknown):asserts text is string {
  if (typeof text!=='string' || text.includes('\0') || Buffer.byteLength(text)>MAX_PREVIEW_TEXT_BYTES)
    throw Error('仅支持 256 KiB 以内的 UTF-8 文本')
}

function saveText(file:string, version:unknown, text:unknown) {
  validateText(text)
  if (!textFile(file) || typeof version!=='string' || !version) throw Error('缺少可编辑的文件版本')
  const original = () => {
    const st = fs.lstatSync(file)
    if (!st.isFile() || st.nlink!==1 || st.size>MAX_PREVIEW_TEXT_BYTES) throw Error('文件已变化或不可编辑')
    const bytes = fs.readFileSync(file)
    if (textVersion(bytes)!==version) throw Error('文件已被外部修改，未覆盖。可另存副本保留草稿。')
    return {bytes,mode:st.mode}
  }
  const {bytes,mode} = original()
  const old = bytes.toString('utf8')
  const eol = old.match(/\r\n?|\n/)?.[0] ?? '\n'
  const body = (old.startsWith('\ufeff') ? '\ufeff' : '') + text.replace(/\r\n?|\n/g,eol)
  if (Buffer.byteLength(body)>MAX_PREVIEW_TEXT_BYTES) throw Error('保存内容超过 256 KiB')
  const temp = path.join(path.dirname(file),'.voidia-edit-'+crypto.randomUUID())
  const fd = fs.openSync(temp,'wx',mode)
  try {
    try {
      fs.writeFileSync(fd,body)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    original()
    fs.renameSync(temp,file)
  } finally {
    fs.rmSync(temp,{force:true})
  }
}

export function changeWorkspace(workspaceRoot:string, req:Record<string,unknown>, protectedPaths:string[]) {
  try {
    const root = fs.realpathSync.native(workspaceRoot)
    const protectedRoots = protectedPaths.map(canonicalProtectedPath)
    const directory = (rel:unknown)=>checkedPath(root,rel,protectedRoots,true)
    const result = (file:string)=>({ok:true,relPath:toPosix(path.relative(root,file))})
    const stamp = (stat:fs.Stats)=>[stat.dev,stat.ino,stat.ctimeMs,stat.mtimeMs,stat.size].join('/')
    const {op} = req
    if (op==='create' || op==='mkdir') {
      const target = path.join(directory(req.dir),validName(req.name))
      if (protectedRoots.some(p=>isSubPath(p,target))) throw Error('受保护的路径')
      if (op==='mkdir') {
        if (req.dir==='' && (path.basename(target).length>80 || path.basename(target).includes('..'))) throw Error('项目名不能含连续的点或超过 80 个字符')
        fs.mkdirSync(target)
      }
      else {
        if (!textFile(target)) throw Error('请输入文本文件名，如 笔记.md 或 记录.txt')
        const text = req.text===undefined ? '' : req.text
        validateText(text)
        fs.writeFileSync(target,text,{flag:'wx'})
      }
      return result(target)
    }
    const src = checkedPath(root,req.path,protectedRoots)
    if (op==='save') {
      saveText(src,req.version,req.text)
      return result(src)
    }
    if (op!=='move' && op!=='rename') throw Error('不支持的操作')
    const stat = fs.lstatSync(src)
    if (req.stamp!==undefined && req.stamp!==stamp(stat)) throw Error('文件已变化，无法撤销移动')
    if (stat.isDirectory() && op==='move' && req.dir==='') throw Error('请将子文件夹移到已有项目内')
    if (!stat.isFile() && !stat.isDirectory()) throw Error('不支持的文件类型')
    if (stat.isDirectory() && path.dirname(src)===root) throw Error('一级文件夹关联项目和会话，不能在此移动或改名')
    const dest = op==='move' ? path.join(directory(req.dir),path.basename(src))
      : path.join(path.dirname(src),validName(req.name))
    if (src===dest) return result(src)
    if (isSubPath(src,dest) || protectedRoots.some(p=>isSubPath(p,dest))) throw Error('无效的目标目录')
    if (fs.lstatSync(dest,{throwIfNoEntry:false})) throw Error('已有同名文件或文件夹，未覆盖')
    fs.renameSync(src,dest)
    return {...result(dest),stamp:stamp(fs.lstatSync(dest))}
  } catch (error) {
    return {ok:false,error:error.code==='EEXIST' ? '已有同名文件或文件夹' : error.message}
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
    return { text, truncated, version: !truncated && n===size ? textVersion(slice) : undefined }
  } finally {
    fs.closeSync(fd)
  }
}

function evidencePath(workspaceRoot:string, file:string, protectedRoots:string[]) {
  const root = fs.realpathSync.native(workspaceRoot)
  // Windows may report a short workspace path (ADMINI~1) and a long absolute evidence path.
  const configured = path.resolve(workspaceRoot)
  const candidate = path.resolve(configured,file)
  const base = isSubPath(configured,candidate) ? configured : root
  if (!isSubPath(base,candidate)) throw Error('证据文件不在当前工作区')
  const relPath = toPosix(path.relative(base,candidate))
  const absPath = checkedPath(root,relPath,protectedRoots.map(canonicalProtectedPath))
  return {relPath,absPath}
}

/** 预览工作区内单个文件（只读、有界）。仅核对证据时取摘要，不重复读取文件。 */
function previewFile(workspaceRoot, relPath, evidenceRoots?:string[], displayName?:string) {
  try {
    const resolved = evidenceRoots ? evidencePath(workspaceRoot,relPath,evidenceRoots) : resolveInsideWorkspace(workspaceRoot,relPath)
    if (!fs.existsSync(resolved.absPath)) {
      return { ok: false, error: `文件不存在：${resolved.relPath}` }
    }
    const st = fs.statSync(resolved.absPath)
    if (!st.isFile()) return { ok: false, error: '只能预览文件，不支持预览目录' }
    const name = displayName ?? path.basename(resolved.absPath)
    const ext = path.extname(name).toLowerCase()
    const kind = classifyExt(name)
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

    const digest = (bytes:Buffer)=>evidenceRoots ? {sha256:crypto.createHash('sha256').update(bytes).digest('hex')} : {}
    const readText = ()=>{
      const result = readBoundedText(resolved.absPath,st.size)
      return evidenceRoots ? {...result,sha256:result.version} : result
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
        ...digest(buf),
        mime,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        summary: dims ? `${mime} · ${dims.width} × ${dims.height}` : mime,
      }
    }

    if (kind === 'markdown') {
      const result = readText()
      return { ...base, ...result, lines: result.text.split(/\r?\n/).length }
    }

    if (kind === 'csv') {
      const result = readText()
      const { text, truncated } = result
      const delim = ext === '.tsv' ? '\t' : ','
      const allRows = parseCsvRows(text, delim, MAX_CSV_PREVIEW_ROWS + 2)
      const headers = allRows[0] ?? []
      const dataRows = allRows.slice(1, MAX_CSV_PREVIEW_ROWS + 1)
      const totalLines = text.split(/\r?\n/).filter((l) => l.trim() !== '').length
      return {
        ...base,
        ...result,
        truncated: truncated || allRows.length > MAX_CSV_PREVIEW_ROWS + 1,
        table: { headers, rows: dataRows, totalRows: Math.max(0, totalLines - 1), shownRows: dataRows.length },
        summary: `${ext === '.tsv' ? 'TSV' : 'CSV'} · ${Math.max(0, totalLines - 1)} 行 · ${headers.length} 列`,
      }
    }

    if (kind === 'json') {
      const result = readText()
      const { text, truncated } = result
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
      return { ...base, ...result, text: pretty, rawText: text, summary, lang: 'json', lines: pretty.split(/\r?\n/).length }
    }

    if (kind === 'code') {
      const result = readText()
      return { ...base, ...result, lang: CODE_LANG_BY_EXT[ext] || 'text', lines: result.text.split(/\r?\n/).length }
    }

    if (['pdf','docx','xlsx','pptx'].includes(kind)) {
      if (st.size > 50 * 1024 * 1024) {
        return { ...base, summary: '文档体积超过 50 MiB，请用系统程序打开' }
      }
      const buf = fs.readFileSync(resolved.absPath)
      // A small Buffer may share its backing store with unrelated data. Send only this file.
      const bytes = buf.byteLength === buf.buffer.byteLength ? new Uint8Array(buf.buffer) : new Uint8Array(buf)
      return kind==='pdf' ? { ...base, ...digest(buf), ...inspectPdfBuf(buf), pdfBytes:bytes } : { ...base, ...digest(buf), officeBytes:bytes }
    }

    return { ...base, summary: `二进制文件（${ext || '无扩展名'}），可用系统程序打开` }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export {
  INBOX_DIR,
  MAX_STAGE_FILE_BYTES,
  MAX_STAGE_IMAGE_BYTES,
  MAX_PREVIEW_IMAGE_BYTES,
  MAX_PREVIEW_TEXT_BYTES,
  resolveInsideWorkspace,
  validName,
  checkedPath,
  canonicalProtectedPath,
  classifyExt,
  detectImageSignature,
  readImageDimensions,
  stageFiles,
  saveClipboardImage,
  listDirectory,
  listRecentFiles,
  previewFile,
  parseCsvRows,
}
