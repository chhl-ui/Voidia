/**
 * voidia-desktop Electron 主进程：窗口 + 所有者通道连接 + IPC 桥。
 *
 * 通道连接在主进程（Node 侧）——net.connect 直连命名管道，无中间桥。
 * 渲染进程只拿 contextBridge 暴露的四个方法（send/answer/ready/onPush），拿不到 Node。
 *
 * 重连：断开后按退避重试，每次重读 endpoint 文件（服务端重启换管道名）。
 * 与 chat-client.ts 的客户端语义对齐：连上是一代会话，断开只结束本代。
 *
 * stdout 打连接与推送摘要——桌面 UI 的验证不依赖「肉眼看到窗口」，
 * `electron . --autoprompt "..."` 自动发一条后按 turn-end 退出，用于 M0 真机验证。
 */
'use strict'

/**
 * 启动器若把 stdout/stderr 接进已关闭的管道（后台/测试宿主、终端被关），
 * 后续 console.log 会触发 EPIPE。日志故障只能丢掉日志，不能让主进程弹
 * “JavaScript error occurred in the main process”并卡死整条 owner 链路。
 */
for (const stream of [process.stdout, process.stderr]) {
  if (stream && typeof stream.on === 'function') {
    stream.on('error', () => { /* stdout/stderr 是诊断通道，不把它的错误升级为 UI 崩溃 */ })
  }
}
function stdoutAlive() {
  const s = process.stdout
  return !!s && !s.destroyed && !s.writableEnded && s.writable !== false
}
function writeStdout(text) {
  if (!stdoutAlive()) return
  try { process.stdout.write(String(text)) } catch (e) {
    if (e?.code !== 'EPIPE' && e?.code !== 'ERR_STREAM_DESTROYED') throw e
  }
}

const { app, BrowserWindow, ipcMain, screen, Tray, Menu, Notification, globalShortcut, nativeImage, dialog, shell } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const net = require('node:net')
const { randomUUID } = require('node:crypto')
const { execFile, spawn } = require('node:child_process')
const { connectOwnerV2, reconnectDelayMs } = require('./owner-v2-client.cjs')
const {
  resolveInsideWorkspace,
  stageFiles,
  saveClipboardImage,
  listDirectory,
  previewFile,
} = require('./workspace-fs.cjs')
const { createDesktopShell, DEFAULT_HOTKEY } = require('./desktop-shell.cjs')

const DATA_ROOT = process.env.VOIDIA_DATA_ROOT || 'C:\\prts-data'
/** 界面主题：themes/<名>.css；未知名字由 renderer/theme.js 回落到默认主题。 */
/**
 * chat:serve 的启动参数，与 `voidia-desktop.cmd` 的四个 `set` 逐项对齐。
 *
 * 为什么要在这里再写一份：`.cmd` 里的 `set` 只作用于它自己的进程，用 `start` 开的新窗口
 * 继承的是 **Electron** 的环境——重启 IPC 自己拉 serve 时，那四行传不过来。
 */
const VOIDIA_SYSTEM_DIR = process.env.VOIDIA_SYSTEM_DIR || 'C:\\prts-system'
const VOIDIA_DATA_ROOT = process.env.VOIDIA_DATA_ROOT || 'C:\\prts-data'
const VOIDIA_WORKSPACE = process.env.VOIDIA_WORKSPACE || 'C:\\prts-workspace'
/**
 * 强类型配置是可选 JSON：优先用调用方给出的存在文件，其次 <dataRoot>\prts.config.json。
 * 旧的 C:\prts-system\config\prts.yml 已不存在；若继续把它交给 supervisor，会被转成
 * VOIDIA_CONFIG_PATH，chat:serve 在启动早期因找不到配置退出，Owner v2 UI 永远接不上。
 */
const VOIDIA_CONFIG = [process.env.VOIDIA_CONFIG, process.env.VOIDIA_CONFIG_PATH, path.join(VOIDIA_DATA_ROOT, 'prts.config.json')]
  .map((p) => (typeof p === 'string' ? p.trim() : ''))
  .find((p) => p !== '' && fs.existsSync(p)) || ''
