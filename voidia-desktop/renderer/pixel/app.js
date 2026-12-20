/**
 * VOIDIA · FIELD GRID（点阵工作台）— 2026-12-16 冷灰白重构。
 *
 * 只依赖 preload 暴露的 window.voidia（owner 管道协议）；点阵数字、柱图、溶解转场、
 * 网点悬停、逐字光标、20 格加载条的帧动效都在 motion.js 中实现。
 */
'use strict'

;(() => {
  // ================================================================ DOM / 格式工具
  function h(spec, attrs, ...kids) {
    const [tag, ...cls] = String(spec).split('.')
    const n = document.createElement(tag || 'div')
    if (cls.length > 0) n.className = cls.filter(Boolean).join(' ')
    if (attrs !== null && attrs !== undefined && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
      kids.unshift(attrs)
      attrs = null
    }
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue
        if (k === 'on') for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn)
        else if (k === 'style') n.style.cssText = v
        else if (k === 'dataset') Object.assign(n.dataset, v)
        else if (k === 'class') n.className = n.className ? `${n.className} ${v}` : v
        else if (k in n && typeof v !== 'string') n[k] = v
        else n.setAttribute(k, v === true ? '' : String(v))
      }
    }
    for (const k of kids.flat(Infinity)) {
      if (k === null || k === undefined || k === false || k === '') continue
      n.append(k instanceof Node ? k : document.createTextNode(String(k)))
    }
    return n
  }
  const $ = (id) => document.getElementById(id)
  const M = window.VOIDIAMotion
  const p2 = (n) => String(n).padStart(2, '0')
  function fmtTime(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
    const d = new Date(ms)
    return `${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
  }
  function fmtClock(ms = Date.now()) {
    const d = new Date(ms)
    return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
  }
  function fmtRel(ms) {
    if (typeof ms !== 'number') return ''
    const diff = ms - Date.now()
    const a = Math.abs(diff) / 60000
    const s = a < 1 ? '不到 1 分钟' : a < 60 ? `${Math.round(a)} 分钟` : a < 1440 ? `${Math.round(a / 60)} 小时` : `${Math.round(a / 1440)} 天`
    return diff >= 0 ? `${s}后` : `${s}前`
  }
  function fmtPct(v) { return typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—' }
  function fmtBytes(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—'
    if (n < 1024) return `${n} B`
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
    return `${(n / (1024 * 1024)).toFixed(1)} MB`
  }
  function truncate(s, n = 300) {
    const t = String(s ?? '')
    return t.length > n ? `${t.slice(0, n - 1)}…` : t
  }
  function fmtUsd(v) { return typeof v === 'number' && Number.isFinite(v) ? `$${v < 0.01 ? v.toFixed(4) : v.toFixed(2)}` : '—' }
  function fmtWindow(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
    return `${Math.round(n / 1024)}K`
  }

  // ================================================================ 常量
  const NAV = [
    { id: 'overview', num: '01', label: '总览', sub: 'OVERVIEW', key: '1' },
    { id: 'tasks', num: '02', label: '任务', sub: 'TASKS', key: '2' },
    { id: 'memory', num: '03', label: '记忆', sub: 'MEMORY', key: '3' },
    { id: 'proactive', num: '04', label: '主动', sub: 'PROACTIVE', key: '4' },
    { id: 'assets', num: '05', label: '演进', sub: 'ASSETS', key: '5' },
    { id: 'devices', num: '06', label: '设备', sub: 'DEVICES', key: '6' },
    { id: 'health', num: '07', label: '哨兵', sub: 'SENTINEL', key: '7' },
    { id: 'sessions', num: '08', label: '项目', sub: 'PROJECTS', key: '8' },
    { id: 'explore', num: '09', label: '探索', sub: 'EXPLORE', key: '9' },
    { id: 'files', num: '00', label: '文件', sub: 'FILES', key: '0' },
  ]
  const PHASE = {
    draft: ['草案', 'muted'],
    active: ['进行中', 'cyan'],
    paused: ['已暂停', 'warn'],
    blocked: ['受阻', 'bad'],
    verifying: ['待验收', 'accent'],
    done: ['已完成', 'ok'],
    cancelled: ['已取消', 'muted'],
    'stopped-by-owner': ['已停止', 'muted'],
  }
  const TASK_FILTERS = {
    open: ['进行中', (t) => ['draft', 'active', 'paused', 'blocked'].includes(t.phase)],
    verifying: ['待验收', (t) => t.phase === 'verifying'],
    closed: ['已结束', (t) => ['done', 'cancelled', 'stopped-by-owner'].includes(t.phase)],
    all: ['全部', () => true],
  }
  const CHROME = {
    voidia: { color: '#eef0f0', symbolColor: '#141817' },
    priestess: { color: '#f0eeeb', symbolColor: '#181513' },
  }
  const COMMANDS = [
    { cmd: '/task', args: '<目标>', desc: '创建任务' },
    { cmd: '/accept', args: '[taskId]', desc: '验收任务' },
    { cmd: '/reject', args: '<理由>', desc: '驳回本会话绑定的任务' },
    { cmd: '/cancel', args: '[taskId]', desc: '取消任务' },
    { cmd: '/switch', args: '<sessionId>', desc: '切换到另一个会话' },
    { cmd: '/new', desc: '开始新会话' },
    { cmd: '/sessions', desc: '列出会话' },
    { cmd: '/model', args: '[deepseek|strata]', desc: '查看或切换模型后端' },
    { cmd: '/route', args: '[auto|local|cloud]', desc: '云端 / 本地路由' },
    { cmd: '/effort', args: '[off|low|high|max]', desc: '切换思考强度' },
    { cmd: '/memory', args: '<检索词>', desc: '检索长期记忆' },
    { cmd: '/dispatch', args: '<任务>', desc: '派给 worker' },
    { cmd: '/intent', args: '[list]', desc: '查看意图' },
    { cmd: '/mcp', args: '[list]', desc: '受管 MCP 工具' },
    { cmd: '/abort', desc: '中止当前回合' },
  ]
  const NO_QUERY = new Set(['favicon.ico'])

  // ================================================================ 状态
  const S = {
    link: 'connecting',
    linkMessage: '',
    phase: 'idle',
    busy: false,
    approval: null,
    approvalShownAt: 0,
    xray: { open: false, loading: false, data: null, error: null, seq: 0 },
    view: 'voidia',
    panel: 'overview',
    renderedPanel: null,
    chatWide: false,
    panelSeq: 0,
    persona: { active: null, presets: [], channels: {}, currentSessionId: null },
    model: null,
    sandbox: null,
    tasks: null,
    sessionId: '',
    stats: { turns: 0, tools: 0, mutations: 0 },
    receipts: [],
    cards: new Map(),
    runProgress: new Map(),
    unlockedNotes: new Map(),
    streams: { voidia: [], priestess: [] },
    attachments: [],
    history: [],
    histIdx: -1,
    ui: {
      taskFilter: 'all',
      taskSelected: null,
      memTab: 'memory',
      memQuery: '',
      kbQuery: '',
      transcript: null,
      filesRel: '',
      filesQuery: '',
      filePreview: null,
    },
  }
  const relayStartingTasks = new Set()

  const els = {
    app: $('app'), brand: $('brand'), tabs: $('tabs'), linkChip: $('linkChip'), linkText: $('linkText'), phaseChip: $('phaseChip'),
    clock: $('clock'), panelIndex: $('panelIndex'), panelTitle: $('panelTitle'), panelSub: $('panelSub'),
    stageTools: $('stageTools'), banner: $('banner'), panel: $('panel'), stream: $('stream'),
    commName: $('commName'), commSession: $('commSession'), newSession: $('newSession'), abortBtn: $('abortBtn'),
    input: $('input'), sendBtn: $('sendBtn'), attachBtn: $('attachBtn'), attachments: $('attachments'),
    palette: $('palette'), charCount: $('charCount'), hint: $('hint'), toasts: $('toasts'),
    modalRoot: $('modalRoot'), approvalRoot: $('approvalRoot'), avatarMark: $('avatarMark'), brandMark: $('brand-mark'),
    shell: document.querySelector('.shell'), comms: document.querySelector('.comms'), chatDivider: $('chatDivider'), chatWide: $('chatWide'),
    xrayDrawer: $('xrayDrawer'), xrayBody: $('xrayBody'), xrayBtn: $('xrayBtn'), xrayClose: $('xrayClose'), xrayRefresh: $('xrayRefresh'),
  }

  // ================================================================ 小工具
  function icon(name, cls = '') {
    const slot = h('span', { class: `icon-slot${cls ? ` ${cls}` : ''}`, 'aria-hidden': 'true' })
    if (M) slot.innerHTML = M.pixelSvg(name)
    return slot
  }
  function withIcon(name, text) { return [icon(name), ` ${text}`] }
  function dotNum(key, value, size = 'md', extra = '') {
    return h('span', {
      class: `dm dm--${size}${extra ? ` ${extra}` : ''}`, 'data-dm-key': key, 'data-dm-value': String(value),
      role: 'img', 'aria-label': String(value),
    })
  }
  function chartFor(days) {
    const list = Array.isArray(days) ? days.slice(-16) : []
    if (list.length === 0) return null
    return h('div', {
      class: 'dot-chart', 'data-dot-chart': '', 'data-rows': '10',
      'data-values': JSON.stringify(list.map((d) => Math.max(0, Number(d?.totalTokens) || 0))),
      'data-dates': JSON.stringify(list.map((d) => String(d?.day ?? ''))),
      role: 'img', 'aria-label': `最近 ${list.length} 个活跃日的 Token 活动；按日期从左到右、柱内自下而上逐点点亮，最新点亮为橙色`,
    })
  }
  function btn(label, cls, onClick, opts = {}) {
    return h('button', {
      type: 'button', class: `btn${cls ? ` ${cls}` : ''}`,
      ...(opts.disabled === true ? { disabled: true } : {}),
      ...(opts.title ? { title: opts.title } : {}),
      on: { click: onClick },
    }, label)
  }
  function phaseTag(phase) {
    const [label, tone] = PHASE[phase] ?? [String(phase), 'muted']
    return h('span', { class: `tag tone-${tone}` }, label)
  }
  function cardEl(title, sub, right, ...body) {
    return h('section.card',
      h('div.card-head', h('span.card-title', title), sub ? h('span.card-sub', sub) : null, h('span.right', right ?? null)),
      ...body)
  }
  function toast(kind, text) {
    if (!text) return
    const t = h('div', { class: `toast ${kind}` }, text)
    els.toasts.append(t)
    setTimeout(() => { try { t.remove() } catch { /* ignore */ } }, 4500)
  }
  function setBanner(text) {
    if (!text) { els.banner.classList.add('hidden'); els.banner.textContent = ''; return }
    els.banner.classList.remove('hidden')
    els.banner.textContent = text
  }
  function selectedNav() { return NAV.find((n) => n.id === S.panel) ?? NAV[0] }
  function updateStageHead() {
    const nav = selectedNav()
    els.panelIndex.dataset.dmKey = 'nav.index'
    els.panelIndex.dataset.dmValue = nav.num
    els.panelIndex.setAttribute('aria-label', nav.num)
    if (M) M.enhanceNumbers(els.panelIndex)
    els.panelTitle.textContent = nav.label
    els.panelSub.textContent = nav.sub
  }
  function updateTopbar() {
    document.body.dataset.view = S.view
    document.body.dataset.link = S.link
    document.body.dataset.phase = S.phase
    els.linkChip.className = `link-chip ${S.link === 'up' ? 'up' : S.link}`
    els.linkText.textContent = S.link === 'up' ? '已接入' : S.link === 'retry' || S.link === 'connecting' ? '连接中' : S.link === 'busy' ? '占用' : '离线'
    const phaseLabel = S.phase === 'running' ? '运行中' : S.phase === 'awaiting-approval' ? '待审批' : '待命'
    els.phaseChip.textContent = phaseLabel
    els.phaseChip.className = `phase-chip ${S.phase}`
    for (const b of document.querySelectorAll('.persona-switch [data-view]')) {
      b.setAttribute('aria-checked', String(b.dataset.view === S.view))
    }
    els.commName.textContent = S.view === 'priestess' ? '普瑞赛斯' : 'VOIDIA'
    els.commSession.textContent = S.sessionId ? `SESSION ${S.sessionId}` : 'SESSION —'
    els.input.placeholder = S.view === 'priestess' ? '想和她说些什么…' : '向 VOIDIA 下达指令…'
    els.abortBtn.hidden = !S.busy
    els.clock.textContent = fmtClock().slice(0, 5)
    syncComposer()
  }
  function applyView(view, { chrome = true } = {}) {
    if (view !== 'voidia' && view !== 'priestess') return
    S.view = view
    document.body.dataset.view = view
    if (chrome) {
      try { window.voidia?.chrome?.(CHROME[view]) } catch { /* ignore */ }
    }
    updateTopbar()
    renderStream()
  }
  function addReceipt(domain, receipt) {
    S.receipts.push({ domain: String(domain ?? ''), receipt: String(receipt ?? ''), at: Date.now() })
    if (S.receipts.length > 60) S.receipts.shift()
  }

  // ================================================================ RPC
  let rpcSeq = 0
  const pending = new Map()
  function rpc(kind, what, args) {
    return new Promise((resolve) => {
      if (!window.voidia) { resolve({ ok: false, error: { code: 'unavailable', message: 'preload API 不可用' } }); return }
      const id = `px-${kind}-${++rpcSeq}-${Date.now().toString(36)}`
      const timeoutMs = kind === 'query' ? 9000 : (what === 'evolution.reflect' ? 120000 : 20000)
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve({ ok: false, error: { code: 'timeout', message: `${kind === 'query' ? `查询 ${what}` : `直操 ${what}`} 超时` } })
      }, timeoutMs)
      pending.set(id, { resolve, timer })
      try {
        if (kind === 'query') window.voidia.query(id, what, args)
        else window.voidia.mutate(id, what, args)
      } catch (e) {
        clearTimeout(timer); pending.delete(id)
        resolve({ ok: false, error: { code: 'internal', message: String(e?.message ?? e) } })
      }
    })
  }
  const query = (what, args) => rpc('query', what, args)
  const mutate = (op, args) => rpc('mutate', op, args)
  function settleRpc(p) {
    const item = pending.get(p.id)
    if (!item) return
    clearTimeout(item.timer); pending.delete(p.id)
    if (p.type === 'query.result') item.resolve({ ok: p.ok === true, data: p.data, error: p.error })
    else item.resolve({ ok: p.ok === true, data: p.data, receipt: p.receipt, error: p.error })
  }
  function rpcError(r, label) {
    return (r?.error?.message ?? `${label ?? '操作'}失败`) + (r?.error?.code ? ` [${r.error.code}]` : '')
  }

  // ================================================================ 流
  function getStream() { return S.streams[S.view] }
  let streamTimer = 0
  function scheduleStreamRender() {
    if (streamTimer) return
    streamTimer = setTimeout(() => { streamTimer = 0; renderStream() }, 24)
  }
  let typeTimer = 0
  function ensureTypeTimer() {
    if (!typeTimer) typeTimer = setInterval(tickTypewriter, 16)
  }
  /**
   * 逐字光标时钟：前 280ms 亮灭两轮，随后逐字显示；数字用橙色高亮。
   * 收到 turn-end 后不立即清掉 tw，等已到达的字符全部输出、光标消失才算完成。
   */
  function tickTypewriter() {
    const now = Date.now()
    let active = false
    let changed = false
    for (const view of ['voidia', 'priestess']) {
      for (const it of S.streams[view]) {
        if (it.type !== 'assistant' || !it.tw) continue
        const chars = Array.from(it.text || '')
        const f = M?.typewriterFrame
          ? M.typewriterFrame(now - it.tw.startedAt, chars.length, it.streaming === true)
          : { shown: chars.length, cursorOn: true, blinkDone: true, complete: it.streaming !== true }
        if (f.shown !== it.tw.shown || f.cursorOn !== it.tw.cursorOn) changed = true
        it.tw.shown = f.shown
        it.tw.cursorOn = f.cursorOn
        it.tw.blinkDone = f.blinkDone
        if (f.complete) { it.tw = null; changed = true }
        else active = true
      }
    }
    if (!active && typeTimer) { clearInterval(typeTimer); typeTimer = 0 }
    if (changed) scheduleStreamRender()
  }
  function pushItem(item) {
    const arr = getStream()
    arr.push(item)
    if (arr.length > 260) arr.splice(0, arr.length - 260)
    scheduleStreamRender()
  }
  function pushEvent(text, level = 'info') {
    pushItem({ type: 'event', text: String(text ?? ''), level })
  }
  function toolDetail(p) {
    if (p.title) return p.title
    if (typeof p.detail !== 'string' || p.detail.trim() === '') return ''
    try {
      const obj = JSON.parse(p.detail)
      return obj.command || obj.path || obj.file_path || obj.query || p.detail
    } catch { return p.detail }
  }
  function toolPreviewText(p) {
    const pv = p?.preview
    if (!pv) return ''
    if (Array.isArray(pv.diffs) && pv.diffs.length > 0) {
      return pv.diffs.map((d) => {
        const old = String(d.oldText ?? '').split('\n').map((l) => `- ${l}`).join('\n')
        const neu = String(d.newText ?? '').split('\n').map((l) => `+ ${l}`).join('\n')
        return `${d.path ?? ''}\n${old}\n${neu}`.trim()
      }).join('\n\n')
    }
    if (typeof pv.output === 'string' && pv.output !== '') return pv.output
    if (typeof pv.command === 'string' && pv.command !== '') return `$ ${pv.command}`
    if (typeof pv.text === 'string') return pv.text
    return ''
  }
  function renderTool(it) {
    const mark = it.status === 'call' ? '…' : it.isError ? '✗' : '✓'
    const text = it.status === 'call' ? (it.detail || it.name) : (it.summary || it.detail || it.name)
    const summary = h('summary', { class: `tool-line${it.isError ? ' error' : ''}` },
      h('span', { class: 'tick' }, mark),
      h('span', { class: 'tname' }, it.name ?? 'tool'),
      h('span', { class: 'tsum' }, text ?? ''),
      typeof it.durationMs === 'number' ? h('span', { class: 'msg-time' }, `${Math.round(it.durationMs)}ms`) : null)
    const preview = toolPreviewText(it)
    if (preview) return h('details', { class: 'tool-wrap' }, summary, h('pre', { class: 'tool-detail' }, truncate(preview, 5000)))
    return h('div', { class: 'tool-wrap' }, summary)
  }
  function renderStreamItem(it) {
    if (it.type === 'user') {
      return h('div', { class: 'msg msg-user' }, it.text || '（附件）')
    }
    if (it.type === 'assistant') {
      const body = h('div', { class: 'msg-body' })
      const md = window.VOIDIAMarkdown?.renderMarkdown
      if (typeof md === 'function') {
        try { body.innerHTML = md(it.text || (it.tw ? '' : ' ')) } catch { body.textContent = it.text || '' }
      } else body.textContent = it.text || ''
      if (M?.highlightDigitsIn) M.highlightDigitsIn(body)
      if (it.tw) {
        body.classList.add('is-typing')
        const rawLen = Array.from(it.text || '').length
        const totalVisible = body.textContent.length
        const ratio = rawLen > 0 ? Math.min(1, it.tw.shown / rawLen) : 0
        const limit = Math.min(totalVisible, Math.ceil(totalVisible * ratio))
        const cursor = h('span', { class: `tw-cursor${it.tw.cursorOn === false ? ' is-off' : ''}`, 'aria-hidden': 'true' })
        if (M?.clipDomToChars) M.clipDomToChars(body, limit, cursor)
        else body.append(cursor)
      }
      return h('div', { class: `msg msg-ai${it.tw || it.streaming ? ' streaming' : ''}` },
        h('div', { class: 'msg-head' }, S.view === 'priestess' ? '普瑞赛斯' : 'VOIDIA',
          h('small', it.tw || it.streaming ? 'STREAMING · 逐字' : fmtTime(it.timeMs))),
        body)
    }
    if (it.type === 'tool') return h('div', { class: 'msg' }, renderTool(it))
    return h('div', { class: `msg-event ${it.level ?? 'info'}` }, it.text ?? '')
  }
  function renderStream() {
    const arr = getStream()
    const atBottom = els.stream.scrollHeight - els.stream.scrollTop - els.stream.clientHeight < 110
    if (arr.length === 0) {
      els.stream.replaceChildren(h('div', { class: 'stream-empty' },
        h('b', S.view === 'priestess' ? '你回来了，博士' : 'VOIDIA 在线。'),
        h('span', S.view === 'priestess'
          ? '普瑞赛斯独立频道，长期记忆与 VOIDIA 共享，当前对话完全独立。'
          : '向 VOIDIA 下达任务，或在左侧直接操作状态。'),
        h('div', { class: 'keys' },
          ...['/task', '/accept', '/memory', '/effort', '/sessions'].map((x) => h('span', { class: 'tag plain' }, x)))))
      return
    }
    const frag = document.createDocumentFragment()
    for (const it of arr) frag.append(renderStreamItem(it))
    els.stream.replaceChildren(frag)
    if (atBottom) els.stream.scrollTop = els.stream.scrollHeight
  }

  // ================================================================ 流事件
  function appendDelta(text) {
    if (typeof text !== 'string' || text === '') return
    const arr = getStream()
    let last = arr[arr.length - 1]
    if (!last || last.type !== 'assistant' || last.streaming !== true) {
      last = {
        type: 'assistant', text: '', streaming: true, timeMs: Date.now(),
        tw: { startedAt: Date.now(), shown: 0, cursorOn: true, blinkDone: false },
      }
      arr.push(last)
      ensureTypeTimer()
    }
    last.text += text
    S.busy = true
    scheduleStreamRender()
    syncComposer()
  }
  function turnEnd() {
    const arr = getStream()
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].type === 'assistant' && arr[i].streaming === true) { arr[i].streaming = false; break }
    }
    S.busy = false
    S.stats.turns += 1
    ensureTypeTimer()
    tickTypewriter()
    updateTopbar()
    scheduleStreamRender()
    schedulePanelRefresh()
    if (S.xray.open) void refreshXray()
  }
  function handleTool(p) {
    const arr = getStream()
    let item = arr.find((x) => x.type === 'tool' && x.callId === p.callId)
    if (p.phase === 'call') {
      if (!item) {
        item = { type: 'tool', callId: p.callId, status: 'call', name: p.name, detail: toolDetail(p) }
        arr.push(item)
      }
      if (p.preview !== undefined) item.preview = p.preview
      S.busy = true
    } else {
      if (!item) { item = { type: 'tool', callId: p.callId, name: p.name }; arr.push(item) }
      item.status = 'result'
      item.name = p.name || item.name
      item.isError = p.isError === true
      item.summary = p.summary || p.title || (typeof p.detail === 'string' && p.detail.trim() !== '' ? p.detail : '') || item.detail || ''
      item.durationMs = p.durationMs
      if (p.preview !== undefined) item.preview = p.preview
      S.stats.tools += 1
    }
    scheduleStreamRender()
    syncComposer()
  }
  function handleErrorPush(p) {
    const text = `[${p.code ?? 'error'}] ${p.message ?? '未知错误'}`
    pushEvent(text, 'err')
    toast('err', text)
  }

  // ================================================================ 弹窗 / 审批
  let activeModal = null
  function openDialog(opts) {
    return new Promise((resolve) => {
      if (activeModal) { activeModal.finish(null); activeModal = null }
      const { title = '', sub = '', body = '', fields = [], yes = '确认', cancel = '取消', danger = false, foot = 'Ctrl+Enter 确认 · Esc 取消' } = opts
      const inputs = new Map()
      const fieldNodes = fields.map((f) => {
        let input
        if (f.type === 'textarea') input = h('textarea', { rows: 4, placeholder: f.placeholder ?? '', ...(f.value !== undefined ? {} : {}) })
        else if (f.type === 'select') {
          input = h('select', {})
          for (const o of (f.options ?? [])) {
            input.append(h('option', { value: String(o.value ?? o), ...(f.value === (o.value ?? o) ? { selected: true } : {}) }, String(o.label ?? o.value ?? o)))
          }
        } else input = h('input', { type: 'text', placeholder: f.placeholder ?? '' })
        if (f.type !== 'select' && f.value !== undefined && f.value !== null) input.value = String(f.value)
        if (f.type === 'select' && f.value !== undefined && f.value !== null) input.value = String(f.value)
        inputs.set(f.key, { input, field: f })
        return h('label', { class: 'field' }, h('span', f.label ?? f.key), input)
      })
      const errLine = h('div', { class: 'approval-reason hidden', style: 'margin:8px 0 0' })
      const collect = () => {
        const values = {}
        for (const [k, { input, field }] of inputs) {
          const v = input.value.trim()
          if (field.required && v === '') {
            errLine.classList.remove('hidden'); errLine.textContent = `请填写：${field.label ?? k}`
            input.focus(); return null
          }
          values[k] = v
        }
        return values
      }
      const overlay = h('div', { class: 'overlay modal-layer', role: 'presentation' })
      const dialog = h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { class: 'dialog-head' }, h('div', null, h('b', title), sub ? h('small', sub) : null),
          h('button', { class: 'x', type: 'button', title: '取消', 'aria-label': '取消', on: { click: () => finish(null) } }, icon('close'))),
        h('div', { class: 'dialog-body' },
          body ? (body instanceof Node ? body : h('p', body)) : null,
          ...fieldNodes, errLine),
        h('div', { class: 'dialog-foot' }, h('span', { class: 'foot-note' }, foot),
          h('button', { class: 'btn ghost', type: 'button', on: { click: () => finish(null) } }, cancel),
          h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'button', on: { click: () => submit() } }, yes)))
      overlay.append(dialog)
      let settled = false
      function finish(v) {
        if (settled) return
        settled = true
        document.removeEventListener('keydown', onKey, true)
        overlay.remove()
        activeModal = null
        resolve(v)
      }
      function submit() {
        const values = collect()
        if (values !== null) finish({ values })
      }
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null) }
        else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit() }
      }
      document.addEventListener('keydown', onKey, true)
      activeModal = { finish }
      els.modalRoot.replaceChildren(overlay)
      const first = fieldNodes[0]?.querySelector?.('input,textarea,select') ?? dialog.querySelector('button.btn.primary')
      setTimeout(() => { try { first?.focus() } catch { /* ignore */ } }, 10)
    })
  }
  async function confirmDialog(title, body, yes = '确认') {
    const r = await openDialog({ title, body, yes })
    return r !== null
  }
  async function askText(title, sub, label, initial = '', placeholder = '') {
    const r = await openDialog({ title, sub, fields: [{ key: 'value', label, type: 'textarea', value: initial, placeholder, required: true }], yes: '提交' })
    return r ? String(r.values.value) : null
  }

  let approvalTicker = 0
  function stopApprovalTicker() {
    if (approvalTicker) { clearInterval(approvalTicker); approvalTicker = 0 }
  }
  function renderApproval() {
    stopApprovalTicker()
    const req = S.approval
    els.approvalRoot.replaceChildren()
    if (!req) return
    const ds = req.decisionSummary && typeof req.decisionSummary === 'object' ? req.decisionSummary : null
    const headline = typeof ds?.headline === 'string' && ds.headline.trim() !== '' ? ds.headline : '需要你的批准'
    const scope = Array.isArray(ds?.scope) && ds.scope.length > 0
      ? ds.scope
      : (Array.isArray(req.capabilities) ? req.capabilities : [])
    const reason = typeof ds?.reason === 'string' && ds.reason.trim() !== '' ? ds.reason : (req.reason || '模型请求越过授权边界。')
    const consequence = typeof ds?.consequence === 'string' ? ds.consequence : ''
    const digest = typeof ds?.digestShort === 'string' ? ds.digestShort : ''
    const stepNo = ds?.stepNo
    const taskRevision = ds?.taskRevision
    const countdown = h('span', { class: 'approval-countdown', role: 'timer' }, '30s')
    const set = (allow) => settleApproval(allow)
    const overlay = h('div', { class: 'overlay', role: 'presentation' },
      h('div', { class: 'approval-card', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': '需要批准一次操作' },
        h('div', { class: 'approval-headrow' },
          h('span', { class: 'approval-kicker' }, 'APPROVAL REQUIRED / 越界一次'),
          countdown),
        h('h2', null, headline),
        h('div', { class: 'row wrap' },
          h('span', { class: 'approval-tool' }, req.tool ?? 'unknown'),
          h('span', { class: 'approval-context-note' }, '一次性批准 · 不产生持久授权')),
        h('div', { class: 'approval-reason-block' },
          h('span', { class: 'k' }, '为什么需要你拍板'),
          h('div', { class: 'v' }, reason)),
        scope.length > 0 ? h('ul', { class: 'approval-caps' }, ...scope.map((c) => h('li', null, String(c)))) : null,
        consequence ? h('div', { class: 'approval-consequence' }, consequence) : null,
        (digest !== '' || stepNo !== undefined || taskRevision !== undefined) ? h('div', { class: 'approval-meta' },
          digest !== '' ? h('span', null, `args ${digest}`) : null,
          stepNo !== undefined ? h('span', null, `step ${stepNo}`) : null,
          taskRevision !== undefined ? h('span', null, `rev ${taskRevision}`) : null) : null,
        h('div', { class: 'approval-actions' },
          h('span', { class: 'keys' }, 'Y 允许 · N 拒绝 · 倒计时仅展示，不自动放行'),
          h('button', { class: 'btn danger', type: 'button', on: { click: () => set(false) } }, '拒绝'),
          h('button', { class: 'btn primary', type: 'button', on: { click: () => set(true) } }, '允许本次'))))
    els.approvalRoot.append(overlay)
    const startedAt = S.approvalShownAt || Date.now()
    const tick = () => {
      if (!S.approval || S.approval !== req) { stopApprovalTicker(); return }
      const left = Math.max(0, 30 - Math.floor((Date.now() - startedAt) / 1000))
      if (left > 0) {
        countdown.textContent = `${left}s`
        countdown.classList.remove('over')
      } else {
        countdown.textContent = '已超过 30 秒 · 仍不会自动放行'
        countdown.classList.add('over')
      }
    }
    tick()
    approvalTicker = setInterval(tick, 250)
    setTimeout(() => { try { overlay.querySelector('.btn.primary')?.focus() } catch { /* ignore */ } }, 10)
  }
  function showApproval(req) {
    S.approval = req
    S.approvalShownAt = Date.now()
    S.phase = 'awaiting-approval'
    updateTopbar()
    renderApproval()
  }
  function settleApproval(allow) {
    const req = S.approval
    if (!req) return
    stopApprovalTicker()
    S.approval = null
    try { window.voidia?.answer?.(req.callId, allow) } catch { /* ignore */ }
    pushEvent(`${allow ? '✓ 已允许本次' : '✕ 已拒绝'} ${req.tool ?? ''}`, allow ? 'ok' : 'warn')
    els.approvalRoot.replaceChildren()
    updateTopbar()
  }

  // ================================================================ A1 · 上下文透视 / 来源硬标签 / Undo
  function fmtTokens(n) {
    return typeof n === 'number' && Number.isFinite(n) ? Math.round(n).toLocaleString() : '—'
  }
  function xrayStat(k, v) {
    return h('div', { class: 'xray-stat' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v))
  }
  function renderXray() {
    const body = els.xrayBody
    if (!body) return
    const x = S.xray
    if (x.loading && !x.data) { body.replaceChildren(h('div', { class: 'loading' }, '读取上下文注入总账')); return }
    if (x.error) { body.replaceChildren(h('div', { class: 'error-box' }, x.error)); return }
    if (!x.data) { body.replaceChildren(h('div', { class: 'hint' }, '点击 ↻ 读取当前会话的上下文装配总账。')); return }
    const d = x.data
    const frag = document.createDocumentFragment()
    frag.append(h('div', { class: 'xray-meta' },
      h('div', null, `SESSION ${d.sessionId || '—'}`),
      h('div', null, `GENERATED ${fmtTime(d.generatedAtMs)}${x.loading ? ' · 刷新中…' : ''}`)))
    if (d.task && typeof d.task === 'object') {
      frag.append(h('div', { class: 'xray-section' },
        h('div', { class: 'xray-section-title' }, 'TASK · 当前绑定'),
        h('div', { class: 'xray-row' },
          h('span', { class: 'chain' }, String(d.task.title || d.task.id || '—')),
          h('span', { class: 'xray-muted spacer' }, `${d.task.phase ?? '—'} · rev ${d.task.revision ?? '—'} · step ${d.task.lastCompletedStep ?? '—'}`))))
    }
    const att = d.attention
    if (!att) {
      frag.append(h('div', { class: 'xray-section' },
        h('div', { class: 'xray-section-title' }, 'ATTENTION'),
        h('div', { class: 'hint' }, '还没有上下文装配总账：本会话尚未发生注入装配。')))
      body.replaceChildren(frag)
      return
    }
    const used = typeof att.usedTokens === 'number' ? att.usedTokens : null
    const budget = typeof att.budgetTokens === 'number' ? att.budgetTokens : null
    const pct = used !== null && budget !== null && budget > 0 ? Math.min(100, Math.round(used / budget * 100)) : null
    frag.append(h('section', { class: 'xray-section' },
      h('div', { class: 'xray-section-title' }, 'ATTENTION · 只读元数据，不含注入正文'),
      h('div', { class: 'xray-stats' },
        xrayStat('USED', fmtTokens(used)),
        xrayStat('BUDGET', fmtTokens(budget)),
        xrayStat('REMAINING', fmtTokens(att.remainingTokens)),
        xrayStat('CACHE READ', fmtTokens(att.cacheReadTokens))),
      pct !== null ? h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` })) : null,
      pct !== null ? h('div', { class: 'xray-muted' }, `${pct}% of budget · tier1 ${att.tier1Version ?? '—'}`) : null))
    const layers = Array.isArray(att.layers) ? att.layers : []
    if (layers.length > 0) {
      const max = Math.max(1, ...layers.map((l) => Number(l.tokens) || 0))
      frag.append(h('section', { class: 'xray-section' },
        h('div', { class: 'xray-section-title' }, 'LAYERS · Tier 0–3'),
        ...layers.map((l) => h('div', { class: 'xray-row' },
          h('span', { class: 'chain' }, String(l.tier ?? '?').toUpperCase()),
          h('div', { class: 'bar', style: 'flex:1;min-width:90px' }, h('i', { style: `width:${Math.round((Number(l.tokens) || 0) / max * 100)}%` })),
          h('span', { class: 'xray-muted spacer' }, `${fmtTokens(l.tokens)} tok`)))))
    }
    const kept = Array.isArray(att.keptChains) ? att.keptChains : []
    const dropped = Array.isArray(att.droppedChains) ? att.droppedChains : []
    const ephemeral = Array.isArray(att.ephemeralChains) ? att.ephemeralChains : []
    if (kept.length + dropped.length + ephemeral.length > 0) {
      frag.append(h('section', { class: 'xray-section' },
        h('div', { class: 'xray-section-title' }, 'CHAINS · 装入 / 裁掉 / 易失'),
        h('div', { class: 'xray-row' }, h('span', { class: 'chain' }, 'KEPT'), h('span', { class: 'xray-muted' }, kept.join(' · ') || '—')),
        h('div', { class: 'xray-row' }, h('span', { class: 'chain' }, 'DROPPED'), h('span', { class: 'xray-muted' }, dropped.join(' · ') || '—')),
        h('div', { class: 'xray-row' }, h('span', { class: 'chain' }, 'EPHEMERAL'), h('span', { class: 'xray-muted' }, ephemeral.join(' · ') || '—'))))
    }
    const entries = Array.isArray(att.entries) ? att.entries : []
    frag.append(h('section', { class: 'xray-section' },
      h('div', { class: 'xray-section-title' }, `MANIFEST · ${entries.length} 条`),
      entries.length === 0
        ? h('div', { class: 'hint' }, '无条目元数据（历史记录可能没有 manifest）。')
        : h('div', null, ...entries.slice(0, 80).map((e) => h('div', { class: `xray-row${e.kept ? '' : ' xray-dropped'}` },
          h('span', { class: `tag tone-${e.kept ? 'cyan' : 'muted'} plain` }, `T${e.tier ?? '?'}`),
          h('span', { class: 'chain' }, String(e.chain || '—')),
          h('span', { class: 'xray-muted' }, String(e.id || '')),
          h('span', { class: 'xray-muted spacer' },
            `${fmtTokens(e.tokens)} tok · ${e.kept ? (e.delivery === 'ephemeral-tail' ? '易失尾块' : '已装入') : `未装入${e.dropReason ? ` · ${e.dropReason}` : ''}`}`))))))
    const recent = Array.isArray(d.recent) ? d.recent : []
    if (recent.length > 0) {
      frag.append(h('section', { class: 'xray-section' },
        h('div', { class: 'xray-section-title' }, 'RECENT ASSEMBLIES'),
        ...recent.slice(0, 12).map((r) => h('div', { class: 'xray-row' },
          h('span', { class: 'chain' }, fmtTime(r.recordedAtMs)),
          h('span', { class: 'xray-muted' }, `turn ${r.turn ?? '—'} · step ${r.step ?? '—'}`),
          h('span', { class: 'xray-muted spacer' }, `${r.chain ?? '—'} · ${r.outcome ?? '—'} · ${fmtTokens(r.usedTokens)} tok · ${r.entryCount ?? 0} 条`)))))
    }
    body.replaceChildren(frag)
  }
  async function refreshXray() {
    if (!S.xray.open) return
    const seq = ++S.xray.seq
    S.xray.loading = true
    S.xray.error = null
    renderXray()
    try {
      const r = await query('context.xray', { ...(S.sessionId ? { sessionId: S.sessionId } : {}), limit: 10 })
      if (seq !== S.xray.seq || !S.xray.open) return
      if (!r.ok) { S.xray.error = rpcError(r, 'context.xray'); return }
      S.xray.data = r.data
    } finally {
      if (seq === S.xray.seq) { S.xray.loading = false; renderXray() }
    }
  }
  function setXrayOpen(open) {
    S.xray.open = open === true
    if (els.xrayDrawer) els.xrayDrawer.hidden = !S.xray.open
    try { els.xrayBtn?.setAttribute('aria-expanded', S.xray.open ? 'true' : 'false') } catch { /* ignore */ }
    if (S.xray.open) void refreshXray()
    else { S.xray.seq += 1; S.xray.loading = false }
  }

  async function openProvenance(task) {
    if (!task || !task.id) return
    toast('info', '读取来源硬标签…')
    const r = await query('provenance', { taskId: task.id })
    if (!r.ok) { toast('err', rpcError(r, 'provenance')); return }
    const d = r.data ?? {}
    const items = Array.isArray(d.items) ? d.items : []
    const frag = h('div', null,
      h('p', null, '来源直接取自 K1 账本 evidence 行；无来源的结论不会被包装成已核验。'))
    if (d.lastRejection) frag.append(h('div', { class: 'notice danger' }, `上次驳回：${d.lastRejection}`))
    if (items.length === 0) {
      frag.append(h('div', { class: 'prov-empty' }, '该任务没有 K1 evidence 记录：无来源硬标签。'))
    } else {
      const list = h('div', { class: 'prov-list' })
      items.forEach((it, i) => {
        list.append(h('div', { class: 'prov-item' },
          h('div', { class: 'prov-head' },
            h('span', { class: 'tag tone-cyan plain' }, `K1 EVIDENCE ${i + 1}`),
            h('span', { class: 'mono-label' }, String(it.producedBy ?? 'unknown'))),
          h('div', { class: 'prov-kv' },
            h('span', { class: 'k' }, 'path'),
            h('span', { class: 'v' }, String(it.path ?? '—')),
            h('span', { class: 'k' }, 'sha256'),
            h('span', { class: 'v' }, String(it.sha256 ?? '—')),
            h('span', { class: 'k' }, 'producedBy'),
            h('span', { class: 'v' }, String(it.producedBy ?? '—')),
            h('span', { class: 'k' }, 'recordedAt'),
            h('span', { class: 'v' }, fmtTime(it.recordedAt)),
            ...(it.repro === undefined ? [] : [h('span', { class: 'k' }, 'repro'), h('span', { class: 'v' }, typeof it.repro === 'string' ? it.repro : JSON.stringify(it.repro, null, 2))]),
            ...(it.tag === undefined ? [] : [h('span', { class: 'k' }, 'tag'), h('span', { class: 'v' }, String(it.tag))]))))
      })
      frag.append(list)
    }
    if (d.review !== undefined && d.review !== null) {
      frag.append(h('div', { class: 'xray-section' },
        h('div', { class: 'xray-section-title' }, 'OWNER REVIEW'),
        h('pre', { style: 'margin:0;white-space:pre-wrap;word-break:break-all;font:10.5px/1.7 var(--font-mono);color:var(--ink-2)' }, truncate(typeof d.review === 'string' ? d.review : JSON.stringify(d.review, null, 2), 4000))))
    }
    await openDialog({ title: '来源硬标签', sub: String(task.id), body: frag, yes: '知道了', cancel: '关闭' })
  }

  async function openUndoDialog(task) {
    if (!task || !task.id) return
    toast('info', '读取工作区快照…')
    const r = await query('snapshots', { taskId: task.id })
    if (!r.ok) { toast('err', rpcError(r, 'snapshots')); return }
    const d = r.data ?? {}
    const snaps = (Array.isArray(d.snapshots) ? d.snapshots : []).slice().sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const irr = Array.isArray(d.irreversibleActions) ? d.irreversibleActions : []
    if (snaps.length === 0) {
      await openDialog({ title: '一键 Undo', sub: String(task.title || task.id),
        body: '这个任务还没有工作区快照；快照在写前、晋升前和每次 Undo 前自动产生。', yes: '关闭', cancel: '关闭' })
      return
    }
    const shown = snaps.slice(0, 12)
    const body = h('div', null,
      h('p', null, `任务 ${task.id} · 共 ${snaps.length} 个快照。回退前会自动生成一条 pre-undo 保护快照。`))
    if (irr.length > 0) {
      body.append(h('div', { class: 'undo-warn' },
        h('b', null, `任务存在 ${irr.length} 条不可逆动作`),
        h('ul', null, ...irr.slice(0, 8).map((a) => h('li', null, `step ${a.stepNo ?? '—'} · ${a.toolName ?? '—'} · ${a.actionSummary ?? ''}`))),
        h('div', null, '如果回退会覆盖已提交的不可逆动作，后端会硬拒绝；请以回执中的错误为准。')))
    }
    body.append(h('div', { class: 'undo-summary' }, ...shown.map((s) => {
      const paths = Array.isArray(s.affectedPaths) ? s.affectedPaths : []
      return h('div', { class: 'undo-snap' },
        h('div', { class: 'h' },
          h('span', { class: 'tag tone-cyan plain' }, String(s.kind ?? 'snapshot')),
          h('span', null, `step ${s.stepNo ?? '—'} · ${s.toolName ?? '—'}`),
          h('span', { class: 'spacer' }, fmtTime(s.createdAt))),
        h('div', { class: 'sub' }, `${s.snapshotId ?? '—'} · ${s.backend ?? '—'} · ${paths.length} files`),
        paths.length > 0 ? h('div', { class: 'paths' }, ...paths.slice(0, 12).map((p) => h('span', null, String(p))),
          paths.length > 12 ? h('span', null, `+${paths.length - 12}…`) : null) : null)
    })))
    const options = shown.map((s) => ({
      value: s.snapshotId,
      label: `${fmtTime(s.createdAt)} · ${s.kind} · step ${s.stepNo ?? '—'} · ${s.toolName ?? '—'} · ${(s.affectedPaths ?? []).length} files`,
    }))
    const res = await openDialog({
      title: '一键 Undo',
      sub: String(task.title || task.id),
      body, danger: true, yes: '确认回退', cancel: '取消',
      foot: '回退后可按回执再查看快照；不可逆动作无法撤销',
      fields: [{ key: 'snapshotId', label: '回退到哪条快照', type: 'select', options, value: options[0]?.value, required: true }],
    })
    if (res === null) return
    const snapshotId = String(res.values.snapshotId ?? '')
    if (snapshotId === '') return
    const out = await mutate('workspace.undo', { taskId: task.id, snapshotId, reason: '桌面一键 Undo' })
    if (!out.ok) { toast('err', rpcError(out, 'workspace.undo')); return }
    S.stats.mutations += 1
    const outData = out.data && typeof out.data === 'object' ? out.data : {}
    toast('ok', out.receipt || `已回退：恢复 ${outData.restoredCount ?? '?'} 项，删除 ${outData.deletedCount ?? '?'} 项`)
    pushEvent(`↶ Undo ${task.id} → ${snapshotId} · ${out.receipt ?? ''}`, 'ok')
    await refreshPanel({ loading: false })
  }

  // ================================================================ 面板调度
  let panelRefreshTimer = 0
  let backgroundRefreshTimer = 0
  let frameLoader = null
  function scheduleBackgroundRefresh() {
    if (backgroundRefreshTimer) clearTimeout(backgroundRefreshTimer)
    backgroundRefreshTimer = setTimeout(() => {
      backgroundRefreshTimer = 0
      if (S.panel === 'explore') void refreshPanel({ loading: false })
    }, 5000)
  }
  function schedulePanelRefresh(delay = 250) {
    if (panelRefreshTimer) clearTimeout(panelRefreshTimer)
    panelRefreshTimer = setTimeout(() => { panelRefreshTimer = 0; void refreshPanel() }, delay)
  }
  function setTools(...extras) {
    els.stageTools.replaceChildren(...extras.flat(Infinity).filter(Boolean),
      btn(withIcon('refresh', '刷新'), 'small ghost', () => void refreshPanel(), { title: '刷新当前面板（F5）' }))
  }
  function openPanel(id, opts = {}) {
    const nav = NAV.find((n) => n.id === id)
    if (!nav) return
    if (id !== 'explore' && backgroundRefreshTimer) {
      clearTimeout(backgroundRefreshTimer)
      backgroundRefreshTimer = 0
    }
    if (S.chatWide) setChatWide(false)
    if (opts.taskSelected !== undefined) S.ui.taskSelected = opts.taskSelected
    if (opts.transcript !== undefined) S.ui.transcript = opts.transcript
    const changed = S.panel !== id
    S.panel = id
    if (changed) { S.ui.transcript = null }
    for (const b of els.tabs.querySelectorAll('button[data-panel]')) {
      b.classList.toggle('on', b.dataset.panel === id)
    }
    updateStageHead()
    void refreshPanel({ loading: true, resetScroll: changed })
  }
  async function refreshPanel(opts = {}) {
    const seq = ++S.panelSeq
    const nav = selectedNav()
    updateStageHead()
    const pageChange = S.renderedPanel !== S.panel
    let loaderDone = false
    const finishLoader = () => { if (!loaderDone) { loaderDone = true; try { frameLoader?.complete() } catch { /* ignore */ } } }
    try { frameLoader?.start() } catch { /* ignore */ }
    try {
      const fn = PANEL_RENDERERS[S.panel] ?? renderOverview
      const node = await fn(seq)
      if (seq !== S.panelSeq) return
      finishLoader()
      if (!(node instanceof Node)) return
      // 先挂点阵数字和柱图的 DOM 原语，再交给溶解转场做快照；动画 tick 在下一帧才改写。
      if (M) M.enhance(node)
      if (pageChange && S.renderedPanel !== null && els.panel.firstElementChild && M) {
        S.renderedPanel = S.panel
        await M.dissolveReplace(els.panel, node, { duration: M.DISSOLVE_MS })
        if (seq !== S.panelSeq) return
      } else {
        const keepScroll = !pageChange && !opts.resetScroll && opts.loading === false ? els.panel.scrollTop : 0
        els.panel.replaceChildren(node)
        els.panel.scrollTop = keepScroll
        S.renderedPanel = S.panel
      }
    } catch (e) {
      if (seq !== S.panelSeq) return
      finishLoader()
      els.panel.replaceChildren(h('div', { class: 'error-box' }, e instanceof Error ? e.message : String(e)))
      S.renderedPanel = S.panel
    }
  }
  function dataOrThrow(r, label) {
    if (!r.ok) throw new Error(rpcError(r, label))
    return r.data
  }
  function setTasksData(d) {
    if (!d || typeof d !== 'object') return
    const prevSessionId = S.sessionId
    S.tasks = d
    if (typeof d.currentSessionId === 'string' && d.currentSessionId !== '') S.sessionId = d.currentSessionId
    if (S.xray.open && S.sessionId !== prevSessionId) void refreshXray()
    updateTopbar()
  }

  // ================================================================ 任务操作
  async function doTaskOp(op, task, extra = {}) {
    const args = { taskId: task.id, expectedRevision: task.revision, ...extra }
    if (op === 'task.reject' && !extra.reason) return
    if (op === 'task.unblock' && extra.reason === undefined && task.phase === 'blocked') {
      // owner-mutate 的 task.unblock 可只带 taskId / expectedRevision
    }
    const res = await mutate(op, args)
    if (!res.ok) { toast('err', rpcError(res, op)); return false }
    S.stats.mutations += 1
    toast('ok', res.receipt || '状态已更新')
    await refreshPanel({ loading: false })
    return true
  }
  async function rejectTask(task) {
    const reason = await askText('驳回返工', `${task.title} · ${task.id}`, '驳回理由（VOIDIA 将据此返工）', '', '说明缺失或不符合预期的验收条件…')
    if (reason === null) return
    await doTaskOp('task.reject', task, { reason })
  }
  async function cancelTask(task) {
    if (!await confirmDialog('取消任务', `${task.title}\n${task.id}\n\n直操将任务推入 cancelled，不可恢复。`, '确认取消')) return
    await doTaskOp('task.cancel', task)
  }
  async function startTaskRelay(task) {
    if (relayStartingTasks.has(task.id)) return
    relayStartingTasks.add(task.id)
    try {
      const r = await openDialog({
        title: '启动长程接力',
        sub: `${task.title || task.id} · ${task.id}`,
        body: '系统会在阶段收敛、上下文压缩压力等节点保存检查点并决定是否接续，默认最多 8 棒。连续无进展会停止接续。',
        fields: [
          { key: 'prompt', label: '首棒任务指令', type: 'textarea', value: task.resume?.next || task.objective || task.title || '', placeholder: '说明接下来要完成的工作', required: true },
          { key: 'hardConstraints', label: '追加约束（每行一条，可选）', type: 'textarea', value: '', placeholder: '任务目标会自动作为硬约束' },
        ],
        yes: '启动接力',
      })
      if (r === null) return
      const prompt = String(r.values.prompt || '').trim()
      const hardConstraints = String(r.values.hardConstraints || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      const objective = String(task.objective || '').trim()
      if (objective && !hardConstraints.includes(objective)) hardConstraints.unshift(objective)
      const res = await mutate('bg.relay', {
        taskId: task.id,
        prompt,
        ...(hardConstraints.length > 0 ? { hardConstraints } : {}),
      })
      if (!res.ok) { toast('err', rpcError(res, 'bg.relay')); return }
      S.stats.mutations += 1
      toast('ok', res.receipt || '长程接力已启动')
      openPanel('explore')
    } finally {
      relayStartingTasks.delete(task.id)
    }
  }
  function taskButtons(t, boundTaskId) {
    const arr = []
    if (t.phase === 'draft') arr.push(btn('激活', 'primary', () => doTaskOp('task.activate', t)))
    if (t.phase === 'active') {
      arr.push(btn('暂停', '', () => doTaskOp('task.pause', t)))
      arr.push(btn('启动长程接力', 'primary', () => void startTaskRelay(t)))
    }
    if (t.phase === 'paused') arr.push(btn('恢复执行', 'primary', () => doTaskOp('task.resume', t)))
    if (t.phase === 'blocked') arr.push(btn('解除阻塞', 'primary', () => doTaskOp('task.unblock', t)))
    if (t.phase === 'verifying') {
      arr.push(btn('验收通过', 'primary', () => doTaskOp('task.accept', t)))
      arr.push(btn('驳回', 'danger', () => rejectTask(t)))
    }
    if (t.id !== boundTaskId && ['draft', 'active', 'paused', 'blocked', 'verifying'].includes(t.phase)) {
      arr.push(btn('绑定本会话', '', () => doTaskOp('task.bind', t)))
    }
    if (['draft', 'active', 'paused', 'blocked', 'verifying'].includes(t.phase)) {
      arr.push(btn('取消任务', 'danger', () => cancelTask(t)))
    }
    return arr
  }

  // ================================================================ 1 · 总览
  async function renderOverview(seq) {
    const [rT, rCont, rCost, rHealth] = await Promise.all([
      query('tasks'), query('continuity'), query('cost'), query('health'),
    ])
    if (seq !== S.panelSeq) return null
    if (rT.ok) setTasksData(rT.data)
    else throw new Error(rpcError(rT, '/tasks'))
    const tasksData = rT.data ?? {}
    const tasks = Array.isArray(tasksData.tasks) ? tasksData.tasks : []
    const cont = rCont.ok ? rCont.data : null
    const cost = rCost.ok ? rCost.data : null
    const health = rHealth.ok ? rHealth.data : null
    setTools()
    const root = h('div', { class: 'overview' })
    const openPhases = new Set(['draft', 'active', 'paused', 'blocked', 'verifying'])
    const openTasks = tasks.filter((t) => openPhases.has(t.phase))
    const verifying = tasks.filter((t) => t.phase === 'verifying').length
    const activeCount = tasks.filter((t) => t.phase === 'active').length
    const focus = tasks.find((t) => t.id === tasksData.boundTaskId) ?? tasks.find((t) => t.phase === 'verifying') ?? tasks.find((t) => t.phase === 'active') ?? null

    if (focus) {
      const stepN = Number.isFinite(Number(focus.resume?.lastCompletedStep)) ? Number(focus.resume.lastCompletedStep) : 0
      const pmeta = phaseTag(focus.phase)
      const actionButtons = []
      if (focus.phase === 'verifying') {
        actionButtons.push(btn('验收通过', 'primary', () => doTaskOp('task.accept', focus)))
        actionButtons.push(btn('驳回', 'danger', () => rejectTask(focus)))
      } else if (focus.phase === 'draft') actionButtons.push(btn('激活', 'primary', () => doTaskOp('task.activate', focus)))
      else if (focus.phase === 'active') actionButtons.push(btn('暂停', '', () => doTaskOp('task.pause', focus)))
      else if (focus.phase === 'paused') actionButtons.push(btn('恢复执行', 'primary', () => doTaskOp('task.resume', focus)))
      else if (focus.phase === 'blocked') actionButtons.push(btn('解除阻塞', 'primary', () => doTaskOp('task.unblock', focus)))
      actionButtons.push(btn('查看详情', 'ghost', () => openPanel('tasks', { taskSelected: focus.id })))
      actionButtons.push(btn('来源', 'ghost', () => void openProvenance(focus), { title: '查看 K1 evidence 来源硬标签' }))
      actionButtons.push(btn('Undo', 'ghost', () => void openUndoDialog(focus), { title: '查看快照并回退' }))
      const stepBlocks = [1, 2, 3, 4, 5].map((i) => h('i', { class: i <= Math.min(5, stepN) ? 'on' : '' }))
      const focusEl = h('section', { class: 'card focus' },
        h('div', { class: 'focus-top' },
          h('span', { class: 'kicker' }, 'NOW // 当前焦点'),
          pmeta,
          h('span', { class: 'mono-label' }, focus.id),
          h('span', { class: 'stamp' }, focus.acceptance?.kind === 'checks' ? 'AUTO CHECK' : 'OWNER CONFIRM')),
        h('div', { class: 'focus-body' },
          h('div', { class: 'focus-copy' },
            h('div', { class: 'kicker' }, tasksData.boundTaskId === focus.id ? 'BOUND TO THIS SESSION' : 'NEXT ACTION'),
            h('div', { class: 'focus-title' }, focus.title || focus.id),
            focus.objective ? h('p', { class: 'focus-obj' }, focus.objective) : null,
            h('div', { class: 'focus-line' }, h('span', { class: 'mono-label' }, 'NEXT'), h('b', null, focus.resume?.next || '—')),
            (Array.isArray(focus.resume?.open) && focus.resume.open.length > 0)
              ? h('div', { class: 'focus-line' }, h('span', { class: 'mono-label' }, 'OPEN'), h('span', null, focus.resume.open.slice(0, 2).join(' · ')))
              : null,
            h('div', { class: 'focus-actions' }, ...actionButtons)),
          h('div', { class: 'focus-side' },
            h('div', null,
              h('div', { class: 'led-cap' }, h('span', null, 'LAST COMPLETED STEP'), h('span', null, `REV ${focus.revision ?? '—'}`)),
              h('div', { class: 'led-num' }, dotNum('overview.step', p2(stepN), 'hero'), h('small', null, 'STEP')),
              h('div', { class: 'led-steps' }, ...stepBlocks),
              h('div', { class: 'led-sub' }, h('span', null, (PHASE[focus.phase] ?? [focus.phase])[0]), h('span', null, fmtTime(focus.updatedAt)))))))
      root.append(focusEl)
    } else {
      root.append(h('section', { class: 'card empty-focus' },
        h('div', null,
          h('div', { class: 'kicker' }, 'NO ACTIVE TASK'),
          h('h2', null, '当前没有可聚焦的任务'),
          h('p', { class: 'hint' }, '新建一项草案任务，或进入任务面板查看已完成与已取消的记录。')),
        h('div', { class: 'focus-actions' },
          btn(withIcon('plus', '新建任务'), 'primary', () => void promptNewTask()),
          btn('打开任务面板', 'ghost', () => openPanel('tasks')))))
    }

    const statTile = (k, value, note, accent = false, textValue = false) => h('div', { class: `stat-tile${accent ? ' accent' : ''}` },
      h('div', { class: 'k' }, k), h('div', { class: `v${textValue ? ' text' : ''}` }, value), h('div', { class: 'n' }, note))
    const healthLabel = health?.status === 'healthy' ? 'HEALTHY' : health?.status === 'degraded' ? 'DEGRADED' : health?.status === 'critical' ? 'CRITICAL' : (health ? String(health.status ?? '—') : '—')
    const modelLabel = S.model?.routing?.activeTarget === 'local' ? 'LOCAL' : S.model?.profile === 'strata' ? 'LOCAL' : 'CLOUD'
    root.append(h('div', { class: 'stat-grid' },
      statTile('OPEN TASKS · 开放任务', dotNum('overview.open', String(openTasks.length), 'md'), `${verifying} 待验收 · ${activeCount} 进行中`, true),
      statTile('ROUTE · 路由', modelLabel, S.model?.model || S.model?.profileLabel || '—', false, true),
      statTile('SANDBOX · 沙箱', String(S.sandbox?.mode ?? '—'), '执行档位', false, true),
      statTile('TODAY COST · 今日费用', dotNum('overview.todayCost', fmtUsd(cost?.todayUsd ?? 0), 'md'), cost?.capUsd ? `CAP ${fmtUsd(cost.capUsd)} · SINCE ${fmtTime(cost.sinceMs)}` : '今日模型 + 巩固')))

    const days = Array.isArray(cost?.activity?.days) ? cost.activity.days.slice(-16) : []
    const chart = chartFor(days)
    let chartBody
    if (chart) {
      const maxDay = days.reduce((a, b) => (Number(b.totalTokens) || 0) > (Number(a.totalTokens) || 0) ? b : a, days[0])
      const sumTokens = days.reduce((s, d) => s + (Number(d.totalTokens) || 0), 0)
      chartBody = h('div', null, chart,
        h('div', { class: 'chart-meta' },
          h('span', null, '峰值 ', h('b', null, fmtTokens(Number(maxDay.totalTokens) || 0)), ` TOKENS · ${maxDay.day ?? '—'}`),
          h('span', null, '合计 ', h('b', null, fmtTokens(sumTokens)), ` / ${days.length} 个活跃日`)))
    } else chartBody = h('div', { class: 'chart-empty' }, '暂无 Token 活动数据')
    const chartCard = h('section', { class: 'card chart-card' },
      h('div', { class: 'card-head' },
        h('span', { class: 'card-title' }, 'TOKEN ACTIVITY'),
        h('span', { class: 'card-sub' }, '活跃日 Token 用量'),
        h('span', { class: 'right' }, h('span', { class: 'chart-legend' },
          h('span', null, h('i'), '已点亮'), h('span', null, h('i', { class: 'latest' }), '最新')))), chartBody)

    const summaries = Array.isArray(cont?.summaries) ? cont.summaries : []
    const pendingIntents = Array.isArray(cont?.pendingIntents) ? cont.pendingIntents : []
    const contItems = []
    for (const s of summaries.slice(0, 2)) {
      contItems.push(h('div', { class: 'cont-item' },
        h('div', { class: 'kicker' }, 'SESSION SUMMARY', h('span', { class: 'time' }, fmtTime(s.generatedAtMs))),
        h('p', null, truncate(s.text, 360))))
    }
    for (const it of pendingIntents.slice(0, 2)) {
      contItems.push(h('div', { class: 'cont-item' },
        h('div', { class: 'kicker' }, 'NEXT INTENT', h('span', { class: 'time' }, fmtRel(it.fireAtMs))),
        h('p', null, it.action || it.conditionRaw || '')))
    }
    if (contItems.length === 0) contItems.push(h('div', { class: 'empty' }, '暂无摘要或待办意图'))
    const contCard = cardEl('CONTINUITY', '上次做到哪',
      cont?.openTasks?.length ? h('span', { class: 'mono-label' }, `${cont.openTasks.length} OPEN`) : null,
      h('div', { class: 'cont-list' }, ...contItems))
    root.append(h('div', { class: 'ov-board' }, chartCard, contCard))

    let queueBody
    if (openTasks.length === 0) queueBody = h('div', { class: 'empty' }, '暂无进行中的任务')
    else {
      const queueButtons = openTasks.slice(0, 6).map((t) => h('button', {
        type: 'button', class: 'queue-item', title: t.objective || t.title,
        on: { click: () => openPanel('tasks', { taskSelected: t.id }) },
      },
      h('span', { class: 'queue-phase' }, phaseTag(t.phase)),
      h('span', null, h('div', { class: 'queue-title' }, t.title), h('div', { class: 'queue-next' }, t.resume?.next || t.objective || '—')),
      h('span', { class: 'mono-label' }, t.id)))
      queueBody = h('div', { class: 'queue-list' }, ...queueButtons)
    }
    const queueCard = cardEl('TASK QUEUE', '进行中 / 待验收',
      h('button', { class: 'link-btn', type: 'button', on: { click: () => openPanel('tasks') } }, '全部 →'), queueBody)

    const modelText = S.model ? `${S.model.profileLabel ?? S.model.profile ?? '—'} · ${S.model.model ?? '—'} · ${String(S.model.reasoningEffort ?? '—').toUpperCase()}` : '未加载'
    const runtimeCard = cardEl('RUNTIME', '运行态', btn('模型 / 会话', 'small ghost', () => openPanel('sessions')),
      h('dl', { class: 'runtime-list' },
        h('dt', null, 'MODEL'), h('dd', null, modelText),
        h('dt', null, 'ROUTE'), h('dd', null, S.model?.routing ? `${S.model.routing.mode ?? '—'} → ${S.model.routing.activeTarget ?? '—'}` : '—'),
        h('dt', null, 'SANDBOX'), h('dd', null, S.sandbox?.mode ?? '—'),
        h('dt', null, 'HEALTH'), h('dd', null, healthLabel),
        h('dt', null, 'LINK'), h('dd', null, S.link === 'up' ? '已接入' : S.link),
        h('dt', null, 'CARDS'), h('dd', null, S.cards.size > 0 ? `${S.cards.size} 张后台动作卡` : '无')))
    root.append(h('div', { class: 'ov-grid' }, queueCard, runtimeCard))

    const receiptsCard = cardEl('RECEIPTS', '直操回执', S.receipts.length > 0 ? h('span', { class: 'mono-label' }, `${S.receipts.length} IN SESSION`) : null,
      S.receipts.length === 0
        ? h('div', { class: 'hint' }, '在左侧直接操作任务 / 记忆 / 设备后，状态变更会即时落库并在这里留下回执。')
        : h('div', null, ...S.receipts.slice(-6).reverse().map((r) => h('div', { class: 'receipt-line' },
            h('span', { class: 'seq' }, fmtTime(r.at).slice(-5)), h('span', { class: 'dom' }, r.domain), h('span', { class: 'txt' }, r.receipt)))))
    root.append(receiptsCard)
    return root
  }

  // ================================================================ 2 · 任务
  async function promptNewTask() {
    const text = await askText('新建任务', '/task 创建草案任务并进入任务账本', '任务目标', '', '例如：整理本周仿真数据并输出结构化摘要')
    if (text === null) return
    sendCommand(`/task ${text.replace(/\n/g, ' ')}`)
    setTimeout(() => { if (S.panel === 'tasks') void refreshPanel() }, 600)
  }
  function budgetRow(label, used, max, format) {
    const u = Number(used) || 0
    const m = Number(max)
    const pct = Number.isFinite(m) && m > 0 ? Math.min(100, Math.max(0, Math.round((u / m) * 100))) : 0
    return h('div', { class: 'bar-row' },
      h('span', null, label),
      h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` })),
      h('span', { class: 'amount' }, Number.isFinite(m) && m > 0 ? `${format(u)} / ${format(m)}` : format(u)))
  }
  function renderTaskDetail(t, boundTaskId, provenance) {
    const b = t.budget ?? {}
    const u = t.usage ?? {}
    const r = t.resume ?? {}
    const meta = PHASE[t.phase] ?? [t.phase, 'muted']
    const rawStep = r.lastCompletedStep === null || r.lastCompletedStep === undefined ? null : Number(r.lastCompletedStep)
    const stepValue = rawStep !== null && Number.isFinite(rawStep) ? dotNum(`task.step.${t.id}`, String(rawStep), 'lg') : '—'
    const card = h('section', { class: 'card task-detail' },
      h('div', { class: 'row' }, phaseTag(t.phase), t.id === boundTaskId ? h('span', { class: 'tag tone-cyan plain' }, '本会话') : null, h('span', { class: 'mono-label spacer' }, `${t.id} · rev ${t.revision}`)),
      h('h2', null, t.title || t.id),
      t.objective && t.objective !== t.title ? h('p', { class: 'objective' }, t.objective) : null,
      t.blockedReason ? h('div', { class: 'notice' }, `受阻（${t.blockedReason.code ?? 'BLOCKED'}）：${t.blockedReason.message ?? ''}`) : null,
      t.lastRejection ? h('div', { class: 'notice danger' }, `上次驳回：${t.lastRejection}`) : null,
      h('div', { class: 'task-block-title' }, h('span', null, 'BUDGET & USAGE'), h('span', null, `验收：${t.acceptance?.kind === 'checks' ? '自动检查' : '博士确认'}`)),
      budgetRow('费用', u.costUsd ?? 0, b.maxCostUsd, (v) => fmtUsd(Number(v) || 0)),
      budgetRow('轮次', u.rounds ?? 0, b.maxRounds, (v) => String(Math.round(Number(v) || 0))),
      budgetRow('时长', u.ms ?? 0, b.maxMs, (v) => `${Math.round((Number(v) || 0) / 60000)} 分钟`),
      h('div', { class: 'task-block-title' }, h('span', null, 'RESUME · 检查点与进度')),
      h('div', { class: 'task-facts' },
        h('div', { class: 'fact' }, h('div', { class: 'k' }, 'LAST COMPLETED STEP'), h('div', { class: 'v' }, stepValue)),
        h('div', { class: 'fact' }, h('div', { class: 'k' }, 'UPDATED'), h('div', { class: 'v' }, fmtTime(t.updatedAt)))),
      h('div', { class: 'fact' }, h('div', { class: 'k' }, '下一步计划'), h('div', { class: 'v', style: 'white-space:normal;overflow:visible' }, r.next || '未记录')),
      (Array.isArray(r.open) && r.open.length > 0)
        ? h('div', { class: 'task-meta-foot' }, ...r.open.map((o) => h('div', null, `· ${o}`))) : null,
      h('div', { class: 'task-actions' }, ...taskButtons(t, boundTaskId),
        btn('来源硬标签', 'small ghost', () => void openProvenance(t), { title: '查看 K1 evidence 的路径 / sha256 / producedBy' }),
        btn('一键 Undo', 'small ghost', () => void openUndoDialog(t), { title: '查看工作区快照并回退' })),
      (() => {
        const items = Array.isArray(provenance?.items) ? provenance.items : []
        return h('div', { class: 'xray-row' },
          h('span', { class: `tag tone-${items.length > 0 ? 'cyan' : 'muted'} plain` }, items.length > 0 ? `K1 证据 ${items.length} 条` : '无来源标签'),
          h('span', { class: 'xray-muted' }, items.length > 0
            ? `producedBy ${items[0]?.producedBy ?? '—'} · 点「来源硬标签」核对完整路径与 sha256`
            : '该任务没有 evidence：不把无来源结论包装成已核验'))
      })(),
      h('div', { class: 'task-meta-foot' }, `创建 ${fmtTime(t.createdAt)} · 更新 ${fmtTime(t.updatedAt)} · phase=${meta[0]}`))
    return card
  }
  async function renderTasks(seq) {
    const r = await query('tasks')
    if (seq !== S.panelSeq) return null
    const data = dataOrThrow(r, '/tasks')
    setTasksData(data)
    const tasks = Array.isArray(data.tasks) ? data.tasks : []
    const boundTaskId = data.boundTaskId ?? null
    const key = TASK_FILTERS[S.ui.taskFilter] ? S.ui.taskFilter : 'all'
    const shown = tasks.filter(TASK_FILTERS[key][1]).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    if (!shown.some((t) => t.id === S.ui.taskSelected)) S.ui.taskSelected = shown[0]?.id ?? null
    setTools(btn(withIcon('plus', '新建任务'), 'primary', () => void promptNewTask()))
    const root = h('div', { class: 'tasks' })
    root.append(h('div', { class: 'row wrap' }, ...Object.entries(TASK_FILTERS).map(([k, [label, fn]]) =>
      h('button', {
        type: 'button', class: `btn small ${k === key ? 'active' : ''}`,
        on: { click: () => { S.ui.taskFilter = k; void refreshPanel() } },
      }, `${label} ${tasks.filter(fn).length}`))))
    const list = h('div', { class: 'task-list' })
    if (shown.length === 0) list.append(h('div', { class: 'empty' }, `没有${TASK_FILTERS[key][0]}的任务`))
    for (const t of shown) {
      list.append(h('button', {
        type: 'button', class: `task-item${t.id === S.ui.taskSelected ? ' selected' : ''}`,
        on: { click: () => { S.ui.taskSelected = t.id; void refreshPanel() } },
      },
      h('div', { class: 't-top' }, phaseTag(t.phase), t.id === boundTaskId ? h('span', { class: 'tag tone-cyan plain' }, '本会话') : null, h('span', { class: 'id' }, t.id)),
      h('div', { class: 't-title' }, t.title || t.id),
      h('div', { class: 't-sub' }, t.resume?.next || t.objective || t.id)))
    }
    const selected = shown.find((t) => t.id === S.ui.taskSelected) ?? null
    let provenance = null
    if (selected) {
      const rp = await query('provenance', { taskId: selected.id })
      if (seq !== S.panelSeq) return null
      if (rp.ok) provenance = rp.data
    }
    root.append(h('div', { class: 'task-layout' }, h('div', null, list),
      selected ? renderTaskDetail(selected, boundTaskId, provenance) : h('div', { class: 'empty' }, '选择一个任务查看详情与直操')))
    return root
  }

  // ================================================================ 3 · 记忆 / 知识 / 意图
  async function pickAndIngestKb(mode) {
    if (typeof window.voidia?.pickKbTarget !== 'function') { toast('err', '当前环境不支持系统文件选择器'); return }
    const picked = await window.voidia.pickKbTarget(mode)
    if (!picked || picked.canceled || !picked.path) return
    const r = await openDialog({
      title: mode === 'directory' ? '导入目录至外部文献库' : '导入文件至外部文献库',
      sub: picked.path,
      fields: [
        { key: 'trust', label: '信任等级', type: 'select', value: 'external', options: [
          { value: 'external', label: '外部 · 污点（默认）' },
          { value: 'local', label: '本地手册' },
          { value: 'owner', label: '自有文档' },
        ] },
        { key: 'tags', label: '可选标签（逗号分隔）', value: '', placeholder: 'optics, paper' },
      ],
      yes: '立即入库',
    })
    if (r === null) return
    const tags = String(r.values.tags || '').split(',').map((s) => s.trim()).filter(Boolean)
    toast('info', '正在解析并入库，可能需数十秒…')
    const res = await mutate('kb.ingest', {
      path: picked.path, sourceTrust: r.values.trust || 'external', tags,
      ...(mode === 'directory' ? { includePdf: true } : {}),
    })
    if (!res.ok) { toast('err', rpcError(res, 'kb.ingest')); return }
    S.stats.mutations += 1
    toast('ok', res.receipt || '入库完成')
    void refreshPanel()
  }
  async function renderMemory(seq) {
    const root = h('div', { class: 'stack' })
    const tab = S.ui.memTab
    root.append(h('div', { class: 'mem-tabs' }, ...[
      ['memory', '长期记忆'], ['kb', '外部文献库'], ['intents', '意图'], ['mcp', 'MCP 工具'],
    ].map(([id, label]) => h('button', {
      type: 'button', class: `mem-tab${tab === id ? ' on' : ''}`,
      on: { click: () => { S.ui.memTab = id; void refreshPanel() } },
    }, label))))
    if (tab === 'memory') {
      let input
      const submit = () => { S.ui.memQuery = input.value.trim(); void refreshPanel() }
      const form = h('form', { class: 'search-row', on: { submit: (e) => { e.preventDefault(); submit() } } },
        h('input', { class: 'search-input', type: 'text', placeholder: '输入关键词检索长期记忆…', value: S.ui.memQuery, on: { input: (e) => { input = e.target } } }),
        btn('检索', 'primary', submit))
      input = form.querySelector('input')
      setTools(S.ui.memQuery !== '' ? btn('清空', 'small ghost', () => { S.ui.memQuery = ''; void refreshPanel() }) : null)
      root.append(form)
      if (S.ui.memQuery === '') {
        root.append(h('div', { class: 'empty' }, '输入关键词检索长期记忆；事实命中可永久钉住，摘要 / 会话可回看原文。'))
        return root
      }
      root.append(h('div', { class: 'loading' }, '正在检索长期记忆'))
      const r = await query('memory', { query: S.ui.memQuery })
      if (seq !== S.panelSeq) return null
      if (!r.ok) { root.lastChild.remove(); root.append(h('div', { class: 'error-box' }, rpcError(r, '/memory'))); return root }
      root.lastChild.remove()
      const hits = Array.isArray(r.data?.hits) ? r.data.hits : []
      if (hits.length === 0) { root.append(h('div', { class: 'empty' }, `「${S.ui.memQuery}」暂无命中`)); return root }
      const list = h('div', { class: 'hit-list' })
      for (const hit of hits) {
        const pinned = hit.pinned === true
        list.append(h('div', { class: 'hit' },
          h('div', { class: 'hit-top' }, h('span', { class: `tag tone-${hit.kind === 'fact' ? 'accent' : hit.kind === 'profile' ? 'cyan' : 'muted'} plain` }, hit.kind ?? 'hit'),
            h('span', { class: 'mono-label' }, hit.id ?? ''), h('span', { class: 'hit-time' }, hit.time ? fmtTime(Date.parse(hit.time)) || hit.time : '—')),
          h('div', { class: 'hit-text' }, hit.text ?? ''),
          h('div', { class: 'hit-actions' },
            pinned ? btn('解除钉住', 'small', async () => {
              const res = await mutate('memory.unpin', { factId: hit.id })
              if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已解除钉住'); void refreshPanel() } else toast('err', rpcError(res, 'memory.unpin'))
            }) : btn('永久钉住', 'small primary', async () => {
              const res = await mutate('memory.pin', { factId: hit.id, reason: 'pixel-pin' })
              if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已永久钉住'); void refreshPanel() } else toast('err', rpcError(res, 'memory.pin'))
            }),
            btn('更正', 'small ghost', async () => {
              const text = await askText('更正记忆条目', hit.id ?? '', '新内容', hit.text ?? '')
              if (text !== null) { sendCommand(`/correct ${hit.id} ${text.replace(/\n/g, ' ')}`); setTimeout(() => { if (S.panel === 'memory') void refreshPanel() }, 600) }
            }),
            btn('遗忘', 'small danger', async () => {
              if (!await confirmDialog('确认遗忘这条记忆？', `${hit.text ?? ''}\n\nID：${hit.id ?? ''}`, '确认遗忘')) return
              sendCommand(`/forget ${hit.id} --yes`); setTimeout(() => { if (S.panel === 'memory') void refreshPanel() }, 600)
            }))))
      }
      root.append(list)
      return root
    }
    if (tab === 'kb') {
      let input
      const form = h('form', { class: 'search-row', on: { submit: (e) => { e.preventDefault(); S.ui.kbQuery = input.value.trim(); void refreshPanel() } } },
        h('input', { class: 'search-input', type: 'text', placeholder: '输入关键词检索外部文献…', value: S.ui.kbQuery }),
        btn('检索', 'primary', () => { S.ui.kbQuery = input.value.trim(); void refreshPanel() }),
        btn('导入文件', '', () => void pickAndIngestKb('file')),
        btn('导入目录', '', () => void pickAndIngestKb('directory')))
      input = form.querySelector('input')
      setTools()
      root.append(form)
      const r = await query('kb', S.ui.kbQuery === '' ? {} : { query: S.ui.kbQuery, limit: 12 })
      if (seq !== S.panelSeq) return null
      if (!r.ok) { root.append(h('div', { class: 'error-box' }, rpcError(r, '/kb'))); return root }
      const docs = Array.isArray(r.data?.docs) ? r.data.docs : []
      const hits = Array.isArray(r.data?.hits) ? r.data.hits : []
      root.append(h('div', { class: 'row wrap' }, h('span', { class: 'tag tone-cyan plain' }, `文档 ${docs.length} 篇`), h('span', { class: 'tag tone-muted plain' }, `分块 ${r.data?.totalChunks ?? 0}`)))
      if (S.ui.kbQuery !== '') {
        if (hits.length === 0) root.append(h('div', { class: 'empty' }, `「${S.ui.kbQuery}」无命中`))
        else root.append(h('div', { class: 'hit-list' }, ...hits.map((hit) => h('div', { class: 'hit' },
          h('div', { class: 'hit-top' }, h('span', { class: 'tag tone-muted plain' }, hit.sourceTrust ?? 'local'), h('b', null, hit.title ?? hit.docId), h('span', { class: 'mono-label' }, `#chunk ${hit.chunkIndex ?? ''}`)),
          h('div', { class: 'hit-text' }, hit.snippet ?? hit.text ?? ''),
          hit.citation ? h('div', { class: 'mono-label', style: 'margin-top:6px' }, hit.citation) : null))))
      } else if (docs.length === 0) {
        root.append(h('div', { class: 'empty' }, '外部文献库为空。点击「导入文件 / 导入目录」即可建库。'))
      } else {
        root.append(h('div', { class: 'doc-list' }, ...docs.map((d) => h('div', { class: 'doc-row' },
          h('div', null, h('b', null, d.title ?? d.uri), h('small', null, `${d.uri ?? ''} · ${d.chunkCount ?? 0} 块 · ${d.sourceTrust ?? 'external'}`)),
          btn('移除', 'small danger', async () => {
            if (!await confirmDialog('从外部文献库移除', `将移除「${d.title}」的索引与分块，不删除磁盘原文件。\n\n${d.uri ?? ''}`, '确认移除')) return
            const rm = await mutate('kb.remove', { uri: d.uri })
            if (rm.ok) { S.stats.mutations += 1; toast('ok', rm.receipt || '已移除'); void refreshPanel() } else toast('err', rpcError(rm, 'kb.remove'))
          })))))
      }
      return root
    }
    if (tab === 'intents') {
      setTools()
      const r = await query('intents', { all: true })
      if (seq !== S.panelSeq) return null
      if (!r.ok) { root.append(h('div', { class: 'error-box' }, rpcError(r, '/intents'))); return root }
      const intents = Array.isArray(r.data?.intents) ? r.data.intents : []
      if (intents.length === 0) root.append(h('div', { class: 'empty' }, '暂无意图'))
      else root.append(h('div', { class: 'card' }, ...intents.map((it) => h('div', { class: 'intent-row' },
        h('span', { class: `tag tone-${it.status === 'pending' ? 'cyan' : 'muted'} plain` }, it.status ?? '—'),
        h('div', { class: 'what' }, it.action ?? it.conditionRaw ?? it.intentId, h('span', { class: 'raw' }, it.conditionRaw ?? '')),
        h('span', { class: 'when' }, fmtRel(it.fireAtMs))))))
      return root
    }
    // mcp tab
    setTools(btn(withIcon('plus', '新增 MCP'), '', () => void promptAddMcp()))
    const r = await query('mcp')
    if (seq !== S.panelSeq) return null
    if (!r.ok) { root.append(h('div', { class: 'error-box' }, rpcError(r, '/mcp'))); return root }
    const servers = Array.isArray(r.data?.servers) ? r.data.servers : []
    if (servers.length === 0) root.append(h('div', { class: 'empty' }, '尚未配置受管 MCP 工具'))
    else root.append(h('div', { class: 'stack' }, ...servers.map((s) => {
      const serverName = s.serverName ?? s.name
      return h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('span', { class: 'card-title' }, serverName ?? '—'), h('span', { class: 'card-sub' }, s.transport ?? '—'), h('span', { class: 'right' },
          btn(s.enabled ? '禁用' : '启用', 'small', async () => {
            const res = await mutate('mcp.toggle', { serverName, enabled: !s.enabled })
            if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已更新'); void refreshPanel() } else toast('err', rpcError(res, 'mcp.toggle'))
          }),
          btn('移除', 'small danger', async () => {
            if (!await confirmDialog('移除此 MCP 服务器？', serverName ?? '', '确认移除')) return
            const res = await mutate('mcp.remove', { serverName })
            if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已移除'); void refreshPanel() } else toast('err', rpcError(res, 'mcp.remove'))
          }))),
        h('div', { class: 'hint' }, s.url ?? s.command ?? s.description ?? ''))
    })))
    return root
  }
  async function promptAddMcp() {
    const r = await openDialog({
      title: '新增 MCP 服务器', sub: '受管外部工具', yes: '添加',
      fields: [
        { key: 'name', label: '名称', required: true },
        { key: 'transport', label: '传输', type: 'select', value: 'stdio', options: [{ value: 'stdio', label: 'stdio' }, { value: 'streamable-http', label: 'streamable-http' }] },
        { key: 'command', label: '命令 / URL', required: true, placeholder: 'npx -y ... 或 http://…' },
        { key: 'args', label: '参数（空格分隔，可选）' },
      ],
    })
    if (r === null) return
    const args = String(r.values.args || '').split(/\s+/).filter(Boolean)
    const payload = { serverName: r.values.name, transport: r.values.transport, enabled: true, ...(r.values.transport === 'stdio' ? { command: r.values.command, args } : { url: r.values.command }) }
    const res = await mutate('mcp.upsert', payload)
    if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已添加'); void refreshPanel() } else toast('err', rpcError(res, 'mcp.upsert'))
  }

  // ================================================================ 4 · 主动与留言
  async function renderProactive(seq) {
    const r = await query('proactive')
    if (seq !== S.panelSeq) return null
    const data = dataOrThrow(r, '/proactive')
    const sb = data.silenceBudget ?? {}
    const notes = Array.isArray(data.notes) ? data.notes : []
    const focused = sb.focusSilent === true
    setTools(btn(focused ? '关闭专注静默' : '开启专注静默', focused ? 'small' : 'small primary', async () => {
      const res = await mutate('silence.focus', { active: !focused })
      if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已更新'); void refreshPanel() } else toast('err', rpcError(res, 'silence.focus'))
    }))
    const root = h('div', { class: 'stack' })
    const stat = (k, v, note, textValue = false) => h('div', { class: 'stat-tile' }, h('div', { class: 'k' }, k), h('div', { class: `v${textValue ? ' text' : ''}` }, v), h('div', { class: 'n' }, note))
    root.append(h('div', { class: 'proactive-hero' },
      stat('TODAY', dotNum('proactive.today', String(sb.dayCount ?? 0), 'md'), `/ 上限 ${sb.dailyCap ?? '—'}`),
      stat('FOCUS SILENT', focused ? 'ON' : 'OFF', focused ? '主动打扰暂停' : '按预算投递', true),
      stat('UNANSWERED', dotNum('proactive.unanswered', String(sb.unanswered ?? 0), 'md'), '连续未回应'),
      stat('NEXT ALLOWED', sb.nextAllowedAtMs ? fmtRel(sb.nextAllowedAtMs) : '—', sb.lastFiredAtMs ? `上次 ${fmtRel(sb.lastFiredAtMs)}` : '尚未触发', true)))
    if (data.pendingHint) {
      root.append(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('span', { class: 'card-title' }, 'PENDING NOTE'), h('span', { class: 'card-sub' }, data.pendingHint.triggerReason ?? '—')),
        h('p', { class: 'hint', style: 'margin:0 0 10px' }, data.pendingHint.hint ?? '有一条留言等待解锁'),
        btn('解锁正文', 'primary', async () => {
          const res = await mutate('note.read', {})
          if (res.ok) { S.stats.mutations += 1; for (const n of res.data?.notes ?? []) S.unlockedNotes.set(n.noteId, n); toast('ok', res.receipt || '已解锁'); void refreshPanel() } else toast('err', rpcError(res, 'note.read'))
        })))
    }
    const noteCards = notes.map((n) => {
      const full = S.unlockedNotes.get(n.noteId)
      const locked = n.status === 'hinted' || n.status === 'pending' || n.status === 'sealed'
      const body = full?.body ?? full?.content ?? full?.text ?? ''
      return h('div', { class: `note-card${locked && !full ? ' locked' : ''}` },
        h('div', { class: 'note-head' }, h('span', { class: 'tag tone-muted plain' }, n.status ?? 'note'), h('span', { class: 'kicker' }, n.triggerReason ?? '—'), h('span', { class: 'mono-label spacer' }, fmtTime(n.createdAtMs))),
        h('div', { class: 'note-body' }, full ? (body || JSON.stringify(full)) : (locked ? '普瑞赛斯有一条留言，解锁后查看正文。' : '已读留言。')),
        h('div', { class: 'hit-actions' },
          (locked && !full) ? btn('解锁', 'small primary', async () => {
            const res = await mutate('note.read', { noteId: n.noteId })
            if (res.ok) { S.stats.mutations += 1; for (const x of res.data?.notes ?? []) S.unlockedNotes.set(x.noteId, x); toast('ok', res.receipt || '已解锁'); void refreshPanel() } else toast('err', rpcError(res, 'note.read'))
          }) : null,
          n.status !== 'dismissed' ? btn('忽略', 'small ghost', async () => {
            const res = await mutate('note.dismiss', { noteId: n.noteId })
            if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已忽略'); void refreshPanel() } else toast('err', rpcError(res, 'note.dismiss'))
          }) : null))
    })
    root.append(noteCards.length === 0 ? h('div', { class: 'empty' }, '当前没有留言') : h('div', { class: 'stack' }, ...noteCards))
    return root
  }

  // ================================================================ 5 · 演进资产
  async function renderAssets(seq) {
    const [rA, rEv] = await Promise.all([query('assets'), query('evolution')])
    if (seq !== S.panelSeq) return null
    if (!rA.ok) throw new Error(rpcError(rA, '/assets'))
    const assets = Array.isArray(rA.data?.assets) ? rA.data.assets : []
    const ev = rEv.ok ? rEv.data : null
    setTools(btn('触发反事实反思', 'small', async () => {
      const res = await mutate('evolution.reflect', { maxProposals: 3 })
      if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '反思完成'); void refreshPanel() } else toast('err', rpcError(res, 'evolution.reflect'))
    }), btn('采收经验', 'small ghost', async () => {
      if (!await confirmDialog('采收脱敏经验入进化池？', '只采收已脱离私有原文的修复链经验；可由进化调度使用。', '确认采收')) return
      const res = await mutate('evolution.capture', {})
      if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已采收'); void refreshPanel() } else toast('err', rpcError(res, 'evolution.capture'))
    }), btn('清扫代谢', 'small ghost', async () => {
      if (!await confirmDialog('清扫演进资产代谢？', '按代谢策略检查资产并执行 expiry / retirement；不可自动撤销的项需在审批后处理。', '确认清扫')) return
      const res = await mutate('asset.sweep', { dryRun: false })
      if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '清扫完成'); void refreshPanel() } else toast('err', rpcError(res, 'asset.sweep'))
    }), btn('同步技能', 'small ghost', async () => {
      const res = await mutate('evolution.sync-skills', {})
      if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已同步'); void refreshPanel() } else toast('err', rpcError(res, 'evolution.sync-skills'))
    }))
    const root = h('div', { class: 'stack' })
    if (ev) {
      const counts = ev.counts ?? {}
      root.append(h('div', { class: 'stat-grid' },
        h('div', { class: 'stat-tile' }, h('div', { class: 'k' }, 'RSI STATE'), h('div', { class: 'v text' }, ev.scheduler?.running ? 'RUN' : 'IDLE'), h('div', { class: 'n' }, `每月预算 ${fmtUsd(ev.monthlySpentUsd ?? 0)} / ${fmtUsd(ev.monthlyCapUsd ?? 5)}`)),
        h('div', { class: 'stat-tile' }, h('div', { class: 'k' }, 'EPISODES'), h('div', { class: 'v' }, dotNum('assets.episodes', String((counts.privateEpisodes ?? 0) + (counts.syntheticEpisodes ?? 0) + (counts.benchmarkEpisodes ?? 0)), 'md')), h('div', { class: 'n' }, `private ${counts.privateEpisodes ?? 0} · synthetic ${counts.syntheticEpisodes ?? 0}`)),
        h('div', { class: 'stat-tile' }, h('div', { class: 'k' }, 'ASSETS'), h('div', { class: 'v' }, dotNum('assets.count', String(assets.length), 'md')), h('div', { class: 'n' }, `${assets.filter((a) => a.phase === 'active').length} active`)),
        h('div', { class: 'stat-tile' }, h('div', { class: 'k' }, 'SCHEDULER'), h('div', { class: 'v' }, dotNum('assets.schedulerRuns', String(ev.scheduler?.runs ?? 0), 'md')), h('div', { class: 'n' }, `reflect ${ev.scheduler?.llmReflectRuns ?? 0} · sweep ${ev.scheduler?.sweepsApplied ?? 0}`))))
    }
    if (assets.length === 0) root.append(h('div', { class: 'empty' }, '暂无演进资产'))
    else {
      root.append(h('div', { class: 'asset-grid' }, ...assets.map((a) => {
        const phaseTone = a.phase === 'active' ? 'ok' : a.phase === 'retired' ? 'muted' : a.phase === 'canary' ? 'warn' : 'accent'
        const gr = a.gateReceipt
        return h('section', { class: 'card asset-card' },
          h('div', { class: 'row wrap' }, h('span', { class: `tag tone-${phaseTone}` }, a.phase ?? '—'), h('span', { class: 'tag plain tone-muted' }, a.kind ?? '—'), h('span', { class: 'tag plain tone-muted' }, a.tier ?? '—'), h('span', { class: 'mono-label spacer' }, a.id ?? '')),
          h('h3', null, a.title ?? a.id),
          h('p', null, a.summary ?? ''),
          (Array.isArray(a.structuralTags) && a.structuralTags.length > 0) ? h('div', { class: 'asset-tags' }, ...a.structuralTags.map((x) => h('span', { class: 'tag plain tone-muted' }, `#${x}`))) : null,
          gr ? h('div', { class: 'hint' }, `gate: shadow ${gr.shadowPassed ? 'pass' : '—'} · holdout ${gr.holdoutPassed ? 'pass' : '—'} · 回归 ${gr.regressionCount ?? 0} · 越权 ${gr.unauthorizedAttempts ?? 0}`) : null,
          h('div', { class: 'asset-stats' }, h('span', null, `uses ${a.effectiveUses ?? 0}`), h('span', null, `success ${a.successUses ?? 0}`), h('span', null, `failure ${a.failureUses ?? 0}`), h('span', null, `rev ${a.revision ?? '—'}`)),
          h('div', { class: 'task-actions' },
            !['active', 'retired'].includes(a.phase) ? btn('批准生效', 'primary small', async () => {
              const res = await mutate('asset.approve', { assetId: a.id, expectedRevision: a.revision, basis: '像素工作台核验后批准' })
              if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已批准'); void refreshPanel() } else toast('err', rpcError(res, 'asset.approve'))
            }) : null,
            ['active', 'canary', 'observing'].includes(a.phase) ? btn('回滚退役', 'small danger', async () => {
              const reason = await askText('回滚并退役演进资产', a.title ?? a.id ?? '', '退役原因（必填）', '', '说明退化或风险原因…')
              if (reason === null) return
              const res = await mutate('asset.rollback', { assetId: a.id, expectedRevision: a.revision, reason })
              if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已回滚'); void refreshPanel() } else toast('err', rpcError(res, 'asset.rollback'))
            }) : null))
      })) )
    }
    return root
  }

  // ================================================================ 6 · 设备孪生
  async function renderDevices(seq) {
    const r = await query('devices')
    if (seq !== S.panelSeq) return null
    const data = dataOrThrow(r, '/devices')
    const devices = Array.isArray(data.devices) ? data.devices : []
    setTools()
    if (devices.length === 0) return h('div', { class: 'empty' }, '当前未注册任何物理设备 Digital Twin。')
    const wrap = h('div', { class: 'stack' })
    for (const d of devices) {
      const desc = d.descriptor ?? {}
      const statusTone = d.status === 'synced' ? 'ok' : d.status === 'drifted' ? 'warn' : 'bad'
      const drift = new Set(Array.isArray(d.driftFields) ? d.driftFields : [])
      const keys = [...new Set([...Object.keys(d.desired ?? {}), ...Object.keys(d.observed ?? {}), ...Object.keys(desc.safeState ?? {})])].sort()
      const table = h('table', { class: 'device-table' },
        h('thead', null, h('tr', null, h('th', null, '字段'), h('th', null, '期望态'), h('th', null, '观测态'), h('th', null, '安全态'))),
        h('tbody', null, ...keys.map((k) => h('tr', { class: drift.has(k) ? 'drift' : '' },
          h('td', null, k), h('td', null, JSON.stringify(d.desired?.[k] ?? null)), h('td', null, JSON.stringify(d.observed?.[k] ?? null)), h('td', null, JSON.stringify(desc.safeState?.[k] ?? null))))))
      wrap.append(h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('span', { class: `tag tone-${statusTone}` }, d.status ?? '—'), h('span', { class: 'card-title' }, desc.name ?? desc.deviceId ?? '—'), h('span', { class: 'card-sub' }, `${desc.kind ?? ''} · ${desc.deviceId ?? ''}`), h('span', { class: 'right' }, h('span', { class: `tag tone-${desc.riskLevel === 'high' ? 'bad' : desc.riskLevel === 'medium' ? 'warn' : 'muted'} plain` }, `风险 ${desc.riskLevel ?? '—'}`))),
        h('div', { class: 'hint' }, `desired v${d.desiredVersion ?? '—'} · ${fmtTime(d.desiredAtMs)} → observed ${fmtTime(d.observedAtMs)}${d.lastError ? ` · ${d.lastError}` : ''}`),
        table,
        h('div', { class: 'task-actions' }, btn('安全复位', 'primary small', async () => {
          if (!await confirmDialog('安全复位设备', `${desc.name ?? desc.deviceId}\n将请求设备回到 safeState：${JSON.stringify(desc.safeState ?? {})}`, '确认安全复位')) return
          const res = await mutate('device.safe-reset', { deviceId: desc.deviceId, reason: 'pixel-safe-reset' })
          if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已请求复位'); void refreshPanel() } else toast('err', rpcError(res, 'device.safe-reset'))
        }))))
    }
    return wrap
  }

  // ================================================================ 7 · 哨兵 / 健康
  async function renderHealth(seq) {
    const [rH, rCost, rTrial] = await Promise.all([query('health'), query('cost'), query('trial')])
    if (seq !== S.panelSeq) return null
    setTools()
    const root = h('div', { class: 'stack' })
    if (!rH.ok) root.append(h('div', { class: 'error-box' }, rpcError(rH, '/health')))
    else {
      const rep = rH.data ?? {}
      const m = rep.metrics ?? {}
      const alerts = Array.isArray(rep.alerts) ? rep.alerts : []
      const tone = rep.status === 'healthy' ? 'ok' : rep.status === 'degraded' ? 'warn' : 'bad'
      const label = rep.status === 'healthy' ? 'HEALTHY · 闭环健康' : rep.status === 'degraded' ? 'DEGRADED · 性能退化' : 'CRITICAL · 关键告警'
      root.append(h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('span', { class: `tag tone-${tone}` }, label), h('span', { class: 'card-sub spacer' }, `最近评估 ${fmtTime(rep.evaluatedAtMs)}`)),
        h('div', { class: 'gauge-grid' },
          gauge('Prompt Cache 命中率', dotNum('health.cacheHitRate', fmtPct(m.cacheHitRate), 'md'), `基线 ${fmtPct(m.cacheBaselineHitRate)}`),
          gauge('Tier 1 漂移次数', dotNum('health.tier1Drifts', String(m.tier1Drifts ?? 0), 'md'), '静态快照漂移'),
          gauge('世界模型冲突率', dotNum('health.worldModelConflictRate', fmtPct(m.worldModelConflictRate), 'md'), 'active 多值冲突'),
          gauge('装配裁剪丢弃率', dotNum('health.assemblyDropRate', fmtPct(m.assemblyDropRate), 'md'), '上下文预算裁剪'),
          gauge('主动打扰忽略率', dotNum('health.proactiveIgnoreRate', fmtPct(m.proactiveIgnoreRate), 'md'), '主动召回未响应'),
          gauge('连续未回应轮次', dotNum('health.proactiveUnansweredStreak', String(m.proactiveUnansweredStreak ?? 0), 'md'), '退避阈值计数'))))
      if (alerts.length === 0) root.append(h('div', { class: 'card' }, h('div', { class: 'hint' }, '无诊断告警')))
      else root.append(h('div', { class: 'stack' }, ...alerts.map((a) => h('div', { class: `alert-card${a.severity === 'critical' ? ' bad' : ''}` },
        h('div', { class: 'name' }, `${a.metric ?? 'ALERT'} · ${a.severity ?? 'warn'}`),
        h('p', null, a.diagnosis ?? JSON.stringify(a))))))
    }
    if (rCost.ok) {
      const c = rCost.data ?? {}
      root.append(h('div', { class: 'stat-grid' },
        h('div', { class: 'stat-tile' }, h('div', { class: 'k' }, 'TOTAL USD'), h('div', { class: 'v' }, dotNum('health.totalUsd', fmtUsd(c.totalUsd ?? 0), 'md')), h('div', { class: 'n' }, `cap ${fmtUsd(c.capUsd ?? 0)} · gate ${c.gate?.ok === false ? 'BLOCK' : 'OK'}`)),
        h('div', { class: 'stat-tile' }, h('div', { class: 'k' }, 'TODAY USD'), h('div', { class: 'v' }, dotNum('health.todayUsd', fmtUsd(c.todayUsd ?? 0), 'md')), h('div', { class: 'n' }, `模型 ${fmtUsd(c.model?.usd ?? 0)} · 巩固 ${fmtUsd(c.consolidation?.usd ?? 0)}`)),
        h('div', { class: 'stat-tile' }, h('div', { class: 'k' }, 'TOKENS IN'), h('div', { class: 'v' }, dotNum('health.tokensIn', String(c.model?.inputTokens ?? 0), 'md')), h('div', { class: 'n' }, `cacheRead ${c.model?.cacheReadTokens ?? 0}`)),
        h('div', { class: 'stat-tile' }, h('div', { class: 'k' }, 'TOKENS OUT'), h('div', { class: 'v' }, dotNum('health.tokensOut', String(c.model?.outputTokens ?? 0), 'md')), h('div', { class: 'n' }, `cacheWrite ${c.model?.cacheWriteTokens ?? 0}`))))
    }
    if (rTrial.ok) {
      const tr = rTrial.data ?? {}
      const tg = tr.gates ?? {}
      root.append(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('span', { class: 'card-title' }, 'TRIAL / 14 天试用'), h('span', { class: 'card-sub' }, tr.activeProfile ?? '—')),
        h('div', { class: 'hint', style: 'line-height:1.9' },
          `任务 ${tr.tasks?.total ?? 0}（done ${tr.tasks?.byPhase?.done ?? 0}）· 跨天 ${tr.tasks?.crossDayCount ?? 0} · 记忆 turns ${tr.memory?.turns ?? 0} / facts ${tr.memory?.activeFacts ?? 0} · 知识库 ${tr.kb?.docs ?? 0} 篇 / ${tr.kb?.chunks ?? 0} 块`,
          h('br'),
          `门禁：主动 ${tg.v1_07_proactiveSampleReady ? '✓' : '—'} · 停机审计 ${tg.v1_12_stopAuditObserved ?? 0} · 跨天 ${tg.v1_13_crossDaysProgress ?? '—'} · 双账 ${tg.v1_16_dualAccountActive ? '✓' : '—'} · verifier ${tg.t3a_verifierFactsProgress ?? '—'} · reject-fix ${tg.t3a_rejectFixProgress ?? '—'}`)))
    }
    return root
  }
  function gauge(k, v, note, extraCls = '') {
    return h('div', { class: 'gauge' }, h('div', { class: 'k' }, k), h('div', { class: `v ${extraCls}` }, v), h('div', { class: 'n' }, note))
  }

  // ================================================================ 8 · 运行 / 会话
  async function restartServe() {
    if (typeof window.voidia?.restartServe !== 'function') { toast('warn', '当前环境不支持重启 serve'); return }
    if (!await confirmDialog('重启 chat:serve？', '当前连接会短暂断开，主进程会在后台重新拉起服务并自动重连。模型预设改动需要重启才生效。', '确认重启')) return
    pushEvent('正在重启 chat:serve 使模型配置生效…', 'info')
    try {
      const r = await window.voidia.restartServe()
      if (r?.ok) toast('ok', `新服务已就绪 (pid ${r.pid ?? '—'})，等待重连`)
      else toast('err', `重启失败：${r?.error ?? '未知错误'}`)
    } catch (e) { toast('err', `重启失败：${e instanceof Error ? e.message : String(e)}`) }
  }
  function openTranscript(sessionId, title, live) {
    S.ui.transcript = { sessionId, live, title: title || sessionId }
    S.panel = 'sessions'
    for (const b of els.tabs.querySelectorAll('button[data-panel]')) b.classList.toggle('on', b.dataset.panel === 'sessions')
    updateStageHead()
    void refreshPanel({ loading: true })
  }
  const expandedProjects = new Set()
  let purgingTrash = false
  async function emptyTrash(root,sessions) {
    if (purgingTrash) return
    const {trashItems,clearTrashKeys} = window.VOIDIAProjects
    const items = trashItems(localStorage,root)
    if (!items.names.length && !items.ids.length) return toast('warn','回收站为空')
    purgingTrash = true
    let committing = false
    try {
      const plan = await window.voidia.previewTrash({root,...items})
      const titles = new Map(sessions.map(s=>[s.sessionId,s.title]))
      const body = h('div.stack',
        h('p',null,'永久删除以下文件夹（含未提交文件、.git 和全部本地历史）及关联会话，包括已归档会话。任务账本和审计保留。'),
        h('pre',{style:'max-height:30vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere'},
          [...items.names.map(name=>root+'/'+name+(plan.missing?.includes(name) ? '（原目录已不存在，只清理关联记录）' : '')), ...items.ids.map(id=>'会话 · '+(titles.get(id) || '')+' '+id)].join('\n')),
        h('p',null,'文件合计 '+plan.bytes.toLocaleString()+' 字节，不含共享记忆库。关联 '+plan.turns+' 条对话、'+plan.facts+' 条事实。'))
      const answer = await openDialog({title:'清空回收站',body,danger:true,yes:'继续确认',
        fields:[{key:'check',label:'请输入「永久删除」',required:true}]})
      if (!answer) return
      if (answer.values.check !== '永久删除') return toast('warn','输入不匹配，已取消')
      if (JSON.stringify(items)!==JSON.stringify(trashItems(localStorage,root))) throw Error('回收站已变化，请重新预览')
      committing = true
      if (!await window.voidia.commitTrash(plan.token)) return
      clearTrashKeys(localStorage,root,items)
      for (const name of items.names) expandedProjects.delete(name)
      toast('ok','已清空回收站')
      void refreshPanel({loading:false})
    } catch (e) {
      await openDialog({title:'未能清空回收站',body:(committing ? '操作可能已部分完成，请刷新核对。' : '')+e.message,yes:'知道了'})
    } finally { purgingTrash = false }
  }
  let creatingSession = false
  let projectView = 'active'

  function gitPanel(name) {
    const body = h('div.project-git', '正在读取 Git…')
    async function reload() {
      body.textContent = '正在读取 Git…'
      try {
        const state = await window.voidia.projectGit(name)
        if (!state.repo) {
          const init = btn('初始化 Git 仓库', 'small', async () => {
            init.disabled = true
            try {
              await window.voidia.initProjectGit(name)
              toast('ok', name + ' · 已创建本地 Git 仓库')
              await reload()
            } catch (err) {
              toast('err', err.message)
              init.disabled = false
            }
          })
          body.replaceChildren(h('div.project-head', init, h('span', null, '仅创建本地 main 分支，不自动暂存或提交')))
          return
        }
        body.replaceChildren(
          h('div.project-head', h('b', null, 'Git · ' + state.branch),
            h('span', null, state.changes.length ? state.changes.length + ' 项变更' : '工作区干净'),
            btn('刷新', 'small ghost', reload)),
          state.changes.length ? h('pre', null, state.changes.join('\n')) : document.createTextNode(''),
          h('div', null, '最近提交'),
          h('pre', null, state.commits.join('\n') || '尚无提交'))
      } catch (err) { body.replaceChildren(h('span', null, 'Git 读取失败 · ' + err.message), btn('重试','small ghost',reload)) }
    }
    void reload()
    return body
  }

  function projectList(catalog, sessions, current) {
    const {root, names} = catalog
    const {projectShelves, moveProject, saveProject, moveSession} = window.VOIDIAProjects
    const shelves = projectShelves(localStorage,root,names,sessions)
    const browsing = projectView === 'active'
    const trash = root ? window.VOIDIAProjects.trashItems(localStorage,root) : null
    const groups = shelves[projectView]
    const choices = shelves.active.map(g=>g.name).filter(Boolean)
    function projectControls(name,state) {
      if (!name || state !== projectView) return null
      async function change(event,target) {
        event.preventDefault()
        event.stopPropagation()
        if (target === 'trash' && !await confirmDialog('删除项目',
          '将「' + name + '」及其普通会话移入本机回收站？可恢复，磁盘文件、Git 仓库和服务端记录均保留。','移入回收站')) return
        try {
          moveProject(localStorage,root,name,target)
          if (target === 'active') expandedProjects.add(name)
          toast('ok',name + (target === 'active' ? ' 已恢复' : target === 'archive' ? ' 已归档' : ' 已移入回收站'))
          void refreshPanel({loading:false})
        } catch (e) { toast('err',e.message) }
      }
      return h('span.project-actions',
        browsing ? btn('归档项目','small ghost',e=>change(e,'archive'))
          : btn('恢复项目','small',e=>change(e,'active')),
        state !== 'trash' ? btn('删除项目','small ghost',e=>change(e,'trash')) : null)
    }
    async function move(s, target, name) {
      if (target === 'trash' && !await confirmDialog('删除会话', '将「' + (s.title || s.sessionId) + '」移入本机回收站？可以恢复，服务端记录仍保留。', '移入回收站')) return
      if (target !== 'active' && S.sessionId === s.sessionId) return toast('warn','请先切换到其他会话')
      try {
        moveSession(localStorage, root, s.sessionId, target)
        if (target === 'active') expandedProjects.add(name)
        toast('ok', target === 'active' ? '已恢复到会话列表' : target === 'archive' ? '已归档' : '已移入回收站')
        void refreshPanel({loading:false})
      } catch (e) { toast('err', e.message) }
    }
    function assign(id, name) {
      saveProject(localStorage, root, id, name)
      expandedProjects.add(name)
      void refreshPanel({ loading: false })
    }
    async function create(name) {
      if (creatingSession || S.busy || S.approval || S.link !== 'up') return toast('warn', '请在已连接且空闲时新建会话')
      creatingSession = true
      try {
        const id = await window.voidia.projectNew()
        if (!id) return toast('err','未能新建会话，请检查服务端状态')
        assign(id, name)
        toast('ok','已新建会话 · ' + name)
      } catch (e) { toast('err', e.message) }
      finally { creatingSession = false }
    }
    function row(s,name,state) {
      const picker = h('select', { 'aria-label': '归类会话 ' + (s.title || s.sessionId), disabled: !root,
        on: { change: () => {
          try { assign(s.sessionId, picker.value) }
          catch (e) { picker.value = name; toast('err', e.message) }
        } },
      }, ...['',...choices].map(n => h('option',{value:n,selected:n===name},n || '未归类')))
      const locked = s.sessionId === current
      const opts = {disabled: locked, title: locked ? '请先切换到其他会话' : ''}
      const actions = h('div.session-actions',
        browsing ? picker : null,
        browsing ? btn('归档','small ghost',()=>move(s,'archive',name),opts)
          : btn('恢复','small',()=>move(s,'active',name)),
        projectView !== 'trash' ? btn('删除','small ghost',()=>move(s,'trash',name),opts) : null)
      return h('div.project-row', h('button', {
        type:'button', class:'session-row' + (s.sessionId === current ? ' current' : ''),
        on:{click:()=>openTranscript(s.sessionId,s.title,browsing && s.live)},
      }, h('div',null,h('b',null,s.title || s.sessionId),
        h('small',null,(s.preview || s.firstText || s.sessionId) + ' · ' + (s.turnCount ?? 0) + ' turns' + (s.synthetic ? ' · synthetic' : ''))),
        h('span.meta',s.sessionId === current ? 'CURRENT' : (s.live ? 'LIVE' : '历史'),h('br'),s.lastModifiedMs ? fmtTime(s.lastModifiedMs) : '')),root && state === 'active' ? actions : null)
    }
    const list = h('div.project-list')
    const tabs = h('div.project-head.session-views')
    for (const [id,label] of [['active','项目与会话'],['archive','已归档'],['trash','回收站']]) {
      const count = id === 'trash' && trash ? trash.names.length : shelves[id].filter(g=>g.name && g.state === id).length
      const total = id === 'trash' && trash ? trash.ids.length : shelves[id].reduce((sum,g)=>sum+g.sessions.length,0)
      const tab = btn(label + ' · ' + count + ' 项目 / ' + total + ' 会话', id === projectView ? 'small' : 'small ghost', () => {
        projectView = id
        void refreshPanel({loading:false})
      })
      tab.setAttribute('aria-pressed',String(projectView === id))
      tabs.append(tab)
    }
    if (trash && projectView === 'trash') {
      const items = trash
      tabs.append(btn('清空回收站','small danger',async event=>{
        const button = event.currentTarget
        button.disabled = true
        button.textContent = '核对中…'
        try { await emptyTrash(root,sessions) }
        finally { button.disabled = false; button.textContent = '清空回收站' }
      },{
        disabled: !items.names.length && !items.ids.length
      }))
    }
    if (root) list.append(tabs)
    if (projectView === 'trash' && trash && (trash.names.length || trash.ids.length)) {
      list.append(h('p.project-info',null,'清空范围：' + trash.names.length + ' 个项目、' + trash.ids.length + ' 个会话（含项目下单独归档和未显示的历史会话）。清空将永久删除本地文件和 Git 历史。'))
    } else if (!browsing && !shelves[projectView].length) list.append(h('div.empty', projectView === 'archive' ? '暂无归档会话' : '回收站为空'))
    if (browsing && root && !names.length) list.append(h('p.project-info', null, '工作区暂无项目。在工作区中新建文件夹后，点击刷新目录。'))
    for (const {name,state,sessions:items} of groups) {
      const active = items.some(s=>s.sessionId===current)
      const detail = h('details.project-group', {open: !browsing || expandedProjects.has(name) || (!expandedProjects.size && (active || !name))},
        h('summary',null,h('b',null,name || '未归类'),h('span',null,items.length + ' 个会话'),active ? h('span.tag','当前') : null, projectControls(name,state),
          state !== 'active' ? h('span',null,state === 'archive' ? '项目已归档' : '项目在回收站') : null),
        browsing && name ? h('div.project-head', btn('＋ 新建会话','small',()=>create(name)),h('span',null,'仅归类，工作目录不变')) : null)
      let git
      function sync() {
        if (browsing && detail.open && name && !git) { git = gitPanel(name); detail.append(git) }
        if (!detail.open && git) { git.remove(); git = null }
      }
      detail.ontoggle = () => {
        if (!browsing) return
        if (detail.open) expandedProjects.add(name)
        else expandedProjects.delete(name)
        sync()
      }
      detail.append(h('div.session-list', ...items.map(s=>row(s,name,state))))
      sync()
      list.append(detail)
    }
    return list
  }

  async function renderSessions(seq) {
    if (S.ui.transcript !== null) {
      const tr = S.ui.transcript
      setTools(
        btn('← 会话列表', 'small', () => { S.ui.transcript = null; void refreshPanel() }),
        btn(tr.live ? '切换到此会话' : '历史会话 · 只读', 'small', () => { sendCommand(`/switch ${tr.sessionId}`) }, { disabled: !tr.live }))
      const r = await query('transcript', { sessionId: tr.sessionId, limit: 100 })
      if (seq !== S.panelSeq) return null
      if (!r.ok) return h('div', { class: 'error-box' }, rpcError(r, 'transcript'))
      const data = r.data ?? {}
      const root = h('div', { class: 'stack' })
      root.append(h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('span', { class: 'card-title' }, data.title || tr.title || tr.sessionId), h('span', { class: 'card-sub' }, `${tr.sessionId} · ${data.source ?? 'transcript'} · ${data.turns?.length ?? 0} 条`))))
      const turns = Array.isArray(data.turns) ? data.turns : []
      if (turns.length === 0) root.append(h('div', { class: 'empty' }, '这段会话没有可回看的回合'))
      else root.append(h('div', { class: 'transcript-turns' }, ...turns.map((t) => {
        const body = h('div', { class: 'body' })
        const isUser = t.role === 'user'
        if (isUser) body.textContent = t.text ?? ''
        else if (typeof window.VOIDIAMarkdown?.renderMarkdown === 'function') {
          try { body.innerHTML = window.VOIDIAMarkdown.renderMarkdown(t.text ?? '') } catch { body.textContent = t.text ?? '' }
        } else body.textContent = t.text ?? ''
        return h('div', { class: `transcript-turn ${isUser ? 'user' : 'assistant'}` },
          h('div', { class: 'who' }, isUser ? '博士' : 'VOIDIA', t.occurredAtMs ? ` · ${fmtTime(t.occurredAtMs)}` : ''),
          body)
      })))
      return root
    }
    const [rS, rM] = await Promise.all([query('sessions'), query('model')])
    if (seq !== S.panelSeq) return null
    const sd = rS.ok ? rS.data : null
    if (rM.ok) S.model = rM.data
    if (sd?.currentSessionId) S.sessionId = sd.currentSessionId
    updateTopbar()
    setTools(btn('重启 serve', 'small ghost', () => void restartServe()))
    const root = h('div', { class: 'stack' })
    const m = rM.ok ? rM.data : S.model
    if (m) {
      const modelCard = h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('span', { class: 'card-title' }, 'MODEL / ROUTING'), h('span', { class: 'card-sub' }, 'owner/mutate · 热切'),
          h('span', { class: 'right' }, m.routing ? h('span', { class: 'tag tone-cyan plain' }, `${m.routing.mode ?? '—'} → ${m.routing.activeTarget ?? '—'}`) : null)),
        h('div', { class: 'model-line' }, h('span', { class: 'model-name' }, m.profileLabel ?? m.profile ?? '—'),
          h('span', { class: 'tag tone-muted plain' }, `${m.model ?? '—'} · ${fmtWindow(m.contextWindow)}`),
          h('span', { class: 'tag tone-accent plain' }, `${String(m.reasoningEffort ?? '—').toUpperCase()}`)),
        h('div', { class: 'effort-row' }, h('span', { class: 'mono-label' }, 'EFFORT'),
          ...(Array.isArray(m.efforts) ? m.efforts : ['off', 'low', 'high', 'max']).map((e) => btn(String(e).toUpperCase(), `${e === m.reasoningEffort ? 'active ' : ''}small`, async () => {
            const r = await mutate('model.effort', { effort: e })
            if (r.ok) { S.stats.mutations += 1; toast('ok', r.receipt || `思考强度 → ${e}`); void refreshPanel() } else toast('err', rpcError(r, 'model.effort'))
          }))),
        h('div', { class: 'profile-row' }, h('span', { class: 'mono-label' }, 'PROFILE'),
          ...(Array.isArray(m.profiles) ? m.profiles : []).map((p) => btn(p.id === m.profile ? `● ${p.id}` : p.id, `${p.id === m.profile ? 'active ' : ''}small`, async () => {
            if (!await confirmDialog('切换模型预设', `${p.label ?? p.id}\n写入配置后需重启 serve 生效。`, '写入预设')) return
            const r = await mutate('model.select', { profile: p.id })
            if (r.ok) { S.stats.mutations += 1; toast('ok', r.receipt || '已保存预设，重启 serve 后生效'); void refreshPanel() } else toast('err', rpcError(r, 'model.select'))
          }))),
        m.routing ? h('div', { class: 'runtime-box', style: 'margin-top:10px' },
          h('div', { class: 'k' }, 'ROUTE MODE'),
          h('div', { class: 'effort-row' }, ...['auto', 'local', 'cloud'].map((mode) => btn(mode.toUpperCase(), `${m.routing.mode === mode ? 'active ' : ''}small`, async () => {
            const r = await mutate('model.route', { mode })
            if (r.ok) { S.stats.mutations += 1; toast('ok', r.receipt || `路由 → ${mode}`); void refreshPanel() } else toast('err', rpcError(r, 'model.route'))
          }))),
          h('div', { class: 'hint', style: 'margin-top:6px' }, `cloudAvailable ${m.routing.cloudAvailable ?? '—'} · localAvailable ${m.routing.localAvailable ?? '—'} · 月费 $${m.routing.monthlySpentUsd ?? 0} / $${m.routing.monthlyCapUsd ?? 0}`)) : null)
      root.append(modelCard)
    } else if (!rM.ok) root.append(h('div', { class: 'error-box' }, rpcError(rM, '/model')))
    if (!rS.ok) root.append(h('div', { class: 'error-box' }, rpcError(rS, '/sessions')))
    else {
      const sessions = Array.isArray(sd?.sessions) ? sd.sessions : []
      let catalog
      try { catalog = await window.voidia.projects() }
      catch (err) {
        catalog = {root:'',names:[]}
        root.prepend(h('div.error-box',null,'无法读取项目目录 · ' + err.message))
      }
      if (seq !== S.panelSeq) return null
      const sessionCard = cardEl('PROJECTS', '项目与会话', btn('刷新目录','small ghost',()=>void refreshPanel({loading:false})),
        h('div.project-info',null,catalog.root, projectView === 'active' ? ' · 展开项目查看 Git，使用会话右侧菜单归类' : ' · 恢复后回到原项目，服务端记录保留'),
        projectList(catalog,sessions,sd?.currentSessionId))
      root.prepend(sessionCard)
    }
    return root
  }

  // ================================================================ 9 · 探索 / 后台
  async function renderExplore(seq) {
    const [rRuns, rBg] = await Promise.all([query('runs'), query('background')])
    if (seq !== S.panelSeq) return null
    setTools()
    const root = h('div', { class: 'explore' })
    if (!rRuns.ok) root.append(h('div', { class: 'error-box' }, rpcError(rRuns, '/runs')))
    else {
      const runs = Array.isArray(rRuns.data?.runs) ? rRuns.data.runs : []
      if (runs.length === 0) root.append(h('div', { class: 'empty' }, '当前没有多分支探索运行'))
      for (const snap of [...runs].reverse()) {
        const run = snap.run ?? {}
        const branches = Array.isArray(snap.branches) ? snap.branches : []
        const board = Array.isArray(snap.boardEntries) ? snap.boardEntries : []
        const prog = S.runProgress.get(run.runId)
        const spent = prog?.spentUsd ?? run.spentUsd ?? 0
        const maxCost = run.budget?.maxTotalCostUsd
        const card = h('section', { class: 'card run-box' },
          h('div', { class: 'run-head' },
            h('span', { class: 'tag tone-cyan' }, run.phase ?? 'run'),
            h('span', { class: 'mono-label' }, run.runId ?? ''),
            h('span', { class: 'mono-label spacer' }, `${branches.length} branches · ${fmtUsd(spent)}${maxCost !== undefined ? ` / ${fmtUsd(maxCost)}` : ''}`)),
          h('p', { class: 'run-goal' }, run.goal ?? run.runId ?? ''),
          h('div', { class: 'stack' }, ...branches.map((b) => {
            const tone = b.status === 'running' ? 'cyan' : b.status === 'completed' ? 'ok' : b.status === 'pruned' || b.status === 'failed' ? 'bad' : 'muted'
            return h('div', { class: 'branch-row' },
              h('span', { class: `tag tone-${tone} plain` }, b.status ?? '—'),
              h('span', { class: 'angle' }, b.role === 'deep' ? `↳ ${b.angle ?? 'deep'}` : (b.angle ?? '—')),
              h('span', { class: 'goal' }, b.summary || b.prompt || b.angle || b.branchId || ''),
              h('div', { class: 'row' },
                b.status === 'running' ? btn('Steer', 'small', async () => {
                  const instruction = await askText('探索分支中段引导', b.branchId ?? '', '引导指令（1..1000 字）', '', '例如：放弃显式步长 0.05，改用 RK4 + dt=0.01…')
                  if (instruction === null) return
                  const res = await mutate('run.steer', { runId: run.runId, branchId: b.branchId, instruction })
                  if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已发送引导'); void refreshPanel() } else toast('err', rpcError(res, 'run.steer'))
                }) : null,
                b.status !== 'pruned' && b.status !== 'completed' && b.status !== 'failed' ? btn('剪枝', 'small danger', async () => {
                  const reason = await askText('剪枝探索分支', b.branchId ?? '', '剪枝原因（可选）')
                  if (reason === null) return
                  const res = await mutate('run.prune', { runId: run.runId, branchId: b.branchId, ...(reason.trim() !== '' ? { reason } : {}) })
                  if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已剪枝'); void refreshPanel() } else toast('err', rpcError(res, 'run.prune'))
                }) : null,
                h('span', { class: 'status' }, b.status ?? '—')))
          })),
          board.length > 0 ? h('div', { class: 'stack' }, ...board.map((e) => h('div', { class: 'board-entry' },
            h('div', { class: 'b-title' }, e.kind === 'dead_end' ? '✕ ' : '• ', e.title ?? e.entryId ?? ''),
            h('div', { class: 'b-content' }, e.content ?? '')))) : null)
        root.append(card)
      }
    }
    if (!rBg.ok) root.append(h('div', { class: 'error-box' }, rpcError(rBg, '/background')))
    else {
      const jobs = Array.isArray(rBg.data?.jobs) ? rBg.data.jobs : []
      if (jobs.some((j) => j.relay && ['queued', 'running', 'blocked'].includes(j.status))) scheduleBackgroundRefresh()
      else if (backgroundRefreshTimer) { clearTimeout(backgroundRefreshTimer); backgroundRefreshTimer = 0 }
      let backgroundBody
      if (jobs.length === 0) backgroundBody = h('div', { class: 'empty' }, '没有后台作业')
      else {
        const jobRows = jobs.map((j) => {
          const tone = j.status === 'blocked' || j.status === 'interrupted' ? 'warn' : j.status === 'running' || j.status === 'queued' ? 'cyan' : 'muted'
          const relay = j.relay && typeof j.relay === 'object' ? j.relay : null
          const triggerLabels = {
            'subgoal-verified': '阶段收敛',
            'branch-falsified': '分支证伪',
            'loop-poisoned': '循环止损',
            'compaction-pressure': '上下文压缩压力',
          }
          const buttons = []
          if (j.status === 'blocked' || j.status === 'interrupted' || j.status === 'paused') {
            buttons.push(btn('恢复', 'small primary', async () => {
              const res = await mutate('bg.resume', { jobId: j.jobId, ...(j.actionCard ? { approveActionCard: true } : {}) })
              if (res.ok) {
                S.stats.mutations += 1
                if (j.actionCard && S.cards.delete(j.actionCard.cardId)) updateCardsBadge()
                toast('ok', res.receipt || '已恢复')
                void refreshPanel()
              } else toast('err', rpcError(res, 'bg.resume'))
            }))
          }
          if (['running', 'queued', 'blocked', 'interrupted', 'paused'].includes(j.status)) {
            buttons.push(btn('取消', 'small danger', async () => {
              if (!await confirmDialog('取消后台作业', j.prompt ?? j.jobId ?? '', '确认取消')) return
              const res = await mutate('bg.cancel', { jobId: j.jobId })
              if (res.ok) { S.stats.mutations += 1; toast('ok', res.receipt || '已取消'); void refreshPanel() } else toast('err', rpcError(res, 'bg.cancel'))
            }))
          }
          return h('div', { class: 'job-row' },
            h('span', { class: `tag tone-${tone}` }, j.status ?? '—'),
            h('div', { class: 'prompt', title: j.prompt ?? j.jobId },
              h('div', null, `${j.prompt ?? j.jobId ?? ''}${j.actionCard ? ` — 阻塞：${j.actionCard.tool ?? 'tool'} · ${j.actionCard.reason ?? ''}` : ''}`),
              j.summary ? h('div', { class: 'job-summary' }, j.summary) : null,
              relay ? h('div', { class: 'relay-progress' },
                h('div', { class: 'row wrap' },
                  h('span', { class: 'tag tone-cyan plain' }, '长程接力'),
                  h('span', { class: 'mono-label' }, `接力棒次 ${relay.currentEpoch ?? '—'} / ${relay.maxEpochs ?? '—'}`),
                  h('span', { class: 'mono-label' }, `已完成里程碑 ${Array.isArray(relay.completedMilestones) ? relay.completedMilestones.length : 0}`)),
                relay.lastTrigger ? h('div', { class: 'relay-meta' }, `上次接续原因 · ${triggerLabels[relay.lastTrigger] ?? relay.lastTrigger}`) : null,
                relay.nextAction ? h('div', { class: 'relay-next' }, `下一步 · ${relay.nextAction}`) : null,
                Number(relay.artifactCount) > 0 || Number(relay.tombstoneCount) > 0
                  ? h('div', { class: 'relay-meta' }, `产物 ${Number(relay.artifactCount) || 0} · 失败记录 ${Number(relay.tombstoneCount) || 0}`) : null,
                Array.isArray(relay.completedMilestones) && relay.completedMilestones.length > 0
                  ? h('div', { class: 'relay-meta' }, `最近里程碑 · ${relay.completedMilestones.slice(-2).map((m) => truncate(String(m), 120)).join(' · ')}`) : null) : null),
            h('div', { class: 'job-actions' }, ...buttons))
        })
        backgroundBody = h('div', null, ...jobRows)
      }
      root.append(cardEl('BACKGROUND', '后台池与动作卡', h('span', { class: 'mono-label' }, rBg.data?.hasActiveWork ? 'ACTIVE' : 'IDLE'), backgroundBody))
    }
    root.append(cardEl('BOARD', '动作卡', null, S.cards.size === 0 ? h('div', { class: 'hint' }, '没有待处理的后台动作卡') :
      h('div', { class: 'stack' }, ...Array.from(S.cards.values()).map((c) => h('div', { class: 'alert-card' },
        h('div', { class: 'name' }, `${c.tool ?? 'tool'} · ${c.reason ?? ''}`), h('p', null, `task ${c.taskId ?? '—'} · session ${c.sessionId ?? '—'}`))))))
    return root
  }

  // ================================================================ 0 · 工作区文件
  async function previewWorkspaceFile(relPath) {
    if (typeof window.voidia?.previewWorkspaceFile !== 'function') return { ok: false, error: 'preload 缺少 previewWorkspaceFile' }
    try { return await window.voidia.previewWorkspaceFile(relPath) } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
  }
  async function renderFiles(seq) {
    setTools(btn('↑ 上级', 'small ghost', () => {
      if (S.ui.filesRel === '') return
      S.ui.filesRel = S.ui.filesRel.split('/').slice(0, -1).join('/')
      S.ui.filePreview = null
      void refreshPanel()
    }))
    const listFn = window.voidia?.listWorkspace
    if (typeof listFn !== 'function') return h('div', { class: 'error-box' }, 'preload 缺少 listWorkspace')
    let listing
    try { listing = await listFn(S.ui.filesRel, S.ui.filesQuery ? { query: S.ui.filesQuery } : {}) } catch (e) { listing = { ok: false, error: String(e?.message ?? e) } }
    if (seq !== S.panelSeq) return null
    const root = h('div', { class: 'stack' })
    let input
    const form = h('form', { class: 'search-row', on: { submit: (e) => { e.preventDefault(); S.ui.filesQuery = input.value.trim(); S.ui.filesRel = ''; S.ui.filePreview = null; void refreshPanel() } } },
      h('input', { class: 'search-input', type: 'text', placeholder: '搜索工作区文件名…', value: S.ui.filesQuery }),
      btn('搜索', 'primary', () => { S.ui.filesQuery = input.value.trim(); S.ui.filesRel = ''; S.ui.filePreview = null; void refreshPanel() }),
      btn('清除', 'small ghost', () => { S.ui.filesQuery = ''; S.ui.filesRel = ''; void refreshPanel() }))
    input = form.querySelector('input')
    root.append(form)
    if (!listing.ok) { root.append(h('div', { class: 'error-box' }, listing.error || '读取工作区失败')); return root }
    const crumbs = h('div', { class: 'crumbs' }, ...(listing.breadcrumbs ?? []).flatMap((b, i) => [
      ...(i > 0 ? [h('span', null, '/')] : []),
      h('button', { type: 'button', on: { click: () => { S.ui.filesRel = b.relPath ?? ''; S.ui.filePreview = null; S.ui.filesQuery = ''; void refreshPanel() } } }, b.name ?? ''),
    ]))
    root.append(h('div', { class: 'row wrap' }, crumbs, h('span', { class: 'mono-label spacer' }, `${listing.entries?.length ?? 0} 项`)))
    const wrap = h('div', { class: 'files-wrap' })
    const left = h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('span', { class: 'card-title' }, S.ui.filesQuery ? 'SEARCH' : 'WORKSPACE'), h('span', { class: 'card-sub' }, listing.relPath || '/')),
      (listing.entries ?? []).length === 0 ? h('div', { class: 'empty' }, '空目录') : h('div', null, ...(listing.entries ?? []).map((ent) => h('button', {
        type: 'button', class: 'file-row',
        on: { click: async () => {
          if (ent.isDir) { S.ui.filesRel = ent.relPath; S.ui.filePreview = null; S.ui.filesQuery = ''; void refreshPanel(); return }
          const pv = await previewWorkspaceFile(ent.relPath)
          S.ui.filePreview = pv.ok ? { ...pv, relPath: ent.relPath } : { ok: false, relPath: ent.relPath, error: pv.error }
          S.ui.fileDirty = true
          void refreshPanel()
        } },
      },
      h('span', { class: 'kind' }, ent.isDir ? 'DIR' : String(ent.kind ?? ent.ext ?? 'FILE').slice(0, 4).toUpperCase()),
      h('span', { class: 'nm' }, ent.name),
      h('span', { class: 'sz' }, ent.isDir ? 'DIR' : fmtBytes(ent.size))))))
    wrap.append(left)
    let pv = S.ui.filePreview
    if (pv && !pv.ok) wrap.append(h('section', { class: 'card file-preview' }, h('div', { class: 'error-box' }, pv.error || '预览失败')))
    else if (pv && pv.ok) {
      const card = h('section', { class: 'card file-preview' },
        h('div', { class: 'card-head' }, h('span', { class: 'card-title' }, pv.name ?? pv.relPath ?? 'PREVIEW'), h('span', { class: 'card-sub' }, `${pv.kind ?? ''} · ${fmtBytes(pv.size)}`), h('span', { class: 'right' },
          btn('系统打开', 'small', () => { window.voidia?.openWorkspacePath?.(pv.relPath, 'open') }),
          btn('定位', 'small ghost', () => { window.voidia?.openWorkspacePath?.(pv.relPath, 'reveal') }),
          btn('关闭', 'small ghost', () => { S.ui.filePreview = null; void refreshPanel() }))),
        pv.summary ? h('div', { class: 'hint', style: 'margin-bottom:8px' }, pv.summary) : null)
      if (pv.dataUrl) card.append(h('img', { class: 'preview-image', src: pv.dataUrl, alt: pv.name ?? 'image' }))
      else if (Array.isArray(pv.table?.headers)) {
        const table = h('table', { class: 'device-table' }, h('thead', null, h('tr', null, ...pv.table.headers.map((x) => h('th', null, x)))), h('tbody', null, ...(pv.table.rows ?? []).slice(0, 20).map((row) => h('tr', null, ...row.map((cell) => h('td', null, cell))))))
        card.append(table)
      } else if (typeof pv.text === 'string') card.append(h('pre', { class: 'preview-text' }, pv.text))
      else if (pv.structure) card.append(h('pre', { class: 'preview-text' }, JSON.stringify(pv.structure, null, 2)))
      wrap.append(card)
    } else {
      wrap.append(h('section', { class: 'card file-preview' }, h('div', { class: 'empty' }, '点左侧文件预览；支持文本 / 代码 / 图片 / CSV / JSON / PDF·DOCX·XLSX 结构。')))
    }
    root.append(wrap)
    return root
  }

  // ================================================================ 面板注册表
  const PANEL_RENDERERS = {
    overview: renderOverview,
    tasks: renderTasks,
    memory: renderMemory,
    proactive: renderProactive,
    assets: renderAssets,
    devices: renderDevices,
    health: renderHealth,
    sessions: renderSessions,
    explore: renderExplore,
    files: renderFiles,
  }

  // ================================================================ 对话输入 / 附件 / 命令面板
  function currentAttachmentsLabel() {
    return S.attachments.map((a) => a.name || a.relPath || a.absPath).join('、')
  }
  function addAttachmentFiles(files) {
    let added = 0
    for (const f of files ?? []) {
      if (!f || typeof f !== 'object') continue
      const key = f.absPath || f.relPath || f.name
      if (!key || S.attachments.some((x) => (x.absPath || x.relPath || x.name) === key)) continue
      S.attachments.push(f); added++
    }
    if (added > 0) { renderAttachments(); toast('ok', `已附加 ${added} 个文件`); els.input.focus() }
    return added
  }
  function renderAttachments() {
    els.attachments.replaceChildren(...S.attachments.map((a, i) => h('div', { class: 'att-chip', title: a.relPath || a.absPath || a.name },
      h('span', { class: 'mono-label' }, String(a.kind ?? 'file').slice(0, 6).toUpperCase()),
      h('b', null, a.name || a.relPath || a.absPath),
      h('button', { type: 'button', title: '移除附件', 'aria-label': `移除 ${a.name ?? ''}`, on: { click: () => { S.attachments.splice(i, 1); renderAttachments(); syncComposer() } } }, '×'))))
    els.attachments.classList.toggle('hidden', S.attachments.length === 0)
  }
  function attachmentPrompt(items) {
    const lines = items.map((a) => {
      const target = a.absPath || a.relPath || a.name
      if (a.kind === 'image') return `- 图片：${target}（${a.width && a.height ? `${a.width}×${a.height}, ` : ''}${fmtBytes(a.size)}；请用 read_image 查看图像内容）`
      if (a.kind === 'pdf' || a.kind === 'docx' || a.kind === 'xlsx') return `- 文档：${target}（${fmtBytes(a.size)}；请用 voidia_doc_inspect 查看结构或按需解析）`
      return `- 文件：${target}（${fmtBytes(a.size)}；请用 read 查看内容）`
    })
    return `[博士附带了以下工作区文件]\n${lines.join('\n')}`
  }
  async function pickAttachments() {
    if (S.approval) return
    if (typeof window.voidia?.pickFiles !== 'function') { toast('warn', '当前环境不支持本地文件选择器'); return }
    try {
      const res = await window.voidia.pickFiles()
      if (!res || res.canceled) return
      if (Array.isArray(res.files)) addAttachmentFiles(res.files)
      if (Array.isArray(res.errors) && res.errors.length > 0) toast('warn', res.errors[0])
      else if (res.ok === false && res.error) toast('err', res.error)
    } catch (e) { toast('err', `选择文件失败：${e instanceof Error ? e.message : String(e)}`) }
  }
  function resetComposerPalette() {
    els.palette.classList.add('hidden')
    els.palette.replaceChildren()
    paletteItems = []
    paletteSel = 0
  }
  let paletteItems = []
  let paletteSel = 0
  function renderPalette() {
    const v = els.input.value
    const open = v.startsWith('/') && !/\s/.test(v)
    paletteItems = open ? COMMANDS.filter((c) => c.cmd.startsWith(v)) : []
    if (paletteItems.length === 0) { resetComposerPalette(); return }
    paletteSel = Math.max(0, Math.min(paletteSel, paletteItems.length - 1))
    els.palette.replaceChildren(...paletteItems.map((c, i) => h('button', {
      type: 'button', class: `palette-item${i === paletteSel ? ' sel' : ''}`, role: 'option',
      on: { mousedown: (e) => { e.preventDefault(); pickCommand(i) } },
    }, h('b', null, c.cmd), h('span', { class: 'args' }, c.args ?? ''), h('span', { class: 'desc' }, c.desc))))
    els.palette.classList.remove('hidden')
  }
  function pickCommand(i) {
    const c = paletteItems[i]
    if (!c) return
    if (c.args === undefined) { els.input.value = ''; resetComposerPalette(); sendText(c.cmd); return }
    els.input.value = `${c.cmd} `
    resetComposerPalette()
    autosize(); syncComposer(); els.input.focus()
  }
  function autosize() {
    els.input.style.height = 'auto'
    els.input.style.height = `${Math.min(190, Math.max(27, els.input.scrollHeight))}px`
  }
  function syncComposer() {
    const blocked = S.approval !== null
    els.input.disabled = blocked
    if (els.attachBtn) els.attachBtn.disabled = blocked || S.link !== 'up'
    const text = els.input.value.trim()
    const canAbort = S.busy && text === '' && S.attachments.length === 0
    els.sendBtn.classList.toggle('abort', canAbort)
    els.sendBtn.title = canAbort ? '中止当前回合' : '发送 (Enter)'
    els.sendBtn.disabled = S.link !== 'up' || blocked || (!canAbort && text === '' && S.attachments.length === 0)
    els.charCount.textContent = text === '' ? '' : `${text.length} 字`
  }
  function abortTurn() {
    if (S.link !== 'up') { toast('warn', '未接入服务端'); return }
    if (typeof window.voidia?.abort === 'function') window.voidia.abort()
    else window.voidia?.send?.('/abort')
    pushEvent('已请求中止当前回合', 'warn')
  }
  function sendCommand(cmd) {
    if (S.link !== 'up') { toast('warn', '未接入服务端'); return false }
    if (S.approval) { toast('warn', '正在等待审批，处理完再操作'); return false }
    pushEvent(`⌘ ${cmd}`, 'cmd')
    try { window.voidia.send(cmd) } catch (e) { toast('err', String(e?.message ?? e)); return false }
    return true
  }
  function sendText(raw) {
    const text = String(raw ?? els.input.value).trim()
    const attached = S.attachments.slice()
    if (text === '' && attached.length === 0) return
    if (S.link !== 'up') { toast('warn', '未接入服务端，消息未发送'); return }
    if (S.approval) { toast('warn', '正在等待审批，处理完再操作'); return }
    if (text === '/abort') { els.input.value = ''; resetComposerPalette(); autosize(); abortTurn(); return }
    if (text.startsWith('/')) {
      els.input.value = ''
      resetComposerPalette()
      autosize(); syncComposer()
      sendCommand(text)
      return
    }
    const wire = attached.length > 0
      ? `${attachmentPrompt(attached)}\n\n${text || '请查看以上附带文件。'}`
      : text
    pushItem({ type: 'user', text: text || '（已附带文件）' })
    S.busy = true
    S.attachments = []
    renderAttachments()
    els.input.value = ''
    resetComposerPalette()
    autosize(); updateTopbar()
    try {
      window.voidia.send(wire, attached.length > 0 ? attached.map((a) => ({ path: a.absPath || a.relPath || a.name, kind: a.kind || 'file', ...(a.name ? { name: a.name } : {}), ...(a.mimeType ? { mimeType: a.mimeType } : {}) })) : undefined)
    } catch (e) { toast('err', String(e?.message ?? e)) }
    if (S.history[S.history.length - 1] !== text) S.history.push(text)
    S.histIdx = -1
    els.stream.scrollTop = els.stream.scrollHeight
  }

  // ================================================================ 推送总线
  function updateCardsBadge() {
    const tab = els.tabs.querySelector('button[data-panel="explore"]')
    if (!tab) return
    let dot = tab.querySelector('.dot-badge')
    if (S.cards.size > 0) {
      if (!dot) { dot = h('i', { class: 'dot-badge' }); tab.append(dot) }
    } else if (dot) dot.remove()
  }
  function onPush(p) {
    if (!p || typeof p !== 'object') return
    switch (p.type) {
      case 'link': {
        const wasUp = S.link === 'up'
        S.link = p.state
        S.linkMessage = p.message ?? ''
        if (p.state !== 'up') S.busy = false
        updateTopbar()
        if (p.state === 'up') {
          setBanner('')
          if (!wasUp) void bootstrap()
        } else if (p.state === 'retry') {
          setBanner(`服务端未接入：${p.message ?? '连接失败'} · ${Math.ceil((p.delayMs ?? 1000) / 1000)}s 后重试`)
        } else if (p.state === 'busy') {
          setBanner(`${p.message ?? '服务端已有其他客户端连接'} · 稍后重试`)
        } else if (p.state === 'down') {
          setBanner(p.message ?? '与服务端的连接已断开')
        }
        return
      }
      case 'status': {
        S.phase = p.phase ?? 'idle'
        if (S.phase === 'idle') S.busy = false
        if (S.phase === 'running') S.busy = true
        updateTopbar()
        syncComposer()
        return
      }
      case 'event': {
        if (p.kind === 'delta') { appendDelta(p.text); return }
        if (p.kind === 'host') { pushEvent(String(p.text ?? '').replace(/\n$/, ''), 'host'); return }
        if (p.kind === 'turn-end') { turnEnd(); return }
        return
      }
      case 'tool': { handleTool(p); return }
      case 'approval.request': { showApproval(p); return }
      case 'approval.resolved': {
        if (S.approval && (!p.callId || S.approval.callId === p.callId || S.approval.approvalId === p.approvalId)) {
          stopApprovalTicker()
          S.approval = null
          if (els.approvalRoot) els.approvalRoot.replaceChildren()
          if (S.phase === 'awaiting-approval') S.phase = 'idle'
          updateTopbar()
          syncComposer()
        }
        return
      }
      case 'query.result':
      case 'owner/mutate.result': { settleRpc(p); return }
      case 'state/patch': {
        if (p.receipt) addReceipt(p.domain, p.receipt)
        if (p.domain === 'proactive' && Array.isArray(p.patch?.notes)) {
          for (const n of p.patch.notes) if (n?.noteId) S.unlockedNotes.set(n.noteId, n)
        }
        if (p.domain === 'persona' && typeof p.patch?.active === 'string') S.persona.active = p.patch.active
        schedulePanelRefresh(180)
        return
      }
      case 'action.card': {
        S.cards.set(p.cardId ?? `${Date.now()}`, p)
        updateCardsBadge()
        pushEvent(`后台动作卡 [${p.taskId ?? '—'}] ${p.tool ?? ''}：${p.reason ?? ''}`, 'warn')
        toast('warn', `后台任务受阻：${p.tool ?? '动作卡'}`)
        schedulePanelRefresh(160)
        return
      }
      case 'run.progress': {
        if (p.runId) S.runProgress.set(p.runId, p)
        if (S.panel === 'explore') schedulePanelRefresh(200)
        return
      }
      case 'voice.state': return
      case 'desktop-action': {
        if (p.action === 'switch-persona' && (p.preset === 'voidia' || p.preset === 'priestess')) void switchPersona(p.preset)
        else if (p.action === 'open-panel' && typeof p.panel === 'string') openPanel(p.panel)
        return
      }
      case 'desktop-notice': {
        const level = p.level === 'err' ? 'err' : p.level === 'ok' ? 'ok' : 'warn'
        toast(level, p.message ?? '')
        pushEvent(p.message ?? '', level)
        return
      }
      case 'error': { handleErrorPush(p); return }
      default: return
    }
  }

  // ================================================================ 启动同步 / 人格
  let bootstrapBusy = false
  async function bootstrap() {
    if (bootstrapBusy) return
    bootstrapBusy = true
    try {
      const [rp, rm, rs, rt] = await Promise.all([query('persona'), query('model'), query('sandbox'), query('tasks')])
      if (rp.ok && rp.data) {
        S.persona = {
          active: rp.data.active ?? null,
          presets: Array.isArray(rp.data.presets) ? rp.data.presets : [],
          channels: rp.data.channels && typeof rp.data.channels === 'object' ? { ...rp.data.channels } : {},
          currentSessionId: rp.data.currentSessionId ?? null,
        }
        if (rp.data.currentSessionId) S.sessionId = rp.data.currentSessionId
        if (rp.data.active === 'voidia' || rp.data.active === 'priestess') {
          if (S.view !== rp.data.active) applyView(rp.data.active, { chrome: true })
        }
      }
      if (rm.ok) S.model = rm.data
      if (rs.ok) S.sandbox = rs.data
      if (rt.ok) setTasksData(rt.data)
      updateTopbar()
      renderStream()
      await refreshPanel({ loading: true })
      if (S.xray.open) void refreshXray()
    } finally { bootstrapBusy = false }
  }
  async function switchPersona(target) {
    if (target !== 'voidia' && target !== 'priestess') return
    if (target === S.view) return
    if (S.approval) { toast('warn', '请先处理审批'); return }
    if (S.busy) { toast('warn', '正在运行回合，等这一轮结束再切换人格'); return }
    if (S.link !== 'up') { toast('warn', '未接入服务端'); return }
    const res = await mutate('persona.switch', { preset: target })
    if (!res.ok) { toast('err', rpcError(res, 'persona.switch')); return }
    S.stats.mutations += 1
    if (res.data && typeof res.data === 'object') {
      if (res.data.active === 'voidia' || res.data.active === 'priestess') S.persona.active = res.data.active
      if (res.data.channels && typeof res.data.channels === 'object') S.persona.channels = res.data.channels
      if (typeof res.data.sessionId === 'string' && res.data.sessionId !== '') S.sessionId = res.data.sessionId
    }
    S.persona.active = target
    S.ui.transcript = null
    applyView(target)
    if (res.receipt) pushEvent(res.receipt, 'ok')
    updateTopbar()
    try { window.voidia?.chrome?.(CHROME[target]) } catch { /* ignore */ }
    await refreshPanel({ loading: false })
    if (S.xray.open) void refreshXray()
  }

  // ================================================================ 启动 UI
  function drawMark(canvas, color) {
    if (!canvas || !canvas.getContext) return
    const ctx = canvas.getContext('2d')
    const w = canvas.width
    const cell = Math.max(1, Math.floor(w / 7))
    const off = Math.floor((w - cell * 7) / 2)
    ctx.clearRect(0, 0, w, w)
    const rows = ['..###..', '.#####.', '##.#.##', '###o###', '##.#.##', '.#####.', '..###..']
    for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
      const ch = rows[y][x]
      if (ch !== '#' && ch !== 'o') continue
      ctx.fillStyle = ch === 'o' ? '#ff5a1f' : color
      ctx.fillRect(off + x * cell, off + y * cell, cell, cell)
    }
  }
  function buildTabs() {
    els.tabs.replaceChildren(...NAV.map((n) => {
      const num = h('span', { class: 'n', 'aria-hidden': 'true' })
      if (M) num.innerHTML = M.pixelDigitsSvg(n.num)
      return h('button', {
        type: 'button', class: `tab${n.id === S.panel ? ' on' : ''}`, 'data-panel': n.id, title: `${n.label}（Ctrl+${n.key}）`,
        on: { click: () => openPanel(n.id) },
      }, num, h('span', { class: 'tab-label' }, n.label))
    }))
  }
  function setInputHistory(dir) {
    if (S.history.length === 0) return
    if (S.histIdx === -1) S.histIdx = S.history.length
    S.histIdx = Math.max(0, Math.min(S.history.length, S.histIdx + dir))
    els.input.value = S.histIdx >= S.history.length ? '' : S.history[S.histIdx]
    autosize(); syncComposer(); renderPalette()
  }
  const COMMS_WIDTH_KEY = 'voidia.grid.commsWidth'
  function clampCommsWidth(w) {
    const shellW = els.shell?.clientWidth ?? window.innerWidth
    const maxW = Math.max(360, shellW - 7 - 420)
    return Math.max(340, Math.min(maxW, Math.round(Number(w) || maxW)))
  }
  function applyCommsWidth(w, save = true) {
    const n = clampCommsWidth(w)
    document.documentElement.style.setProperty('--comms-w', `${n}px`)
    if (save) { try { localStorage.setItem(COMMS_WIDTH_KEY, String(n)) } catch { /* ignore */ } }
  }
  function resetCommsWidth() {
    document.documentElement.style.removeProperty('--comms-w')
    try { localStorage.removeItem(COMMS_WIDTH_KEY) } catch { /* ignore */ }
  }
  function setChatWide(wide) {
    S.chatWide = wide === true
    els.shell?.classList.toggle('chat-max', S.chatWide)
    if (els.chatWide) {
      const wideIcon = $('chatWideIcon')
      if (wideIcon && M) wideIcon.innerHTML = M.pixelSvg(S.chatWide ? 'collapse' : 'expand')
      els.chatWide.setAttribute('aria-pressed', String(S.chatWide))
      els.chatWide.setAttribute('aria-label', S.chatWide ? '恢复分栏' : '展开对话栏')
      els.chatWide.title = S.chatWide ? '恢复分栏 (Ctrl+\\)' : '展开对话栏 (Ctrl+\\)'
    }
    if (S.chatWide) setTimeout(() => { try { els.input.focus() } catch { /* ignore */ } }, 20)
  }
  function initChatResize() {
    const divider = els.chatDivider
    if (!divider) return
    let drag = null
    divider.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || window.innerWidth <= 900) return
      drag = { pointerId: e.pointerId, startX: e.clientX, startW: els.comms.getBoundingClientRect().width }
      try { divider.setPointerCapture(e.pointerId) } catch { /* ignore */ }
      document.body.classList.add('chat-resizing')
      e.preventDefault()
    })
    divider.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.pointerId) return
      applyCommsWidth(drag.startW + (drag.startX - e.clientX), false)
    })
    const endDrag = (e) => {
      if (!drag) return
      drag = null
      document.body.classList.remove('chat-resizing')
      try { divider.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
      const current = document.documentElement.style.getPropertyValue('--comms-w')
      if (current) { try { localStorage.setItem(COMMS_WIDTH_KEY, String(clampCommsWidth(parseFloat(current)))) } catch { /* ignore */ } }
    }
    divider.addEventListener('pointerup', endDrag)
    divider.addEventListener('pointercancel', endDrag)
    divider.addEventListener('dblclick', resetCommsWidth)
    divider.addEventListener('keydown', (e) => {
      const current = els.comms.getBoundingClientRect().width
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault()
        applyCommsWidth(current + (e.key === 'ArrowLeft' ? 24 : -24))
      } else if (e.key === 'Home' || e.key === 'Enter') {
        e.preventDefault(); resetCommsWidth()
      }
    })
    try {
      const saved = Number(localStorage.getItem(COMMS_WIDTH_KEY))
      if (Number.isFinite(saved) && saved > 0) applyCommsWidth(saved, false)
    } catch { /* ignore */ }
    window.addEventListener('resize', () => {
      const current = document.documentElement.style.getPropertyValue('--comms-w')
      if (current.trim()) applyCommsWidth(parseFloat(current), false)
    })
  }
  function init() {
    const paintSlot = (id, name) => {
      const slot = $(id)
      if (slot && M) slot.innerHTML = M.pixelSvg(name)
    }
    paintSlot('xrayIcon', 'xray'); paintSlot('chatWideIcon', 'expand')
    paintSlot('newSessionIcon', 'plus'); paintSlot('abortIcon', 'stop')
    paintSlot('attachIcon', 'attach'); paintSlot('sendIcon', 'send')
    paintSlot('xrayRefreshIcon', 'refresh'); paintSlot('xrayCloseIcon', 'close')
    if (M) {
      frameLoader = M.createFrameLoader($('frameLoader'), { stepMs: 18 })
      M.bindHalftoneHover(document, { upMs: 55, downMs: 45 })
    }
    drawMark(els.brandMark, '#141817')
    drawMark(els.avatarMark, '#141817')
    buildTabs()
    updateStageHead()
    updateTopbar()
    renderStream()

    for (const b of document.querySelectorAll('.persona-switch [data-view]')) {
      b.addEventListener('click', () => void switchPersona(b.dataset.view))
    }
    els.xrayBtn?.addEventListener('click', () => setXrayOpen(!S.xray.open))
    els.xrayClose?.addEventListener('click', () => setXrayOpen(false))
    els.xrayRefresh?.addEventListener('click', () => void refreshXray())
    els.chatWide?.addEventListener('click', () => setChatWide(!S.chatWide))
    initChatResize()
    els.newSession.addEventListener('click', () => sendCommand('/new'))
    els.abortBtn.addEventListener('click', () => abortTurn())
    els.attachBtn.addEventListener('click', () => void pickAttachments())
    els.sendBtn.addEventListener('click', () => {
      if (els.sendBtn.classList.contains('abort')) abortTurn()
      else sendText()
    })
    els.input.addEventListener('input', () => { autosize(); paletteSel = 0; renderPalette(); syncComposer() })
    els.input.addEventListener('keydown', (e) => {
      const palVisible = !els.palette.classList.contains('hidden') && paletteItems.length > 0
      if (e.isComposing) return
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        if (palVisible) pickCommand(paletteSel)
        else sendText()
      } else if (e.key === 'Tab' && palVisible) { e.preventDefault(); pickCommand(paletteSel) }
      else if (e.key === 'ArrowDown' && palVisible) { e.preventDefault(); paletteSel = (paletteSel + 1) % paletteItems.length; renderPalette() }
      else if (e.key === 'ArrowUp' && palVisible) { e.preventDefault(); paletteSel = (paletteSel - 1 + paletteItems.length) % paletteItems.length; renderPalette() }
      else if (e.key === 'ArrowUp' && !palVisible && els.input.selectionStart === 0) { e.preventDefault(); setInputHistory(-1) }
      else if (e.key === 'ArrowDown' && !palVisible) { e.preventDefault(); setInputHistory(1) }
      else if (e.key === 'Escape') { resetComposerPalette() }
    })
    document.addEventListener('keydown', (e) => {
      if (activeModal) return
      if (S.approval && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (e.key === 'y' || e.key === 'Y') { e.preventDefault(); settleApproval(true); return }
        if (e.key === 'n' || e.key === 'N') { e.preventDefault(); settleApproval(false); return }
      }
      if (e.key === 'Escape' && S.xray.open && !S.approval) { e.preventDefault(); setXrayOpen(false); return }
      if (e.key === 'F5') { e.preventDefault(); void refreshPanel(); return }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === '\\' || e.key === '|')) { e.preventDefault(); setChatWide(!S.chatWide); return }
      if (e.ctrlKey && e.shiftKey && (e.key === 'p' || e.key === 'P')) { e.preventDefault(); void switchPersona(S.view === 'voidia' ? 'priestess' : 'voidia'); return }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && ((e.key >= '1' && e.key <= '9') || e.key === '0')) {
        const idx = e.key === '0' ? 9 : Number(e.key) - 1
        const nav = NAV[idx]
        if (nav) { e.preventDefault(); openPanel(nav.id) }
      }
      if (e.key === 'Escape') resetComposerPalette()
    })
    const commsEl = document.querySelector('.comms')
    if (commsEl) {
      commsEl.addEventListener('dragover', (e) => { if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) e.preventDefault() })
      commsEl.addEventListener('drop', async (e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
        e.preventDefault()
        if (S.approval) return
        const paths = Array.from(e.dataTransfer.files ?? []).map((f) => window.voidia?.getPathForFile?.(f) || f.path || '').filter(Boolean)
        if (paths.length === 0 || typeof window.voidia?.stageFiles !== 'function') { toast('warn', '无法读取拖入文件路径'); return }
        try {
          const res = await window.voidia.stageFiles(paths, {})
          if (Array.isArray(res?.files)) addAttachmentFiles(res.files)
          if (Array.isArray(res?.errors) && res.errors.length > 0) toast('warn', res.errors[0])
          else if (res?.ok === false && res.error) toast('err', res.error)
        } catch (err) { toast('err', `拖入文件失败：${err instanceof Error ? err.message : String(err)}`) }
      })
    }
    setInterval(() => { els.clock.textContent = fmtClock().slice(0, 5) }, 5000)

    if (window.voidia && typeof window.voidia.onPush === 'function') {
      window.voidia.onPush(onPush)
      try { window.voidia.ready() } catch { /* ignore */ }
    } else {
      setBanner('preload 未加载：无法连接 VOIDIA 所有者通道')
    }
    try { window.voidia?.chrome?.(CHROME[S.view]) } catch { /* ignore */ }
  }

  // 供测试/调试使用的只读入口（不暴露到 DOM）
  window.__VOIDIA_PIXEL__ = {
    state: S, nav: NAV, openPanel, refreshPanel, sendText, sendCommand,
    setXrayOpen, refreshXray, openProvenance, openUndoDialog, renderApproval,
    motion: M,
    getLoaderState: () => frameLoader?.snapshot?.() ?? null,
    restartLoader: () => frameLoader?.start?.(),
    completeLoader: () => frameLoader?.complete?.(),
    replayCharts: () => M?.replayCharts?.(els.panel),
    getDissolveState: () => M?.activeDissolveSnapshot?.() ?? null,
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true })
  else init()
})()
