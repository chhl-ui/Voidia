/**
 * FIELD GRID 冷灰白点阵渲染层的静态契约测试。
 * 视觉与整链行为由 dev/mock-main.cjs 的 pixel / pixel-actions / pixel-approval / pixel-wide / pixel-motion 场景验证。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8')
const app = read('renderer', 'pixel', 'app.js')
const css = read('renderer', 'pixel', 'pixel.css')
const html = read('renderer', 'pixel', 'index.html')
const main = read('main.cjs')
const mock = read('dev', 'mock-main.cjs')

test('PIXEL-01 默认加载 FIELD GRID renderer/pixel，旧 UI 仅保留为显式冻结入口', () => {
  assert.match(main, /process\.env\.VOIDIA_THEME \|\| 'pixel'/, 'main.cjs 默认主题应为 pixel')
  assert.match(main, /const IS_PIXEL = THEME === 'pixel'/)
  assert.match(main, /if \(IS_PIXEL\) win\.loadFile\(path\.join\(__dirname, 'renderer', 'pixel', 'index\.html'\)\)/)
  assert.match(main, /if \(IS_WORKBENCH\) win\.loadFile\(path\.join\(__dirname, 'renderer', 'workbench', 'index\.html'\)\)/)
  assert.match(mock, /const IS_PIXEL = THEME === 'pixel'/)
  assert.match(mock, /if \(IS_PIXEL\) win\.loadFile\(path\.join\(__dirname, '\.\.', 'renderer', 'pixel', 'index\.html'\)\)/)
  const { chromeFor } = require('../theme-chrome.cjs')
  assert.equal(chromeFor('pixel').color, '#eef0f0')
  assert.equal(chromeFor('pixel').symbolColor, '#141817')
  assert.match(main, /backgroundColor: IS_PIXEL \? '#eef0f0'/)
  assert.match(main, /const overlayHeight = IS_PIXEL \? 64/)
})

test('PIXEL-02 index.html 是新 DOM，不复用旧 workbench / 主题样式', () => {
  for (const id of ['tabs', 'panel', 'stageTools', 'stream', 'input', 'sendBtn', 'attachBtn', 'newSession', 'modalRoot', 'approvalRoot', 'toasts', 'chatDivider', 'chatWide']) {
    assert.match(html, new RegExp(`id="${id}"`), `pixel/index.html 缺少 #${id}`)
  }
  assert.match(html, /<link rel="stylesheet" href="pixel\.css">/)
  assert.match(html, /<script src="app\.js"><\/script>/)
  assert.match(html, /<script src="motion\.js"><\/script>/)
  assert.match(html, /<script src="markdown\.js"><\/script>/)
  assert.ok(!/workbench|themes\/|glass/i.test(html), 'index.html 不应引用旧渲染层')
  assert.ok(!/@import|url\(https?:/i.test(css), 'pixel.css 不依赖外部资源')
  assert.ok(!/https?:\/\//i.test(html), '不引用远程字体或资源')
})

test('PIXEL-03 十个模块、冷灰白点阵令牌与唯一橙色强调色齐备', () => {
  const nav = [...app.matchAll(/\{ id: '([a-z]+)', num: '(\d+)', label: '([^']+)', sub: '([^']+)', key: '([0-9])' \}/g)]
  assert.equal(nav.length, 10)
  assert.deepEqual(nav.map((m) => m[1]), ['overview', 'tasks', 'memory', 'proactive', 'assets', 'devices', 'health', 'sessions', 'explore', 'files'])
  assert.match(app, /const PANEL_RENDERERS = \{[\s\S]*?files: renderFiles/)
  for (const token of ['--bg', '--surface', '--accent', '--accent-rgb', '--ink', '--font-sans', '--font-mono', '--paper-dot', '--dot-image']) {
    assert.match(css, new RegExp(`${token}:`), `缺少设计令牌 ${token}`)
  }
  assert.match(css, /--bg:\s*#eef0f0/)
  assert.match(css, /--accent:\s*#ff5a1f/)
  assert.match(css, /font-family:\s*var\(--font-sans\)/)
  assert.match(css, /"Microsoft YaHei UI", "Microsoft YaHei"/)
  assert.match(css, /background-image:\s*var\(--dot-image\)/)
  assert.match(css, /body\[data-view="priestess"\]/)
  assert.ok(!/#ffa2c8/i.test(css), '普瑞赛斯视图也不使用橙色以外的强调色')
  assert.ok(!/#62e0d2|#b8ff66|#ffa2c8/i.test(css), '旧青柠 / 青色 / 玫瑰强调色已清退')
  assert.match(css.match(/body\[data-view="priestess"\][\s\S]*?\n\}/)?.[0] ?? '', /--accent:\s*#ff5a1f/, '普瑞赛斯覆盖层必须沿用同一橙色强调色')
  assert.match(css, /\[data-hover-dots="1"\]::before[\s\S]*?\[data-hover-dots="4"\]::before/)
})

test('PIXEL-04 所有者协议入口齐全：query / mutate / push / approve / 附件 / 文件 IPC', () => {
  for (const call of ['window.voidia.onPush(onPush)', 'window.voidia.ready()', 'window.voidia.query(', 'window.voidia.mutate(', 'window.voidia.send(', 'window.voidia?.answer?.', 'window.voidia?.chrome?.']) {
    assert.ok(app.includes(call), `app.js 缺少 ${call}`)
  }
  for (const type of ['link', 'status', 'event', 'tool', 'approval.request', 'query.result', 'owner/mutate.result', 'state/patch', 'action.card', 'run.progress', 'desktop-action', 'desktop-notice', 'error']) {
    assert.ok(app.includes(`case '${type}':`), `onPush 未处理 ${type}`)
  }
  for (const kind of ['delta', 'host', 'turn-end']) assert.ok(app.includes(`'${kind}'`), `event 未处理 ${kind}`)
  for (const ipc of ['pickKbTarget', 'pickFiles', 'listWorkspace', 'previewWorkspaceFile', 'openWorkspacePath', 'stageFiles']) {
    assert.ok(app.includes(ipc), `新渲染层未接入 ${ipc}`)
  }
})

test('PIXEL-05 关键直操覆盖：验收 / 驳回 / 人格 / 记忆 / 设备 / 模型 / 演化 / 后台 / 探索', () => {
  const required = [
    'task.activate', 'task.pause', 'task.resume', 'task.unblock', 'task.cancel', 'task.accept', 'task.reject', 'task.bind',
    'persona.switch', 'silence.focus', 'memory.pin', 'memory.unpin', 'note.read', 'note.dismiss', 'model.effort',
    'model.route', 'model.select', 'device.safe-reset', 'asset.approve', 'asset.rollback', 'evolution.reflect',
    'evolution.sync-skills', 'evolution.capture', 'asset.sweep', 'bg.resume', 'bg.cancel', 'run.steer', 'run.prune', 'kb.ingest', 'kb.remove', 'mcp.toggle', 'mcp.remove', 'mcp.upsert',
  ]
  for (const op of required) assert.ok(app.includes(op), `新渲染层缺少直操 ${op}`)
  for (const token of ['doTaskOp', 'expectedRevision', 'askText(', 'confirmDialog(', 'openDialog(', 'approval-card']) {
    assert.ok(app.includes(token), `缺少交互契约 ${token}`)
  }
  assert.match(app, /function showApproval\(req\)[\s\S]*?renderApproval\(\)/)
  assert.match(app, /function settleApproval\(allow\)[\s\S]*?window\.voidia\?\.answer\?\.\(req\.callId, allow\)/)
  assert.match(app, /function sendText\(raw\)[\s\S]*?window\.voidia\.send\(wire/)
})

test('PIXEL-05a 活跃任务可启动长程接力，后台面板展示棒次与接续计划', () => {
  assert.match(app, /async function startTaskRelay\(task\)[\s\S]*?mutate\('bg\.relay', \{[\s\S]*?taskId: task\.id,[\s\S]*?prompt/)
  assert.match(app, /if \(t\.phase === 'active'\) \{[\s\S]*?btn\('启动长程接力'/)
  assert.match(app, /relay\.currentEpoch/)
  assert.match(app, /relay\.nextAction/)
  assert.match(app, /已完成里程碑/)
  assert.match(app, /接力棒次/)
})

test('PIXEL-06 双人格切换走 owner 通道并切主题，流与占位符跟随视图', () => {
  assert.match(app, /async function switchPersona\(target\)[\s\S]*?mutate\('persona\.switch', \{ preset: target \}\)/)
  assert.match(app, /function applyView\(view,[\s\S]*?window\.voidia\?\.chrome\?\.\(CHROME\[view\]\)/)
  assert.match(app, /S\.view === 'priestess' \? '普瑞赛斯' : 'Voidia'/)
  assert.match(app, /S\.view === 'priestess' \? '想和她说些什么…' : '向 Voidia 下达指令…'/)
  assert.ok(app.includes("streams: { prts: [], priestess: [] }"))
  assert.match(css, /--comms-w: clamp\(400px, 32vw, 500px\)/)
  assert.match(app, /COMMS_WIDTH_KEY = 'voidia\.grid\.commsWidth'/)
  assert.match(app, /function initChatResize\(\)[\s\S]*?setPointerCapture/)
  assert.match(app, /function setChatWide\(wide\)[\s\S]*?classList\.toggle\('chat-max'/)
  assert.match(app, /e\.key === '\\\\' \|\| e\.key === '\|'/)
})

test('PIXEL-07 新渲染层的 mock 截图场景与交互冒烟场景可用', () => {
  for (const anchor of ['pixel:', "'pixel-motion':", "'pixel-actions':", "'pixel-approval':", "'pixel-wide':", 'SHOT_PLAN', 'mock:script']) {
    assert.ok(mock.includes(anchor), `mock-main.cjs 缺少 ${anchor}`)
  }
  assert.match(mock, /window\.__VOIDIA_PIXEL__\.openPanel\('tasks'\)/)
  assert.match(mock, /acceptance|验收缺 MTF|task\.reject|驳回返工/s)
})

test('PIXEL-08 A1 透明交互：X-Ray 抽屉 / 30 秒拍板卡 / 来源硬标签 / 一键 Undo', () => {
  for (const q of ["query('context.xray'", "query('provenance'", "query('snapshots'", "mutate('workspace.undo'"]) {
    assert.ok(app.includes(q), `pixel/app.js 缺少 ${q}`)
  }
  assert.match(html, /id="xrayBtn"/)
  assert.match(html, /id="xrayDrawer"/)
  assert.match(html, /id="xrayClose"/)
  assert.match(html, /id="xrayRefresh"/)
  assert.match(app, /function openProvenance\([\s\S]*?query\('provenance'/)
  assert.match(app, /function openUndoDialog\([\s\S]*?query\('snapshots'/)
  assert.match(app, /function renderApproval\([\s\S]*?decisionSummary/)
  assert.match(app, /approval-countdown/)
  assert.match(app, /不会自动放行/)
  assert.match(app, /setXrayOpen\(!S\.xray\.open\)/)
  assert.match(css, /\.xray-drawer/)
  assert.match(mock, /'pixel-a1':/)
  assert.match(mock, /a1-07-approval-timeout/)
})

test('PIXEL-09 六项帧动效已接入默认渲染层且没有平滑 CSS 过渡', () => {
  for (const fn of ['createFrameLoader', 'typewriterFrame', 'highlightDigitsIn', 'clipDomToChars', 'dissolveReplace', 'enhance', 'bindHalftoneHover', 'replayCharts']) {
    assert.ok(app.includes(fn), `app.js 未接入动效原语 ${fn}`)
  }
  assert.match(app, /M\.typewriterFrame\(/)
  assert.match(app, /M\.clipDomToChars\(body, limit, cursor\)/)
  assert.match(app, /M\.enhance\(node\)/)
  assert.match(app, /M\.dissolveReplace\(els\.panel, node/)
  assert.match(app, /M\.createFrameLoader\(/)
  assert.match(app, /M\.bindHalftoneHover\(document/)
  assert.match(app, /tw-cursor/)
  assert.match(app, /'data-dot-chart': ''/)
  assert.match(css, /\.tw-cursor/)
  assert.match(css, /\.dissolve-overlay/)
  assert.match(css, /\.frame-loader \.fl-cells i\.is-on \{ background: var\(--accent\)/)
  assert.match(css, /\.dc-dot\.is-latest \{ background: var\(--accent\)/)
  assert.match(css, /\.dm-digit\.is-rolling i\.on \{ background: var\(--accent\)/)
  const transitions = [...css.matchAll(/(?:^|[;{\s])transition\s*:\s*([^;}]+)/g)].map((m) => m[1].trim())
  for (const v of transitions) assert.ok(/^none\b/.test(v), `发现会平滑过渡的 transition: ${v}`)
  assert.ok(!/@keyframes\b/.test(css), '不使用 CSS 关键帧；全部由 motion.js 逐帧改写')
  assert.match(css, /\*, \*::before, \*::after \{ animation: none !important; transition: none !important; \}/)
})

test('PIXEL-10 点阵动效有独立纯算法测试与 dom 冒烟场景', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.scripts.test, /test\/motion\.test\.cjs/)
  const motion = read('renderer', 'pixel', 'motion.js')
  assert.match(motion, /function digitRollPlan\(/)
  assert.match(motion, /function chartRevealOrder\(/)
  assert.match(motion, /function dissolveReplace\(/)
  assert.match(motion, /function bindHalftoneHover\(/)
  assert.match(motion, /function typewriterFrame\(/)
  assert.match(motion, /function createFrameLoader\(/)
  assert.match(mock, /['"]pixel-motion['"]:/)
  assert.match(mock, /mo-04-hover-level4/)
  assert.match(mock, /mo-07-number-rolling/)
  assert.match(mock, /mo-11-loader-complete/)
  assert.match(mock, /mo-12-dissolve-out/)
  assert.match(mock, /mo-17-cursor-gone/)
})

test('PIXEL-11 主进程日志管道断开（EPIPE）不得弹错或拖垮 Owner 通道', () => {
  // 2026-12-16 真链路 CDP 复跑发现：后台宿主关闭 stdout 后 console.log 抛 EPIPE，
  // Electron 弹主进程错误框并冻结链路；现改为安装 error 监听 + 只在管道可写时输出。
  assert.match(main, /stream\.on\('error', \(\) =>/)
  assert.match(main, /function stdoutAlive\(\)/)
  assert.match(main, /function writeStdout\(text\)/)
  assert.match(main, /if \(!stdoutAlive\(\)\) return/)
  assert.match(main, /if \(e\?\.code !== 'EPIPE' && e\?\.code !== 'ERR_STREAM_DESTROYED'\) throw e/)
  assert.match(main, /if \(push\.type === 'event' && push\.kind === 'delta'\) writeStdout\(push\.text\)/)
  assert.equal((main.match(/console\.log\('\[voidia-ui\]'/g) || []).length, 1, 'console.log 前缀只允许出现在 safe log 内')
  assert.match(main, /log\('已有 Voidia 窗口在运行，切换到该窗口'\)/)
})

test('PIXEL-12 真实数据无开放任务时总览仍有新建与进入任务面板的入口', () => {
  assert.match(app, /class: 'card empty-focus'/)
  assert.match(app, /当前没有可聚焦的任务/)
  assert.match(app, /withIcon\('plus', '新建任务'\)/)
  assert.match(app, /btn\('打开任务面板', 'ghost', \(\) => openPanel\('tasks'\)\)/)
  assert.match(css, /\.empty-focus \{ display: flex;/)
})

test('PIXEL-13 桌面启动器不把退役 prts.yml 交给 supervisor 的 VOIDIA_CONFIG_PATH', () => {
  const launcher = read('voidia-desktop.cmd')
  assert.ok(!/set\s+"VOIDIA_CONFIG=%VOIDIA_SYSTEM_DIR%\\config\\prts\.yml"/i.test(launcher), 'launcher 不得默认指向不存在的 YAML')
  assert.match(launcher, /if defined VOIDIA_CONFIG if not exist "%VOIDIA_CONFIG%" set "VOIDIA_CONFIG="/)
  assert.match(launcher, /if exist "%VOIDIA_DATA_ROOT%\\prts\.config\.json" set "VOIDIA_CONFIG=%VOIDIA_DATA_ROOT%\\prts\.config\.json"/)
  assert.ok(!/process\.env\.(?:VOIDIA|PRTS)_CONFIG \|\| 'C:\\\\(?:voidia|prts)-system\\\\config\\\\prts\.yml'/.test(main), 'main restarted serve 不得回落到旧 YAML')
  assert.match(main, /VOIDIA_CONFIG_PATH: VOIDIA_CONFIG/)
  assert.match(main, /\.find\(\(p\) => p !== '' && fs\.existsSync\(p\)\) \|\| ''/)
  const raw = fs.readFileSync(path.join(ROOT, 'voidia-desktop.cmd'))
  assert.ok(raw.every((b) => b <= 127), 'voidia-desktop.cmd 必须纯 ASCII')
  const text = raw.toString('ascii')
  assert.equal((text.match(/\r\n/g) || []).length, (text.match(/\n/g) || []).length, 'voidia-desktop.cmd 必须 CRLF')
})

test('PIXEL-14 顶栏有可拖动窗口区域且交互控件为 no-drag', () => {
  assert.match(html, /class="window-drag" id="windowDrag"/)
  assert.match(html, /<div class="brand" id="brand" title="按住拖动窗口"/)
  assert.match(css, /\.topbar \{[\s\S]*?-webkit-app-region: drag;/)
  assert.match(css, /\.window-drag \{[^}]*?-webkit-app-region: drag;/)
  assert.match(css, /\.brand \{[\s\S]*?-webkit-app-region: drag;/)
  assert.match(css, /\.tab \{[\s\S]*?-webkit-app-region: no-drag;/)
  assert.match(css, /\.top-right \{[^}]*?-webkit-app-region: no-drag;/)
  assert.match(css, /\.tabs \{[^}]*?-webkit-app-region: drag;/)
  assert.match(css, /@media \(max-width: 1320px\)/)
  assert.ok(!/els\.brand\?\.addEventListener\?\.\('click'/.test(app), 'brand 已改回拖动区，不再作为首页按钮')
})