const VOIDIA_SANDBOX_BACKEND = process.env.VOIDIA_SANDBOX_BACKEND || 'appcontainer'
/**
 * 联网白名单：只放行 Firecrawl（voidia_web_search / voidia_web_fetch 的真实出站）。
 * 不配这一项时 K2a 的 net 默认策略是 ask，而 serve 侧没人应答就是拒绝，
 * 模型只会拿到 `no active grant for net:*`——联网工具等于死的。
 * 白名单之外的域名仍会走审批（E3 桥）+ 同步守卫。
 */
const VOIDIA_NET_ALLOW = process.env.VOIDIA_NET_ALLOW || 'api.firecrawl.dev,export.arxiv.org,api.crossref.org'

/** 读 endpoint 里记录的 pid（Windows pid）；没有 / 坏了返回 undefined。 */
function readEndpointPid() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(VOIDIA_DATA_ROOT, 'owner-v2.endpoint'), 'utf8'))
    return typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : undefined
  } catch { return undefined }
}

/** 读 supervisor.endpoint 里记录的守护进程信息；没有 / 坏了返回 undefined。 */
function readSupervisorEndpoint() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(VOIDIA_DATA_ROOT, 'supervisor.endpoint'), 'utf8'))
    if (typeof raw.ownerPipe !== 'string' || raw.ownerPipe === '') return undefined
    if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return undefined
    return { ownerPipe: raw.ownerPipe, pid: raw.pid }
  } catch { return undefined }
}

/** 经 Supervisor 所有者控制管道请求 S2 分级停机（仅用 stop 协议）；超时或失败返回 false。 */
function requestSupervisorStop(ownerPipe, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { sock.destroy() } catch { /* ignore */ }
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    const sock = net.connect(ownerPipe)
    sock.once('error', () => finish(false))
    sock.once('connect', () => {
      const id = randomUUID()
      let buf = ''
      sock.on('data', (chunk) => {
        buf += String(chunk)
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (!line) continue
          try {
            const msg = JSON.parse(line)
            if (msg.type === 'stopped' && msg.id === id) finish(true)
          } catch { /* ignore */ }
        }
      })
      sock.write(JSON.stringify({ type: 'stop', id, level: 'S2' }) + '\n')
    })
  })
}

/** 进程存活探测（pid ≤ 0 一律当死：`kill(0, 0)` 会发给整个进程组）。 */
function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

const THEME = process.argv.find((a) => a.startsWith('--theme='))?.slice('--theme='.length) || process.env.VOIDIA_THEME || 'pixel'
/**
 * `pixel` 是 M4 全新渲染层（renderer/pixel/，独立 DOM 与脚本）。
 * `glass` / 旧主题仅作为冻结回归入口，不再默认加载；它们共用同一个 preload 与管道协议。
 */
const IS_PIXEL = THEME === 'pixel'
const IS_WORKBENCH = THEME === 'glass'
/** 系统窗口按钮 overlay 只能在建窗时给纯色，必须与各主题标题栏底色一致。 */
const { chromeFor } = require('./theme-chrome.cjs')
/** --shot=<png>：连真服务端、渲染页就绪 4.5s 后截图退出（验证接入状态是否真的显示出来）。 */
const SHOT = process.argv.find((a) => a.startsWith('--shot='))?.slice('--shot='.length)
const AUTO_PROMPT = process.argv.find((a) => a.startsWith('--autoprompt='))?.slice('--autoprompt='.length)
const IS_AUTOMATED = SHOT !== undefined || AUTO_PROMPT !== undefined
const GLOBAL_HOTKEY = process.env.VOIDIA_GLOBAL_HOTKEY || DEFAULT_HOTKEY

/** @type {BrowserWindow | null} */
let win = null
/** @type {{ sendPrompt(t: string, attachments?: unknown[]): void, answer(c: string, a: boolean): void, close(): void } | null} */
let channel = null
/** @type {ReturnType<typeof createDesktopShell> | null} */
let desktopShell = null
let shellStatus = null
let hotkeyNoticeSent = false
let quitting = false
let autoDone = false

function log(...args) {
  if (!stdoutAlive()) return
  try { console.log('[voidia-ui]', ...args) } catch (e) {
    if (e?.code !== 'EPIPE' && e?.code !== 'ERR_STREAM_DESTROYED') throw e
  }
}

