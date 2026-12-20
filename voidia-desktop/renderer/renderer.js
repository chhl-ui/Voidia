/**
 * 渲染进程：纯 DOM。全部服务端交互经 window.voidia（preload 暴露的方法）。
 *
 * 会话状态机（与 owner-protocol.ts 对齐）：
 *   idle → delta 流 → turn-end → idle
 *   任何时刻可能来 approval.request → 显示审批卡 → answer 后回 idle
 *   awaiting-approval 期间 input 禁用（服务端会拒 prompt，不如在前端拦住）
 *
 * M2：侧栏命令按钮——/命令本来就走 prompt 通道，按钮只是快捷发送；
 *     host 文本里解析沙箱档位更新顶栏 chip。
 * M3：tool push 渲染成活动流水行（call/result 按 callId 对应）。
 * v2：type:'link' 是主进程本地推送（不在管道协议里），驱动开机序列与顶栏链路灯；
 *     命令面板 / 输入历史 / 审批快捷键都是纯客户端交互，不改协议。
 */
'use strict'

const $ = (id) => document.getElementById(id)
const log = $('log')
const input = $('input')
const sendBtn = $('send')
const phaseEl = $('phase')
const modeEl = $('mode')
const linkEl = $('link')
const approvalBox = $('approval')
const apprTool = $('appr-tool')
const apprCaps = $('appr-caps')
const apprReason = $('appr-reason')
const palette = $('palette')
const jumpBtn = $('jump')
const countEl = $('count')
const bootEl = $('boot')
const bootLog = $('boot-log')

const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches

/** 当前还在追加的 assistant 正文节点；turn-end 后归 null，下一条 delta 开新条目。 */
let openBody = null
/** 本回合是否已开过 assistant 条目（工具行之后的续写只显示正文）。 */
let turnSpoke = false
/** 待审批 callId；非 null 时输入禁用。 */
let pendingCallId = null
/** callId → 活动行元素：result 到达时把同一行改成完成/失败态。 */
const toolLines = new Map()
let linkState = 'connecting'
let linkedAt = 0
const stats = { turns: 0, tools: 0 }

// ---------------------------------------------------------------- 命令表（与 voidia-system src/cli/chat.ts 的分支对齐）

const COMMANDS = [
  { cmd: '/sandbox', args: '[view|edit|full]', desc: '查看或切换沙箱档位' },
  { cmd: '/tasks', desc: '列出任务' },
  { cmd: '/task', args: '<目标>', desc: '创建任务' },
  { cmd: '/task-approve', args: '<taskId>', desc: '批准本会话待批的任务' },
  { cmd: '/accept', args: '[taskId]', desc: '验收任务' },
  { cmd: '/reject', args: '<理由>', desc: '驳回本会话绑定的任务' },
  { cmd: '/cancel', args: '[taskId]', desc: '取消任务' },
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
]

// ---------------------------------------------------------------- 工具

function hhmmss(d = new Date()) { return d.toTimeString().slice(0, 8) }

function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = text
  return n
}

function nearBottom() { return log.scrollHeight - log.scrollTop - log.clientHeight < 80 }

/** 跟随到底；用户上翻时不抢滚动，改亮「有新消息」按钮。 */
function follow(wasNear) {
  if (wasNear) { log.scrollTop = log.scrollHeight; jumpBtn.classList.add('hidden') }
  else jumpBtn.classList.remove('hidden')
}

log.addEventListener('scroll', () => { if (nearBottom()) jumpBtn.classList.add('hidden') })
jumpBtn.addEventListener('click', () => { log.scrollTo({ top: log.scrollHeight, behavior: REDUCED ? 'auto' : 'smooth' }) })

function append(node) {
  const wasNear = nearBottom()
  $('empty')?.remove()
  log.appendChild(node)
  follow(wasNear)
  return node
}

/** 对话条目：头行（角色 + 时间）+ 正文。 */
function entry(role, text) {
  const wrap = el('div', `entry ${role}`)
  const meta = el('div', 'meta')
  meta.append(el('span', 'who', role === 'user' ? '博士' : 'VOIDIA'), el('time', '', hhmmss()))
  const body = el('div', role === 'assistant' ? 'text md' : 'text', role === 'assistant' ? '' : text)
  body._raw = text ?? ''
  if (role === 'assistant' && text) renderAssistantBody(body)
  wrap.append(meta, body)
  append(wrap)
  return body
}

