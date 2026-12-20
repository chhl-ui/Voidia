/**
 * Phase 1 桌面端感官与工作台渲染层行为测试：
 * 在轻量 DOM 替身上加载 workbench/core.js + panels.js，验证：
 * - SF1：Ctrl+V 贴图调用 saveClipboardImage 落盘、展示附件条与视觉路由提示、发送带 read_image 指引；
 * - SF2：拖拽文件经 getPathForFile + stageFiles 挂入附件栏，无文本也能直接发送并渲染附件卡片；
 * - SF3：第 10 面板「文件」（files）目录浏览、CSV/PDF 预览、一键「引用到对话」与 openFile 跳转。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

const workspaceFs = require('../workspace-fs.cjs')

function makeClassList() {
  const set = new Set()
  return {
    add(...names) { for (const n of names) if (n) set.add(n) },
    remove(...names) { for (const n of names) set.delete(n) },
    contains(n) { return set.has(n) },
    toggle(n, force) {
      if (force === undefined) {
        if (set.has(n)) { set.delete(n); return false }
        set.add(n); return true
      }
      if (force) set.add(n); else set.delete(n)
      return !!force
    },
    toString() { return [...set].join(' ') },
  }
}

function makeEl(tag = 'div', id = '') {
  let _className = ''
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id,
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    attributes: {},
    childNodes: [],
    listeners: {},
    scrollHeight: 0,
    scrollTop: 0,
    clientHeight: 100,
    offsetWidth: 0,
    value: '',
    placeholder: '',
    disabled: false,
    _text: '',
    _html: '',
    classList: null,
    get className() { return _className },
    set className(v) {
      _className = String(v ?? '')
      el.classList = makeClassList()
      for (const part of _className.split(/\s+/)) if (part) el.classList.add(part)
    },
    get textContent() {
      if (this.childNodes.length === 0) return this._text
      return this._text + this.childNodes.map((c) => (typeof c === 'string' ? c : c.textContent ?? '')).join('')
    },
    set textContent(v) { this._text = String(v ?? ''); this.childNodes = [] },
    get innerHTML() { return this._html },
    set innerHTML(v) { this._html = String(v ?? '') },
    get childElementCount() { return this.childNodes.length },
    get firstElementChild() { return this.childNodes[0] ?? null },
    get lastElementChild() { return this.childNodes[this.childNodes.length - 1] ?? null },
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue
        if (typeof n === 'string') this._text += n
        else { n.parentNode = this; this.childNodes.push(n) }
      }
    },
    replaceChildren(...nodes) {
      this.childNodes = []
      this._text = ''
      this.append(...nodes)
    },
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.childNodes.indexOf(this)
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
      this.parentNode = null
    },
    setAttribute(k, v) {
      this.attributes[k] = String(v)
      if (k === 'id') this.id = String(v)
    },
    getAttribute(k) { return this.attributes[k] ?? null },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) },
    removeEventListener() {},
    async dispatch(type, ev = {}) {
      const fns = this.listeners[type] || []
      for (const fn of fns) await fn(ev)
    },
    querySelector(sel) {
      const m = sel.match(/^\.([\w-]+)$/)
      const upper = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null
      for (const c of this.childNodes) {
        if (upper !== null && c.tagName === upper) return c
        if (m && c.classList?.contains(m[1])) return c
        const hit = c.querySelector?.(sel)
        if (hit) return hit
      }
      return null
    },
    querySelectorAll(sel) {
      const out = []
      const m = sel.match(/^\.([\w-]+)$/)
      const walk = (node) => {
        for (const c of node.childNodes || []) {
          if (m && c.classList?.contains(m[1])) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    },
    scrollTo() {},
    focus() {},
    closest() { return null },
  }
  el.classList = makeClassList()
  return el
}

function loadWorkbenchWithWorkspace(wsDir) {
  const ids = [
    'stream', 'jump', 'input', 'send', 'palette', 'pins', 'attachments', 'vision-hint',
    'companion', 'drop-veil', 'btn-attach', 'hint', 'count',
    'link-chip', 'phase-chip', 'mode-chip', 'model-chip', 'clock',
    'comp-name', 'comp-session', 'greet', 'stream-empty',
    'capsule', 'capsule-text', 'capsule-meta',
    'model-btn', 'model-btn-label', 'model-btn-sub', 'model-popover', 'model-pop-ctx',
    'mp-profiles', 'mp-hybrid-sec', 'mp-hybrid-modes', 'mp-hybrid-status',
    'mp-routes-sec', 'mp-routes', 'mp-restart-hint', 'mp-restart-btn',
    'effort-bar', 'drawer-close', 'scrim', 'toasts',
    'modal', 'modal-title', 'modal-sub', 'modal-body', 'modal-yes', 'modal-no',
    'approval', 'appr-tool', 'appr-caps', 'appr-reason', 'appr-yes', 'appr-no',
    'btn-focus', 'btn-new', 'rail', 'rail-items', 'rail-toggle', 'splitter',
    'panel', 'panel-tools', 'panel-title', 'panel-sub', 'panel-refresh',
  ]
  const els = new Map()
  for (const id of ids) els.set(id, makeEl('div', id))
  for (const id of ['link-chip', 'phase-chip', 'model-chip']) {
    els.get(id).append(makeEl('b'), makeEl('small'))
  }
  els.get('attachments').classList.add('hidden')
  els.get('vision-hint').classList.add('hidden')
  els.get('drop-veil').classList.add('hidden')
  els.get('palette').classList.add('hidden')
  els.get('modal').classList.add('hidden')
  els.get('approval').classList.add('hidden')

  const sentPrompts = []
  const sentMutates = []
  const openedPaths = []

  const body = makeEl('body')
  body.dataset = { view: 'voidia' }

  const document = {
    body,
    documentElement: makeEl('html'),
    getElementById(id) {
      const hit = els.get(id)
      if (hit) return hit
      const findIn = (node) => {
        for (const c of node.childNodes || []) {
          if (c.id === id) return c
          const sub = findIn(c)
          if (sub) return sub
        }
        return null
      }
      return findIn(els.get('stream'))
    },
    createElement(tag) { return makeEl(tag) },
    createElementNS(_ns, tag) { return makeEl(tag) },
    createTextNode(t) { return { nodeType: 3, textContent: String(t) } },
    querySelector() { return null },
    querySelectorAll() { return [] },
    addEventListener() {},
  }

  class FakeFileReader {
    readAsDataURL(blob) {
      const b64 = Buffer.from(blob._bytes || []).toString('base64')
      this.result = `data:${blob.type || 'image/png'};base64,${b64}`
      queueMicrotask(() => this.onload?.())
    }
  }

  const voidia = {
    send(text) { sentPrompts.push(text) },
    answer() {},
    query() {},
    mutate(id, op, args) { sentMutates.push({ id, op, args }) },
    abort() {},
    chrome() {},
    getPathForFile(f) { return f?._diskPath || '' },
    pickFiles: async () => ({ ok: false, canceled: true, files: [] }),
    stageFiles: async (paths, opts) => workspaceFs.stageFiles(wsDir, paths, opts),
    saveClipboardImage: async (payload) => workspaceFs.saveClipboardImage(wsDir, payload),
    listWorkspace: async (rel, opts) => workspaceFs.listDirectory(wsDir, rel, opts),
    previewWorkspaceFile: async (rel) => workspaceFs.previewFile(wsDir, rel),
    openWorkspacePath: async (rel, mode) => { openedPaths.push({ rel, mode }); return { ok: true } },
    ready() {},
    onPush() { return () => {} },
  }

  const sandbox = {
    window: { innerWidth: 1400, voidia, addEventListener() {} },
    document,
    Node: function Node() {},
    FileReader: FakeFileReader,
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (fn) => { fn(); return 1 },
    cancelAnimationFrame: () => {},
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t },
    clearTimeout,
    setInterval: () => { const t = setInterval(() => {}, 60_000); t.unref?.(); return t },
    clearInterval,
    console,
    Date, Math, JSON, Map, Set, Array, Object, Promise, RegExp, Number, String, Boolean, Error,
  }
  sandbox.window.matchMedia = sandbox.matchMedia
  sandbox.window.document = document
  sandbox.Node = Object

  vm.createContext(sandbox)
  for (const rel of ['renderer/workbench/markdown.js', 'renderer/workbench/tool-deck.js', 'renderer/workbench/core.js', 'renderer/workbench/panels.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')
    vm.runInContext(src, sandbox, { filename: rel })
  }

  return { WB: sandbox.window.WB, els, sentPrompts, sentMutates, openedPaths }
}

test('SF1 剪贴板贴图落盘 .voidia-inbox、显示视觉路由提示并带 read_image 指引发送', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-sf1-'))
  try {
    const { WB, els, sentPrompts } = loadWorkbenchWithWorkspace(ws)
    WB.setLink('up')
    WB.setModelState({ profile: 'deepseek', model: 'deepseek-chat' }, { silent: true })

    // 构造 4x4 合法 PNG 模拟剪贴板粘贴
    const pngSig = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x04,
      0x08, 0x02, 0x00, 0x00, 0x00,
    ])
    const ok = await WB.attachClipboardImage({ _bytes: pngSig, type: 'image/png' }, 'image/png', '')
    assert.equal(ok, true)
    assert.equal(WB.S.attachments.length, 1)
    assert.equal(els.get('attachments').classList.contains('hidden'), false)
    assert.equal(els.get('vision-hint').classList.contains('hidden'), false)
    assert.match(els.get('vision-hint').textContent, /V4\.1-Flash/)

    // 切到 V4.1-Flash 后视觉警告自动收起
    WB.setModelState({ profile: 'deepseek', model: 'deepseek-flash' }, { silent: true })
    assert.equal(els.get('vision-hint').classList.contains('hidden'), true)

    WB.send('帮我看看这张图')
    assert.equal(sentPrompts.length, 1)
    assert.match(sentPrompts[0], /\[博士附带了以下工作区文件\]/)
    assert.match(sentPrompts[0], /\.voidia-inbox/)
    assert.match(sentPrompts[0], /read_image/)
    assert.match(sentPrompts[0], /帮我看看这张图/)
    assert.equal(WB.S.attachments.length, 0)
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('SF2 拖拽外部文件落盘后可不输入文字直接发送', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-sf2-ws-'))
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-sf2-ext-'))
  try {
    const srcFile = path.join(ext, 'params.csv')
    fs.writeFileSync(srcFile, 'k,v\nf,50\n')
    const { WB, els, sentPrompts } = loadWorkbenchWithWorkspace(ws)
    WB.setLink('up')

    await els.get('companion').dispatch('drop', {
      preventDefault() {},
      dataTransfer: {
        types: ['Files'],
        files: [{ name: 'params.csv', type: 'text/csv', _diskPath: srcFile }],
      },
    })
    assert.equal(WB.S.attachments.length, 1)
    assert.equal(WB.S.attachments[0].copied, true)

    WB.send('')
    assert.equal(sentPrompts.length, 1)
    assert.match(sentPrompts[0], /params\.csv/)
    assert.match(sentPrompts[0], /请查看以上附带文件/)
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
    fs.rmSync(ext, { recursive: true, force: true })
  }
})

test('SF3 第 10 面板「文件」列出工作区、预览 CSV 并支持 openFile 跳转与引用到对话', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-sf3-'))
  try {
    fs.mkdirSync(path.join(ws, 'out'), { recursive: true })
    fs.writeFileSync(path.join(ws, 'out', 'result.csv'), 'surface,radius\n1,120.5\n2,-85.0\n')
    const { WB, els } = loadWorkbenchWithWorkspace(ws)
    WB.setLink('up')
    WB.panels.init()

    assert.equal(WB.panels.navIds().includes('files'), true)
    assert.equal(WB.panels.navIds()[9], 'files')

    await WB.panels.openFile(path.join(ws, 'out', 'result.csv'))
    // 等待异步 renderFiles 完成
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(WB.panels.current(), 'files')
    const panelText = els.get('panel').textContent
    assert.match(panelText, /result\.csv/)
    assert.match(panelText, /120\.5/)
    assert.match(panelText, /引用到对话/)
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('SF4 Phase 2：文件面板选中 .md/.pdf 展示「入库 KB」，点击确认后发送 owner/mutate kb.ingest', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-sf4-'))
  try {
    const mdFile = path.join(ws, 'paper-notes.md')
    fs.writeFileSync(mdFile, '# Optical Paper\n\nWavefront aberration summary.\n')
    const { WB, els, sentMutates } = loadWorkbenchWithWorkspace(ws)
    WB.setLink('up')
    WB.panels.init()

    await WB.panels.openFile(mdFile)
    await new Promise((r) => setTimeout(r, 30))
    const panelText = els.get('panel').textContent
    assert.match(panelText, /入库 KB/, 'Markdown 文件预览栏应展示一键入库 KB 按钮')

    // 查找并点击「入库 KB」按钮
    const findBtn = (node, label) => {
      if (!node) return null
      if (node.tagName === 'BUTTON' && node.textContent.trim() === label) return node
      for (const c of node.childNodes || []) {
        const hit = findBtn(c, label)
        if (hit) return hit
      }
      return null
    }
    const kbBtn = findBtn(els.get('panel'), '入库 KB')
    assert.ok(kbBtn, '应渲染「入库 KB」按钮节点')
    await kbBtn.dispatch('click', {})
    // 弹窗打开后点击确认按钮
    assert.equal(els.get('modal').classList.contains('hidden'), false)
    await els.get('modal-yes').dispatch('click', {})
    await new Promise((r) => setTimeout(r, 20))

    assert.equal(sentMutates.length, 1)
    assert.equal(sentMutates[0].op, 'kb.ingest')
    assert.equal(sentMutates[0].args.sourceTrust, 'external')
    assert.equal(fs.realpathSync.native(sentMutates[0].args.path), fs.realpathSync.native(mdFile))
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('SF5 Phase 2：默认 VOIDIA_NET_ALLOW 包含学术检索域名 export.arxiv.org 与 api.crossref.org', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8')
  const cmdSrc = fs.readFileSync(path.join(__dirname, '..', 'voidia-desktop.cmd'), 'utf8')
  for (const host of ['api.firecrawl.dev', 'export.arxiv.org', 'api.crossref.org']) {
    assert.ok(mainSrc.includes(host), `main.cjs 默认 VOIDIA_NET_ALLOW 应包含 ${host}`)
    assert.ok(cmdSrc.includes(host), `voidia-desktop.cmd 默认 VOIDIA_NET_ALLOW 应包含 ${host}`)
  }
})
