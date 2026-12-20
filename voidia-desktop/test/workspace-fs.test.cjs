/**
 * workspace-fs.cjs 单元测试：
 * 路径收敛守卫、收件箱落盘（内外文件分流与防覆盖）、剪贴板贴图、目录列举与多类型预览探针。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const {
  resolveInsideWorkspace,
  stageFiles,
  saveClipboardImage,
  listDirectory,
  previewFile,
  parseCsvRows,
} = require('../workspace-fs.cjs')

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** 构造最小合法 2x2 PNG（IHDR + IDAT + IEND）。 */
function makeMinimalPng(width = 2, height = 2) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[i] = c >>> 0
  }
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const body = Buffer.concat([t, data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body), 0)
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bitDepth
  ihdr[9] = 2 // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height, 0x44)
  for (let y = 0; y < height; y++) raw[y * (width * 3 + 1)] = 0
  const idat = zlib.deflateSync(raw)
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
}

/** 构造最小无压缩 ZIP（method=0），供 DOCX/XLSX 探针测试。 */
const makeStoredZip = require('../dev/stored-zip.cjs')

test('WF1 resolveInsideWorkspace 阻止目录穿越与越界绝对路径', () => {
  const ws = makeTempDir('voidia-wf1-ws-')
  const outside = makeTempDir('voidia-wf1-out-')
  try {
    const insideFile = path.join(ws, 'sub', 'ok.txt')
    fs.mkdirSync(path.dirname(insideFile), { recursive: true })
    fs.writeFileSync(insideFile, 'ok')
    const outFile = path.join(outside, 'secret.txt')
    fs.writeFileSync(outFile, 'nope')

    const r1 = resolveInsideWorkspace(ws, 'sub/ok.txt')
    assert.equal(path.normalize(r1.absPath), path.normalize(fs.realpathSync(insideFile)))
    assert.equal(r1.relPath, 'sub/ok.txt')

    assert.throws(() => resolveInsideWorkspace(ws, '../escape.txt'), /工作区/)
    assert.throws(() => resolveInsideWorkspace(ws, outFile), /工作区/)
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('WF2 stageFiles 区分工作区内原路径引用与外部文件落盘 .voidia-inbox 且不覆盖同名文件', () => {
  const ws = makeTempDir('voidia-wf2-ws-')
  const ext = makeTempDir('voidia-wf2-ext-')
  try {
    const inner = path.join(ws, 'notes.md')
    fs.writeFileSync(inner, '# inner')
    const outer = path.join(ext, 'report.txt')
    fs.writeFileSync(outer, 'v1')

    const res1 = stageFiles(ws, [inner, outer], { now: new Date('2026-12-03T10:20:30Z') })
    assert.equal(res1.ok, true)
    assert.equal(res1.files.length, 2)
    assert.equal(res1.files[0].copied, false)
    assert.equal(res1.files[0].relPath, 'notes.md')

    assert.equal(res1.files[1].copied, true)
    assert.match(res1.files[1].relPath, /^\.voidia-inbox\/2026-12-03\/report\.txt$/)
    assert.equal(fs.readFileSync(res1.files[1].absPath, 'utf8'), 'v1')

    // 再次导入同名文件不覆盖
    fs.writeFileSync(outer, 'v2')
    const res2 = stageFiles(ws, [outer], { now: new Date('2026-12-03T10:20:31Z') })
    assert.equal(res2.files[0].copied, true)
    assert.match(res2.files[0].relPath, /^\.voidia-inbox\/2026-12-03\/report-2\.txt$/)
    assert.equal(fs.readFileSync(res1.files[1].absPath, 'utf8'), 'v1')
    assert.equal(fs.readFileSync(res2.files[0].absPath, 'utf8'), 'v2')
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(ext, { recursive: true, force: true })
  }
})

test('WF3 saveClipboardImage 落盘 PNG 并返回尺寸与缩略预览，拒绝非法 MIME 与超限数据', () => {
  const ws = makeTempDir('voidia-wf3-ws-')
  try {
    const png = makeMinimalPng(16, 12)
    const saved = saveClipboardImage(ws, {
      base64: png.toString('base64'),
      mimeType: 'image/png',
      now: new Date('2026-12-03T16:45:00'),
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.file.kind, 'image')
    assert.equal(saved.file.width, 16)
    assert.equal(saved.file.height, 12)
    assert.match(saved.file.relPath, /^\.voidia-inbox\/2026-12-03\/paste-.*\.png$/)
    assert.ok(saved.file.previewUrl.startsWith('data:image/png;base64,'))
    assert.equal(fs.existsSync(saved.file.absPath), true)

    const badMime = saveClipboardImage(ws, { base64: 'AAAA', mimeType: 'application/x-msdownload' })
    assert.equal(badMime.ok, false)

    const badSig = saveClipboardImage(ws, { base64: Buffer.from('not-an-image').toString('base64'), mimeType: 'image/png' })
    assert.equal(badSig.ok, false)
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('WF4 listDirectory 排除 .git/node_modules 但保留 .voidia-inbox，并支持搜索过滤', () => {
  const ws = makeTempDir('voidia-wf4-ws-')
  try {
    fs.mkdirSync(path.join(ws, '.git'))
    fs.mkdirSync(path.join(ws, 'node_modules'))
    fs.mkdirSync(path.join(ws, '.voidia-inbox'))
    fs.mkdirSync(path.join(ws, 'optics'))
    fs.writeFileSync(path.join(ws, 'README.md'), '# hello')
    fs.writeFileSync(path.join(ws, 'optics', 'lens.py'), 'print(1)')

    const root = listDirectory(ws, '')
    assert.equal(root.ok, true)
    const names = root.entries.map((e) => e.name)
    assert.ok(!names.includes('.git'))
    assert.ok(!names.includes('node_modules'))
    assert.ok(names.includes('.voidia-inbox'))
    assert.ok(names.includes('optics'))
    assert.ok(names.includes('README.md'))

    const filtered = listDirectory(ws, '', { query: 'lens' })
    assert.equal(filtered.ok, true)
    assert.equal(filtered.entries.some((e) => e.relPath === 'optics/lens.py'), true)
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('WF5 previewFile 支持 MD / CSV / JSON / PNG / PDF / DOCX / XLSX 结构预览', () => {
  const ws = makeTempDir('voidia-wf5-ws-')
  try {
    fs.writeFileSync(path.join(ws, 'doc.md'), '# 标题\n\n正文')
    fs.writeFileSync(path.join(ws, 'data.csv'), 'id,note,val\n1,"a,b",3.14\n2,"he said ""hi""",42\n')
    fs.writeFileSync(path.join(ws, 'cfg.json'), '{"a":1,"b":[1,2]}')
    fs.writeFileSync(path.join(ws, 'plot.png'), makeMinimalPng(32, 24))
    fs.writeFileSync(path.join(ws, 'paper.pdf'), '%PDF-1.7\n1 0 obj << /Title (Optics Paper) >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\nstream\nabc\nendstream\n%%EOF\n', 'latin1')
    fs.writeFileSync(path.join(ws, 'report.docx'), makeStoredZip({
      'word/document.xml': '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>实验结论</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>指标</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    }))
    fs.writeFileSync(path.join(ws, 'sheet.xlsx'), makeStoredZip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="Summary" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>波长</t></si><si><t>透射率</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c><v>550</v></c><c><v>0.98</v></c></row></sheetData></worksheet>',
    }))

    const md = previewFile(ws, 'doc.md')
    assert.equal(md.ok, true)
    assert.equal(md.kind, 'markdown')
    assert.match(md.text, /# 标题/)

    const csv = previewFile(ws, 'data.csv')
    assert.equal(csv.ok, true)
    assert.equal(csv.kind, 'csv')
    assert.deepEqual(csv.table.headers, ['id', 'note', 'val'])
    assert.deepEqual(csv.table.rows[0], ['1', 'a,b', '3.14'])
    assert.deepEqual(csv.table.rows[1], ['2', 'he said "hi"', '42'])

    const js = previewFile(ws, 'cfg.json')
    assert.equal(js.ok, true)
    assert.equal(js.kind, 'json')
    assert.match(js.summary, /2 键/)

    const img = previewFile(ws, 'plot.png')
    assert.equal(img.ok, true)
    assert.equal(img.kind, 'image')
    assert.equal(img.width, 32)
    assert.equal(img.height, 24)
    assert.ok(img.dataUrl.startsWith('data:image/png;base64,'))

    const pdf = previewFile(ws, 'paper.pdf')
    assert.equal(pdf.ok, true)
    assert.equal(pdf.kind, 'pdf')
    assert.equal(pdf.structure.pageCount, 2)
    assert.equal(pdf.structure.title, 'Optics Paper')

    const docx = previewFile(ws, 'report.docx')
    assert.equal(docx.ok, true)
    assert.equal(docx.kind, 'docx')
    assert.deepEqual(docx.structure.headings, ['实验结论'])
    assert.equal(docx.structure.tableCount, 1)

    const xlsx = previewFile(ws, 'sheet.xlsx')
    assert.equal(xlsx.ok, true)
    assert.equal(xlsx.kind, 'xlsx')
    assert.equal(xlsx.structure.sheetCount, 1)
    assert.deepEqual(xlsx.structure.sheets[0].headers, ['波长', '透射率'])

    assert.deepEqual(parseCsvRows('a,"b,c"\n1,"x""y"'), [['a', 'b,c'], ['1', 'x"y']])
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})