function renderAssistantBody(body) {
  if (window.VOIDIAMarkdown) body.innerHTML = window.VOIDIAMarkdown.renderMarkdown(body._raw || '')
  else body.textContent = body._raw || ''
}

/** 系统行：宿主回显 / 错误 / 链路事件。 */
function sysLine(cls, text) {
  return append(el('div', `line ${cls}`, text))
}

function toolLine(phase, name, detail, isError) {
  const state = phase === 'call' ? 'pending' : isError === true ? 'err' : 'ok'
  const row = el('div', `line tool ${state}`)
  row.append(el('i', 'tmark'), el('span', 'tname', name), el('span', 'tdetail', detail ?? ''), el('time', '', hhmmss()))
  return append(row)
}

// ---------------------------------------------------------------- 顶栏状态

const PHASE_LABEL = { idle: '待命', running: '运行中', 'awaiting-approval': '待审批' }
const LINK_LABEL = { connecting: '接入中', up: '已接入', retry: '重连中', down: '已断开', busy: '被占用' }
const MODE_LABEL = { 'read-only': '仅可查看', 'workspace-write': '区内修改', 'danger-full-access': '完全权限' }

/**
 * 服务端只推 idle / awaiting-approval（terminal-server.ts 不发 running，审批结算后还会回推 idle），
 * 所以「运行中」由客户端推断：发出对话 / 收到 delta 或工具活动 → busy，turn-end → 清除。
 */
let serverPhase = 'idle'
let busy = false

function setBusy(v) { busy = v; setPhase(serverPhase) }

function setPhase(p) {
  serverPhase = p
  const phase = p === 'awaiting-approval' ? p : busy ? 'running' : p
  phaseEl.className = `phase ${phase}`
  phaseEl.querySelector('b').textContent = PHASE_LABEL[phase] ?? phase
  document.body.dataset.phase = phase
  if (phase !== 'running') openBody?.classList.remove('streaming')
  syncInput()
}

function setLink(state) {
  linkState = state
  linkEl.className = `link ${state}`
  linkEl.querySelector('b').textContent = LINK_LABEL[state]
  document.body.dataset.link = state
  syncInput()
}

function setMode(mode) {
  modeEl.textContent = MODE_LABEL[mode] ?? mode
  modeEl.className = `mode${mode === 'workspace-write' ? ' edit' : mode === 'danger-full-access' ? ' danger' : ''}`
  for (const btn of document.querySelectorAll('button.cmd[data-mode]')) {
    btn.toggleAttribute('data-active', btn.dataset.mode === mode)
  }
}

/** host 文本里捞档位回显：`当前沙箱档位：X（mode）` 或 `已切到 X（mode）`。 */
function parseModeFromHost(text) {
  const m = text.match(/（(read-only|workspace-write|danger-full-access)）/)
  if (m !== null) setMode(m[1])
}

function syncInput() {
  input.disabled = pendingCallId !== null
  sendBtn.disabled = pendingCallId !== null || linkState !== 'up'
}

function bumpStat(key) {
  stats[key] += 1
  const n = $(key)
  n.textContent = String(stats[key])
  if (!REDUCED) { n.classList.remove('tick'); void n.offsetWidth; n.classList.add('tick') }
}

setInterval(() => {
  if (linkState !== 'up') return
  const s = Math.floor((Date.now() - linkedAt) / 1000)
  $('uptime').textContent = [s / 3600, (s % 3600) / 60, s % 60].map((v) => String(Math.floor(v)).padStart(2, '0')).join(':')
}, 1000)

// ---------------------------------------------------------------- 开机序列

for (const [sel, text] of Object.entries(window.VOIDIA_COPY?.text ?? {})) {
  const n = document.querySelector(sel)
  if (n !== null) n.textContent = text
}
const BOOT_LINES = window.VOIDIA_COPY?.bootLines ?? ['释放神经递质', '校验博士身份', '接入罗德岛本舰终端']
let bootDone = false
let bootWaitLine = null
let bootPct = 0

function bootLine(text, cls = '') {
  const li = el('li', cls, text)
  bootLog.appendChild(li)
  return li
}

/** 进度只是节奏提示：自检行各占一段，最后 10% 留给真实接入结果。 */
function setBootPct(p) {
  bootPct = Math.max(bootPct, p)
  bootEl.style.setProperty('--pct', `${bootPct}%`)
  $('boot-pct').textContent = `${Math.round(bootPct)}%`
}