/**
 * 推送缓冲：本机命名管道几毫秒就连上，早于渲染页加载完成；直接 send 会丢掉
 * link up / status / 服务端欢迎播报（实测症状：界面一直停在「接入中」）。
 * 渲染页订阅完 onPush 后发 voidia:ready，这里再按序补发；页面重载时重新进入缓冲。
 */
let rendererReady = false
/** @type {object[]} */
const pending = []
/** 最近一次链路状态：页面重载后缓冲里可能没有 link 推送，要补一份快照。 */
let lastLink = null

function toRenderer(channel_, payload) {
  if (payload.type === 'link') lastLink = payload
  if (!rendererReady) { pending.push(payload); return }
  try { win?.webContents.send(channel_, payload) } catch { /* 窗口已关 */ }
}

function flushToRenderer() {
  rendererReady = true
  const queued = pending.splice(0)
  if (lastLink !== null && !queued.some((p) => p.type === 'link')) queued.unshift(lastLink)
  log(`渲染页就绪，补发 ${queued.length} 条推送`)
  for (const p of queued) toRenderer('voidia:push', p)
  channel?.status()
}

async function connectLoop() {
  let attempt = 0
  for (;;) {
    if (quitting) return
    try {
      let ready = false
      const preReady = []
      const deliver = (push) => {
        if (push.type === 'event' && push.kind === 'delta') writeStdout(push.text)
        else log(`⇐ ${JSON.stringify(push).slice(0, 300)}`)
        desktopShell?.handlePush(push)
        toRenderer('voidia:push', push)
        if (AUTO_PROMPT !== undefined && push.type === 'event' && push.kind === 'turn-end' && !autoDone) {
          autoDone = true
          log('autoprompt 回合结束，退出')
          app.exit(0)
        }
      }
      const c = await connectOwnerV2(DATA_ROOT, (push) => {
        if (!ready) { preReady.push(push); return }
        deliver(push)
      }, () => {
        channel = null
        log('连接断开')
        toRenderer('voidia:push', { type: 'link', state: 'down', message: '与服务端的连接已断开' })
        retry()
      })
      attempt = 0
      channel = c
      ready = true
      log(`已接入 Owner v2（${DATA_ROOT}）`)
      toRenderer('voidia:push', { type: 'link', state: 'up', message: DATA_ROOT })
      for (const push of preReady.splice(0)) deliver(push)
      if (AUTO_PROMPT !== undefined && !autoDone) {
        log(`autoprompt ⇒ ${AUTO_PROMPT}`)
        void Promise.resolve(c.sendPrompt(AUTO_PROMPT)).catch((e) => log(`autoprompt 失败：${e.message}`))
      }
      return
    } catch (e) {
      attempt += 1
      const delay = reconnectDelayMs(attempt)
      log(`连不上（${e.message}）；${delay / 1000}s 后重试（第 ${attempt} 次）`)
      toRenderer('voidia:push', { type: 'link', state: 'retry', attempt, delayMs: delay, message: e.message })
      await new Promise((r) => setTimeout(r, delay))
    }
  }
  function retry() { void connectLoop() }
}

// 截图验证模式用独立 userData，不与博士正在用的窗口争单实例锁
if (SHOT !== undefined) app.setPath('userData', path.join(require('node:os').tmpdir(), `voidia-desktop-shot-${process.pid}`))
// 单实例：服务端只接受一个客户端，第二个窗口只会被 busy 拒绝；改为把已有窗口提到前台
if (!app.requestSingleInstanceLock()) {
  log('已有 Voidia 窗口在运行，切换到该窗口')
  app.exit(0)
}
app.on('second-instance', () => {
  if (desktopShell !== null) { desktopShell.showWindow(); return }
  if (win === null) return
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  win.focus()
})

