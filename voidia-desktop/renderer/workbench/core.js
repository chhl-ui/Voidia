/**
 * 玻璃盒工作台 · 核心层：状态、RPC（query / owner/mutate 按 id 配对）、对话流、输入框、浮层。
 *
 * 只经 window.voidia（preload 暴露）与主进程通信，拿不到 Node。
 * 全局命名空间 window.WB；panels.js / boot.js / app.js 都挂在它上面。
 *
 * 纪律（与 voidia-system 所有者通道对齐）：
 * - 读：query（只读、任意相位可查）；写：优先 owner/mutate（固定 owner actor、零 Token、
 *   落库即广播 state/patch，并在下一轮把 [owner-ui] 回执注入模型上下文）；
 *   没有直操入口的写（遗忘、更正、切会话、沙箱档位）继续发 / 命令。
 * - 「运行中」由客户端推断：服务端只推 idle / awaiting-approval。
 * - 审批期内输入禁用（服务端会拒 prompt，不入队）。
 */
'use strict'

;(() => {
  const $ = (id) => document.getElementById(id)
  const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches

  /** el('div.cls.cls2', {attrs}, ...children) —— 字符串子节点一律 textContent，绝不 innerHTML。 */
  function h(spec, attrs, ...kids) {
    const [tag, ...cls] = spec.split('.')
    const n = document.createElement(tag || 'div')
    if (cls.length > 0) n.className = cls.join(' ')
    if (attrs !== null && attrs !== undefined && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
      kids.unshift(attrs)
    } else if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue
        if (k === 'on') for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn)
        else if (k === 'style') n.style.cssText = v
        else if (k === 'dataset') Object.assign(n.dataset, v)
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
  function restart(node, cls) { if (REDUCED) return; node.classList.remove(cls); void node.offsetWidth; node.classList.add(cls) }

  // ================================================================ 状态

  const S = {
    link: 'connecting',
    linkedAt: 0,
    serverPhase: 'idle',
    busy: false,
    approval: null,
    view: 'voidia',
    persona: { active: null, presets: [], channels: {}, available: 'unknown' },
    sandbox: null,
    model: {
      profile: 'deepseek',
      profileLabel: 'DeepSeek 官方（1M 上下文）',
      contextWindow: 1_000_000,
      model: 'deepseek-chat',
      reasoningEffort: 'high',
      needsRestart: false,
      routing: null,
      profiles: [
        { id: 'deepseek', label: 'DeepSeek 官方（1M 上下文）', model: '', contextWindow: 1_000_000 },
        { id: 'strata', label: '本地 Strata · Qwen4-35B-A3B（512K · q4_0 KV · MTP）', model: 'qwen4-35b-a3b-ud-q4_k_xl', contextWindow: 524_288 },
      ],
    },
    sessionId: null,
    boundTask: null,
    stats: { turns: 0, tools: 0, mutations: 0 },
    receipts: [],
    cards: new Map(),
    runProgress: new Map(),
    lastSeq: 0,
    pins: [],
    attachments: [],
    continuity: null,
    layout: { compWidth: null, focusChat: false, railCollapsed: false },
  }

  /** 极简事件总线：panels 订阅 patch / link / turn-end，按需重绘。 */
  const bus = new Map()
  function on(name, fn) { (bus.get(name) ?? bus.set(name, new Set()).get(name)).add(fn); return () => bus.get(name).delete(fn) }
  function emit(name, payload) { for (const fn of bus.get(name) ?? []) { try { fn(payload) } catch (e) { console.error(e) } } }

  // ================================================================ RPC：query / owner/mutate 按 id 配对

  const QUERY_TIMEOUT = 5000
  const MUTATE_TIMEOUT = 12000
  const EVOLUTION_REFLECT_TIMEOUT = 90_000
  const KB_INGEST_TIMEOUT = 300_000
  const rpc = { seq: 0, pending: new Map(), querySupported: 'unknown', mutateSupported: 'unknown' }

  function nextId(prefix) { return `${prefix}${++rpc.seq}-${Date.now().toString(36)}` }

  function settleAll(kind, result) {
    for (const [id, p] of rpc.pending) {
      if (p.kind !== kind) continue
      clearTimeout(p.timer)
      rpc.pending.delete(id)
      p.resolve(result)
    }
  }

  /** @returns {Promise<{ok:true,data:any}|{ok:false,code:string,message:string}>} */
  function query(what, args) {
    if (S.link !== 'up') return Promise.resolve({ ok: false, code: 'offline', message: '未接入服务端' })
    if (rpc.querySupported === 'no') return Promise.resolve({ ok: false, code: 'unsupported', message: '服务端未实装只读查询（query）' })
    const id = nextId('q')
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        rpc.pending.delete(id)
        resolve({ ok: false, code: 'timeout', message: `查询 ${what} 超时` })
      }, QUERY_TIMEOUT)
      rpc.pending.set(id, { kind: 'query', resolve, timer })
      window.voidia.query(id, what, args)
    })
  }

  /** @returns {Promise<{ok:true,data:any,receipt:string}|{ok:false,code:string,message:string}>} */
  function mutateRaw(op, args) {
    if (S.link !== 'up') return Promise.resolve({ ok: false, code: 'offline', message: '未接入服务端' })
    const id = nextId('m')
    const timeoutMs = op === 'kb.ingest'
      ? KB_INGEST_TIMEOUT
      : (op === 'evolution.reflect' || op === 'l3.draft')
        ? EVOLUTION_REFLECT_TIMEOUT
        : MUTATE_TIMEOUT
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        rpc.pending.delete(id)
        resolve({ ok: false, code: 'timeout', message: `直操 ${op} 未在 ${timeoutMs / 1000}s 内回执` })
      }, timeoutMs)
      rpc.pending.set(id, { kind: 'mutate', resolve, timer })
      window.voidia.mutate(id, op, args)
    })
  }

  const MUTATE_ERR = { 'bad-request': '请求无效', unavailable: '服务端未配置', conflict: '状态已变化', forbidden: '无权执行', internal: '服务端内部错误', offline: '未接入', timeout: '超时' }

  /**
   * 直操入口：发 owner/mutate，失败时弹出原因；conflict 时触发刷新（别人/模型刚改过这条记录）。
   * 成功的回执由 state/patch 推送统一呈现（patch 先于 result 到达），这里不重复弹。
   */
  async function mutate(op, args, opts = {}) {
    if (S.approval !== null) { toast('warn', '正在等待审批，处理完再操作'); return { ok: false, code: 'busy' } }
    const r = await mutateRaw(op, args)
    if (r.ok) {
      rpc.mutateSupported = 'yes'
      S.stats.mutations += 1
      if (opts.quiet !== true && r.receipt && !recentReceipt(r.receipt)) toast('ok', r.receipt)
    } else {
      toast(r.code === 'conflict' ? 'warn' : 'err', `${MUTATE_ERR[r.code] ?? r.code}：${r.message}`)
      if (r.code === 'conflict' || r.code === 'bad-request') emit('refresh')
    }
    return r
  }

  function recentReceipt(text) {
    const last = S.receipts.at(-1)
    return last !== undefined && last.receipt === text && Date.now() - last.at < 3000
  }

  function settleRpc(push) {
    const p = rpc.pending.get(push.id)
    if (p === undefined) return
    rpc.pending.delete(push.id)
    clearTimeout(p.timer)
    if (push.type === 'query.result') rpc.querySupported = 'yes'
    if (push.ok) p.resolve({ ok: true, data: push.data, receipt: push.receipt })
    else p.resolve({ ok: false, code: push.error?.code ?? 'internal', message: push.error?.message ?? '失败' })
  }

  /** 旧服务端对未知请求回无 id 的 bad-request：有查询在等时认作「不支持 query」。 */
  function absorbBadRequest() {
    const waitingQuery = [...rpc.pending.values()].some((p) => p.kind === 'query')
    if (rpc.querySupported === 'yes' || !waitingQuery) return false
    rpc.querySupported = 'no'
    settleAll('query', { ok: false, code: 'unsupported', message: '服务端未实装只读查询（query）' })
    return true
  }

  function resetRpc() {
    rpc.querySupported = 'unknown'
    settleAll('query', { ok: false, code: 'offline', message: '链路已重置' })
    settleAll('mutate', { ok: false, code: 'offline', message: '链路已重置' })
  }

  // ================================================================ 布局引擎（分栏拖拽 / 聚焦对话 / 折叠侧栏）

  const LAYOUT_KEY = 'voidia.workbench.layout.v1'

  function loadLayout() {
    try {
      const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null')
      if (raw && typeof raw === 'object') {
        if (typeof raw.compWidth === 'number' && Number.isFinite(raw.compWidth) && raw.compWidth >= 380 && raw.compWidth <= 1100) {
          S.layout.compWidth = Math.round(raw.compWidth)
        }
        if (typeof raw.focusChat === 'boolean') S.layout.focusChat = raw.focusChat
        if (typeof raw.railCollapsed === 'boolean') S.layout.railCollapsed = raw.railCollapsed
      }
    } catch { /* localStorage 不可用时使用默认比例 */ }
  }

  function saveLayout() {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(S.layout)) } catch { /* ignore */ }
  }

  function applyLayout() {
    if (S.layout.compWidth !== null) {
      document.documentElement.style.setProperty('--comp-w', `${S.layout.compWidth}px`)
    } else {
      document.documentElement.style.removeProperty('--comp-w')
    }
    if (S.layout.focusChat) document.body.dataset.focus = 'chat'
    else delete document.body.dataset.focus

    if (S.layout.railCollapsed) document.body.dataset.rail = 'compact'
    else delete document.body.dataset.rail

    const focusBtn = $('btn-focus')
    if (focusBtn) {
      focusBtn.classList.toggle('on', S.layout.focusChat)
      focusBtn.title = S.layout.focusChat ? '恢复战术台分栏（Ctrl+\\）' : '聚焦宽屏对话（Ctrl+\\）'
    }
    const railToggle = $('rail-toggle')
    if (railToggle) {
      railToggle.title = S.layout.railCollapsed ? '展开目录栏' : '折叠目录栏'
    }
  }

  function toggleFocusChat(force) {
    S.layout.focusChat = typeof force === 'boolean' ? force : !S.layout.focusChat
    if (!S.layout.focusChat) closeDrawer()
    applyLayout()
    saveLayout()
    emit('layout', S.layout)
  }

  function toggleRailCollapsed(force) {
    S.layout.railCollapsed = typeof force === 'boolean' ? force : !S.layout.railCollapsed
    applyLayout()
    saveLayout()
    emit('layout', S.layout)
  }

  loadLayout()
  applyLayout()
  $('btn-focus')?.addEventListener('click', () => toggleFocusChat())
  $('rail-toggle')?.addEventListener('click', () => toggleRailCollapsed())

  const splitterEl = $('splitter')
  if (splitterEl) {
    let dragging = false
    splitterEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || S.view === 'priestess' || S.layout.focusChat || window.innerWidth <= 1020) return
      dragging = true
      document.body.dataset.resizing = ''
      splitterEl.setPointerCapture?.(e.pointerId)
      e.preventDefault()
    })
    splitterEl.addEventListener('pointermove', (e) => {
      if (!dragging) return
      const railW = S.layout.railCollapsed ? 58 : 136
      const minComp = 380
      const maxComp = Math.max(460, window.innerWidth - railW - 340)
      const next = Math.max(minComp, Math.min(maxComp, Math.round(window.innerWidth - e.clientX)))
      S.layout.compWidth = next
      document.documentElement.style.setProperty('--comp-w', `${next}px`)
    })
    const finishDrag = () => {
      if (!dragging) return
      dragging = false
      delete document.body.dataset.resizing
      saveLayout()
    }
    splitterEl.addEventListener('pointerup', finishDrag)
    splitterEl.addEventListener('pointercancel', finishDrag)
    splitterEl.addEventListener('dblclick', () => {
      S.layout.compWidth = null
      applyLayout()
      saveLayout()
      toast('info', '对话区宽度已恢复默认比例')
    })
  }

  // ================================================================ 对话流

  const stream = $('stream')
  const jumpBtn = $('jump')
  let openMsg = null
  let activeDeck = null
  const toolEntries = new Map() // callId -> { deck, itemEl, segEl, data, startedAtMs }

  const TD = window.VOIDIAToolDeck ?? {
    KIND_META: { other: { label: '工具', code: 'TL', tone: 'other', icon: 'M12 5v14M5 12h14' } },
    inferKind: () => 'other',
    fmtDuration: (ms) => (typeof ms === 'number' ? `${Math.round(ms)}ms` : ''),
    inferLangFromPath: () => 'text',
    buildUnifiedDiff: () => ({ added: 0, removed: 0, truncated: false, lines: [] }),
    parseSummaryFields: (t) => ({ fields: [], plain: t ? [t] : [] }),
  }

  function svgPathIcon(d) {
    const NS = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    const p = document.createElementNS(NS, 'path')
    p.setAttribute('d', d)
    svg.append(p)
    return svg
  }

  function nearBottom() { return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 90 }
  function follow(wasNear) {
    if (wasNear) { stream.scrollTop = stream.scrollHeight; jumpBtn.classList.add('hidden') }
    else jumpBtn.classList.remove('hidden')
  }
  stream.addEventListener('scroll', () => { if (nearBottom()) jumpBtn.classList.add('hidden') })
  jumpBtn.addEventListener('click', () => stream.scrollTo({ top: stream.scrollHeight, behavior: REDUCED ? 'auto' : 'smooth' }))

  function streamAppend(node, { keepEmpty = false } = {}) {
    const wasNear = nearBottom()
    if (!keepEmpty) $('stream-empty')?.remove()
    stream.append(node)
    follow(wasNear)
    return node
  }

  // ---- 双人格独立频道消息流槽位（VOIDIA 战术台 / 普瑞赛斯 沉浸各自持有独立 DOM 与会话）
  const channelStreams = {
    voidia: { nodes: null, sessionId: null, scrollTop: 0, hydratedSid: null },
    priestess: { nodes: null, sessionId: null, scrollTop: 0, hydratedSid: null },
  }

  function makeChannelEmpty(view) {
    const isP = view === 'priestess'
    return h('div.stream-empty', { id: 'stream-empty' },
      h('div.se-mark', { 'aria-hidden': 'true' }),
      h('b', { id: 'greet' }, isP ? '你回来了，博士' : '欢迎回来，博士'),
      isP
        ? h('p', '普瑞赛斯独立沉浸频道 · 长期记忆与 VOIDIA 共享，当前对话流完全独立。', h('br'), '点击顶部任务胶囊或按 ', h('kbd', 'Ctrl+1..9'), ' 可随时抽屉呼出工作台。')
        : h('p', '左侧面板直接操作状态（零 Token、即时落库），右侧与 VOIDIA 对话。', h('br'), '输入 ', h('kbd', '/'), ' 打开命令，', h('kbd', 'Shift'), '+', h('kbd', 'Enter'), ' 换行，面板里的「引用」会把对象钉进下一条消息。'),
    )
  }

  function setSessionLabel(sid) {
    if (!sid) return
    S.sessionId = sid
    $('comp-session').textContent = `会话 ${sid}`
    if (channelStreams[S.view]) channelStreams[S.view].sessionId = sid
  }

  function saveChannelStream(view) {
    const slot = channelStreams[view]
    if (!slot) return
    flushMdRender()
    slot.nodes = Array.from(stream.childNodes)
    slot.scrollTop = stream.scrollTop
    if (S.sessionId) slot.sessionId = S.sessionId
  }

  function hydrateChannelTranscriptIfEmpty(view, sid) {
    const slot = channelStreams[view]
    if (!slot || !sid || slot.hydratedSid === sid || S.link !== 'up') return
    slot.hydratedSid = sid
    void query('transcript', { sessionId: sid, limit: 60 }).then((r) => {
      if (!r.ok || !Array.isArray(r.data?.turns) || r.data.turns.length === 0) return
      // 仅当仍停留在目标频道且流里尚无用户/助手消息时回放，避免覆盖刚产生的新对话
      if (S.view !== view || S.sessionId !== sid) return
      if (stream.querySelector('.msg.user, .msg.assistant') !== null) return
      for (const t of r.data.turns) {
        if (!t || (t.role !== 'user' && t.role !== 'assistant') || typeof t.text !== 'string' || t.text === '') continue
        msg(t.role, t.text)
      }
      flushMdRender()
    })
  }

  function restoreChannelStream(view, nextSessionId) {
    const slot = channelStreams[view]
    if (!slot) return
    endOpenMsg()
    activeDeck = null
    toolEntries.clear()
    const targetSid = nextSessionId || slot.sessionId || null
    if (targetSid) {
      S.sessionId = targetSid
      slot.sessionId = targetSid
      $('comp-session').textContent = `会话 ${targetSid}`
    }
    if (Array.isArray(slot.nodes) && slot.nodes.length > 0) {
      stream.replaceChildren(...slot.nodes)
      stream.scrollTop = slot.scrollTop || stream.scrollHeight
      jumpBtn.classList.toggle('hidden', nearBottom())
    } else {
      stream.replaceChildren(makeChannelEmpty(view))
      stream.scrollTop = 0
      jumpBtn.classList.add('hidden')
      if (targetSid) hydrateChannelTranscriptIfEmpty(view, targetSid)
    }
  }

  function resetCurrentChannelStream(newSessionId) {
    const view = S.view
    const slot = channelStreams[view]
    endOpenMsg()
    activeDeck = null
    toolEntries.clear()
    if (slot) {
      slot.nodes = null
      slot.scrollTop = 0
      slot.sessionId = newSessionId || null
      slot.hydratedSid = newSessionId || null
    }
    if (newSessionId) setSessionLabel(newSessionId)
    stream.replaceChildren(makeChannelEmpty(view))
    stream.scrollTop = 0
    jumpBtn.classList.add('hidden')
    S.boundTask = null
    updateCapsule()
  }

  function seedChannelSessions(channels) {
    if (!channels || typeof channels !== 'object') return
    S.persona.channels = { ...S.persona.channels, ...channels }
    for (const k of ['voidia', 'priestess']) {
      if (typeof channels[k] === 'string' && channels[k] !== '') {
        channelStreams[k].sessionId = channels[k]
      }
    }
  }

  // ---- 富文本 Markdown（由 markdown.js 提供：GFM 表格 / 代码块高亮+复制 / 原生 MathML / 嵌套列表）
  const renderMd = (src) => window.VOIDIAMarkdown
    ? window.VOIDIAMarkdown.renderMarkdown(src)
    : String(src ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  const highlightCodeHtml = (code, lang) => window.VOIDIAMarkdown?.highlightCode
    ? window.VOIDIAMarkdown.highlightCode(code, lang)
    : String(code ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  function msg(role, text, attachments = []) {
    const who = role === 'user' ? '博士' : S.view === 'priestess' ? '普瑞赛斯' : 'VOIDIA'
    const body = h('div.md')
    let attBox = null
    if (role === 'user' && Array.isArray(attachments) && attachments.length > 0) {
      attBox = h('div.msg-atts', ...attachments.map((a) => h('button.msg-att', {
        type: 'button',
        title: `点击在工作区预览：${a.relPath || a.absPath || a.name}`,
        dataset: { previewFile: a.relPath || a.absPath || '' },
      },
        a.kind === 'image' && a.previewUrl ? h('img.msg-att-thumb', { src: a.previewUrl, alt: a.name }) : h('span.msg-att-tag', (a.kind || 'file').toUpperCase()),
        h('span.msg-att-info',
          h('b', a.name || a.relPath || '附件'),
          h('small', [a.width && a.height ? `${a.width}×${a.height}` : null, fmtBytes(a.size)].filter(Boolean).join(' · ')),
        ),
      )))
    }
    const node = h(`div.msg.${role}`, h('div.msg-meta', h('b', who), h('time', fmtClock())), attBox, body)
    node._raw = ''
    node._body = body
    if (text) setMsgText(node, text)
    streamAppend(node)
    return node
  }

  /** 按消息节点合帧渲染，避免多条消息并发更新时单一全局 rAF 丢帧。 */
  let mdRaf = 0
  const dirtyMdNodes = new Set()

  function flushMdRender(targetNode) {
    const wasNear = nearBottom()
    if (targetNode !== undefined) {
      dirtyMdNodes.delete(targetNode)
      if (!targetNode.classList.contains('user')) {
        targetNode._body.innerHTML = renderMd(targetNode._raw)
      }
      follow(wasNear)
      return
    }
    if (mdRaf !== 0) { cancelAnimationFrame(mdRaf); mdRaf = 0 }
    if (dirtyMdNodes.size === 0) return
    for (const n of dirtyMdNodes) {
      if (!n.classList.contains('user')) n._body.innerHTML = renderMd(n._raw)
    }
    dirtyMdNodes.clear()
    follow(wasNear)
  }

  function setMsgText(node, text) {
    node._raw = text
    if (node.classList.contains('user')) { node._body.textContent = text; return }
    dirtyMdNodes.add(node)
    if (mdRaf !== 0) return
    mdRaf = requestAnimationFrame(() => {
      mdRaf = 0
      flushMdRender()
    })
  }

  // 事件委托：代码块/工具输出一键复制 + 外部链接安全复制（防止 Electron 窗口被外链劫持导航）
  stream.addEventListener('click', (e) => {
    const copyBtn = e.target?.closest?.('[data-copy-code], [data-copy-text]')
    if (copyBtn) {
      const direct = copyBtn.dataset.copyText
      const codeEl = direct === undefined ? copyBtn.closest('.md-code, .td-block')?.querySelector('pre > code, pre') : null
      const rawCode = direct !== undefined ? direct : (codeEl?.textContent ?? '')
      if (rawCode !== '' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(rawCode).then(() => {
          const orig = copyBtn.textContent
          copyBtn.textContent = '已复制'
          copyBtn.classList.add('copied')
          setTimeout(() => { copyBtn.textContent = orig; copyBtn.classList.remove('copied') }, 1500)
        }).catch(() => {})
      }
      return
    }
    const previewBtn = e.target?.closest?.('[data-preview-file]')
    if (previewBtn) {
      const targetPath = previewBtn.dataset.previewFile
      if (targetPath && typeof window.WB.panels?.openFile === 'function') {
        void window.WB.panels.openFile(targetPath)
      }
      return
    }
    const link = e.target?.closest?.('a.md-link[data-external-url]')
    if (link) {
      e.preventDefault()
      const url = link.dataset.externalUrl || ''
      if (url && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(url).then(() => toast('info', `已复制链接：${url}`)).catch(() => {})
      }
    }
  })

  function sysLine(kind, text, extra) {
    const node = h(`div.sys.${kind}`, h('i.sys-mark'), h('span.sys-text', text), extra ?? null, h('time', fmtClock()))
    // 宿主欢迎/连接系统行不销毁开场引导和回归态势速览卡
    return streamAppend(node, { keepEmpty: true })
  }

  // ---- 构成主义战术执行遥测盒（Tactical Tool Telemetry Deck）

  function stopDeckTimer(deck) {
    if (deck?._timer) {
      clearInterval(deck._timer)
      deck._timer = 0
    }
  }

  function refreshDeckHeader(deck) {
    const running = deck._runningCount
    const total = deck._totalCount
    const errs = deck._errCount
    deck.classList.toggle('running', running > 0)
    deck.classList.toggle('has-err', errs > 0)
    deck.classList.toggle('done', running === 0)
    const statusText = running > 0
      ? `执行中 · ${total - running}/${total}`
      : errs > 0
        ? `完成（${errs} 项异常）· ${total} 项`
        : `执行遥测 · ${total} 项完成`
    deck._titleEl.textContent = statusText
    const elapsed = running > 0
      ? Date.now() - deck._startedAtMs
      : (deck._endedAtMs ? deck._endedAtMs - deck._startedAtMs : deck._sumDurationMs)
    deck._timeEl.textContent = TD.fmtDuration(Math.max(0, elapsed))
  }

  function createToolDeck() {
    const titleEl = h('span.td-title', '执行遥测')
    const timeEl = h('span.td-elapsed.num', '0ms')
    const toggleBtn = h('button.td-toggle', { type: 'button', title: '折叠 / 展开遥测详情' }, '收起')
    const spectrumEl = h('div.td-spectrum', { 'aria-hidden': 'true' })
    const listEl = h('div.td-list')
    const head = h('div.td-head',
      h('span.td-reticle', h('i')),
      titleEl,
      spectrumEl,
      timeEl,
      toggleBtn,
    )
    const deck = h('div.tdeck.running', head, listEl)
    deck._titleEl = titleEl
    deck._timeEl = timeEl
    deck._toggleBtn = toggleBtn
    deck._spectrumEl = spectrumEl
    deck._listEl = listEl
    deck._startedAtMs = Date.now()
    deck._endedAtMs = 0
    deck._totalCount = 0
    deck._runningCount = 0
    deck._errCount = 0
    deck._sumDurationMs = 0
    deck._timer = setInterval(() => {
      if (deck._runningCount > 0) refreshDeckHeader(deck)
      else stopDeckTimer(deck)
    }, 150)

    const toggleCollapse = () => {
      const collapsed = deck.classList.toggle('collapsed')
      toggleBtn.textContent = collapsed ? '展开' : '收起'
    }
    toggleBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleCollapse() })
    head.addEventListener('click', toggleCollapse)
    return deck
  }

  function renderToolInspectorBody(entry) {
    const body = entry.bodyEl
    const d = entry.data
    const p = d.preview ?? {}
    body.replaceChildren()

    // 1) Shell 终端块：高亮真实 PowerShell 命令 + 退出码 + 输出
    if (d.kind === 'shell') {
      const cmd = p.command || d.callDetail || ''
      if (cmd) {
        const cmdCode = h('code')
        cmdCode.innerHTML = highlightCodeHtml(cmd, 'pwsh')
        body.append(h('div.td-block.td-term',
          h('div.td-block-head',
            h('span', 'POWERSHELL'),
            d.exitCode !== undefined ? h(`span.td-exit${d.exitCode === 0 ? '.ok' : '.err'}`, `EXIT ${d.exitCode}`) : null,
            h('button.td-copy', { type: 'button', dataset: { copyText: cmd } }, '复制命令'),
          ),
          h('pre', cmdCode),
        ))
      }
      if (p.output) {
        body.append(h('div.td-block.td-out',
          h('div.td-block-head',
            h('span', d.isError ? 'STDERR / OUTPUT' : 'OUTPUT'),
            p.truncated ? h('span.td-trunc', '已截断') : null,
            h('button.td-copy', { type: 'button', dataset: { copyText: p.output } }, '复制输出'),
          ),
          h('pre', p.output),
        ))
      }
      if (!cmd && !p.output && d.resultDetail) {
        body.append(h('div.td-block.td-out', h('pre', d.resultDetail)))
      }
      return
    }

    // 2) Edit / Write：红绿行级 Unified Diff 视图
    if (d.kind === 'edit' && Array.isArray(p.diffs) && p.diffs.length > 0) {
      for (const diff of p.diffs) {
        const u = TD.buildUnifiedDiff(diff.oldText, diff.newText, 80)
        const diffPath = diff.path || p.path || d.title || ''
        const rows = u.lines.map((ln) => h(`div.td-dline.${ln.type}`,
          h('span.td-dno', ln.oldNo === null ? '' : String(ln.oldNo)),
          h('span.td-dno', ln.newNo === null ? '' : String(ln.newNo)),
          h('span.td-dsign', ln.type === 'add' ? '+' : ln.type === 'del' ? '−' : ' '),
          h('span.td-dtxt', ln.text),
        ))
        body.append(h('div.td-block.td-diff',
          h('div.td-block-head',
            h('span.td-path', diffPath),
            h('span.td-stat-add', `+${u.added}`),
            h('span.td-stat-del', `−${u.removed}`),
            u.truncated ? h('span.td-trunc', '部分展示') : null,
            diffPath ? h('button.td-copy', { type: 'button', dataset: { previewFile: diffPath } }, '预览') : null,
          ),
          h('div.td-diff-lines', ...rows),
        ))
      }
      return
    }

    // 3) Read：带行号的语法高亮代码预览
    if (d.kind === 'read' && p.output) {
      const lang = p.lang || TD.inferLangFromPath(p.path)
      const offset = typeof p.offset === 'number' ? p.offset : 1
      const codeEl = h('code')
      codeEl.innerHTML = highlightCodeHtml(p.output, lang)
      body.append(h('div.td-block.td-read',
        h('div.td-block-head',
          h('span.td-path', p.path || d.title || 'FILE'),
          p.totalLines ? h('span.td-meta-pill', `L${offset} · 共 ${p.totalLines} 行`) : null,
          p.path ? h('button.td-copy', { type: 'button', dataset: { previewFile: p.path } }, '预览') : null,
          h('button.td-copy', { type: 'button', dataset: { copyText: p.output } }, '复制内容'),
        ),
        h('pre', codeEl),
      ))
      return
    }

    // 4) Search（glob / grep）：命中清单
    if (d.kind === 'search' && Array.isArray(p.matches) && p.matches.length > 0) {
      body.append(h('div.td-block.td-search',
        h('div.td-block-head',
          h('span', `匹配结果 · ${p.total ?? p.matches.length} 项`),
          p.truncated ? h('span.td-trunc', '仅展示前 30 项') : null,
        ),
        h('ul.td-matches', ...p.matches.map((m) => h('li.mono', m))),
      ))
      return
    }

    // 5) 通用检视（任务 / 记忆 / 网络 / 其他工具）
    if (p.argsJson || d.callDetail) {
      const rawArgs = p.argsJson || d.callDetail
      const codeEl = h('code')
      codeEl.innerHTML = highlightCodeHtml(rawArgs, 'json')
      body.append(h('div.td-block',
        h('div.td-block-head', h('span', 'INPUT'), h('button.td-copy', { type: 'button', dataset: { copyText: rawArgs } }, '复制')),
        h('pre', codeEl),
      ))
    }
    if (p.output || d.resultDetail) {
      const outText = p.output || d.resultDetail
      body.append(h('div.td-block.td-out',
        h('div.td-block-head', h('span', d.isError ? 'ERROR' : 'RESULT'), h('button.td-copy', { type: 'button', dataset: { copyText: outText } }, '复制')),
        h('pre', outText),
      ))
    }
  }

  function toolEvent(push) {
    if (push.phase === 'call') {
      endOpenMsg()
      if (activeDeck === null || activeDeck !== stream.lastElementChild) {
        activeDeck = createToolDeck()
        streamAppend(activeDeck)
      }
      const kind = TD.inferKind(push.name, push.kind)
      const meta = TD.KIND_META[kind] ?? TD.KIND_META.other
      const titleText = push.title || push.name
      const summaryEl = h('span.td-summary', push.detail && !push.title ? push.detail.slice(0, 88) : '执行中…')
      const durEl = h('span.td-dur.num', '…')
      const bodyEl = h('div.td-body.hidden')
      const rowBtn = h('button.td-row', { type: 'button' },
        h(`span.td-ico.k-${meta.tone}`, svgPathIcon(meta.icon), h('em', meta.code)),
        h('span.td-main',
          h('b.td-name', titleText),
          summaryEl,
        ),
        durEl,
        h('span.td-chev', '▾'),
      )
      const itemEl = h(`div.td-item.pending.k-${meta.tone}`, rowBtn, bodyEl)
      const segEl = h(`i.td-seg.pending.k-${meta.tone}`, { title: `${meta.label} · ${titleText}` })

      const entry = {
        deck: activeDeck,
        itemEl,
        segEl,
        summaryEl,
        durEl,
        bodyEl,
        startedAtMs: Date.now(),
        data: {
          name: push.name,
          kind,
          title: titleText,
          callDetail: push.detail || '',
          resultDetail: '',
          isError: false,
          exitCode: undefined,
          preview: push.preview ? { ...push.preview } : {},
        },
      }

      rowBtn.addEventListener('click', () => {
        const opening = bodyEl.classList.contains('hidden')
        if (opening && bodyEl.childElementCount === 0) renderToolInspectorBody(entry)
        bodyEl.classList.toggle('hidden', !opening)
        itemEl.classList.toggle('open', opening)
      })

      activeDeck._listEl.append(itemEl)
      activeDeck._spectrumEl.append(segEl)
      activeDeck._totalCount += 1
      activeDeck._runningCount += 1
      refreshDeckHeader(activeDeck)
      toolEntries.set(push.callId, entry)
      S.stats.tools += 1
      emit('stats')
      follow(nearBottom())
    } else {
      const entry = toolEntries.get(push.callId)
      toolEntries.delete(push.callId)
      if (entry === undefined) return
      const isError = push.isError === true
      const dur = typeof push.durationMs === 'number' ? push.durationMs : Math.max(0, Date.now() - entry.startedAtMs)

      entry.data.isError = isError
      entry.data.resultDetail = push.detail || ''
      if (typeof push.exitCode === 'number') entry.data.exitCode = push.exitCode
      if (push.preview && typeof push.preview === 'object') {
        entry.data.preview = { ...entry.data.preview, ...push.preview }
      }
      if (push.kind) entry.data.kind = TD.inferKind(push.name, push.kind)

      entry.itemEl.classList.remove('pending')
      entry.itemEl.classList.add(isError ? 'err' : 'ok')
      entry.segEl.classList.remove('pending')
      entry.segEl.classList.add(isError ? 'err' : 'ok')
      entry.durEl.textContent = TD.fmtDuration(dur)

      const summary = push.summary
        || (isError ? (push.detail || '执行失败').slice(0, 88) : '完成')
      entry.summaryEl.textContent = summary

      // 如果用户已展开或本次报错，立即渲染/刷新检视区（出错自动展开方便定位）
      if (isError || entry.itemEl.classList.contains('open')) {
        renderToolInspectorBody(entry)
        if (isError) {
          entry.bodyEl.classList.remove('hidden')
          entry.itemEl.classList.add('open')
        }
      }

      const deck = entry.deck
      deck._runningCount = Math.max(0, deck._runningCount - 1)
      deck._sumDurationMs += dur
      if (isError) deck._errCount += 1
      if (deck._runningCount === 0) {
        deck._endedAtMs = Date.now()
        stopDeckTimer(deck)
      }
      refreshDeckHeader(deck)
      follow(nearBottom())
    }
  }

  function endOpenMsg() {
    if (openMsg !== null) {
      flushMdRender(openMsg)
      openMsg.classList.remove('streaming')
    }
    openMsg = null
  }

  function delta(text) {
    if (!S.busy) setBusy(true)
    if (openMsg === null) {
      openMsg = msg('assistant', '')
      openMsg.classList.add('streaming')
      if (openMsg.previousElementSibling?.classList.contains('tdeck') && openMsg.previousElementSibling.previousElementSibling?.classList.contains('assistant')) openMsg.classList.add('cont')
    }
    setMsgText(openMsg, openMsg._raw === '' ? text.replace(/^\n+/, '') : openMsg._raw + text)
  }

  function turnEnd() {
    endOpenMsg()
    if (activeDeck !== null) {
      activeDeck._runningCount = 0
      if (!activeDeck._endedAtMs) activeDeck._endedAtMs = Date.now()
      stopDeckTimer(activeDeck)
      refreshDeckHeader(activeDeck)
      // 无报错且超过 2 项工具时，回合结束自动收拢成紧凑光谱条；有报错保持展开
      if (activeDeck._errCount === 0 && activeDeck._totalCount >= 2 && !activeDeck.querySelector('.td-item.open')) {
        activeDeck.classList.add('collapsed')
        activeDeck._toggleBtn.textContent = '展开'
      }
    }
    activeDeck = null
    toolEntries.clear()
    setBusy(false)
    S.stats.turns += 1
    emit('stats')
    emit('turn-end')
  }

  // ---- 对话区开场「回归态势速览卡」与历史对话回看弹窗

  function continueWithContext(kind, id, label, note, promptHint = '') {
    pin(kind, id, label, note)
    if (promptHint && input.value.trim() === '') {
      fill(promptHint)
    } else {
      input.focus()
    }
  }

  async function openTranscriptModal(sessionId, fallbackTitle = '') {
    const r = await query('transcript', { sessionId, limit: 100 })
    if (!r.ok) {
      toast('err', `读取会话记录失败：${r.message}`)
      return
    }
    const { title, source, turns = [] } = r.data ?? {}
    const displayTitle = title || fallbackTitle || sessionId
    const box = h('div.tr-view')
    if (turns.length === 0) {
      box.append(h('div.empty-box', '该会话暂无可回放的对话记录。'))
    } else {
      for (const t of turns) {
        const body = h('div.md')
        if (t.role === 'user') body.textContent = t.text
        else body.innerHTML = renderMd(t.text)
        box.append(h(`div.tr-turn.${t.role}`,
          h('div.tr-meta', h('b', t.role === 'user' ? '博士' : 'VOIDIA'), t.occurredAtMs ? h('time', fmtTime(t.occurredAtMs)) : null),
          body,
        ))
      }
    }
    const lastTurn = turns.at(-1)
    const m = await modal({
      title: displayTitle,
      sub: `${sessionId} · ${turns.length} 条消息 · 来源 ${source === 'memory' ? '记忆库' : '会话日志'}`,
      body: box,
      yes: '引用此会话继续',
      no: '关闭',
      wide: true,
    })
    if (m !== null) {
      const snippet = lastTurn ? lastTurn.text.replace(/\s+/g, ' ').slice(0, 80) : ''
      continueWithContext('历史会话', sessionId, displayTitle, snippet, `请结合上次「${displayTitle}」的进度继续：`)
    }
  }

  function renderStreamBrief(cont) {
    if (!cont || typeof cont !== 'object') return
    S.continuity = cont
    const openTasks = Array.isArray(cont.openTasks) ? cont.openTasks : []
    const doneTasks = Array.isArray(cont.recentDoneTasks) ? cont.recentDoneTasks : []
    const summaries = Array.isArray(cont.summaries) ? cont.summaries : []
    const sessions = Array.isArray(cont.recentSessions) ? cont.recentSessions : []
    const pendingBg = Array.isArray(cont.pendingBgJobs) ? cont.pendingBgJobs : []
    const pendingIntents = Array.isArray(cont.pendingIntents) ? cont.pendingIntents : []

    const pendingTotal = openTasks.length + summaries.length + pendingBg.length + pendingIntents.length
    const doneTotal = doneTasks.length + sessions.length
    if (pendingTotal === 0 && doneTotal === 0) return

    const existing = $('stream-brief')
    const wasCollapsed = existing?.classList.contains('collapsed') ?? false
    const toggleBtn = h('button.sb-toggle', { type: 'button' }, wasCollapsed ? '展开' : '收起')

    const rows = []
    // 最重要的未完成/待继续线索（优先未结任务，其次 session 归档摘要）
    if (openTasks.length > 0) {
      const t = openTasks[0]
      rows.push(h('div.sb-row.todo',
        h('span.sb-tag', '待继续'),
        h('div.sb-info',
          h('b', t.title),
          t.resume?.next ? h('small', `下一步：${t.resume.next}`) : null,
        ),
        h('button.btn.ghost-sm', { type: 'button', on: { click: () => continueWithContext('任务', t.id, t.title, t.resume?.next || t.phase, `继续推进任务「${t.title}」`) } }, '接着做'),
      ))
    }
    if (summaries.length > 0) {
      const s = summaries[0]
      const parsed = TD.parseSummaryFields(s.text)
      const nextF = parsed.fields.find((f) => f.key.includes('下一步') || f.key.includes('待办'))
      const stateF = parsed.fields.find((f) => f.key.includes('状态'))
      const titleText = stateF?.value || parsed.plain[0] || s.text.slice(0, 70)
      rows.push(h('div.sb-row.todo',
        h('span.sb-tag', '上次进度'),
        h('div.sb-info',
          h('b', titleText),
          nextF ? h('small', `${nextF.key}：${nextF.value}`) : h('small', fmtTime(s.generatedAtMs)),
        ),
        h('button.btn.ghost-sm', { type: 'button', on: { click: () => continueWithContext('会话进度', s.subjectId, titleText.slice(0, 32), nextF?.value || '', `请按上次进度继续：${nextF?.value || titleText}`) } }, '接着做'),
      ))
    }
    if (doneTasks.length > 0) {
      const d = doneTasks[0]
      rows.push(h('div.sb-row.done',
        h('span.sb-tag.ok', '刚完成'),
        h('div.sb-info',
          h('b', d.title),
          h('small', `完成于 ${fmtTime(d.updatedAt)}`),
        ),
        h('button.btn.ghost-sm', { type: 'button', on: { click: () => window.WB.panels?.open('tasks') } }, '任务'),
      ))
    } else if (sessions.length > 0) {
      const rs = sessions[0]
      const label = rs.title || rs.firstText || rs.sessionId
      rows.push(h('div.sb-row.done',
        h('span.sb-tag.ok', '最近会话'),
        h('div.sb-info',
          h('b', label),
          h('small', `${rs.turnCount} 条记录 · ${fmtTime(rs.lastModifiedMs)}`),
        ),
        h('button.btn.ghost-sm', { type: 'button', on: { click: () => void openTranscriptModal(rs.sessionId, label) } }, '回看'),
      ))
    }

    const head = h('div.sb-head',
      h('span.sb-dot'),
      h('b', '上次工作脉络'),
      h('small', `${openTasks.length} 未结 · ${doneTasks.length} 已完成 · ${sessions.length} 会话`),
      h('span.tb-spacer'),
      h('button.btn.ghost-sm', { type: 'button', on: { click: () => window.WB.panels?.open('overview') } }, '总览'),
      toggleBtn,
    )
    const card = h(`section.stream-brief${wasCollapsed ? '.collapsed' : ''}`, { id: 'stream-brief' },
      head,
      h('div.sb-body', ...rows),
    )
    toggleBtn.addEventListener('click', () => {
      const c = card.classList.toggle('collapsed')
      toggleBtn.textContent = c ? '展开' : '收起'
    })

    if (existing !== null) existing.replaceWith(card)
    else stream.prepend(card)
  }

  // ================================================================ 顶栏状态

  const PHASE_LABEL = { idle: '待命', running: '运行中', 'awaiting-approval': '待审批' }
  const LINK_LABEL = { connecting: '接入中', up: '已接入', retry: '重连中', down: '已断开', busy: '被占用' }
  const MODE_LABEL = { 'read-only': '仅查看', 'workspace-write': '区内修改', 'danger-full-access': '完全权限' }

  function effectivePhase() { return S.serverPhase === 'awaiting-approval' ? S.serverPhase : S.busy ? 'running' : S.serverPhase }

  function setBusy(v) { S.busy = v; setPhase(S.serverPhase) }
  function setPhase(p) {
    S.serverPhase = p
    const ph = effectivePhase()
    const chip = $('phase-chip')
    chip.className = `chip phase ${ph}`
    chip.querySelector('b').textContent = PHASE_LABEL[ph] ?? ph
    document.body.dataset.phase = ph
    if (ph !== 'running') endOpenMsg()
    syncComposer()
  }
  function setLink(state) {
    S.link = state
    const chip = $('link-chip')
    chip.className = `chip link ${state}`
    chip.querySelector('b').textContent = LINK_LABEL[state] ?? state
    document.body.dataset.link = state
    syncComposer()
    emit('link', state)
  }
  function setMode(mode) {
    S.sandbox = mode
    const chip = $('mode-chip')
    chip.textContent = mode === null ? '档位 —' : (MODE_LABEL[mode] ?? mode)
    chip.className = `chip mode${mode === 'danger-full-access' ? ' danger' : mode === 'read-only' ? ' view' : ''}`
    emit('mode', mode)
  }
  function parseModeFromHost(text) {
    const m = text.match(/[（(](read-only|workspace-write|danger-full-access)[）)]/)
    if (m !== null) setMode(m[1])
  }
  function parseSessionFromHost(text) {
    const newMatch = text.match(/(?:已新建会话|已开始新会话|已归档上一段，新会话)[：:\s]+([A-Za-z0-9_.:-]+)/)
    if (newMatch !== null) {
      const nextId = newMatch[1]
      if (nextId !== S.sessionId) {
        resetCurrentChannelStream(nextId)
        if (S.persona.channels) S.persona.channels[S.view] = nextId
        emit('refresh')
      }
      return
    }
    const m = text.match(/(?:已切换到会话|已切到|新会话|当前会话)[：:\s]+([A-Za-z0-9_.:-]+)/)
    if (m !== null && m[1] !== S.sessionId) {
      setSessionLabel(m[1])
      emit('refresh')
    }
  }

  // ================================================================ 模型切换 & 思考强度

  const EFFORT_META = [
    { id: 'off', short: 'OFF', label: '关闭', desc: '不输出思维链，最快响应' },
    { id: 'low', short: 'LOW', label: '轻量', desc: '适合常规任务与低延迟交互' },
    { id: 'high', short: 'HIGH', label: '深度', desc: '默认均衡思考深度' },
    { id: 'max', short: 'MAX', label: '极限', desc: '复杂问题最高推理深度' },
  ]
  const OFFICIAL_ROUTES = [
    { id: 'deepseek-chat', label: 'deepseek-chat', desc: '默认通用对话' },
    { id: 'deepseek-flash', label: 'V4.1-Flash', desc: '高速多模态' },
    { id: 'deepseek-v4-pro', label: 'V4-Pro', desc: '高难编码与推理' },
  ]
  const ROUTE_MODES = [
    { id: 'auto', label: '自动', desc: '本地优先，连错 ≥3 次自动升云，结束后回落本地' },
    { id: 'local', label: '本地', desc: '强制走本地模型（$0，需本地后端在线）' },
    { id: 'cloud', label: '云端', desc: '强制热切至 DeepSeek 官方 API（按官方计费）' },
  ]
  const PROFILE_SHORT = {
    deepseek: 'DeepSeek 官方',
    strata: 'Strata · Qwen4',
  }
  let profileSwitchBusy = false

  function fmtWindow(w) {
    if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) return '—'
    return w >= 900_000 ? `${Math.round(w / 1_000_000)}M` : `${Math.round(w / 1024)}K`
  }

  function formatRouteStatus(rt) {
    if (!rt || typeof rt !== 'object') return '混合路由未启用'
    const target = rt.activeTarget === 'local' ? '本地' : '云端'
    const spent = Number(rt.monthlySpentUsd ?? 0).toFixed(2)
    const cap = Number(rt.monthlyCapUsd ?? 5).toFixed(2)
    const parts = [`当前：${target} · ${rt.model || '—'}`, `本月云端 $${spent}/$${cap}`]
    if (rt.escalated) parts.push('已自动升云（完成后回落本地）')
    if (!rt.cloudAvailable) parts.push('未配云端 Key')
    return parts.join(' · ')
  }

  async function selectRouteMode(mode) {
    if (profileSwitchBusy) { toast('warn', '正在切换模型或重启服务，请稍候'); return false }
    const r = await mutate('model.route', { mode })
    if (r.ok && r.data) setModelState(r.data)
    return r.ok
  }

  function renderModelControls() {
    const m = S.model
    const rt = m.routing
    const shortName = PROFILE_SHORT[m.profile] ?? m.profileLabel ?? m.profile
    const winTag = fmtWindow(m.contextWindow)
    const eff = (m.reasoningEffort || 'high').toLowerCase()

    const chip = $('model-chip')
    if (chip) {
      chip.classList.toggle('needs-restart', Boolean(m.needsRestart))
      chip.querySelector('b').textContent = `${shortName} ${winTag}`
      chip.querySelector('small').textContent = eff.toUpperCase()
    }
    const btnLbl = $('model-btn-label')
    const btnSub = $('model-btn-sub')
    const btnDot = $('model-btn')?.querySelector('.m-dot')
    const popCtx = $('model-pop-ctx')
    if (btnLbl) btnLbl.textContent = `${shortName} · ${winTag}`
    if (btnSub) {
      btnSub.textContent = rt
        ? `${rt.activeTarget === 'local' ? '本地' : '云端'} · ${rt.model || m.model || '—'}`
        : (m.model || '—')
    }
    if (btnDot) {
      btnDot.classList.toggle('route-local', rt?.activeTarget === 'local')
      btnDot.classList.toggle('route-cloud', rt?.activeTarget === 'cloud')
    }
    if (popCtx) popCtx.textContent = `${winTag} 上下文`

    for (const b of document.querySelectorAll('#effort-bar button[data-effort]')) {
      const on_ = b.dataset.effort === eff
      b.classList.toggle('on', on_)
      b.setAttribute('aria-checked', String(on_))
    }

    const profBox = $('mp-profiles')
    if (profBox) {
      profBox.replaceChildren(...(m.profiles ?? []).map((p) => {
        const active = p.id === m.profile
        return h(`button.mp-prof${active ? '.on' : ''}`, {
          type: 'button',
          disabled: profileSwitchBusy,
          on: { click: () => void selectModelProfile(p.id) },
        },
          h('div.mp-prof-top', h('b', PROFILE_SHORT[p.id] ?? p.id), h('span.tag.blue', fmtWindow(p.contextWindow))),
          h('small.mute', p.label),
        )
      }))
    }

    const hybridSec = $('mp-hybrid-sec')
    const hybridBox = $('mp-hybrid-modes')
    const hybridStatus = $('mp-hybrid-status')
    if (hybridSec && hybridBox && hybridStatus) {
      if (rt) {
        hybridSec.classList.remove('hidden')
        hybridBox.replaceChildren(...ROUTE_MODES.map((rm) => {
          const active = rt.mode === rm.id
          const disabled = profileSwitchBusy || (rm.id === 'cloud' && !rt.cloudAvailable) || (rm.id === 'local' && !rt.localAvailable)
          const title = rm.id === 'cloud' && !rt.cloudAvailable
            ? '未配置 DeepSeek 云端 API Key，无法切至云端'
            : rm.id === 'local' && !rt.localAvailable
              ? '未配置本地模型端点'
              : rm.desc
          return h(`button.mp-route${active ? '.on' : ''}`, {
            type: 'button',
            disabled,
            title,
            on: { click: () => void selectRouteMode(rm.id) },
          }, h('b', rm.label), h('small', rm.id.toUpperCase()))
        }))
        hybridStatus.textContent = formatRouteStatus(rt)
        hybridStatus.classList.toggle('escalated', Boolean(rt.escalated))
      } else {
        hybridSec.classList.add('hidden')
      }
    }

    const routeSec = $('mp-routes-sec')
    const routeBox = $('mp-routes')
    if (routeSec && routeBox) {
      const isOfficial = m.profile === 'deepseek' || rt?.activeTarget === 'cloud'
      routeSec.classList.toggle('muted-sec', !isOfficial)
      routeBox.replaceChildren(...OFFICIAL_ROUTES.map((rtItem) => {
        const active = m.model === rtItem.id
        return h(`button.mp-route${active ? '.on' : ''}`, {
          type: 'button',
          disabled: !isOfficial,
          title: isOfficial ? rtItem.desc : '仅 DeepSeek 官方后端或云端路由生效时可切换',
          on: {
            click: async () => {
              const r = await mutate('model.select', { model: rtItem.id })
              if (r.ok && r.data) setModelState(r.data)
            },
          },
        }, h('b', rtItem.label), h('small', rtItem.desc))
      }))
    }

    const hint = $('mp-restart-hint')
    const rstBtn = $('mp-restart-btn')
    if (hint && rstBtn) {
      hint.textContent = m.needsRestart ? '后端预设已写入，重启服务后生效' : '当前后端预设已生效'
      hint.classList.toggle('warn-text', Boolean(m.needsRestart))
      rstBtn.classList.toggle('pulse-warn', Boolean(m.needsRestart))
    }
  }

  function setModelState(patch, { silent = false } = {}) {
    if (!patch || typeof patch !== 'object') return
    let changed = false
    if (typeof patch.profile === 'string' && S.model.profile !== patch.profile) { S.model.profile = patch.profile; changed = true }
    if (typeof patch.profileLabel === 'string' && S.model.profileLabel !== patch.profileLabel) { S.model.profileLabel = patch.profileLabel; changed = true }
    if (typeof patch.contextWindow === 'number' && S.model.contextWindow !== patch.contextWindow) { S.model.contextWindow = patch.contextWindow; changed = true }
    if (typeof patch.model === 'string' && S.model.model !== patch.model) { S.model.model = patch.model; changed = true }
    if (typeof patch.reasoningEffort === 'string' && S.model.reasoningEffort !== patch.reasoningEffort) { S.model.reasoningEffort = patch.reasoningEffort; changed = true }
    if (typeof patch.needsRestart === 'boolean' && S.model.needsRestart !== patch.needsRestart) { S.model.needsRestart = patch.needsRestart; changed = true }
    if (patch.routing && typeof patch.routing === 'object') { S.model.routing = { ...patch.routing }; changed = true }
    if (Array.isArray(patch.profiles) && patch.profiles.length > 0) S.model.profiles = patch.profiles
    renderModelControls()
    if (S.attachments.length > 0) renderAttachments()
    if (changed && !silent) emit('model', S.model)
  }

  function parseModelFromHost(text) {
    const eff = text.match(/思考强度[：:]\s*(off|low|high|max)/i)
    if (eff) setModelState({ reasoningEffort: eff[1].toLowerCase() })
    const mod = text.match(/已切换模型预设[：:]\s*([^\n（(]+)/)
    if (mod) setModelState({ profileLabel: mod[1].trim(), needsRestart: true })
  }

  async function selectModelProfile(profileId) {
    if (profileSwitchBusy) { toast('warn', '正在切换模型或拉起本地服务，请稍候'); return false }
    profileSwitchBusy = true
    renderModelControls()
    try {
      const r = await mutate('model.select', { profile: profileId })
      if (!r.ok) return false
      if (r.data) setModelState(r.data)
      const needsRestart = r.data?.needsRestart === true

      // 先重启服务：旧 serve 的 Job 带走旧引擎、腾出显存，新 serve 按 startCommand 拉起 Strata。
      if (needsRestart) {
        closeModelPopover()
        if (!await restartServe({ skipConfirm: true })) return false
      }
      return true
    } finally {
      profileSwitchBusy = false
      renderModelControls()
    }
  }

  async function restartServe({ skipConfirm = false } = {}) {
    if (!skipConfirm && !await confirmBox('重启 chat:serve？', '当前连接会短暂断开，主进程将在后台重新拉起新服务并自动重连使新模型预设生效。', '确认重启', 'primary')) return false
    sysLine('info', '正在重启 chat:serve 使模型配置生效…')
    const rstBtn = $('mp-restart-btn')
    if (rstBtn) rstBtn.disabled = true
    try {
      const res = await window.voidia.restartServe()
      if (res?.ok) {
        setModelState({ needsRestart: false })
        toast('ok', `新服务已就绪 (pid ${res.pid})，正在重连`)
        return true
      }
      toast('err', `重启失败：${res?.error ?? '未知错误'}`)
      return false
    } catch (e) {
      toast('err', `重启失败：${e instanceof Error ? e.message : String(e)}`)
      return false
    } finally {
      if (rstBtn) rstBtn.disabled = false
    }
  }

  function closeModelPopover() {
    $('model-popover')?.classList.add('hidden')
  }
  function toggleModelPopover(e) {
    e?.stopPropagation()
    const pop = $('model-popover')
    if (!pop) return
    const opening = pop.classList.contains('hidden')
    pop.classList.toggle('hidden', !opening)
    if (opening) renderModelControls()
  }

  $('model-btn')?.addEventListener('click', toggleModelPopover)
  $('model-chip')?.addEventListener('click', toggleModelPopover)
  $('mp-restart-btn')?.addEventListener('click', () => { closeModelPopover(); void restartServe() })
  document.addEventListener('click', (e) => {
    const pop = $('model-popover')
    if (!pop || pop.classList.contains('hidden')) return
    if (pop.contains(e.target) || $('model-btn')?.contains(e.target) || $('model-chip')?.contains(e.target)) return
    closeModelPopover()
  })
  for (const b of document.querySelectorAll('#effort-bar button[data-effort]')) {
    b.addEventListener('click', async () => {
      const effort = b.dataset.effort
      if (!effort) return
      const r = await mutate('model.effort', { effort })
      if (r.ok && r.data) setModelState(r.data)
    })
  }
  renderModelControls()

  setInterval(() => { $('clock').textContent = fmtClock().slice(0, 5) }, 5000)
  $('clock').textContent = fmtClock().slice(0, 5)

  // ================================================================ 人格视图

  const CHROME = {
    voidia: { color: '#F4F2EC', symbolColor: '#111111' },
    priestess: { color: '#141110', symbolColor: '#F3EDE2' },
  }

  function setView(view, { silent = false, sessionId = null, preserveStream = true } = {}) {
    if (view !== 'voidia' && view !== 'priestess') return
    const prevView = S.view
    const changed = prevView !== view
    if (changed && preserveStream) saveChannelStream(prevView)
    S.view = view
    document.body.dataset.view = view
    for (const b of document.querySelectorAll('[data-persona]')) b.setAttribute('aria-checked', String(b.dataset.persona === view))
    $('comp-name').textContent = view === 'priestess' ? '普瑞赛斯' : 'VOIDIA'
    $('input').placeholder = view === 'priestess' ? '想和她说些什么…' : '向 VOIDIA 下达指令…'
    if (changed && preserveStream) {
      restoreChannelStream(view, sessionId)
    } else {
      if (sessionId) setSessionLabel(sessionId)
      const g = $('greet')
      if (g !== null) g.textContent = view === 'priestess' ? '你回来了，博士' : '欢迎回来，博士'
    }
    try { window.voidia.chrome?.(CHROME[view]) } catch { /* 旧 preload */ }
    closeDrawer()
    if (changed && !silent) emit('view', view)
  }

  /** 幂等应用后端返回的频道切换载荷（mutate 返回值与 state/patch 共用，防重复切流）。 */
  function applyPersonaChannelState(data, { silent = false } = {}) {
    if (!data || typeof data !== 'object') return
    if (data.channels && typeof data.channels === 'object') seedChannelSessions(data.channels)
    if (typeof data.active === 'string') S.persona.active = data.active
    const targetView = (data.active === 'voidia' || data.active === 'priestess') ? data.active : null
    const nextSid = typeof data.sessionId === 'string' && data.sessionId !== '' ? data.sessionId : null
    if (targetView !== null) {
      if (S.view !== targetView) {
        setView(targetView, { silent, sessionId: nextSid })
      } else if (nextSid && S.sessionId !== nextSid) {
        setSessionLabel(nextSid)
      }
    }
    if ('boundTask' in data) {
      S.boundTask = data.boundTask ?? null
      updateCapsule()
    }
  }

  /** 人格胶囊点击：运行中先拦截；库里有预设就走 persona.switch 独立频道直操；没配人格库时只切视图并说明。 */
  async function switchPersona(target) {
    if (target === S.view) return
    if (S.busy || S.serverPhase === 'running' || S.approval !== null) {
      toast('warn', '当前频道正在执行或等待审批，请等待完成或中止后再切换频道')
      return
    }
    const known = S.persona.presets
    const hasPreset = known.includes(target)
    if (S.link === 'up' && S.persona.available !== 'no' && (hasPreset || known.length === 0)) {
      const r = await mutateRaw('persona.switch', { preset: target })
      if (r.ok) {
        applyPersonaChannelState(r.data ?? { active: target })
        emit('refresh')
        return
      }
      if (r.code === 'conflict') { toast('warn', r.message || '当前频道正在执行，请稍后再切'); return }
      if (r.code !== 'unavailable' && r.code !== 'bad-request') { toast('err', `人格切换失败：${r.message}`); return }
      toast('warn', `人格库${r.code === 'unavailable' ? '未配置' : `没有预设「${target}」`}，仅切换界面视图`)
    } else if (S.link !== 'up') {
      toast('warn', '未接入服务端，仅切换界面视图')
    }
    setView(target)
  }

  for (const b of document.querySelectorAll('[data-persona]')) b.addEventListener('click', () => void switchPersona(b.dataset.persona))

  // ---- 普瑞赛斯态 / 窄窗：工作台面板以抽屉形式出现
  function openDrawer() { document.body.dataset.drawer = ''; $('scrim').classList.remove('hidden') }
  function closeDrawer() {
    if (!('drawer' in document.body.dataset)) return
    delete document.body.dataset.drawer
    if ($('modal').classList.contains('hidden')) $('scrim').classList.add('hidden')
  }
  $('drawer-close').addEventListener('click', closeDrawer)
  $('scrim').addEventListener('click', () => { if ($('modal').classList.contains('hidden')) closeDrawer() })

  function updateCapsule() {
    const t = S.boundTask
    const text = $('capsule-text')
    const meta = $('capsule-meta')
    const cap = $('capsule')
    if (t === null) { text.textContent = '暂无绑定任务'; meta.textContent = ''; cap.dataset.tone = 'idle'; return }
    text.textContent = t.title
    meta.textContent = window.WB.taskPhaseLabel?.(t.phase) ?? t.phase
    cap.dataset.tone = t.phase
  }

  // ================================================================ 浮层：toast / modal / 审批

  const toastsEl = $('toasts')
  function toast(kind, text, { ttl = 5200 } = {}) {
    const node = h(`div.toast.${kind}`, h('i'), h('p', text))
    toastsEl.append(node)
    while (toastsEl.childElementCount > 4) toastsEl.firstElementChild.remove()
    const kill = () => { node.classList.add('out'); setTimeout(() => node.remove(), REDUCED ? 0 : 260) }
    node.addEventListener('click', kill)
    setTimeout(kill, ttl)
    return node
  }

  const modalEl = $('modal')
  let modalResolve = null
  let modalCollect = null

  /**
   * 通用对话框。fields: [{ key, label, type:'text'|'textarea'|'json', value, placeholder, required }]
   * 解析为 {ok:true, values} 或 null（取消）。body 可传节点作为说明。
   */
  function modal({ title, sub = '', body = null, fields = [], yes = '确认', tone = 'primary', no = '取消', wide = false }) {
    if (modalResolve !== null) settleModal(null)
    modalEl.querySelector('.modal-card')?.classList.toggle('wide', Boolean(wide))
    $('modal-title').textContent = title
    $('modal-sub').textContent = sub
    const box = $('modal-body')
    box.replaceChildren()
    if (body !== null) box.append(typeof body === 'string' ? h('p.modal-text', body) : body)
    const inputs = []
    for (const f of fields) {
      const ctl = f.type === 'textarea' || f.type === 'json' ? h('textarea', { rows: f.type === 'json' ? 6 : 3, spellcheck: 'false' }) : h('input', { type: 'text', spellcheck: 'false' })
      ctl.value = f.value ?? ''
      if (f.placeholder) ctl.placeholder = f.placeholder
      if (f.type === 'json') ctl.classList.add('mono')
      const err = h('small.field-err')
      box.append(h('label.field', h('span', f.label), ctl, err))
      inputs.push({ f, ctl, err })
    }
    const yesBtn = $('modal-yes')
    yesBtn.textContent = yes
    yesBtn.className = `btn ${tone}`
    $('modal-no').textContent = no
    $('modal-no').hidden = no === null
    modalEl.classList.remove('hidden')
    $('scrim').classList.remove('hidden')
    document.body.dataset.overlay = 'modal'
    modalCollect = () => {
      const values = {}
      for (const { f, ctl, err } of inputs) {
        const v = ctl.value.trim()
        err.textContent = ''
        if (f.required && v === '') { err.textContent = '必填'; ctl.focus(); return null }
        if (f.type === 'json') {
          try { values[f.key] = v === '' ? undefined : JSON.parse(v) } catch (e) { err.textContent = `JSON 无效：${e.message}`; ctl.focus(); return null }
        } else values[f.key] = v
      }
      return values
    }
    setTimeout(() => (inputs[0]?.ctl ?? (no === null ? yesBtn : $('modal-no'))).focus(), 30)
    return new Promise((resolve) => { modalResolve = resolve })
  }
  function settleModal(ok) {
    if (modalResolve === null) return
    let values = null
    if (ok) { values = modalCollect?.(); if (values === null) return }
    modalEl.classList.add('hidden')
    if (!('drawer' in document.body.dataset)) $('scrim').classList.add('hidden')
    delete document.body.dataset.overlay
    const r = modalResolve
    modalResolve = null
    r(ok ? { ok: true, values } : null)
  }
  $('modal-yes').addEventListener('click', () => settleModal(true))
  $('modal-no').addEventListener('click', () => settleModal(false))
  modalEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); settleModal(false) }
    else if (e.key === 'Enter' && (e.ctrlKey || (e.target.tagName === 'INPUT'))) { e.preventDefault(); settleModal(true) }
  })
  const confirmBox = (title, body, yes = '确认', tone = 'danger') => modal({ title, body, yes, tone }).then((r) => r !== null)

  // ---- 审批
  function showApproval(req) {
    S.approval = req
    $('appr-tool').textContent = req.tool
    $('appr-caps').replaceChildren(...(req.capabilities ?? []).map((c) => h('li', c)))
    $('appr-reason').textContent = req.reason || ''
    $('approval').classList.remove('hidden')
    document.body.dataset.overlay = 'approval'
    sysLine('warn', `等待批准：${req.tool}`)
    syncComposer()
    setTimeout(() => $('appr-yes').focus(), 30)
  }
  function settleApproval(allow) {
    if (S.approval === null) return
    const req = S.approval
    window.voidia.answer(req.callId, allow)
    sysLine(allow ? 'ok' : 'err', `${allow ? '已允许' : '已拒绝'}：${req.tool}`)
    S.approval = null
    $('approval').classList.add('hidden')
    delete document.body.dataset.overlay
    syncComposer()
    $('input').focus()
  }
  $('appr-yes').addEventListener('click', () => settleApproval(true))
  $('appr-no').addEventListener('click', () => settleApproval(false))

  // ================================================================ 输入框：多行 / 历史 / 命令面板 / 引用

  const input = $('input')
  const sendBtn = $('send')
  const palette = $('palette')

  const COMMANDS = [
    { cmd: '/abort', desc: '中止当前回合（不影响任务账本）' },
    { cmd: '/sandbox', args: '[view|edit|full]', desc: '查看或切换沙箱档位' },
    { cmd: '/tasks', desc: '列出任务' },
    { cmd: '/task', args: '<目标>', desc: '创建任务' },
    { cmd: '/task-approve', args: '<taskId>', desc: '批准本会话待批的任务' },
    { cmd: '/accept', args: '[taskId]', desc: '验收任务' },
    { cmd: '/reject', args: '<理由>', desc: '驳回本会话绑定的任务' },
    { cmd: '/cancel', args: '[taskId]', desc: '取消任务（账本相位）' },
    { cmd: '/budget', args: '[JSON]', desc: '设置本会话绑定任务的预算' },
    { cmd: '/dispatch', args: '<任务>', desc: '派给 worker，只回摘要' },
    { cmd: '/memory', args: '<检索词>', desc: '检索长期记忆' },
    { cmd: '/correct', args: '<factId> <新内容>', desc: '更正一条记忆' },
    { cmd: '/forget', args: '<id,...> [--yes]', desc: '删除记忆条目' },
    { cmd: '/forget-session', args: '<sessionId,...> [--yes]', desc: '删除会话记忆' },
    { cmd: '/intent', args: '[list [--all] | cancel <id,...>]', desc: '查看或取消意图' },
    { cmd: '/sessions', desc: '列出会话' },
    { cmd: '/switch', args: '<sessionId>', desc: '切换到另一个会话' },
    { cmd: '/new', desc: '开始新会话' },
    { cmd: '/model', args: '[deepseek|strata]', desc: '查看或切换模型后端（重启服务后生效）' },
    { cmd: '/mcp', args: '[list|preset playwright|enable <名>|disable <名>]', desc: '管理受管外部 MCP 工具与受控浏览器' },
    { cmd: '/route', args: '[auto|local|cloud|status]', desc: '查看或免重启热切云端/本地路由' },
    { cmd: '/effort', args: '[off|low|high|max]', desc: '查看或热切思考强度（下一轮生效）' },
  ]

  const history = []
  let histIdx = -1
  let palItems = []
  let palSel = 0

  function autosize() {
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight + input.offsetHeight - input.clientHeight, 220)}px`
    $('count').textContent = input.value.length > 0 ? `${input.value.length} 字` : ''
    syncComposer()
  }

  function renderPalette() {
    const v = input.value
    const open = v.startsWith('/') && !/\s/.test(v)
    palItems = open ? COMMANDS.filter((c) => c.cmd.startsWith(v)) : []
    if (palItems.length === 0) { palette.classList.add('hidden'); return }
    palSel = Math.min(palSel, palItems.length - 1)
    palette.replaceChildren(...palItems.map((c, i) => h(`li${i === palSel ? '.sel' : ''}`, {
      role: 'option',
      on: { mousedown: (e) => { e.preventDefault(); pickCommand(i) } },
    }, h('b', c.cmd), h('span.args', c.args ?? ''), h('span.desc', c.desc))))
    palette.classList.remove('hidden')
  }

  function pickCommand(i) {
    const c = palItems[i]
    if (c === undefined) return
    if (c.args === undefined) { send(c.cmd); return }
    input.value = `${c.cmd} `
    autosize()
    renderPalette()
  }

  function fill(text) { input.value = text; autosize(); renderPalette(); input.focus(); input.setSelectionRange(text.length, text.length) }

  /** 发 / 命令（工作台按钮用）：回显进对话流，命令本身走 prompt 通道。 */
  function command(cmd) {
    if (S.link !== 'up') { toast('err', '未接入服务端'); return false }
    if (S.approval !== null) { toast('warn', '正在等待审批，处理完再操作'); return false }
    sysLine('cmd', cmd)
    window.voidia.send(cmd)
    return true
  }

  function send(text) {
    let t = (text ?? input.value).trim()
    if (t === '' && S.pins.length === 0 && S.attachments.length === 0) return
    if (S.approval !== null) return
    if (S.link !== 'up') { sysLine('err', '未接入服务端，消息未发送；链路恢复后再试'); return }
    if (t === '/abort') { abort(); input.value = ''; autosize(); renderPalette(); return }
    if (t.startsWith('/')) {
      command(t)
    } else {
      const displayText = t
      const attached = S.attachments.slice()
      const prefixes = []
      // Object Pinning：被引用的对象以结构化前缀附在消息前，模型据此按最新状态作答
      if (S.pins.length > 0) {
        const refs = S.pins.map((p) => `- ${p.kind} ${p.id}${p.label ? `「${p.label}」` : ''}${p.note ? `（${p.note}）` : ''}`).join('\n')
        prefixes.push(`[博士从工作台引用了以下对象]\n${refs}`)
        clearPins()
      }
      if (attached.length > 0) {
        prefixes.push(buildAttachmentPromptPrefix(attached))
        clearAttachments()
      }
      const wireText = prefixes.length > 0
        ? `${prefixes.join('\n\n')}\n\n${displayText || '请查看以上附带文件。'}`
        : displayText
      const wireAttachments = attached.length > 0
        ? attached
            .filter((a) => typeof (a.absPath || a.relPath) === 'string' && (a.absPath || a.relPath) !== '')
            .map((a) => ({
              path: a.absPath || a.relPath,
              kind: a.kind || 'file',
              ...(a.name ? { name: a.name } : {}),
              ...(a.mimeType ? { mimeType: a.mimeType } : {}),
            }))
        : undefined
      msg('user', displayText || (attached.length > 0 ? '' : wireText), attached)
      setBusy(true)
      window.voidia.send(wireText, wireAttachments)
    }
    if (text === undefined) { if (t && history.at(-1) !== t) history.push(t); histIdx = -1 }
    if (text === undefined) input.value = ''
    autosize()
    renderPalette()
    input.focus()
  }

  function abort() {
    if (S.link !== 'up') return
    if (typeof window.voidia.abort === 'function') window.voidia.abort()
    else window.voidia.send('/abort')
    sysLine('warn', '已请求中止当前回合')
  }

  function syncComposer() {
    const blocked = S.approval !== null
    input.disabled = blocked
    const attachBtn = $('btn-attach')
    if (attachBtn) attachBtn.disabled = blocked
    const canAbort = S.busy && input.value.trim() === '' && S.pins.length === 0 && S.attachments.length === 0
    sendBtn.classList.toggle('abort', canAbort)
    sendBtn.title = canAbort ? '中止当前回合' : 'Enter 发送'
    sendBtn.disabled = blocked || S.link !== 'up'
  }

  input.addEventListener('input', () => { palSel = 0; histIdx = -1; autosize(); renderPalette() })
  input.addEventListener('keydown', (e) => {
    const palOpen = !palette.classList.contains('hidden')
    if (palOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      palSel = (palSel + (e.key === 'ArrowDown' ? 1 : -1) + palItems.length) % palItems.length
      renderPalette()
      return
    }
    if (palOpen && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && input.value !== palItems[palSel].cmd))) { e.preventDefault(); pickCommand(palSel); return }
    if (palOpen && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); palette.classList.add('hidden'); return }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); return }
    if (e.key === 'ArrowUp' && history.length > 0 && input.selectionStart === 0 && input.selectionEnd === 0) {
      e.preventDefault()
      histIdx = histIdx < 0 ? history.length - 1 : Math.max(0, histIdx - 1)
      input.value = history[histIdx]
      autosize()
    } else if (e.key === 'ArrowDown' && histIdx >= 0 && input.selectionStart === input.value.length) {
      e.preventDefault()
      histIdx += 1
      input.value = histIdx < history.length ? history[histIdx] : ''
      if (histIdx >= history.length) histIdx = -1
      autosize()
    }
  })
  input.addEventListener('blur', () => palette.classList.add('hidden'))
  sendBtn.addEventListener('click', () => { if (sendBtn.classList.contains('abort')) abort(); else send() })
  $('btn-new').addEventListener('click', async () => {
    const chLabel = S.view === 'priestess' ? '普瑞赛斯沉浸频道' : 'VOIDIA 战术台频道'
    if (await confirmBox(`在${chLabel}开始新会话？`, '当前频道的旧会话会保留在会话档案里，另一频道对话与任务不受影响。', '新会话', 'primary')) command('/new')
  })

  // ---- 引用（Object Pinning）
  const pinsEl = $('pins')
  function pin(kind, id, label, note) {
    if (S.pins.some((p) => p.kind === kind && p.id === id)) { toast('info', '已在引用列表中'); return }
    S.pins.push({ kind, id, label, note })
    renderPins()
    if (S.view === 'priestess' || S.layout.focusChat || window.innerWidth <= 1020) closeDrawer()
    input.focus()
  }
  function clearPins() { S.pins = []; renderPins() }
  function renderPins() {
    pinsEl.replaceChildren(...S.pins.map((p, i) => h('span.pin', { title: `${p.kind} ${p.id}` },
      h('small', p.kind), h('b', p.label || p.id),
      h('button', { type: 'button', title: '移除', on: { click: () => { S.pins.splice(i, 1); renderPins() } } }, '×'))))
    pinsEl.classList.toggle('hidden', S.pins.length === 0)
    syncComposer()
  }

  // ---- 多模态与文件附件（选文件 / 拖拽 / Ctrl+V 贴图）
  const attachmentsEl = $('attachments')
  const visionHintEl = $('vision-hint')
  const companionEl = $('companion')
  const dropVeilEl = $('drop-veil')

  function isVisionCapableRoute() {
    const activeModel = (S.model.routing?.model || S.model.model || '').toLowerCase()
    return activeModel.includes('flash') || activeModel.includes('vision') || activeModel.includes('vl')
  }

  function buildAttachmentPromptPrefix(items) {
    const lines = items.map((a) => {
      const targetPath = a.absPath || a.relPath || a.name
      if (a.kind === 'image') {
        const dim = a.width && a.height ? `${a.width}×${a.height}, ` : ''
        return `- 图片：${targetPath}（${dim}${fmtBytes(a.size)}；请用 read_image 查看图像内容）`
      }
      if (a.kind === 'pdf' || a.kind === 'docx' || a.kind === 'xlsx') {
        return `- 文档：${targetPath}（${fmtBytes(a.size)}；请用 voidia_doc_inspect 查看结构或按需解析）`
      }
      return `- 文件：${targetPath}（${fmtBytes(a.size)}；请用 read 查看内容）`
    })
    return `[博士附带了以下工作区文件]\n${lines.join('\n')}`
  }

  function addAttachments(files) {
    if (!Array.isArray(files) || files.length === 0) return 0
    let added = 0
    for (const f of files) {
      if (!f || typeof f !== 'object') continue
      const key = f.absPath || f.relPath || f.name
      if (!key) continue
      if (S.attachments.some((x) => (x.absPath || x.relPath || x.name) === key)) continue
      S.attachments.push(f)
      added += 1
    }
    if (added > 0) {
      renderAttachments()
      if (S.view === 'priestess' || S.layout.focusChat || window.innerWidth <= 1020) closeDrawer()
      input.focus()
    }
    return added
  }

  function removeAttachment(idx) {
    S.attachments.splice(idx, 1)
    renderAttachments()
  }

  function clearAttachments() {
    S.attachments = []
    renderAttachments()
  }

  function renderAttachments() {
    if (!attachmentsEl) { syncComposer(); return }
    attachmentsEl.replaceChildren(...S.attachments.map((a, i) => h('div.att-chip', {
      title: `${a.relPath || a.absPath || a.name}（${fmtBytes(a.size)}）`,
    },
      a.kind === 'image' && a.previewUrl
        ? h('img.att-thumb', { src: a.previewUrl, alt: a.name, on: { click: () => void window.WB.panels?.openFile?.(a.relPath || a.absPath) } })
        : h('span.att-kind', { on: { click: () => void window.WB.panels?.openFile?.(a.relPath || a.absPath) } }, (a.kind || 'file').toUpperCase()),
      h('div.att-meta', { on: { click: () => void window.WB.panels?.openFile?.(a.relPath || a.absPath) } },
        h('b', a.name || a.relPath),
        h('small', [a.width && a.height ? `${a.width}×${a.height}` : null, fmtBytes(a.size), a.copied ? '已归档 .voidia-inbox' : '工作区直引'].filter(Boolean).join(' · ')),
      ),
      h('button.att-rm', { type: 'button', title: '移除附件', on: { click: () => removeAttachment(i) } }, '×'),
    )))
    attachmentsEl.classList.toggle('hidden', S.attachments.length === 0)

    if (visionHintEl) {
      const hasImage = S.attachments.some((a) => a.kind === 'image')
      const showHint = hasImage && !isVisionCapableRoute()
      if (!showHint) {
        visionHintEl.classList.add('hidden')
        visionHintEl.replaceChildren()
      } else {
        const canQuickSwitch = S.model.profile === 'deepseek' && (!S.model.routing || S.model.routing.activeTarget === 'cloud')
        visionHintEl.replaceChildren(
          h('span', '当前路由可能不支持直接读图（发送后模型仍可读取文件信息）；'),
          canQuickSwitch
            ? h('button.btn.ghost-sm', {
              type: 'button',
              on: {
                click: async () => {
                  const r = await mutate('model.select', { model: 'deepseek-flash' })
                  if (r.ok && r.data) setModelState(r.data)
                },
              },
            }, '一键切至 V4.1-Flash')
            : h('span.mute', '如需直接看图，请切至 DeepSeek 官方 · V4.1-Flash。'),
        )
        visionHintEl.classList.remove('hidden')
      }
    }
    syncComposer()
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        const res = String(reader.result || '')
        const idx = res.indexOf(',')
        resolve(idx >= 0 ? res.slice(idx + 1) : res)
      }
      reader.onerror = () => reject(reader.error || new Error('读取图片失败'))
      reader.readAsDataURL(blob)
    })
  }

  async function attachClipboardImage(blob, mimeType, name) {
    if (typeof window.voidia?.saveClipboardImage !== 'function') {
      toast('warn', '当前环境不支持剪贴板图片落盘')
      return false
    }
    try {
      const base64 = await blobToBase64(blob)
      const res = await window.voidia.saveClipboardImage({ base64, mimeType, name })
      if (!res?.ok || !res.file) {
        toast('err', res?.error || '保存剪贴板图片失败')
        return false
      }
      addAttachments([res.file])
      toast('ok', `已粘贴图片并归档至 ${res.file.relPath}`)
      return true
    } catch (e) {
      toast('err', `粘贴图片失败：${e instanceof Error ? e.message : String(e)}`)
      return false
    }
  }

  async function stageFileList(fileList, targetRelDir) {
    const files = Array.from(fileList || [])
    if (files.length === 0) return []
    const diskPaths = []
    const inlineImages = []
    for (const f of files) {
      const p = typeof window.voidia?.getPathForFile === 'function' ? window.voidia.getPathForFile(f) : (f.path || '')
      if (p) diskPaths.push(p)
      else if (f.type && f.type.startsWith('image/')) inlineImages.push(f)
    }
    const staged = []
    if (diskPaths.length > 0 && typeof window.voidia?.stageFiles === 'function') {
      const res = await window.voidia.stageFiles(diskPaths, targetRelDir ? { targetRelDir } : {})
      if (Array.isArray(res?.files) && res.files.length > 0) staged.push(...res.files)
      if (Array.isArray(res?.errors) && res.errors.length > 0) toast('warn', res.errors[0])
      else if (!res?.ok && res?.error) toast('err', res.error)
    }
    for (const img of inlineImages) {
      const base64 = await blobToBase64(img)
      const res = await window.voidia?.saveClipboardImage?.({ base64, mimeType: img.type, name: img.name })
      if (res?.ok && res.file) staged.push(res.file)
    }
    return staged
  }

  $('btn-attach')?.addEventListener('click', async () => {
    if (S.approval !== null) return
    if (typeof window.voidia?.pickFiles !== 'function') { toast('warn', '当前环境不支持本地文件选择器'); return }
    const res = await window.voidia.pickFiles()
    if (!res || res.canceled) return
    if (Array.isArray(res.files) && res.files.length > 0) {
      const n = addAttachments(res.files)
      if (n > 0) toast('ok', `已附加 ${n} 个文件`)
    }
    if (Array.isArray(res.errors) && res.errors.length > 0) toast('warn', res.errors[0])
    else if (!res.ok && res.error) toast('err', res.error)
  })

  input.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || [])
    const imgItem = items.find((it) => it.kind === 'file' && typeof it.type === 'string' && it.type.startsWith('image/'))
    if (!imgItem) return
    const blob = imgItem.getAsFile?.()
    if (!blob) return
    e.preventDefault()
    void attachClipboardImage(blob, imgItem.type, blob.name || '')
  })

  if (companionEl) {
    let dragDepth = 0
    const hasFiles = (e) => {
      const types = Array.from(e.dataTransfer?.types || [])
      return types.includes('Files') || (e.dataTransfer?.files?.length ?? 0) > 0
    }
    companionEl.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth += 1
      dropVeilEl?.classList.remove('hidden')
    })
    companionEl.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    })
    companionEl.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return
      dragDepth = Math.max(0, dragDepth - 1)
      if (dragDepth === 0) dropVeilEl?.classList.add('hidden')
    })
    companionEl.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth = 0
      dropVeilEl?.classList.add('hidden')
      if (S.approval !== null) { toast('warn', '正在等待审批，请先处理审批再附加文件'); return }
      const staged = await stageFileList(e.dataTransfer?.files)
      if (staged.length > 0) {
        const n = addAttachments(staged)
        if (n > 0) toast('ok', `已附加 ${n} 个文件`)
      }
    })
  }

  // ================================================================ 导出

  window.WB = {
    $, h, REDUCED, S, on, emit,
    fmtTime, fmtClock, fmtRel, fmtPct, fmtBytes, restart,
    query, mutate, mutateRaw, settleRpc, absorbBadRequest, resetRpc,
    msg, sysLine, delta, toolEvent, turnEnd, streamAppend, renderStreamBrief, openTranscriptModal, continueWithContext,
    setBusy, setPhase, setLink, setMode, parseModeFromHost, parseSessionFromHost, effectivePhase,
    toggleFocusChat, toggleRailCollapsed,
    EFFORT_META, OFFICIAL_ROUTES, ROUTE_MODES, PROFILE_SHORT, fmtWindow, formatRouteStatus, selectRouteMode, setModelState, parseModelFromHost, selectModelProfile, restartServe, closeModelPopover,
    setView, switchPersona, applyPersonaChannelState, seedChannelSessions, setSessionLabel, openDrawer, closeDrawer, updateCapsule,
    toast, modal, confirmBox, settleModal, showApproval, settleApproval,
    send, command, fill, abort, pin, addAttachments, clearAttachments, stageFileList, attachClipboardImage, autosize, syncComposer,
    isModalOpen: () => modalResolve !== null,
  }
})()