;(async () => {
  for (const [i, t] of BOOT_LINES.entries()) {
    bootWaitLine = bootLine(t, 'busy')
    setBootPct(((i + 1) / BOOT_LINES.length) * 90)
    if (i === BOOT_LINES.length - 1) break
    await new Promise((r) => setTimeout(r, REDUCED ? 0 : 220))
    bootWaitLine.className = 'ok'
  }
  bootEl.classList.add('waiting')
})()

/** 接入成功：亮出「开始唤醒」，点击或稍候自动进入。 */
function bootReady() {
  setBootPct(100)
  bootEl.classList.add('ready')
  setTimeout(finishBoot, REDUCED ? 0 : 1100)
}

function finishBoot() {
  if (bootDone) return
  bootDone = true
  document.body.removeAttribute('data-booting')
  setTimeout(() => { bootEl.remove(); input.focus() }, REDUCED ? 0 : 1000)
  setTimeout(() => { document.body.dataset.settled = '' }, REDUCED ? 0 : 1700)
}

bootEl.addEventListener('click', finishBoot)

// ---------------------------------------------------------------- 时钟 / VOICE / 视差

function tickClock() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  $('clock').textContent = `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
tickClock()
setInterval(tickClock, 10000)

/** VOICE 框：VOIDIA 最近一句宿主播报（首行），完整内容仍在消息流里。 */
function voice(text) {
  const first = text.replace(/^\[voidia\]\s*/, '').split('\n').find((l) => l.trim() !== '') ?? ''
  const v = $('voice')
  v.textContent = first
  if (!REDUCED) { v.classList.remove('swap'); void v.offsetWidth; v.classList.add('swap') }
}

// 鼠标视差：只写 --mx/--my（-1…1），用不用、用多少由主题决定
if (!REDUCED) {
  let raf = 0
  document.addEventListener('mousemove', (e) => {
    if (raf !== 0) return
    raf = requestAnimationFrame(() => {
      raf = 0
      document.body.style.setProperty('--mx', ((e.clientX / innerWidth) * 2 - 1).toFixed(3))
      document.body.style.setProperty('--my', ((e.clientY / innerHeight) * 2 - 1).toFixed(3))
    })
  })
}

// ---------------------------------------------------------------- 审批

function showApproval(req) {
  pendingCallId = req.callId
  apprTool.textContent = req.tool
  apprCaps.replaceChildren(...req.capabilities.map((c) => el('li', '', c)))
  apprReason.textContent = req.reason || ''
  approvalBox.classList.remove('hidden')
  document.body.dataset.overlay = 'approval'
  voice(`博士，${req.tool} 需要您的批准。`)
  syncInput()
  $('appr-yes').focus()
}

function settleApproval(allow) {
  if (pendingCallId === null) return
  window.voidia.answer(pendingCallId, allow)
  sysLine(allow ? 'host' : 'error', `${allow ? '已允许' : '已拒绝'}：${apprTool.textContent}`)
  voice(allow ? `已按博士指示放行 ${apprTool.textContent}。` : `已拒绝 ${apprTool.textContent}。`)
  pendingCallId = null
  approvalBox.classList.add('hidden')
  delete document.body.dataset.overlay
  syncInput()
  input.focus()
}

$('appr-yes').addEventListener('click', () => settleApproval(true))
$('appr-no').addEventListener('click', () => settleApproval(false))

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !bootDone) { finishBoot(); return }
  if (pendingCallId === null || e.ctrlKey || e.altKey || e.metaKey) return
  if (e.key === 'y' || e.key === 'Y') { e.preventDefault(); settleApproval(true) }
  else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); settleApproval(false) }
})

// ---------------------------------------------------------------- 输入：多行、历史、命令面板

const history = []
let histIdx = -1
let paletteItems = []
let paletteSel = 0

function autosize() {
  input.style.height = 'auto'
  // scrollHeight 不含边框；border-box 下要补回，否则永远差几像素而冒出滚动条
  input.style.height = `${Math.min(input.scrollHeight + input.offsetHeight - input.clientHeight, 200)}px`
  countEl.textContent = input.value.length > 0 ? `${input.value.length} 字` : ''
}

function renderPalette() {
  const v = input.value
  const open = v.startsWith('/') && !/\s/.test(v)
  paletteItems = open ? COMMANDS.filter((c) => c.cmd.startsWith(v)) : []
  if (paletteItems.length === 0) { palette.classList.add('hidden'); return }
  paletteSel = Math.min(paletteSel, paletteItems.length - 1)
  palette.replaceChildren(...paletteItems.map((c, i) => {
    const li = el('li', i === paletteSel ? 'sel' : '')
    li.setAttribute('role', 'option')
    li.append(el('b', '', c.cmd), el('span', 'args', c.args ?? ''), el('span', 'desc', c.desc))
    li.addEventListener('mousedown', (e) => { e.preventDefault(); pickCommand(i) })
    return li
  }))
  palette.classList.remove('hidden')
}

/** 选中命令：无参数的直接发送，有参数的补全后留给用户填。 */
function pickCommand(i) {
  const c = paletteItems[i]
  if (c === undefined) return
  if (c.args === undefined) { send(c.cmd); return }
  input.value = `${c.cmd} `
  autosize()
  renderPalette()
}

function send(text) {
  const t = (text ?? input.value).trim()
  if (t === '' || pendingCallId !== null) return
  if (linkState !== 'up') { sysLine('error', '未接入服务端，消息未发送；链路恢复后再试'); return }
  if (t.startsWith('/')) sysLine('cmd', t)
  else { entry('user', t); setBusy(true) }
  if (history.at(-1) !== t) history.push(t)
  histIdx = -1
  window.voidia.send(t)
  input.value = ''
  autosize()
  renderPalette()
  input.focus()
}

input.addEventListener('input', () => { paletteSel = 0; histIdx = -1; autosize(); renderPalette() })

input.addEventListener('keydown', (e) => {
  const palOpen = !palette.classList.contains('hidden')
  if (palOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault()
    paletteSel = (paletteSel + (e.key === 'ArrowDown' ? 1 : -1) + paletteItems.length) % paletteItems.length
    renderPalette()
    return
  }
  if (palOpen && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && input.value !== paletteItems[paletteSel].cmd))) {
    e.preventDefault()
    pickCommand(paletteSel)
    return
  }
  if (palOpen && e.key === 'Escape') { e.preventDefault(); palette.classList.add('hidden'); return }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); return }
  // 历史：光标在首行开头（或输入为空）时 ↑ 取上一条，↓ 回到更新的一条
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
sendBtn.addEventListener('click', () => send())

// M2：侧栏命令按钮——/命令走 prompt 通道，按钮只是省打字。
for (const btn of document.querySelectorAll('button.cmd[data-cmd]')) {
  btn.addEventListener('click', () => send(btn.dataset.cmd))
}
// 需要参数的命令（如 /memory <检索词>）：只填进输入框，等博士补全
for (const btn of document.querySelectorAll('button.cmd[data-fill]')) {
  btn.addEventListener('click', () => { input.value = btn.dataset.fill; autosize(); renderPalette(); input.focus() })
}

// ---------------------------------------------------------------- 推送

window.voidia.onPush((push) => {
  switch (push.type) {
    case 'link':
      if (push.state === 'up') {
        if (linkState !== 'up') linkedAt = Date.now()
        if (!bootDone) { bootWaitLine.className = 'ok'; bootWaitLine.textContent = BOOT_LINES.at(-1); bootLine('连接已建立', 'ok final'); bootReady() }
        else sysLine('link up', '所有者通道已接入')
        voice('博士，VOIDIA 已接入，随时待命。')
      } else if (push.state === 'retry') {
        const msg = `连不上服务端：${push.message}；${Math.round(push.delayMs / 1000)}s 后第 ${push.attempt + 1} 次重试`
        const full = `${msg}\n服务端没在运行时，用 voidia-desktop.cmd 启动会自动拉起 chat:serve`
        const last = document.querySelector('#log > .line.link.err:last-child')
        if (!bootDone) {
          bootWaitLine.className = 'err'
          bootWaitLine.textContent = msg
          if (push.attempt >= 2) { finishBoot(); sysLine('link err', full) }
        } else if (last !== null) last.textContent = full
        else sysLine('link err', full)
        voice('与本舰的连接中断，正在重试。')
      } else if (push.state === 'busy') {
        const full = `${push.message}；服务端同一时刻只接受一个客户端，${Math.round(push.delayMs / 1000)}s 后再试`
        const last = document.querySelector('#log > .line.link.err:last-child')
        if (!bootDone) { bootWaitLine.className = 'err'; bootWaitLine.textContent = push.message; finishBoot() }
        if (last !== null) last.textContent = full
        else sysLine('link err', full)
        voice('本舰终端正被其他客户端占用。')
      } else {
        sysLine('link err', push.message)
        voice('与本舰的连接已断开。')
      }
      if (push.state !== 'up') busy = false
      setLink(push.state)
      setPhase(serverPhase)
      // 必须在 setLink 之后：查询客户端按 linkState 判断能否发请求
      if (push.state === 'up') { window.VOIDIAQuery?.reset(); window.VOIDIAPages?.onLinkUp() }
      return
    case 'event':
      if (push.kind === 'delta') {
        const wasNear = nearBottom()
        if (!busy) setBusy(true)
        if (openBody === null) {
          openBody = entry('assistant', '')
          openBody.classList.add('streaming')
          // 同一回合里被工具行打断后的续写：不重复头行，保持时间顺序
          if (turnSpoke) openBody.parentElement.classList.add('cont')
          turnSpoke = true
        }
        openBody._raw = (openBody._raw || '') + ((openBody._raw || '') === '' ? push.text.replace(/^\n+/, '') : push.text)
        renderAssistantBody(openBody)
        follow(wasNear)
      } else if (push.kind === 'host') {
        parseModeFromHost(push.text)
        sysLine('host', push.text.replace(/\n$/, ''))
        voice(push.text)
        window.VOIDIAPages?.onHost(push.text)
      } else if (push.kind === 'turn-end') {
        openBody?.classList.remove('streaming')
        openBody = null
        turnSpoke = false
        setBusy(false)
        toolLines.clear()
        bumpStat('turns')
      }
      return
    case 'approval.request':
      showApproval(push)
      return
    case 'status':
      setPhase(push.phase)
      return
    case 'tool':
      if (!busy) setBusy(true)
      if (push.phase === 'call') {
        openBody?.classList.remove('streaming')
        openBody = null
        toolLines.set(push.callId, toolLine('call', push.name, push.detail))
        bumpStat('tools')
      } else {
        // result：复用 callId 定位，把 call 行改成完成/失败态（找不到就新起一行）
        const line = toolLines.get(push.callId)
        toolLines.delete(push.callId)
        if (line !== undefined) {
          const err = push.isError === true
          line.className = `line tool ${err ? 'err' : 'ok'}`
          line.querySelector('.tdetail').textContent = err && push.detail ? push.detail : ''
        } else {
          toolLine('result', push.name, push.detail, push.isError)
        }
      }
      return
    case 'query.result':
      window.VOIDIAQuery?.settle(push)
      return
    case 'error':
      // 旧服务端不认识 query，会回一条无 id 的 bad-request：由查询客户端吞掉并标记「不支持」
      if (push.code === 'bad-request' && window.VOIDIAQuery?.absorbBadRequest() === true) return
      sysLine('error', `[${push.code}] ${push.message}`)
      return
  }
})

syncInput()
// 订阅已就位：让主进程补发页面加载期间缓冲的推送（link up / 欢迎播报等）
// ---------------------------------------------------------------- 模型后端重启
// 切预设只写选择，provider 与上下文窗口都是 serve 启动期定的，所以必须重启才生效。
// 重启后管道名会变，但主进程重连时每次重读 endpoint，不需要在这里做任何重连动作。
const restartBtn = $('serve-restart')
restartBtn.addEventListener('click', async () => {
  if (!window.confirm('重启 chat:serve？当前对话会中断，重启后自动重连。')) return
  restartBtn.disabled = true
  sysLine('sys', '[voidia] 正在重启 chat:serve…')
  try {
    const r = await window.voidia.restartServe()
    sysLine('sys', r?.killed === true
      ? '[voidia] 已停止旧 serve；新进程在「voidia-serve」窗口启动，连上后这条链路会自动恢复'
      : '[voidia] 没有运行中的 serve，已直接启动新进程')
  } catch (e) {
    sysLine('err', `[voidia] 重启失败：${e instanceof Error ? e.message : String(e)}`)
  } finally {
    restartBtn.disabled = false
  }
})

window.voidia.ready()
autosize()
