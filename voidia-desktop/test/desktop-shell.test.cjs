/**
 * desktop-shell.cjs 单元测试：
 * 关窗最小化托盘、Alt+Space 热键注册与冲突降级、失焦/长回合/审批/动作卡原生通知门禁与偏好持久化。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  createDesktopShell,
  buildTrayIconPng,
  LONG_TURN_NOTIFY_MS,
} = require('../desktop-shell.cjs')

function makeMockElectron({ hotkeyResult = true, notifySupported = true } = {}) {
  const notifications = []
  const registeredHotkeys = new Map()
  let lastMenuTemplate = null
  let trayInstance = null

  class FakeTray {
    constructor(icon) {
      this.icon = icon
      this.tooltip = ''
      this.listeners = new Map()
      this.destroyed = false
      trayInstance = this
    }
    setToolTip(t) { this.tooltip = t }
    setContextMenu(m) { this.menu = m }
    on(ev, fn) { this.listeners.set(ev, fn) }
    emit(ev) { this.listeners.get(ev)?.() }
    destroy() { this.destroyed = true }
  }

  class FakeNotification {
    constructor(opts) {
      this.opts = opts
      this.listeners = new Map()
      this.shown = false
      notifications.push(this)
    }
    static isSupported() { return notifySupported }
    on(ev, fn) { this.listeners.set(ev, fn) }
    show() { this.shown = true }
    click() { this.listeners.get('click')?.() }
  }

  const electron = {
    Tray: FakeTray,
    Menu: {
      buildFromTemplate(tpl) { lastMenuTemplate = tpl; return { tpl } },
    },
    Notification: FakeNotification,
    globalShortcut: {
      register(accel, fn) {
        if (!hotkeyResult) return false
        registeredHotkeys.set(accel, fn)
        return true
      },
      unregisterAll() { registeredHotkeys.clear() },
    },
    nativeImage: {
      createFromBuffer(buf) { return { buf, isEmpty: () => buf.length === 0 } },
    },
    shell: {
      openPath: () => Promise.resolve(''),
    },
  }

  return {
    electron,
    notifications,
    registeredHotkeys,
    getTray: () => trayInstance,
    getMenuTemplate: () => lastMenuTemplate,
  }
}

function makeMockWindow({ visible = true, focused = true } = {}) {
  let isVisible = visible
  let isFocused = focused
  let isMinimized = false
  return {
    isDestroyed: () => false,
    isVisible: () => isVisible,
    isFocused: () => isFocused,
    isMinimized: () => isMinimized,
    hide() { isVisible = false; isFocused = false },
    show() { isVisible = true },
    restore() { isMinimized = false; isVisible = true },
    focus() { isFocused = true },
    setFocused(v) { isFocused = v },
    setVisible(v) { isVisible = v },
  }
}

test('DS1 buildTrayIconPng 生成合法 32x32 PNG 图标', () => {
  const buf = buildTrayIconPng(32)
  assert.equal(buf[0], 0x89)
  assert.equal(buf[1], 0x50)
  assert.equal(buf.readUInt32BE(16), 32)
  assert.equal(buf.readUInt32BE(20), 32)
})

test('DS2 关窗最小化到托盘、Alt+Space 热键呼出/隐藏、热键占用时静默降级', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-ds2-'))
  try {
    const mock = makeMockElectron({ hotkeyResult: true })
    const win = makeMockWindow({ visible: true, focused: true })
    const shell = createDesktopShell({
      electron: mock.electron,
      getWindow: () => win,
      prefsPath: path.join(dir, 'prefs.json'),
      workspaceDir: dir,
      hotkey: 'Alt+Space',
      log: () => {},
    })
    const status = shell.init()
    assert.equal(status.trayReady, true)
    assert.equal(status.hotkeyRegistered, true)
    assert.equal(mock.registeredHotkeys.has('Alt+Space'), true)

    // 关窗拦截隐藏到托盘
    let prevented = false
    const intercepted = shell.handleWindowClose({ preventDefault: () => { prevented = true } }, false)
    assert.equal(intercepted, true)
    assert.equal(prevented, true)
    assert.equal(win.isVisible(), false)
    assert.equal(mock.notifications.length, 1) // 首次最小化温和提示

    // Alt+Space 呼出窗口
    mock.registeredHotkeys.get('Alt+Space')()
    assert.equal(win.isVisible(), true)
    assert.equal(win.isFocused(), true)

    // 再次按 Alt+Space 隐藏窗口
    mock.registeredHotkeys.get('Alt+Space')()
    assert.equal(win.isVisible(), false)

    // quitting=true 时放行真正退出
    let preventedQuit = false
    const interceptedQuit = shell.handleWindowClose({ preventDefault: () => { preventedQuit = true } }, true)
    assert.equal(interceptedQuit, false)
    assert.equal(preventedQuit, false)
    shell.dispose()
    assert.equal(mock.getTray().destroyed, true)
    assert.equal(mock.registeredHotkeys.size, 0)

    // 热键冲突降级不崩
    const conflictMock = makeMockElectron({ hotkeyResult: false })
    const shell2 = createDesktopShell({
      electron: conflictMock.electron,
      getWindow: () => win,
      prefsPath: path.join(dir, 'prefs2.json'),
      workspaceDir: dir,
      hotkey: 'Alt+Space',
      log: () => {},
    })
    const st2 = shell2.init()
    assert.equal(st2.hotkeyRegistered, false)
    assert.equal(st2.trayReady, true)
    shell2.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('DS3 失焦通知门禁：聚焦不打扰；失焦对审批、动作卡和 >=5s 长回合弹通知，点击唤醒并导航', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-ds3-'))
  try {
    let clock = 10_000
    const actions = []
    const mock = makeMockElectron()
    const win = makeMockWindow({ visible: true, focused: true })
    const shell = createDesktopShell({
      electron: mock.electron,
      getWindow: () => win,
      prefsPath: path.join(dir, 'prefs.json'),
      workspaceDir: dir,
      now: () => clock,
      onAction: (a) => actions.push(a),
      log: () => {},
    })
    shell.init()

    // 聚焦时不弹通知
    shell.handlePush({ type: 'approval.request', callId: 'c1', tool: 'pwsh', reason: '越界' })
    assert.equal(mock.notifications.length, 0)

    // 失焦后：审批立即弹通知
    win.setFocused(false)
    shell.handlePush({ type: 'approval.request', callId: 'c2', tool: 'pwsh', reason: '需要确认' })
    assert.equal(mock.notifications.length, 1)
    assert.match(mock.notifications[0].opts.title, /批准/)
    mock.notifications[0].click()
    assert.equal(win.isFocused(), true)

    // 失焦后：后台动作卡弹通知，点击跳探索面板
    win.setFocused(false)
    shell.handlePush({ type: 'action.card', cardId: 'k1', taskId: 't1', tool: 'write', reason: '工作区外写' })
    assert.equal(mock.notifications.length, 2)
    mock.notifications[1].click()
    assert.deepEqual(actions[0], { type: 'open-panel', panel: 'explore' })

    // 失焦后：短回合 (<5s) 不刷屏；长回合 (>=5s) 弹完成通知
    win.setFocused(false)
    shell.markTurnStarted('你好')
    clock += 1000
    shell.handlePush({ type: 'event', kind: 'delta', text: '很快回完' })
    shell.handlePush({ type: 'event', kind: 'turn-end', text: '' })
    assert.equal(mock.notifications.length, 2)

    shell.markTurnStarted('跑仿真')
    clock += LONG_TURN_NOTIFY_MS + 500
    shell.handlePush({ type: 'event', kind: 'delta', text: '仿真已完成，全部 12 项通过。' })
    shell.handlePush({ type: 'event', kind: 'turn-end', text: '' })
    assert.equal(mock.notifications.length, 3)
    assert.match(mock.notifications[2].opts.body, /仿真已完成/)

    // 通过托盘开关关闭通知并持久化
    const toggleItem = mock.getMenuTemplate().find((m) => m.id === 'toggle-notifications')
    assert.ok(toggleItem)
    toggleItem.click({ checked: false })
    shell.handlePush({ type: 'approval.request', callId: 'c3', tool: 'pwsh', reason: '静默测试' })
    assert.equal(mock.notifications.length, 3)
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'prefs.json'), 'utf8'))
    assert.equal(saved.notificationsEnabled, false)
    shell.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('DS4 automated 模式不注册托盘与热键，也不拦截关窗', () => {
  const mock = makeMockElectron()
  const win = makeMockWindow()
  const shell = createDesktopShell({
    electron: mock.electron,
    getWindow: () => win,
    automated: true,
    log: () => {},
  })
  const st = shell.init()
  assert.equal(st.trayReady, false)
  assert.equal(st.hotkeyRegistered, false)
  assert.equal(shell.handleWindowClose({ preventDefault() { throw new Error('should not prevent') } }, false), false)
})
