/**
 * 二级页面：任务 / 会话 / 记忆 / 意图。
 *
 * 读：经只读查询协议（query，草案见 设计和计划\VOIDIA-DESKTOP-QUERY-PROTOCOL-DRAFT-2026-11-06.md）
 *     拿结构化数据。服务端未实装时降级成说明 + 「在终端执行」入口，不解析宿主文本。
 * 写：一律发现有 / 命令（验收、取消、切换、遗忘……），保留 owner 通道与审计链原样；
 *     命令的宿主回显照常进终端消息流，同时截一份显示在页面底部提示里。
 *
 * 依赖 renderer.js 的全局：$ el send voice setMode linkState pendingCallId REDUCED input autosize renderPalette
 */
'use strict'

;(() => {
  // ---------------------------------------------------------------- 查询客户端

  const QUERY_TIMEOUT_MS = 4000
  const Q = { supported: 'unknown', seq: 0, pending: new Map() }
  const UNSUPPORTED = { ok: false, code: 'unsupported', message: '服务端尚未实装只读查询协议' }

  function markUnsupported() {
    Q.supported = 'no'
    for (const p of Q.pending.values()) { clearTimeout(p.timer); p.resolve(UNSUPPORTED) }
    Q.pending.clear()
  }

  /** @returns {Promise<{ok:true,data:any}|{ok:false,code:string,message:string}>} */
  function ask(what, args) {
    if (linkState !== 'up') return Promise.resolve({ ok: false, code: 'offline', message: '未接入服务端' })
    if (Q.supported === 'no') return Promise.resolve(UNSUPPORTED)
    const id = `q${++Q.seq}-${Date.now().toString(36)}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        Q.pending.delete(id)
        if (Q.supported !== 'yes') markUnsupported()
        resolve(Q.supported === 'no' ? UNSUPPORTED : { ok: false, code: 'timeout', message: '查询超时' })
      }, QUERY_TIMEOUT_MS)
      Q.pending.set(id, { resolve, timer })
      window.voidia.query(id, what, args)
    })
  }

  window.VOIDIAQuery = {
    ask,
    settle(push) {
      const p = Q.pending.get(push.id)
      if (p === undefined) return
      Q.pending.delete(push.id)
      clearTimeout(p.timer)
      Q.supported = 'yes'
      p.resolve(push.ok ? { ok: true, data: push.data } : { ok: false, code: push.error?.code ?? 'internal', message: push.error?.message ?? '查询失败' })
    },
    /** 旧服务端对未知请求回无 id 的 bad-request：有查询在等时把它认作「不支持」。 */
    absorbBadRequest() {
      if (Q.supported === 'yes' || Q.pending.size === 0) return false
      markUnsupported()
      return true
    },
    reset() { Q.supported = 'unknown' },
  }

  // ---------------------------------------------------------------- 小工具

  const pageEl = $('page')
  const pageBody = $('page-body')
  const pageTools = $('page-tools')
  const toastEl = $('page-toast')

  const p2 = (n) => String(n).padStart(2, '0')
  function fmtTime(ms) {
    if (typeof ms !== 'number') return '—'
    const d = new Date(ms)
    return `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
  }
  function fmtRel(ms) {
    const diff = ms - Date.now()
    const a = Math.abs(diff) / 60000
    const s = a < 60 ? `${Math.round(a)} 分钟` : a < 1440 ? `${Math.round(a / 60)} 小时` : `${Math.round(a / 1440)} 天`
    return diff >= 0 ? `${s}后` : `${s}前`
  }
  function btn(label, cls, onClick, en) {
    const b = el('button', `pbtn ${cls}`)
    b.type = 'button'
    b.append(el('b', '', label))
    if (en) b.append(el('small', '', en))
    b.addEventListener('click', onClick)
    return b
  }
  function tag(text, cls = '') { return el('span', `ptag ${cls}`, text) }

  // ---------------------------------------------------------------- 宿主回显截取（只用于页面提示）

  let replyWaiter = null
  window.VOIDIAPages = {
    onHost(text) {
      if (replyWaiter === null) return
      replyWaiter.texts.push(text.replace(/\n$/, ''))
      clearTimeout(replyWaiter.timer)
      replyWaiter.timer = setTimeout(replyWaiter.done, 350)
    },
    onLinkUp() {
      void ask('sandbox').then((r) => { if (r.ok && typeof r.data?.mode === 'string') setMode(r.data.mode) })
      if (current !== null) void render()
    },
  }

  /** 发一条 / 命令，并截取随后到达的宿主回显（静默 350ms 视为结束，最长等 4s）。 */
  function runCmd(cmd) {
    if (replyWaiter !== null) replyWaiter.done()
    return new Promise((resolve) => {
      const w = { texts: [], timer: 0 }
      w.done = () => { clearTimeout(w.timer); clearTimeout(w.cap); if (replyWaiter === w) replyWaiter = null; resolve(w.texts.join('\n')) }
      w.cap = setTimeout(w.done, 4000)
      replyWaiter = w
      send(cmd)
    })
  }

  let toastTimer = 0
  function toast(text) {
    if (!text) return
    toastEl.querySelector('p').textContent = text.replace(/^\[voidia\]\s*/gm, '')
    toastEl.classList.remove('hidden')
    if (!REDUCED) { toastEl.classList.remove('swap'); void toastEl.offsetWidth; toastEl.classList.add('swap') }
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 7000)
  }

  /** 执行写命令 → 提示回显 → 刷新本页。 */
  async function act(cmd) {
    if (pendingCallId !== null) { toast('正在等待审批，处理完再操作'); return }
    if (linkState !== 'up') { toast('未接入服务端'); return }
    toast(await runCmd(cmd))
    await render()
  }

  // ---------------------------------------------------------------- 本地确认带

  const confirmEl = $('confirm')
  let confirmResolve = null
  function confirmBox(title, body, yesLabel = '确认') {
    $('confirm-title').textContent = title
    $('confirm-body').textContent = body
    $('confirm-yes').lastChild.textContent = yesLabel
    confirmEl.classList.remove('hidden')
    document.body.dataset.overlay = 'confirm'
    $('confirm-no').focus()
    return new Promise((resolve) => { confirmResolve = resolve })
  }
  function settleConfirm(v) {
    if (confirmResolve === null) return
    confirmEl.classList.add('hidden')
    delete document.body.dataset.overlay
    const r = confirmResolve
    confirmResolve = null
    r(v)
  }
  $('confirm-yes').addEventListener('click', () => settleConfirm(true))
  $('confirm-no').addEventListener('click', () => settleConfirm(false))

  // ---------------------------------------------------------------- 页面框架

  let current = null
  let renderSeq = 0

  const PAGES = {
    tasks: { title: '任务', sub: 'MISSION', render: renderTasks, fallback: '/tasks' },
    sessions: { title: '会话', sub: 'ARCHIVE', render: renderSessions, fallback: '/sessions' },
    memory: { title: '记忆', sub: 'MEMORY', render: renderMemory, fallback: '/memory ' },
    intents: { title: '意图', sub: 'INTENT', render: renderIntents, fallback: '/intent' },
  }

  function open(name) {
    if (PAGES[name] === undefined) return
    current = name
    $('page-title').textContent = PAGES[name].title
    $('page-sub').textContent = PAGES[name].sub
    document.body.dataset.page = name
    toastEl.classList.add('hidden')
    void render()
    $('page-back').focus()
  }

  function close() {
    if (current === null) return
    current = null
    delete document.body.dataset.page
    input.focus()
  }

  async function render() {
    if (current === null) return
    const seq = ++renderSeq
    const page = PAGES[current]
    pageTools.replaceChildren()
    await page.render(() => seq === renderSeq)
  }

  /** 统一处理查询失败：不支持 → 说明 + 终端入口；其余 → 错误原因。返回 true 表示已接管页面。 */
  function failed(r) {
    if (r.ok) return false
    const page = PAGES[current]
    const box = el('div', 'pstate')
    if (r.code === 'unsupported') {
      box.append(
        el('div', 'pstate-title', '本页需要结构化查询'),
        el('p', '', '当前 voidia-system 还没有实装只读查询协议（query），这里无法列出数据。协议草案在「设计和计划」目录 VOIDIA-DESKTOP-QUERY-PROTOCOL-DRAFT-2026-11-06.md，服务端实装后本页自动可用。'),
      )
      const fb = page.fallback
      box.append(btn(fb.endsWith(' ') ? `在终端里 ${fb.trim()}` : `在终端执行 ${fb}`, 'primary', () => {
        close()
        if (fb.endsWith(' ')) { input.value = fb; autosize(); renderPalette(); input.focus() } else send(fb)
      }, 'OPEN IN TERMINAL'))
    } else {
      box.append(el('div', 'pstate-title', r.code === 'offline' ? '未接入本舰' : '调取失败'), el('p', '', r.message))
      box.append(btn('重试', '', () => void render(), 'RETRY'))
    }
    pageBody.replaceChildren(box)
    return true
  }

  function loading() { pageBody.replaceChildren(el('div', 'pstate loading', '正在向本舰调取数据')) }

  // ---------------------------------------------------------------- 任务

  const PHASE = {
    draft: ['草案', 'mute'], active: ['进行中', 'blue'], paused: ['已暂停', 'mute'], blocked: ['受阻', 'orange'],
    verifying: ['待验收', 'yellow'], done: ['已完成', 'ink'], cancelled: ['已取消', 'mute'], 'stopped-by-owner': ['已叫停', 'red'],
  }
  const TASK_FILTER = {
    open: ['进行中', (t) => ['draft', 'active', 'paused', 'blocked'].includes(t.phase)],
    verifying: ['待验收', (t) => t.phase === 'verifying'],
    closed: ['已结束', (t) => ['done', 'cancelled', 'stopped-by-owner'].includes(t.phase)],
    all: ['全部', () => true],
  }
  let taskFilter = 'open'
  let taskSel = null

  async function renderTasks(alive) {
    loading()
    const r = await ask('tasks')
    if (!alive() || failed(r)) return
    const { tasks = [], boundTaskId = null } = r.data ?? {}

    const tabs = el('div', 'ptabs')
    for (const [k, [label, fn]] of Object.entries(TASK_FILTER)) {
      const t = el('button', k === taskFilter ? 'on' : '', `${label} ${tasks.filter(fn).length}`)
      t.addEventListener('click', () => { taskFilter = k; void render() })
      tabs.append(t)
    }
    pageTools.append(tabs, btn('新建任务', 'primary', () => newTaskForm(list), 'NEW'))

    const shown = tasks.filter(TASK_FILTER[taskFilter][1]).sort((a, b) => b.updatedAt - a.updatedAt)
    if (!shown.some((t) => t.id === taskSel)) taskSel = shown[0]?.id ?? null

    const split = el('div', 'psplit')
    const list = el('div', 'plist')
    if (shown.length === 0) list.append(el('div', 'pempty', `没有${TASK_FILTER[taskFilter][0]}的任务`))
    for (const t of shown) {
      const [label, tone] = PHASE[t.phase] ?? [t.phase, 'mute']
      const item = el('button', `pitem tone-${tone}${t.id === taskSel ? ' sel' : ''}`)
      const meta = el('div', 'pitem-meta')
      meta.append(tag(label, tone), el('span', 'num', t.id), t.id === boundTaskId ? tag('本会话', 'blue') : '')
      item.append(el('b', '', t.title), meta)
      item.addEventListener('click', () => { taskSel = t.id; void render() })
      list.append(item)
    }
    split.append(list, taskDetail(shown.find((t) => t.id === taskSel), boundTaskId))
    pageBody.replaceChildren(split)
  }

  function newTaskForm(list) {
    if (list.querySelector('.pform')) return
    const f = el('form', 'pform')
    const i = el('input')
    i.placeholder = '任务目标，例如：整理本周实验数据并出一份摘要'
    f.append(i, btn('开始', 'primary', () => {}, 'START'))
    f.addEventListener('submit', (e) => { e.preventDefault(); if (i.value.trim() !== '') void act(`/task ${i.value.trim()}`) })
    f.querySelector('button').type = 'submit'
    list.prepend(f)
    i.focus()
  }

  function bar(label, used, limit, fmt) {
    const row = el('div', 'pbar')
    const pct = typeof limit === 'number' && limit > 0 ? Math.min(100, (used / limit) * 100) : null
    row.append(el('span', 'pbar-label', label), el('span', 'num', `${fmt(used)}${pct === null ? '' : ` / ${fmt(limit)}`}`))
    const track = el('i', `pbar-track${pct !== null && pct >= 90 ? ' hot' : ''}`)
    track.style.setProperty('--w', `${pct ?? 0}%`)
    row.append(track)
    return row
  }

  function taskDetail(t, boundTaskId) {
    const d = el('div', 'pdetail')
    if (t === undefined) { d.append(el('div', 'pempty', '选择左侧任务查看详情')); return d }
    const [label, tone] = PHASE[t.phase] ?? [t.phase, 'mute']
    const head = el('div', 'pdetail-head')
    head.append(tag(label, tone), t.id === boundTaskId ? tag('已绑定本会话', 'blue') : '', el('span', 'num', `${t.id}　rev ${t.revision}`))
    d.append(head, el('h2', '', t.title))
    if (t.objective && t.objective !== t.title) d.append(el('p', 'pobj', t.objective))
    if (t.blockedReason) d.append(el('div', 'pnote orange', `受阻：${t.blockedReason.message}（${t.blockedReason.code}）`))
    if (t.lastRejection) d.append(el('div', 'pnote red', `上次驳回：${t.lastRejection}`))

    const sec = (title, en) => { const s = el('div', 'psec'); s.append(el('div', 'psec-title', title), el('small', '', en)); return s }
    const b = t.budget ?? {}
    const u = t.usage ?? { costUsd: 0, rounds: 0, ms: 0 }
    const budget = el('div', 'pblock')
    budget.append(
      bar('费用', u.costUsd, b.maxCostUsd, (v) => `$${Number(v).toFixed(2)}`),
      bar('轮次', u.rounds, b.maxRounds, (v) => String(v)),
      bar('时长', u.ms, b.maxMs, (v) => `${Math.round(v / 60000)} 分钟`),
    )
    d.append(sec('预算与用量', 'BUDGET'), budget)

    const res = t.resume ?? {}
    const resume = el('div', 'pblock')
    resume.append(el('div', 'pkv', `已完成步骤：${res.lastCompletedStep ?? '无'}`), el('div', 'pkv', `下一步：${res.next ?? '未记录'}`))
    if (Array.isArray(res.open) && res.open.length > 0) {
      const ul = el('ul', 'popen')
      for (const o of res.open) ul.append(el('li', '', o))
      resume.append(ul)
    }
    d.append(sec('进度', 'RESUME'), resume)
    d.append(el('div', 'ptimes', `创建 ${fmtTime(t.createdAt)}　更新 ${fmtTime(t.updatedAt)}　验收方式 ${t.acceptance?.kind === 'checks' ? '自动检查' : '博士确认'}`))

    const acts = el('div', 'pacts')
    if (t.phase === 'draft') acts.append(btn('批准并绑定本会话', 'primary', () => void act(`/task-approve ${t.id}`), 'APPROVE'))
    if (t.phase === 'verifying') {
      acts.append(btn('验收通过', 'primary', () => void act(`/accept ${t.id}`), 'ACCEPT'))
      // /reject 只作用于本会话绑定的任务（chat.ts runReject 的 id 恒为空）
      if (t.id === boundTaskId) acts.append(btn('驳回', '', () => rejectForm(acts), 'REJECT'))
    }
    if (['draft', 'active', 'paused', 'blocked', 'verifying'].includes(t.phase)) {
      acts.append(btn('取消任务', 'danger', async () => {
        if (await confirmBox('取消这个任务？', `${t.title}\n${t.id}\n取消后任务进入 cancelled，不可恢复。`, '取消任务')) void act(`/cancel ${t.id}`)
      }, 'CANCEL'))
    }
    if (acts.childElementCount > 0) d.append(acts)
    return d
  }

  function rejectForm(acts) {
    if (acts.querySelector('.pform')) return
    const f = el('form', 'pform')
    const i = el('input')
    i.placeholder = '驳回理由（会写进账本，VOIDIA 据此返工）'
    const b = btn('提交驳回', 'danger', () => {}, 'SUBMIT')
    b.type = 'submit'
    f.append(i, b)
    f.addEventListener('submit', (e) => { e.preventDefault(); if (i.value.trim() !== '') void act(`/reject ${i.value.trim()}`) })
    acts.after(f)
    i.focus()
  }

  // ---------------------------------------------------------------- 会话

  async function renderSessions(alive) {
    loading()
    const r = await ask('sessions')
    if (!alive() || failed(r)) return
    const { sessions = [], currentSessionId = null } = r.data ?? {}
    pageTools.append(btn('新会话', 'primary', () => void act('/new'), 'NEW SESSION'), btn('刷新', '', () => void render(), 'REFRESH'))

    const rows = [...sessions].sort((a, b) =>
      (b.sessionId === currentSessionId) - (a.sessionId === currentSessionId) || b.live - a.live || (b.lastModifiedMs ?? 0) - (a.lastModifiedMs ?? 0))
    const list = el('div', 'prows')
    if (rows.length === 0) list.append(el('div', 'pempty', '还没有会话记录'))
    for (const s of rows) {
      const isCur = s.sessionId === currentSessionId
      const row = el('div', `prow${isCur ? ' cur' : ''}`)
      const main = el('div', 'prow-main')
      const tags = el('div', 'prow-tags')
      if (isCur) tags.append(tag('当前', 'yellow'))
      tags.append(s.live ? tag('活跃', 'blue') : tag('休眠', 'mute'), s.onDisk ? tag('已存盘', 'ink') : '')
      main.append(el('b', 'mono', s.sessionId), tags)
      const side = el('div', 'prow-side')
      side.append(el('span', 'num', s.lastModifiedMs === null ? '仅内存' : fmtTime(s.lastModifiedMs)))
      if (s.live && !isCur) side.append(btn('切换', 'primary', () => void act(`/switch ${s.sessionId}`), 'SWITCH'))
      if (!isCur && s.onDisk) {
        side.append(btn('删除', 'danger', async () => {
          // 先跑不带 --yes 的计划，把将删除的目录与大小给博士看，再确认执行
          const plan = await runCmd(`/forget-session ${s.sessionId}`)
          if (await confirmBox('删除这个会话？', plan || s.sessionId, '删除会话')) void act(`/forget-session ${s.sessionId} --yes`)
        }, 'DELETE'))
      }
      row.append(main, side)
      list.append(row)
    }
    pageBody.replaceChildren(list)
  }

  // ---------------------------------------------------------------- 记忆

  let memQuery = ''

  async function renderMemory(alive) {
    const form = el('form', 'psearch')
    const i = el('input')
    i.placeholder = '检索长期记忆：人名、项目、偏好、某次说过的话……'
    i.value = memQuery
    const go = btn('检索', 'primary', () => {}, 'SEARCH')
    go.type = 'submit'
    form.append(i, go)
    form.addEventListener('submit', (e) => { e.preventDefault(); memQuery = i.value.trim(); void render() })
    const results = el('div', 'prows')
    pageBody.replaceChildren(form, results)
    i.focus()
    if (memQuery === '') { results.append(el('div', 'pempty', '输入检索词后回车')); return }

    results.append(el('div', 'pstate loading', '正在检索'))
    const r = await ask('memory', { query: memQuery })
    if (!alive()) return
    if (!r.ok) {
      if (failed(r)) pageBody.prepend(form)
      return
    }
    const hits = r.data?.hits ?? []
    results.replaceChildren()
    if (hits.length === 0) results.append(el('div', 'pempty', `「${memQuery}」无命中`))
    for (const h of hits) {
      const row = el('div', 'prow mem')
      const main = el('div', 'prow-main')
      const tags = el('div', 'prow-tags')
      tags.append(tag(h.kind, 'ink'), el('span', 'num', h.time ?? '时间未知'), el('span', 'num mute', h.id))
      main.append(el('p', '', h.text), tags)
      const side = el('div', 'prow-side')
      side.append(
        btn('更正', '', () => correctForm(row, h), 'CORRECT'),
        btn('遗忘', 'danger', async () => {
          const plan = await runCmd(`/forget ${h.id}`)
          if (await confirmBox('遗忘这条记忆？', plan || h.text, '遗忘')) void act(`/forget ${h.id} --yes`)
        }, 'FORGET'),
      )
      row.append(main, side)
      results.append(row)
    }
  }

  function correctForm(row, h) {
    if (row.nextElementSibling?.classList.contains('pform')) return
    const f = el('form', 'pform')
    const i = el('input')
    i.value = h.text
    const b = btn('提交更正', 'primary', () => {}, 'SUBMIT')
    b.type = 'submit'
    f.append(i, b)
    f.addEventListener('submit', (e) => { e.preventDefault(); if (i.value.trim() !== '') void act(`/correct ${h.id} ${i.value.trim()}`) })
    row.after(f)
    i.focus()
  }

  // ---------------------------------------------------------------- 意图

  let intentAll = false
  const INTENT_STATUS = { pending: ['待触发', 'blue'], fired: ['已触发', 'ink'], cancelled: ['已取消', 'mute'] }

  async function renderIntents(alive) {
    loading()
    const r = await ask('intents', { all: intentAll })
    if (!alive() || failed(r)) return
    const intents = [...(r.data?.intents ?? [])].sort((a, b) => a.fireAtMs - b.fireAtMs)
    const tabs = el('div', 'ptabs')
    for (const [v, label] of [[false, '待触发'], [true, '全部']]) {
      const t = el('button', v === intentAll ? 'on' : '', label)
      t.addEventListener('click', () => { intentAll = v; void render() })
      tabs.append(t)
    }
    pageTools.append(tabs)

    const list = el('div', 'prows')
    if (intents.length === 0) list.append(el('div', 'pempty', intentAll ? '还没有意图记录' : '没有待触发的意图'))
    for (const it of intents) {
      const [label, tone] = INTENT_STATUS[it.status] ?? [it.status, 'mute']
      const row = el('div', 'prow')
      const main = el('div', 'prow-main')
      main.append(el('b', 'serif', it.action), el('p', 'quote', `「${it.conditionRaw}」`))
      const tags = el('div', 'prow-tags')
      tags.append(tag(label, tone), el('span', 'num', `计划 ${fmtTime(it.fireAtMs)}`), it.status === 'pending' ? el('span', 'num blue', fmtRel(it.fireAtMs)) : '')
      if (it.firedAtMs) tags.append(el('span', 'num', `实触发 ${fmtTime(it.firedAtMs)}`))
      main.append(tags)
      const side = el('div', 'prow-side')
      if (it.status === 'pending') {
        side.append(btn('取消', 'danger', async () => {
          if (await confirmBox('取消这条意图？', `${it.action}\n「${it.conditionRaw}」`, '取消意图')) void act(`/intent cancel ${it.intentId}`)
        }, 'CANCEL'))
      }
      row.append(main, side)
      list.append(row)
    }
    pageBody.replaceChildren(list)
  }

  // ---------------------------------------------------------------- 入口与键盘

  for (const t of document.querySelectorAll('[data-page]')) {
    if (t === pageEl) continue
    t.addEventListener('click', () => open(t.dataset.page))
  }
  $('page-back').addEventListener('click', close)

  document.addEventListener('keydown', (e) => {
    if (confirmResolve !== null) {
      if (e.key === 'Escape') { e.preventDefault(); settleConfirm(false) }
      else if (e.key === 'Enter' && document.activeElement !== $('confirm-no')) { e.preventDefault(); settleConfirm(true) }
      return
    }
    if (e.key === 'Escape' && current !== null && pendingCallId === null && palette.classList.contains('hidden')) {
      e.preventDefault()
      close()
    }
  })
})()
