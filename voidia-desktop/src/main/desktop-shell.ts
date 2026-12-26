/**
 * 桌面常驻壳（系统托盘、工作台和随手记独立热键、失焦 Windows 原生通知）。
 *
 * 依赖全部通过 `deps.electron` 注入，便于离线单元测试；`automated=true`（--shot/--autoprompt）
 * 时保持完全静默无副作用，避免拦截无头脚本退出。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as zlib from 'node:zlib'

const LONG_TURN_NOTIFY_MS = 5000
const DEFAULT_HOTKEY = 'Alt+Space'
const QUICK_HOTKEY = 'Ctrl+Alt+Space'

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([t, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

/**
 * 程序化生成 32×32 RGBA Voidia 棱形双环构成主义托盘图标（零外部图标文件依赖）。
 * 黑底 + 米白外菱环 + 朱红内核，深/浅 Windows 任务栏均清晰可辨。
 */
function buildTrayIconPng(size = 32) {
  const s = Math.max(16, Math.min(64, Math.floor(size)))
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(s, 0)
  ihdr.writeUInt32BE(s, 4)
  ihdr[8] = 8 // bitDepth
  ihdr[9] = 6 // RGBA

  const stride = s * 4 + 1
  const raw = Buffer.alloc(stride * s, 0)
  const cx = (s - 1) / 2
  const cy = (s - 1) / 2
  const rOuter = s * 0.45
  const rInner = s * 0.29
  const rCore = s * 0.14

  for (let y = 0; y < s; y++) {
    raw[y * stride] = 0 // filter=None
    for (let x = 0; x < s; x++) {
      const dist = Math.abs(x - cx) + Math.abs(y - cy)
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      if (dist <= rCore) {
        // 朱红内核 (#d92b2b)
        r = 217; g = 43; b = 43; a = 255
      } else if (dist <= rInner) {
        // 深炭内底 (#141311)
        r = 20; g = 19; b = 17; a = 255
      } else if (dist <= rOuter) {
        // 亮米白菱环 (#fbfaf5)
        r = 251; g = 250; b = 245; a = 255
      } else if (dist <= rOuter + 1.5) {
        // 深炭外描边，浅色任务栏也能看清
        r = 20; g = 19; b = 17; a = 235
      }
      const p = y * stride + 1 + x * 4
      raw[p] = r
      raw[p + 1] = g
      raw[p + 2] = b
      raw[p + 3] = a
    }
  }
  const idat = zlib.deflateSync(raw)
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

function loadPrefs(prefsPath) {
  if (!prefsPath) return { notificationsEnabled: true }
  try {
    const raw = JSON.parse(fs.readFileSync(prefsPath, 'utf8'))
    return { notificationsEnabled: raw?.notificationsEnabled !== false }
  } catch {
    return { notificationsEnabled: true }
  }
}

function savePrefs(prefsPath, prefs) {
  if (!prefsPath) return
  try {
    fs.mkdirSync(path.dirname(prefsPath), { recursive: true })
    fs.writeFileSync(prefsPath, JSON.stringify(prefs, null, 2), 'utf8')
  } catch { /* ignore */ }
}

function createDesktopShell(deps) {
  const {
    electron,
    getWindow,
    prefsPath = null,
    workspaceDir = '',
    hotkey = DEFAULT_HOTKEY,
    quickHotkey = QUICK_HOTKEY,
    onQuick = null,
    automated = false,
    onAction = () => {},
    onQuit = () => {},
    now = () => Date.now(),
    log = () => {},
  } = deps

  let tray = null
  let prefs = loadPrefs(prefsPath)
  let trayNoticeShown = false
  let hotkeyRegistered = false
  let quickRegistered = false
  let dueNotification = null
  let activeHotkey = typeof hotkey === 'string' ? hotkey.trim() : DEFAULT_HOTKEY
  let turnStartedAt = 0
  let turnSnippet = ''

  function showWindow() {
    const win = getWindow?.()
    if (!win || win.isDestroyed()) return
    if (win.isMinimized?.()) win.restore()
    if (!win.isVisible?.()) win.show()
    win.focus()
  }

  function toggleWindow() {
    const win = getWindow?.()
    if (!win || win.isDestroyed()) return
    if (win.isVisible?.() && win.isFocused?.()) {
      win.hide()
    } else {
      showWindow()
    }
  }

  function isWindowBackgrounded() {
    const win = getWindow?.()
    if (!win || win.isDestroyed()) return true
    if (!win.isVisible?.()) return true
    if (win.isMinimized?.()) return true
    return !win.isFocused?.()
  }

  function clearDue(){
    try { dueNotification?.close() } catch { /* already dismissed */ }
    dueNotification=null
  }

  function alertDue(count:number) {
    if (!Number.isSafeInteger(count) || count<1 || !isWindowBackgrounded()) return false
    clearDue()
    return notify('Voidia · 提醒',count+' 项提醒已到时间，点击查看。',()=>onAction({type:'open-companion'}),true)
  }

  function notify(title, body, onClick = null, silent=false) {
    if (automated || !prefs.notificationsEnabled) return false
    const NotificationCtor = electron?.Notification
    if (!NotificationCtor || (typeof NotificationCtor.isSupported === 'function' && !NotificationCtor.isSupported())) {
      return false
    }
    try {
      const n = new NotificationCtor({ title, body, silent })
      if(silent)dueNotification=n
      n.on('click', () => {
        if(silent && dueNotification!==n)return
        if(silent)clearDue()
        showWindow()
        try { onClick?.() } catch { /* ignore */ }
      })
      n.show()
      return true
    } catch (e) {
      log(`系统通知发送失败：${e instanceof Error ? e.message : String(e)}`)
      return false
    }
  }

  function rebuildTrayMenu() {
    if (!tray || !electron?.Menu) return
    const hkHint = hotkeyRegistered && activeHotkey ? `（${activeHotkey}）` : ''
    const menu = electron.Menu.buildFromTemplate([
      {
        id: 'toggle-window',
        label: `显示 / 隐藏工作台${hkHint}`,
        click: () => toggleWindow(),
      },
      ...(onQuick?[{
        id:'quick',label:'随手记'+(quickRegistered?'（'+quickHotkey+'）':''),click:onQuick,
      },{
        id:'companion',label:'查看提醒',click:()=>{showWindow();onAction({type:'open-companion'})},
      }]:[]),
      { type: 'separator' },
      {
        id: 'persona-prts',
        label: '切换至 Voidia 工作台',
        click: () => { showWindow(); onAction({ type: 'switch-persona', preset: 'prts' }) },
      },
      {
        id: 'persona-priestess',
        label: '切换至 普瑞赛斯沉浸',
        click: () => { showWindow(); onAction({ type: 'switch-persona', preset: 'priestess' }) },
      },
      {
        id: 'open-files',
        label: '打开工作区文件面板',
        click: () => { showWindow(); onAction({ type: 'open-panel', panel: 'files' }) },
      },
      {
        id: 'open-whiteboard',
        label: '打开无限白板',
        click: () => { showWindow(); onAction({ type: 'open-panel', panel: 'whiteboard' }) },
      },
      ...(workspaceDir ? [{
        id: 'open-workspace-dir',
        label: '在资源管理器打开工作区',
        click: () => { void electron?.shell?.openPath?.(workspaceDir) },
      }] : []),
      { type: 'separator' },
      {
        id: 'toggle-notifications',
        label: '失焦时弹出 Windows 通知',
        type: 'checkbox',
        checked: prefs.notificationsEnabled,
        click: (item) => {
          prefs = { ...prefs, notificationsEnabled: item.checked === true }
          if(!prefs.notificationsEnabled)clearDue()
          savePrefs(prefsPath, prefs)
          rebuildTrayMenu()
        },
      },
      { type: 'separator' },
      {
        id: 'quit',
        label: '彻底退出 Voidia',
        click: () => onQuit(),
      },
    ])
    tray.setContextMenu(menu)
  }

  function init() {
    if (automated) {
      return { trayReady: false, hotkeyRegistered: false, hotkey: activeHotkey, notificationsEnabled: prefs.notificationsEnabled }
    }
    let trayReady = false
    if (electron?.Tray && electron?.nativeImage) {
      try {
        const trayAsset = path.join(__dirname, '../../assets/voidia-tray.png')
        const icon = fs.existsSync(trayAsset) && typeof electron.nativeImage.createFromPath === 'function'
          ? electron.nativeImage.createFromPath(trayAsset)
          : electron.nativeImage.createFromBuffer(buildTrayIconPng(32))
        tray = new electron.Tray(icon)
        tray.setToolTip('空想 · Voidia 工作台')
        tray.on('click', () => toggleWindow())
        trayReady = true
      } catch (e) {
        log(`系统托盘初始化失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }

    if (activeHotkey && activeHotkey.toLowerCase() !== 'off' && electron?.globalShortcut) {
      try {
        hotkeyRegistered = Boolean(electron.globalShortcut.register(activeHotkey, () => toggleWindow()))
        if (!hotkeyRegistered) {
          log(`全局热键 ${activeHotkey} 已被其他程序占用，已降级为仅托盘呼出（可设 VOIDIA_GLOBAL_HOTKEY 更换）`)
        }
      } catch (e) {
        hotkeyRegistered = false
        log(`全局热键 ${activeHotkey} 注册异常：${e instanceof Error ? e.message : String(e)}`)
      }
    }

    if (onQuick && quickHotkey && quickHotkey.toLowerCase()!=='off' && electron?.globalShortcut) {
      try { quickRegistered=Boolean(electron.globalShortcut.register(quickHotkey,onQuick)) }
      catch { quickRegistered=false }
      if(!quickRegistered)log('随手记热键不可用，可从侧栏或托盘呼出')
    }
    rebuildTrayMenu()
    return {
      trayReady,
      quickRegistered,
      hotkeyRegistered,
      hotkey: activeHotkey,
      notificationsEnabled: prefs.notificationsEnabled,
    }
  }

  function handleWindowClose(event, isQuitting) {
    if (automated || isQuitting || !tray) return false
    const win = getWindow?.()
    if (!win || win.isDestroyed()) return false
    event.preventDefault()
    win.hide()
    if (!trayNoticeShown) {
      trayNoticeShown = true
      const hk = hotkeyRegistered && activeHotkey ? `，按 ${activeHotkey} 可随时呼出` : ''
      notify('空想（Voidia）已驻留系统托盘', `点击右下角托盘图标可恢复窗口${hk}；右键菜单可彻底退出。`)
    }
    return true
  }

  function markTurnStarted(text) {
    if (typeof text !== 'string' || text.trim() === '' || text.trim().startsWith('/')) return
    turnStartedAt = now()
    turnSnippet = ''
  }

  function handlePush(push) {
    if (automated || !push || typeof push !== 'object') return
    if (push.type === 'delta' && typeof push.text === 'string') {
      if (turnSnippet.length < 140) turnSnippet += push.text
      return
    }
    if (push.type === 'approval.request') {
      if (isWindowBackgrounded()) {
        const body = `${push.tool || '工具操作'}${push.reason ? `：${String(push.reason).slice(0, 90)}` : ''}`
        notify('Voidia 等待操作批准', body)
      }
      return
    }
    if (push.type === 'action.card' || (push.type === 'ui' && push.payload && push.payload.type === 'action.card')) {
      const card = push.type === 'action.card' ? push : push.payload
      if (isWindowBackgrounded()) {
        const body = `${card.tool || '后台动作'}${card.reason ? `：${String(card.reason).slice(0, 90)}` : ''}`
        notify('后台任务受阻，等待裁定', body, () => onAction({ type: 'open-panel', panel: 'explore' }))
      }
      return
    }
    if (push.type === 'event' && (push.kind === 'turn.completed' || push.kind === 'turn.interrupted')) {
      const elapsed = turnStartedAt > 0 ? now() - turnStartedAt : 0
      const snippet = turnSnippet.replace(/\s+/g, ' ').trim().slice(0, 80)
      turnStartedAt = 0
      turnSnippet = ''
      if (elapsed >= LONG_TURN_NOTIFY_MS && isWindowBackgrounded()) {
        notify('Voidia 已完成回复', snippet || `耗时 ${Math.round(elapsed / 1000)} 秒，点击查看结果。`)
      }
    }
  }

  function dispose() {
    clearDue()
    quickRegistered=false
    try { electron?.globalShortcut?.unregisterAll?.() } catch { /* ignore */ }
    hotkeyRegistered = false
    if (tray) {
      try { tray.destroy() } catch { /* ignore */ }
      tray = null
    }
  }

  return {
    init,
    showWindow,
    toggleWindow,
    alertDue,
    clearDue,
    handleWindowClose,
    markTurnStarted,
    handlePush,
    dispose,
    getStatus: () => ({
      trayReady: tray !== null,
      hotkeyRegistered,
      hotkey: activeHotkey,
      quickRegistered,
      notificationsEnabled: prefs.notificationsEnabled,
    }),
  }
}

export {
  LONG_TURN_NOTIFY_MS,
  DEFAULT_HOTKEY,
  QUICK_HOTKEY,
  buildTrayIconPng,
  createDesktopShell,
}
