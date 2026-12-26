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

/**
 * 启动器若把 stdout/stderr 接进已关闭的管道（后台/测试宿主、终端被关），
 * 后续 console.log 会触发 EPIPE。日志故障只能丢掉日志，不能让主进程弹
 * “JavaScript error occurred in the main process”并卡死整条 owner 链路。
 */
import { guardStdStreams, writeStdout, createLog } from './log-sink.ts'
import { pickConfigPath } from './config-path.ts'
import { readEndpointPid, readSupervisorEndpoint, requestSupervisorStop, isAlive } from './endpoint.ts'
import { windowStatePath, loadWindowState, attachWindowStatePersistence } from './window-state.ts'

guardStdStreams()
const log = createLog('[voidia-ui]')

import * as os from 'node:os'
import { projects, gitSummary, initProjectGit, createProject } from './projects.ts'
import { createTrash } from './trash.ts'
import { projectFile } from './project-file.ts'
import { validateQueryRequest, validateMutateRequest, validateChromePayload, validateProjectName, normalizeAttachments, validateStringList, validateKbTargetMode, validateWorkspaceMode, validateBranchName, validateSteerText, validateForkRequest, validateGraphRequest, validateBodiesRequest, validateSynthesizeRequest, validateCanvasLayoutGet, validateCanvasLayoutPatch, validateCanvasLayoutReset, validateResolveBranchDrift, validateCleanupBranchWorktree, validateLineageImpact, validateLineageRecompute, validateDraftPropose, validateDraftConfirm, validateDraftDismiss, isPlainObject } from './validate.ts'
import { app, BrowserWindow, ipcMain, screen, Tray, Menu, Notification, globalShortcut, nativeImage, dialog, shell } from 'electron'
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as net from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { connectOwnerV2, reconnectDelayMs } from './owner-v2-client.ts'
import {
  changeWorkspace,
  resolveInsideWorkspace,
  stageFiles,
  saveClipboardImage,
  listDirectory,
  listRecentFiles,
  previewFile,
} from './workspace-fs.ts'
import { createDesktopShell, DEFAULT_HOTKEY, QUICK_HOTKEY } from './desktop-shell.ts'
import { quickWindow } from './quick-window.ts'

function readEnvCompat(name: string): string | undefined {
  const legacy = name.startsWith('VOIDIA_') ? `PRTS_${name.slice(7)}` : undefined
  if (Object.hasOwn(process.env, name) && process.env[name] !== undefined) return process.env[name]
  if (legacy && Object.hasOwn(process.env, legacy) && process.env[legacy] !== undefined) return process.env[legacy]
  return undefined
}
function defaultDir(kind: 'system' | 'data' | 'workspace'): string {
  const sibling = path.resolve(__dirname, '../../..', `voidia-${kind}`)
  if (fs.existsSync(sibling)) return sibling
  const primary = `C:\\voidia-${kind}`
  return fs.existsSync(primary) ? primary : `C:\\prts-${kind}`
}

const DATA_ROOT = readEnvCompat('VOIDIA_DATA_ROOT') || defaultDir('data')
/** 界面主题：themes/<名>.css；未知名字由 renderer/theme.js 回落到默认主题。 */
/**
 * chat:serve 的启动参数，与 `voidia-desktop.cmd` 的四个 `set` 逐项对齐。
 *
 * 为什么要在这里再写一份：`.cmd` 里的 `set` 只作用于它自己的进程，用 `start` 开的新窗口
 * 继承的是 **Electron** 的环境——重启 IPC 自己拉 serve 时，那四行传不过来。
 */
const VOIDIA_SYSTEM_DIR = readEnvCompat('VOIDIA_SYSTEM_DIR') || defaultDir('system')
const VOIDIA_DATA_ROOT = readEnvCompat('VOIDIA_DATA_ROOT') || defaultDir('data')
const VOIDIA_WORKSPACE = readEnvCompat('VOIDIA_WORKSPACE') || defaultDir('workspace')
const boardScope=createHash('sha256').update(JSON.stringify(
  [VOIDIA_DATA_ROOT,VOIDIA_WORKSPACE].map(p=>path.resolve(p))
)).digest('hex')
/**
 * 强类型配置是可选 JSON：优先用调用方给出的存在文件（VOIDIA_* 优先，回退 PRTS_*），
 * 其次 <dataRoot>\voidia.config.json，再回退 <dataRoot>\prts.config.json。
 */