const DEFAULT_WIN = IS_PIXEL
  ? { width: 1440, height: 900, minWidth: 960, minHeight: 600 }
  : IS_WORKBENCH
    ? { width: 1360, height: 840, minWidth: 820, minHeight: 560 }
    : { width: 1120, height: 740, minWidth: 640, minHeight: 460 }

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState() {
  if (SHOT !== undefined) return { ...DEFAULT_WIN, maximized: false }
  try {
    const raw = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'))
    const width = typeof raw.width === 'number' && raw.width >= DEFAULT_WIN.minWidth ? Math.round(raw.width) : DEFAULT_WIN.width
    const height = typeof raw.height === 'number' && raw.height >= DEFAULT_WIN.minHeight ? Math.round(raw.height) : DEFAULT_WIN.height
    const out = { width, height, maximized: raw.maximized === true }
    if (typeof raw.x === 'number' && typeof raw.y === 'number' && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      const disp = screen.getDisplayMatching({ x: Math.round(raw.x), y: Math.round(raw.y), width, height })
      const wa = disp?.workArea
      if (wa && raw.x + width > wa.x + 80 && raw.x < wa.x + wa.width - 80 && raw.y >= wa.y - 20 && raw.y < wa.y + wa.height - 60) {
        out.x = Math.round(raw.x)
        out.y = Math.round(raw.y)
      }
    }
    return out
  } catch {
    return { ...DEFAULT_WIN, maximized: false }
  }
}

function attachWindowStatePersistence(bw) {
  if (SHOT !== undefined) return
  let saveTimer = null
  const persist = () => {
    if (!bw || bw.isDestroyed()) return
    const maximized = bw.isMaximized()
    const bounds = maximized ? bw.getNormalBounds() : bw.getBounds()
    try {
      fs.mkdirSync(path.dirname(windowStatePath()), { recursive: true })
      fs.writeFileSync(windowStatePath(), JSON.stringify({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        maximized,
      }), 'utf8')
    } catch { /* 忽略持久化写入异常 */ }
  }
  const schedule = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(persist, 260)
  }
  bw.on('resize', schedule)
  bw.on('move', schedule)
  bw.on('maximize', schedule)
  bw.on('unmaximize', schedule)
  bw.on('close', persist)
}

