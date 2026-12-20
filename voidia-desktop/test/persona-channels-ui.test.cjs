/**
 * 双人格独立频道桌面端行为回归测试：
 * 在轻量 DOM 替身上直接加载 workbench/core.js，验证：
 * 1. VOIDIA ↔ 普瑞赛斯切换各自保存并无损恢复独立消息流与 sessionId；
 * 2. 运行中（S.busy=true）拒绝切换，不发 persona.switch 也不串流；
 * 3. 单频道 `/new` 回执只清空当前频道流，另一频道消息完整保留；
 * 4. state/patch + mutate 响应双重到达时幂等不丢流。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function makeClassList(el) {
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
      el.classList = makeClassList(el)
      for (const part of _className.split(/\s+/)) if (part) el.classList.add(part)
    },
    get textContent() { return this._text },
    set textContent(v) { this._text = String(v ?? ''); this.childNodes = [] },
    get innerHTML() { return this._html },
    set innerHTML(v) { this._html = String(v ?? '') },
    get childElementCount() { return this.childNodes.length },
    get firstElementChild() { return this.childNodes[0] ?? null },
    get previousElementSibling() { return null },
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue
        if (typeof n === 'string') this._text += n
        else { n.parentNode = this; this.childNodes.push(n) }
      }
    },
    replaceChildren(...nodes) {
      this.childNodes = []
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
    querySelector(sel) {
      const upper = /^[a-z]+$/i.test(sel) ? sel.toUpperCase() : null
      for (const c of this.childNodes) {
        if (upper !== null && c.tagName === upper) return c
        if (sel.includes('.msg.user') && (c.classList?.contains('msg') || String(c.className).includes('msg'))) return c
        const hit = c.querySelector?.(sel)
        if (hit) return hit
      }
      return null
    },
    querySelectorAll() { return [] },
    scrollTo() {},
    focus() {},
    closest() { return null },
  }
  el.classList = makeClassList(el)
  return el
}

function loadWorkbenchCore() {
  const ids = [
    'stream', 'jump', 'input', 'send', 'palette', 'pins', 'hint', 'count',
    'link-chip', 'phase-chip', 'mode-chip', 'model-chip', 'clock',
    'comp-name', 'comp-session', 'greet', 'stream-empty',
    'capsule', 'capsule-text', 'capsule-meta',
    'model-btn', 'model-btn-label', 'model-btn-sub', 'model-popover', 'model-pop-ctx',
    'mp-profiles', 'mp-hybrid-sec', 'mp-hybrid-modes', 'mp-hybrid-status',
    'mp-routes-sec', 'mp-routes', 'mp-restart-hint', 'mp-restart-btn',
    'effort-bar', 'toasts', 'scrim', 'modal', 'modal-title', 'modal-sub', 'modal-body', 'modal-no', 'modal-yes',
    'approval', 'appr-title', 'appr-tool', 'appr-caps', 'appr-reason', 'appr-no', 'appr-yes',
    'btn-focus', 'btn-new', 'rail-toggle', 'drawer-close', 'splitter',
  ]
  const byId = new Map(ids.map((id) => [id, makeEl('div', id)]))
  byId.get('stream').append(byId.get('stream-empty'))
  for (const cid of ['model-chip', 'link-chip', 'phase-chip']) {
    byId.get(cid).append(makeEl('b'), makeEl('small'))
  }
  byId.get('rail-toggle').append(makeEl('span'))

  const personaBtns = [makeEl('button'), makeEl('button')]
  personaBtns[0].dataset.persona = 'voidia'
  personaBtns[1].dataset.persona = 'priestess'

  const mutateCalls = []
  const queryCalls = []
  const body = makeEl('body')
  body.dataset.view = 'voidia'

  const findByIdIn = (node, id) => {
    if (!node) return null
    if (node.id === id) return node
    for (const c of node.childNodes ?? []) {
      const hit = findByIdIn(c, id)
      if (hit) return hit
    }
    return null
  }

  const document = {
    body,
    documentElement: makeEl('html'),
    getElementById(id) {
      if (id === 'stream-empty' || id === 'greet') return findByIdIn(byId.get('stream'), id)
      return byId.get(id) ?? null
    },
    createElement(tag) { return makeEl(tag) },
    createElementNS(_ns, tag) { return makeEl(tag) },
    createTextNode(t) { return { nodeType: 3, textContent: String(t) } },
    querySelector(sel) {
      if (sel.startsWith('#')) return byId.get(sel.slice(1)) ?? null
      return null
    },
    querySelectorAll(sel) {
      if (sel === '[data-persona]') return personaBtns
      return []
    },
    addEventListener() {},
  }

  const windowObj = {
    innerWidth: 1440,
    matchMedia: () => ({ matches: true }),
    voidia: {
      send() {},
      answer() {},
      abort() {},
      chrome() {},
      query(id, what, args) {
        queryCalls.push({ id, what, args })
        queueMicrotask(() => {
          windowObj.WB.settleRpc({ id, ok: true, data: { turns: [] } })
        })
      },
      mutate(id, op, args) {
        mutateCalls.push({ id, op, args })
        queueMicrotask(() => {
          const preset = args?.preset
          const sid = preset === 'priestess' ? 'voidia-ch-priestess-1' : 'voidia-serve-1'
          windowObj.WB.settleRpc({
            id,
            ok: true,
            data: {
              active: preset,
              sessionId: sid,
              previousSessionId: preset === 'priestess' ? 'voidia-serve-1' : 'voidia-ch-priestess-1',
              created: preset === 'priestess',
              channels: { voidia: 'voidia-serve-1', priestess: 'voidia-ch-priestess-1' },
              boundTask: preset === 'voidia' ? { id: 't-1', title: '光学仿真', phase: 'active' } : null,
            },
          })
        })
      },
    },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.get(k) ?? null },
      setItem(k, v) { this._m.set(k, String(v)) },
    },
    requestAnimationFrame(fn) { fn(); return 1 },
    cancelAnimationFrame() {},
  }

  const sandbox = {
    window: windowObj,
    document,
    navigator: {},
    localStorage: windowObj.localStorage,
    matchMedia: windowObj.matchMedia,
    requestAnimationFrame: windowObj.requestAnimationFrame,
    cancelAnimationFrame: windowObj.cancelAnimationFrame,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t },
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    queueMicrotask,
    Node: Object,
    console,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    JSON,
    URL,
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'workbench', 'core.js'), 'utf8')
  vm.runInNewContext(src, sandbox, { filename: 'core.js' })
  return { WB: windowObj.WB, byId, mutateCalls, queryCalls }
}

test('UI1 双频道往返切换各自保留独立消息流、sessionId 与绑定任务胶囊', async () => {
  const { WB, byId, mutateCalls } = loadWorkbenchCore()
  WB.S.link = 'up'
  WB.S.persona = { active: 'voidia', presets: ['voidia', 'priestess'], channels: { voidia: 'voidia-serve-1' }, available: 'yes' }
  WB.setSessionLabel('voidia-serve-1')

  // 在 VOIDIA 频道发两条消息
  WB.msg('user', '跑一下 Zemax 12 模块测试')
  WB.msg('assistant', 'VOIDIA 战术汇报：12 模块 PASS')
  assert.equal(byId.get('stream').childNodes.length, 2)

  // 切到普瑞赛斯频道：流应清空为普瑞赛斯专属空态，且不带 VOIDIA 消息
  await WB.switchPersona('priestess')
  assert.equal(mutateCalls.length, 1)
  assert.equal(mutateCalls[0].op, 'persona.switch')
  assert.equal(WB.S.view, 'priestess')
  assert.equal(WB.S.sessionId, 'voidia-ch-priestess-1')
  assert.equal(WB.S.boundTask, null)
  assert.equal(byId.get('stream').childNodes[0].id, 'stream-empty')

  // 幂等重复应用同一个 state/patch 不破坏当前流
  WB.msg('user', '今天有点累')
  WB.msg('assistant', '先休息一会儿吧，博士。')
  WB.applyPersonaChannelState({ active: 'priestess', sessionId: 'voidia-ch-priestess-1', boundTask: null }, { silent: true })
  assert.equal(byId.get('stream').childNodes.length, 2)

  // 切回 VOIDIA 频道：原 2 条工程消息与任务胶囊完好恢复
  await WB.switchPersona('voidia')
  assert.equal(WB.S.view, 'voidia')
  assert.equal(WB.S.sessionId, 'voidia-serve-1')
  assert.equal(WB.S.boundTask?.id, 't-1')
  assert.equal(byId.get('stream').childNodes.length, 2)
  assert.equal(byId.get('stream').childNodes[0]._raw, '跑一下 Zemax 12 模块测试')

  // 再切回普瑞赛斯：她的 2 条对话也完好恢复
  await WB.switchPersona('priestess')
  assert.equal(byId.get('stream').childNodes.length, 2)
  assert.equal(byId.get('stream').childNodes[0]._raw, '今天有点累')
})

test('UI2 运行中拒绝切换频道，且单频道 /new 只清空当前频道不伤另一频道', async () => {
  const { WB, byId, mutateCalls } = loadWorkbenchCore()
  WB.S.link = 'up'
  WB.S.persona = { active: 'voidia', presets: ['voidia', 'priestess'], channels: { voidia: 'voidia-serve-1' }, available: 'yes' }
  WB.setSessionLabel('voidia-serve-1')
  WB.msg('user', 'VOIDIA 长期工程记录')

  // 正在执行回合时点切换：直接被拦截，不发 RPC
  WB.S.busy = true
  await WB.switchPersona('priestess')
  assert.equal(WB.S.view, 'voidia')
  assert.equal(mutateCalls.length, 0)
  WB.S.busy = false

  // 切到普瑞赛斯并聊天，然后仅在普瑞赛斯频道 /new
  await WB.switchPersona('priestess')
  WB.msg('user', '旧的闲聊')
  assert.equal(byId.get('stream').childNodes.length, 1)

  WB.parseSessionFromHost('[voidia] 已新建会话 voidia-chat-999\n')
  assert.equal(WB.S.sessionId, 'voidia-chat-999')
  assert.equal(byId.get('stream').childNodes[0].id, 'stream-empty')

  // 切回 VOIDIA：VOIDIA 的消息依然完好
  await WB.switchPersona('voidia')
  assert.equal(byId.get('stream').childNodes.length, 1)
  assert.equal(byId.get('stream').childNodes[0]._raw, 'VOIDIA 长期工程记录')
})