const VOIDIA_CONFIG = pickConfigPath(process.env, VOIDIA_DATA_ROOT)
/**
 * 沙箱后端与出网白名单统一由服务端 `voidia.config.json`（permissions/tools 节）决定；
 * 桌面端仅在显式设置环境变量时透传，不再硬编码默认值（权限治理 Phase 1）。
 */
const VOIDIA_SANDBOX_BACKEND = readEnvCompat('VOIDIA_SANDBOX_BACKEND')
const VOIDIA_NET_ALLOW = readEnvCompat('VOIDIA_NET_ALLOW')

const THEME = process.argv.find((a) => a.startsWith('--theme='))?.slice('--theme='.length) || readEnvCompat('VOIDIA_THEME') || 'pixel'
/**
 * `pixel` 是默认主题的兼容名称，实际加载 src/renderer 的 React 构建产物。
 * `glass` / 旧主题仅作为冻结回归入口，不再默认加载；它们共用同一个 preload 与管道协议。
 */
const IS_PIXEL = THEME === 'pixel'
const IS_WORKBENCH = THEME === 'glass'
/** 系统窗口按钮 overlay 只能在建窗时给纯色，必须与各主题标题栏底色一致。 */
import { chromeFor } from './theme-chrome.ts'
/** --shot=<png>：连真服务端、渲染页就绪 4.5s 后截图退出（验证接入状态是否真的显示出来）。 */
const SHOT = process.argv.find((a) => a.startsWith('--shot='))?.slice('--shot='.length)
const AUTO_PROMPT = process.argv.find((a) => a.startsWith('--autoprompt='))?.slice('--autoprompt='.length)
const IS_AUTOMATED = SHOT !== undefined || AUTO_PROMPT !== undefined
const GLOBAL_HOTKEY = readEnvCompat('VOIDIA_GLOBAL_HOTKEY') || DEFAULT_HOTKEY
const QUICK_KEY = readEnvCompat('VOIDIA_QUICK_HOTKEY')?.trim() ||
  (GLOBAL_HOTKEY.toLowerCase()==='off'?'off':QUICK_HOTKEY)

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
        if (push.type === 'delta') writeStdout(push.text)
        else if (push.type === 'ui' && push.payload?.type === 'tool.call') log('⇐ tool.call', push.payload.name)
        else if(push.type==='query.result' && push.what==='proactive')log('⇐ 主动状态已返回')
        else log(`⇐ ${JSON.stringify(push).slice(0, 300)}`)
        desktopShell?.handlePush(push)
        toRenderer('voidia:push', push)
        if (AUTO_PROMPT !== undefined && push.type === 'event' && (push.kind === 'turn.completed' || push.kind === 'turn.interrupted') && !autoDone) {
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
if (SHOT !== undefined) app.setPath('userData', path.join(os.tmpdir(), `voidia-desktop-shot-${process.pid}`))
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

app.whenReady().then(() => {
  if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
    app.setAppUserModelId('com.voidia.desktop')
  }
  const winState = loadWindowState({ filePath: windowStatePath(app.getPath('userData')), defaults: DEFAULT_WIN, shot: SHOT !== undefined, screen })
  const overlayHeight = IS_PIXEL ? 48 : IS_WORKBENCH ? 44 : 38
  const appIconPath = path.join(__dirname, process.platform === 'win32' ? '../../assets/voidia.ico' : '../../assets/voidia.png')
  win = new BrowserWindow({
    width: winState.width,
    height: winState.height,
    ...(winState.x !== undefined && winState.y !== undefined ? { x: winState.x, y: winState.y } : {}),
    ...(fs.existsSync(appIconPath) ? { icon: appIconPath } : {}),
    minWidth: DEFAULT_WIN.minWidth,
    minHeight: DEFAULT_WIN.minHeight,
    backgroundColor: IS_PIXEL ? '#ffffff' : IS_WORKBENCH ? '#F4F2EC' : '#07080A',
    title: 'Voidia',
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...chromeFor(THEME), height: overlayHeight },
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      // Scope local boards even when the workspace is offline. No filesystem API is exposed.
      additionalArguments: [
        '--voidia-board-scope='+boardScope,
        ...(process.argv.includes('--voidia-canvas-bench') ? ['--voidia-canvas-bench'] : []),
      ],
      // contextIsolation / nodeIntegration 保持默认（true / false）
    },
  })
  if (IS_PIXEL) {
    // One-way local presentation surfaces, no remote navigations or nested windows.
    win.webContents.setWindowOpenHandler(({url,frameName})=>{
      if(url!=='about:blank' || !/^voidia-reference-[0-9a-f-]{36}$/.test(frameName)) return {action:'deny'}
      return {action:'allow',overrideBrowserWindowOptions:{
        minWidth:440,minHeight:360,autoHideMenuBar:true,backgroundColor:'#ffffff',
        webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false},
      }}
    })
    win.webContents.on('did-create-window',child=>{
      child.webContents.setWindowOpenHandler(()=>({action:'deny'}))
      child.webContents.on('will-navigate',event=>event.preventDefault())
    })
  }
  if (winState.maximized) win.maximize()
  attachWindowStatePersistence(win, { filePath: windowStatePath(app.getPath('userData')), shot: SHOT !== undefined })
  const quick=IS_PIXEL && !IS_AUTOMATED?quickWindow(win,{
    quitting:()=>quitting,showMain:()=>desktopShell?.showWindow(),
    hotkey:()=>shellStatus?.quickRegistered?QUICK_KEY:'',
    alert:n=>n?desktopShell?.alertDue(n):desktopShell?.clearDue(),
  }):null
  desktopShell = createDesktopShell({
    electron: { Tray, Menu, Notification, globalShortcut, nativeImage, shell },
    getWindow: () => win,
    prefsPath: path.join(app.getPath('userData'), 'desktop-prefs.json'),
    workspaceDir: VOIDIA_WORKSPACE,
    hotkey: GLOBAL_HOTKEY,
    quickHotkey:QUICK_KEY,
    onQuick:quick?.toggle,
    automated: IS_AUTOMATED,
    onAction: (action) => toRenderer('voidia:push', {
      type: 'desktop-action',
      action: action?.type,
      ...(action?.preset ? { preset: action.preset } : {}),
      ...(action?.panel ? { panel: action.panel } : {}),
    }),
    onQuit: () => app.quit(),
    log,
  })
  shellStatus = desktopShell.init()
  win.on('close', (e) => {
    desktopShell?.handleWindowClose(e, quitting)
  })
  // An editor can veto quit. Leave the tray and owner link live until quit is final.
  win.webContents.on('will-prevent-unload',()=>{
    quitting=false
    // did-start-loading paused delivery, but a cancelled reload never sends another ready.
    if (!rendererReady) flushToRenderer()
    win?.show()
  })
  win.removeMenu()
  win.webContents.on('did-start-loading', () => { rendererReady = false })
  if (IS_PIXEL) win.loadFile(path.join(__dirname, '../renderer/index.html'))
  else if (IS_WORKBENCH) win.loadFile(path.join(__dirname, '../../renderer/workbench/index.html'))
  else win.loadFile(path.join(__dirname, '../../renderer/index.html'), { query: { theme: THEME } })

  ipcMain.on('voidia:ready', () => {
    flushToRenderer()
    if(quick && QUICK_KEY.toLowerCase()!=='off' && !shellStatus?.quickRegistered)
      toRenderer('voidia:push',{type:'desktop-notice',message:'随手记快捷键 '+QUICK_KEY+' 不可用，可从侧栏或托盘呼出'})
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
        fs.writeFileSync(SHOT, img.toPNG())
        log(`截图 ⇒ ${SHOT}`)
        app.exit(0)
      }, 4500)
    }
  })

  ipcMain.on('voidia:send', (_e, text, attachments) => {
    if (typeof text !== 'string' || text.trim() === '') return
    const safeAtts = normalizeAttachments(attachments)
    log(`⇒ prompt ${JSON.stringify(text.slice(0, 80))}${safeAtts && safeAtts.length > 0 ? ` [+${safeAtts.length} att]` : ''}`)
    desktopShell?.markTurnStarted(text)
    channel?.sendPrompt(text, safeAtts && safeAtts.length > 0 ? safeAtts : undefined)
  })
  // React submits await the Owner RPC. Legacy send remains available to frozen renderers.
  ipcMain.handle('voidia:submit', async (_e, text, attachments, opts) => {
    if (typeof text !== 'string' || !text.trim()) return {ok:false,error:'消息不能为空'}
    if (!channel) return {ok:false,error:'未接入服务端'}
    if(isPlainObject(opts) && opts.expectedSession!==undefined && opts.expectedSession!==channel.getSessionId())
      return {ok:false,error:'当前会话已变化，未发送'}
    const safeAtts = normalizeAttachments(attachments)
    if (text.trim().startsWith('/') && safeAtts?.length) return {ok:false,error:'命令不能携带附件'}
    let branch: string | undefined
    if (isPlainObject(opts) && opts.branch !== undefined) {
      const valid = validateBranchName(opts.branch)
      if (!valid) return { ok: false, error: '非法分支名' }
      branch = valid
    }
    try {
      if (!text.trim().startsWith('/')) desktopShell?.markTurnStarted(text)
      const data = await channel.sendPrompt(text,safeAtts?.length ? safeAtts : undefined,true,branch)
      return {ok:true,data}
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:steer', async (_e, text) => {
    const safe = validateSteerText(text)
    if (!safe) return { ok: false, error: '纠偏内容不能为空' }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.steer(safe)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:session-fork', async (_e, req) => {
    const v = validateForkRequest(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.forkSession(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:session-graph', async (_e, req) => {
    const v = validateGraphRequest(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.sessionGraph(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:session-bodies', async (_e, req) => {
    const v = validateBodiesRequest(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.sessionBodies(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:branch-synthesize', async (_e, req) => {
    const v = validateSynthesizeRequest(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.synthesizeBranch(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:server-capabilities', () => {
    return channel && typeof channel.getCapabilities === 'function' ? channel.getCapabilities() : []
  })
  ipcMain.handle('voidia:canvas-layout-get', async (_e, req) => {
    const v = validateCanvasLayoutGet(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, supported: false, error: '未接入服务端' }
    try {
      const data = await channel.canvasLayoutGet(v.value)
      if (data === null) return { ok: false, supported: false, error: '服务端未启用 canvas-layout 能力' }
      return { ok: true, supported: true, data }
    } catch (e: any) {
      return { ok: false, supported: true, error: e instanceof Error ? e.message : String(e), code: e?.code }
    }
  })
  ipcMain.handle('voidia:canvas-layout-patch', async (_e, req) => {
    const v = validateCanvasLayoutPatch(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, supported: false, error: '未接入服务端' }
    try {
      const data = await channel.canvasLayoutPatch(v.value)
      if (data === null) return { ok: false, supported: false, error: '服务端未启用 canvas-layout 能力' }
      return { ok: true, supported: true, data }
    } catch (e: any) {
      return { ok: false, supported: true, error: e instanceof Error ? e.message : String(e), code: e?.code }
    }
  })
  ipcMain.handle('voidia:canvas-layout-reset', async (_e, req) => {
    const v = validateCanvasLayoutReset(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, supported: false, error: '未接入服务端' }
    try {
      const data = await channel.canvasLayoutReset(v.value)
      if (data === null) return { ok: false, supported: false, error: '服务端未启用 canvas-layout 能力' }
      return { ok: true, supported: true, data }
    } catch (e: any) {
      return { ok: false, supported: true, error: e instanceof Error ? e.message : String(e), code: e?.code }
    }
  })
  ipcMain.handle('voidia:branch-drift-resolve', async (_e, req) => {
    const v = validateResolveBranchDrift(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.resolveBranchDrift(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:branch-worktree-cleanup', async (_e, req) => {
    const v = validateCleanupBranchWorktree(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.cleanupBranchWorktree(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:lineage-impact', async (_e, req) => {
    const v = validateLineageImpact(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, supported: false, error: '未接入服务端' }
    try {
      const data = await channel.lineageImpact(v.value)
      if (data === null) return { ok: false, supported: false, error: '服务端未启用 lineage-canvas 能力' }
      return { ok: true, supported: true, data }
    } catch (e: any) {
      return { ok: false, supported: true, error: e instanceof Error ? e.message : String(e), code: e?.code }
    }
  })
  ipcMain.handle('voidia:lineage-recompute', async (_e, req) => {
    const v = validateLineageRecompute(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.lineageRecompute(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:draft-propose', async (_e, req) => {
    const v = validateDraftPropose(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.draftPropose(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:draft-confirm', async (_e, req) => {
    const v = validateDraftConfirm(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.draftConfirm(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.handle('voidia:draft-dismiss', async (_e, req) => {
    const v = validateDraftDismiss(req)
    if (!v.ok) return { ok: false, error: (v as { ok: false; error: string }).error }
    if (!channel) return { ok: false, error: '未接入服务端' }
    try {
      const data = await channel.draftDismiss(v.value)
      return { ok: true, data }
    } catch (e: any) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
        ...(e?.details && typeof e.details === 'object' ? { details: e.details } : {}),
      }
    }
  })
  ipcMain.on('voidia:query', (_e, req) => {
    const v = validateQueryRequest(req)
    if (!v.ok) {
      if (v.id !== '') {
        toRenderer('voidia:push', { type: 'query.result', id: v.id, what: v.what, ok: false, error: { code: 'bad-request', message: '非法查询参数' } })
      }
      return
    }
    const { id, what, args } = v
    if (channel === null) {
      toRenderer('voidia:push', { type: 'query.result', id, what, ok: false, error: { code: 'unavailable', message: '未接入服务端' } })
      return
    }
    channel.query(id, what, args)
  })
  ipcMain.on('voidia:mutate', (_e, req) => {
    const v = validateMutateRequest(req)
    if (!v.ok) {
      if (v.id !== '') {
        toRenderer('voidia:push', { type: 'owner/mutate.result', id: v.id, op: v.op, ok: false, error: { code: 'bad-request', message: '非法变更参数' } })
      }
      return
    }
    const { id, op, args } = v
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
    channel.mutate(id, op, args)
  })
  ipcMain.on('voidia:abort', () => {
    log('⇒ abort')
    channel?.abort()
  })
  /** 标题栏系统按钮底色随人格视图切换（Voidia 战术台 / 普瑞赛斯沉浸）。 */
  ipcMain.on('voidia:chrome', (_e, c) => {
    const chrome = validateChromePayload(c)
    if (chrome === null) return
    try { win?.setTitleBarOverlay({ color: chrome.color, symbolColor: chrome.symbolColor, height: overlayHeight }) } catch { /* 平台不支持 */ }
  })
  const protectedRoots = [VOIDIA_DATA_ROOT,VOIDIA_SYSTEM_DIR,app.getAppPath(),app.getPath('userData')]
  ipcMain.handle('voidia:project-file', (event,req)=>{
    if(event.sender!==win?.webContents || event.senderFrame!==event.sender.mainFrame)
      return {ok:false,error:'请在主工作台管理成果'}
    return projectFile({workspace:VOIDIA_WORKSPACE,profile:app.getPath('userData'),scope:boardScope,protectedRoots,
      print:async html=>{
        const page=new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,javascript:false}})
        try{
          await page.loadURL('data:text/html;charset=utf-8;base64,'+Buffer.from(html).toString('base64'))
          return await page.webContents.printToPDF({pageSize:'A4',printBackground:true,margins:{top:.6,bottom:.6,left:.65,right:.65}})
        }finally{if(!page.isDestroyed())page.destroy()}
      }},req)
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
    return stageFiles(VOIDIA_WORKSPACE, res.filePaths, {targetRelDir:isPlainObject(opts) ? opts.targetRelDir : undefined,protectedRoots})
  })
  ipcMain.handle('voidia:pick-kb-target', async (_e, mode) => {
    if (!win || win.isDestroyed()) return { ok: false, canceled: true, path: '' }
    const kbMode = validateKbTargetMode(mode)
    if (kbMode === null) return { ok: false, canceled: false, error: '非法目标类型', path: '' }
    const isDir = kbMode === 'directory'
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
    if (!isPlainObject(req)) return { ok: false, error: '非法入参' }
    const paths = validateStringList(req.paths)
    if (paths === null) return { ok: false, error: '非法文件列表' }
    if (req.targetRelDir !== undefined && typeof req.targetRelDir !== 'string') return { ok: false, error: '非法目标目录' }
    return stageFiles(VOIDIA_WORKSPACE, paths, { targetRelDir: req.targetRelDir,protectedRoots })
  })
  ipcMain.handle('voidia:save-clipboard-image', async (_e, payload) => {
    if (!isPlainObject(payload)) return { ok: false, error: '非法剪贴板负载' }
    return saveClipboardImage(VOIDIA_WORKSPACE, payload,protectedRoots)
  })
  const trash = createTrash(VOIDIA_WORKSPACE,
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
  ipcMain.handle('voidia:trash-preview', (_e,items) => {
    if (!isPlainObject(items)) return { ok: false, error: '非法回收站清单' }
    if (validateStringList(items.names) === null || validateStringList(items.ids) === null) return { ok: false, error: '非法回收站清单' }
    return trash.preview(items as any)
  })
  ipcMain.handle('voidia:trash-commit', (_e,token) => {
    if (typeof token !== 'string' || token.trim() === '') return false
    return trash.commit(token)
  })
  ipcMain.handle('voidia:projects', () => projects(VOIDIA_WORKSPACE))
  ipcMain.handle('voidia:project-create', async (_e, name) => {
    const safe = validateProjectName(name)
    if (safe === null) return { ok: false, error: '非法项目名' }
    try {
      await createProject(VOIDIA_WORKSPACE, safe)
      return { ok: true, name: safe }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '创建项目失败' }
    }
  })
  ipcMain.handle('voidia:project-init', (_e, name) => {
    const safe = validateProjectName(name)
    if (safe === null) return { ok: false, error: '非法项目名' }
    return initProjectGit(VOIDIA_WORKSPACE, safe)
  })
  ipcMain.handle('voidia:project-git', (_e, name) => {
    const safe = validateProjectName(name)
    if (safe === null) return { ok: false, error: '非法项目名' }
    return gitSummary(VOIDIA_WORKSPACE, safe)
  })
  ipcMain.handle('voidia:project-new', () => channel?.sendPrompt('/new'))
  ipcMain.handle('voidia:workspace-list', async (_e, req) => {
    if (!isPlainObject(req)) return { ok: false, error: '非法入参' }
    if (req.relPath !== undefined && typeof req.relPath !== 'string') return { ok: false, error: '非法路径' }
    if (req.recent === true) return listRecentFiles(VOIDIA_WORKSPACE, req.relPath ?? '', req)
    return listDirectory(VOIDIA_WORKSPACE, req.relPath ?? '', req)
  })
  ipcMain.handle('voidia:workspace-change', (_e,req) => {
    if (!isPlainObject(req)) return {ok:false,error:'无效文件操作'}
    return changeWorkspace(VOIDIA_WORKSPACE,req,protectedRoots)
  })
  ipcMain.handle('voidia:workspace-preview', async (_e, relPath, evidence) => {
    if (typeof relPath !== 'string') return { ok: false, error: '非法路径' }
    return previewFile(VOIDIA_WORKSPACE, relPath, evidence===true ? protectedRoots : undefined)
  })
  ipcMain.handle('voidia:workspace-open', async (_e, req) => {
    try {
      if (!isPlainObject(req)) return { ok: false, error: '非法入参' }
      if (req.relPath !== undefined && typeof req.relPath !== 'string') return { ok: false, error: '非法路径' }
      const rel = req.relPath ?? ''
      const mode = validateWorkspaceMode(req.mode)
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

  ipcMain.on('voidia:answer', (_e, callId, decision, options) => {
    if (typeof callId !== 'string' || callId.trim() === '') return
    const DECISIONS = new Set(['allow-once', 'allow-session', 'allow-grant', 'deny'])
    let input
    if (typeof decision === 'boolean') input = decision
    else if (typeof decision === 'string' && DECISIONS.has(decision)) input = decision
    else return
    const opts: { ttlMs?: number; feedback?: string; narrowedScope?: string } = {}
    if (isPlainObject(options)) {
      if (typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0) {
        opts.ttlMs = Math.floor(options.ttlMs)
      }
      if (typeof options.feedback === 'string' && options.feedback.trim() !== '') {
        opts.feedback = options.feedback.trim().slice(0, 500)
      }
      if (typeof options.narrowedScope === 'string' && options.narrowedScope.trim() !== '') {
        opts.narrowedScope = options.narrowedScope.trim().slice(0, 512)
      }
    }
    log(`⇒ approval.answer ${callId} decision=${String(input)}${opts.feedback ? ' feedback=yes' : ''}`)
    channel?.answer(callId, input, opts)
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
    const oldPid = readEndpointPid(VOIDIA_DATA_ROOT)
    const sup = readSupervisorEndpoint(VOIDIA_DATA_ROOT)
    let killed = false
    if (sup !== undefined && isAlive(sup.pid)) {
      const graceful = await requestSupervisorStop(sup.ownerPipe, 4000)
      if (!graceful || isAlive(sup.pid)) {
        await new Promise<void>((resolve) => {
          execFile('taskkill', ['/PID', String(sup.pid), '/T', '/F'], { windowsHide: true }, () => resolve())
        })
      }
      try { fs.rmSync(path.join(VOIDIA_DATA_ROOT, 'supervisor.endpoint'), { force: true }) } catch { /* ignore */ }
      killed = true
    } else if (oldPid !== undefined) {
      await new Promise<void>((resolve) => {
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
        ...(VOIDIA_SANDBOX_BACKEND ? { VOIDIA_SANDBOX_BACKEND } : {}),
        ...(VOIDIA_NET_ALLOW ? { VOIDIA_NET_ALLOW } : {}),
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
      const p = readEndpointPid(VOIDIA_DATA_ROOT)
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
app.on('before-quit', () => { quitting = true })
app.on('will-quit', () => { desktopShell?.dispose(); channel?.close() })