app.whenReady().then(() => {
  if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
    app.setAppUserModelId('com.voidia.desktop')
  }
  const winState = loadWindowState()
  const overlayHeight = IS_PIXEL ? 64 : IS_WORKBENCH ? 44 : 38
  win = new BrowserWindow({
    width: winState.width,
    height: winState.height,
    ...(winState.x !== undefined && winState.y !== undefined ? { x: winState.x, y: winState.y } : {}),
    minWidth: DEFAULT_WIN.minWidth,
    minHeight: DEFAULT_WIN.minHeight,
    backgroundColor: IS_PIXEL ? '#eef0f0' : IS_WORKBENCH ? '#F4F2EC' : '#07080A',
    title: 'Voidia',
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...chromeFor(THEME), height: overlayHeight },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      // contextIsolation / nodeIntegration 保持默认（true / false）
    },
  })
  if (winState.maximized) win.maximize()
  attachWindowStatePersistence(win)
  desktopShell = createDesktopShell({
    electron: { Tray, Menu, Notification, globalShortcut, nativeImage, shell },
    getWindow: () => win,
    prefsPath: path.join(app.getPath('userData'), 'desktop-prefs.json'),
    workspaceDir: VOIDIA_WORKSPACE,
    hotkey: GLOBAL_HOTKEY,
    automated: IS_AUTOMATED,
    onAction: (action) => toRenderer('voidia:push', {
      type: 'desktop-action',
      action: action?.type,
      ...(action?.preset ? { preset: action.preset } : {}),
      ...(action?.panel ? { panel: action.panel } : {}),
    }),
    onQuit: () => {
      quitting = true
      desktopShell?.dispose()
      channel?.close()
      app.quit()
    },
    log,
  })
  shellStatus = desktopShell.init()
  win.on('close', (e) => {
    desktopShell?.handleWindowClose(e, quitting)
  })
  win.removeMenu()
  win.webContents.on('did-start-loading', () => { rendererReady = false })
  if (IS_PIXEL) win.loadFile(path.join(__dirname, 'renderer', 'pixel', 'index.html'))
  else if (IS_WORKBENCH) win.loadFile(path.join(__dirname, 'renderer', 'workbench', 'index.html'))
  else win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { theme: THEME } })

  ipcMain.on('voidia:ready', () => {
    flushToRenderer()
    if (!hotkeyNoticeSent && !IS_AUTOMATED && shellStatus && shellStatus.hotkey && shellStatus.hotkey.toLowerCase() !== 'off' && !shellStatus.hotkeyRegistered) {
      hotkeyNoticeSent = true
      toRenderer('voidia:push', {
        type: 'desktop-notice',
        level: 'warn',
        message: `全局热键 ${shellStatus.hotkey} 已被其他程序占用，可通过右下角托盘图标呼出（设 VOIDIA_GLOBAL_HOTKEY 可改键）`,
      })
    }
    if (SHOT !== undefined) {
      // 真链路截图验证：就绪后等开场动画走完再截，截完退出
      setTimeout(async () => {
        const img = await win.webContents.capturePage()
        require('node:fs').writeFileSync(SHOT, img.toPNG())
        log(`截图 ⇒ ${SHOT}`)
        app.exit(0)
      }, 4500)
    }
  })

  ipcMain.on('voidia:send', (_e, text, attachments) => {
    if (typeof text !== 'string' || text.trim() === '') return
    const safeAtts = Array.isArray(attachments)
      ? attachments
          .filter((a) => a && typeof a === 'object' && typeof a.path === 'string' && a.path.trim() !== '')
          .slice(0, 16)
          .map((a) => ({
            path: a.path.trim(),
            kind: typeof a.kind === 'string' ? a.kind : 'file',
            ...(typeof a.name === 'string' && a.name.trim() !== '' ? { name: a.name.trim() } : {}),
            ...(typeof a.mimeType === 'string' && a.mimeType.trim() !== '' ? { mimeType: a.mimeType.trim() } : {}),
          }))
      : undefined
    log(`⇒ prompt ${JSON.stringify(text.slice(0, 80))}${safeAtts && safeAtts.length > 0 ? ` [+${safeAtts.length} att]` : ''}`)
    desktopShell?.markTurnStarted(text)
    channel?.sendPrompt(text, safeAtts && safeAtts.length > 0 ? safeAtts : undefined)
  })
  ipcMain.on('voidia:query', (_e, req) => {
    const { id, what, args } = req ?? {}
    if (typeof id !== 'string' || typeof what !== 'string') return
    if (channel === null) {
      toRenderer('voidia:push', { type: 'query.result', id, what, ok: false, error: { code: 'unavailable', message: '未接入服务端' } })
      return
    }
    channel.query(id, what, args && typeof args === 'object' ? args : undefined)
  })
  ipcMain.on('voidia:mutate', (_e, req) => {
    const { id, op, args } = req ?? {}
    if (typeof id !== 'string' || typeof op !== 'string') return
    if (op === 'sessions.purge') {
      toRenderer('voidia:push',{type:'owner/mutate.result',id,op,ok:false,error:{code:'forbidden',message:'请使用回收站确认流程'}})
      return
    }
    if (channel === null) {
      toRenderer('voidia:push', { type: 'owner/mutate.result', id, op, ok: false, error: { code: 'unavailable', message: '未接入服务端' } })
      return
    }
    // Mutation arguments may include provider credentials. Log only the operation.
    log(`⇒ owner/mutate ${op}`)
    channel.mutate(id, op, args && typeof args === 'object' ? args : undefined)
  })
  ipcMain.on('voidia:abort', () => {
    log('⇒ abort')
    channel?.abort()
  })
  /** 标题栏系统按钮底色随人格视图切换（Voidia 战术台 / 普瑞赛斯沉浸）。 */
  ipcMain.on('voidia:chrome', (_e, c) => {
    if (c === null || typeof c !== 'object' || typeof c.color !== 'string' || typeof c.symbolColor !== 'string') return
    try { win?.setTitleBarOverlay({ color: c.color, symbolColor: c.symbolColor, height: IS_PIXEL ? 64 : IS_WORKBENCH ? 44 : 38 }) } catch { /* 平台不支持 */ }
  })
  ipcMain.handle('voidia:pick-files', async (_e, opts) => {
    if (!win || win.isDestroyed()) return { ok: false, canceled: true, files: [] }
    const res = await dialog.showOpenDialog(win, {
      title: '选择要附加或导入工作区的文件',
      defaultPath: VOIDIA_WORKSPACE,
      properties: ['openFile', 'multiSelections'],
    })
    if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
      return { ok: false, canceled: true, files: [] }
    }
    return stageFiles(VOIDIA_WORKSPACE, res.filePaths, opts && typeof opts === 'object' ? opts : {})
  })
  ipcMain.handle('voidia:pick-kb-target', async (_e, mode) => {
    if (!win || win.isDestroyed()) return { ok: false, canceled: true, path: '' }
    const isDir = mode === 'directory'
    const res = await dialog.showOpenDialog(win, {
      title: isDir ? '选择要导入外部文献库（KB）的目录' : '选择要导入外部文献库（KB）的文献（MD / TXT / PDF）',
      defaultPath: VOIDIA_WORKSPACE,
      properties: isDir ? ['openDirectory'] : ['openFile'],
      ...(isDir ? {} : { filters: [{ name: '文献与文档', extensions: ['pdf', 'md', 'txt'] }] }),
    })
    if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
      return { ok: false, canceled: true, path: '' }
    }
    return { ok: true, canceled: false, path: res.filePaths[0], kind: isDir ? 'directory' : 'file' }
  })
  ipcMain.handle('voidia:stage-files', async (_e, req) => {
    const paths = Array.isArray(req?.paths) ? req.paths : []
    return stageFiles(VOIDIA_WORKSPACE, paths, { targetRelDir: typeof req?.targetRelDir === 'string' ? req.targetRelDir : undefined })
  })
  ipcMain.handle('voidia:save-clipboard-image', async (_e, payload) => {
    return saveClipboardImage(VOIDIA_WORKSPACE, payload && typeof payload === 'object' ? payload : {})
  })
  const { projects, gitSummary, initProjectGit } = require('./projects.cjs')
  const trash = require('./trash.cjs').createTrash(VOIDIA_WORKSPACE,
    [VOIDIA_DATA_ROOT,VOIDIA_SYSTEM_DIR,__dirname,app.getPath('userData')],
    args => {
      if (!channel) throw Error('服务端未连接')
      return channel.purgeHistory(args)
    },
    async ({root,names,ids}) => {
      const result = await dialog.showMessageBox(win,{
        type:'warning',buttons:['取消','永久删除'],defaultId:0,cancelId:0,noLink:true,
        title:'清空回收站',message:'永久删除 ' + names.length + ' 个项目和 ' + ids.length + ' 个会话？',
        detail:['此操作无法撤销。项目文件夹、未提交文件和本地 Git 历史将一并删除。',
          ...names.map(n=>path.join(root,n)),...ids.map(id=>'会话 '+id)].join('\n')
      })
      return result.response === 1
    })
  ipcMain.handle('voidia:trash-preview', (_e,items) => trash.preview(items))
  ipcMain.handle('voidia:trash-commit', (_e,token) => trash.commit(token))
  ipcMain.handle('voidia:projects', () => projects(VOIDIA_WORKSPACE))
  ipcMain.handle('voidia:project-init', (_e, name) => initProjectGit(VOIDIA_WORKSPACE, name))
  ipcMain.handle('voidia:project-git', (_e, name) => gitSummary(VOIDIA_WORKSPACE, name))
  ipcMain.handle('voidia:project-new', () => channel?.sendPrompt('/new'))
  ipcMain.handle('voidia:workspace-list', async (_e, req) => {
    return listDirectory(VOIDIA_WORKSPACE, typeof req?.relPath === 'string' ? req.relPath : '', req && typeof req === 'object' ? req : {})
  })
  ipcMain.handle('voidia:workspace-preview', async (_e, relPath) => {
    return previewFile(VOIDIA_WORKSPACE, typeof relPath === 'string' ? relPath : '')
  })
  ipcMain.handle('voidia:workspace-open', async (_e, req) => {
    try {
      const rel = typeof req?.relPath === 'string' ? req.relPath : ''
      const mode = req?.mode === 'reveal' ? 'reveal' : 'open'
      const resolved = resolveInsideWorkspace(VOIDIA_WORKSPACE, rel)
      if (!fs.existsSync(resolved.absPath)) return { ok: false, error: `路径不存在：${resolved.relPath || '/'}` }
      if (mode === 'reveal') {
        shell.showItemInFolder(resolved.absPath)
        return { ok: true }
      }
      const err = await shell.openPath(resolved.absPath)
      return err ? { ok: false, error: err } : { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  ipcMain.on('voidia:answer', (_e, callId, allow) => {
    if (typeof callId !== 'string' || typeof allow !== 'boolean') return
    log(`⇒ approval.answer ${callId} allow=${allow}`)
    channel?.answer(callId, allow)
  })

  /**
   * 重启 chat:serve——模型后端切换后靠它生效。
   *
   * 杀进程用 `/T /F`：serve 可能派生了 pwsh 等子进程，只杀父会留下孤儿占着通道。
   *
   * **不要用 `start` 开新窗口**（2026-11-06 实测）：
   * `spawn('cmd.exe', ['/c','start','<title>','cmd','/k','cd /d X && npm ...'])` 这条参数链
   * **不会执行内部命令**——`.rivet/scratch/probe-spawn-restart.cjs` 把内部命令换成写标记文件，
   * 跑完 marker 不存在。上一版就是这样：旧 serve 被杀、新的从未起来，而 handler 还回 `ok:true`。
   * 现改为 `cwd` + 单层 `spawn('node', [...])`（`stdio: 'ignore'` 防止父进程退出关掉共享 fd 把子进程写崩），
   * 日志由 `chat-serve.ts` 进程自身经 `installServeFileLogger` 追加并单级轮转至 `<dataRoot>/serve.log`。
   *
   * 返回值报**真实结果**：等新 endpoint 出现（最多 20s）再回。
   * 启动后管道名会变，客户端重连时每次重读 endpoint（见文件头注释）。
   */
  ipcMain.handle('voidia:serve-restart', async () => {
    const oldPid = readEndpointPid()
    const sup = readSupervisorEndpoint()
    let killed = false
    if (sup !== undefined && isAlive(sup.pid)) {
      const graceful = await requestSupervisorStop(sup.ownerPipe, 4000)
      if (!graceful || isAlive(sup.pid)) {
        await new Promise((resolve) => {
          execFile('taskkill', ['/PID', String(sup.pid), '/T', '/F'], { windowsHide: true }, () => resolve())
        })
      }
      try { fs.rmSync(path.join(VOIDIA_DATA_ROOT, 'supervisor.endpoint'), { force: true }) } catch { /* ignore */ }
      killed = true
    } else if (oldPid !== undefined) {
      await new Promise((resolve) => {
        execFile('taskkill', ['/PID', String(oldPid), '/T', '/F'], { windowsHide: true }, () => resolve())
      })
      killed = true
    }
    // **单层 spawn node** 拉起 chat-supervisor.ts（由 Supervisor 在 kill-on-close Job Object 内拉起 chat-serve.ts）。
    const child = spawn('node', ['--disable-warning=ExperimentalWarning', 'src/cli/chat-supervisor.ts'], {
      cwd: VOIDIA_SYSTEM_DIR,
      env: {
        ...process.env,
        VOIDIA_DATA_ROOT,
        VOIDIA_WORKSPACE,
        VOIDIA_CONFIG,
        VOIDIA_CONFIG_PATH: VOIDIA_CONFIG,
        VOIDIA_SANDBOX_BACKEND,
        VOIDIA_NET_ALLOW,
      },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    const spawnError = await new Promise((resolve) => {
      child.once('error', (e) => resolve(e.message))
      setTimeout(() => resolve(''), 1500)
    })
    child.unref()
    if (spawnError !== '') {
      log(`⇒ serve.restart spawn error: ${spawnError}`)
      return { ok: false, killed, error: spawnError }
    }
    const deadline = Date.now() + 25_000
    let newPid
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500))
      const p = readEndpointPid()
      if (p !== undefined && p !== oldPid && isAlive(p)) { newPid = p; break }
    }
    log(`⇒ serve.restart killed=${killed} newPid=${newPid ?? 'none'} supervised=true`)
    return newPid === undefined
      ? { ok: false, killed, error: `新 serve 未在 25s 内发布端点（${VOIDIA_DATA_ROOT}\\owner-v2.endpoint）` }
      : { ok: true, killed, pid: newPid, supervised: true }
  })

  void connectLoop()
})

app.on('window-all-closed', () => {
  if (!quitting && !IS_AUTOMATED && desktopShell?.getStatus().trayReady) return
  quitting = true
  desktopShell?.dispose()
  channel?.close()
  app.quit()
})
app.on('before-quit', () => { quitting = true; desktopShell?.dispose(); channel?.close() })
app.on('will-quit', () => { desktopShell?.dispose() })
