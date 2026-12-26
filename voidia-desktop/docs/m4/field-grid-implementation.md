# M4 · FIELD GRID 冷灰白点阵重构 — 实现与验证记录

> **历史档案（2026-12-16）**：本页记录已冻结的 `renderer/pixel/` FIELD GRID 点阵工作台，不是当前桌面。当前默认入口是 `src/renderer/` 的 React 工作台，现行设计见 [DESIGN.md](../../DESIGN.md)，操作说明见 [desktop-workspace.md](./desktop-workspace.md)，旧设计稿见 [legacy-field-grid-DESIGN.md](./legacy-field-grid-DESIGN.md)。

日期：2026-12-16。分支：`m4/design-context`（工作树改动，未提交）。本轮按博士的六项动效与视觉要求重构默认桌面 `renderer/pixel/`；旧 `renderer/workbench/` 和旧主题仍保留为冻结入口。

## 1. 设计落点

- **冷灰白底 + 点阵网格**：`--bg: #eef0f0`，18px 径向点阵 `--paper-dot: #bfc6c3`；纸片卡 `--surface: #fafbfa`、硬边、无圆角、无毛玻璃。普瑞赛斯只把底与中性面调暖（`#f0eeeb` / `#fbf9f6`），**强调色仍是同一橙色 `#ff5a1f`**。
- **像素只属于数字和图标**：5×7 点阵数字用于总览步骤、统计/健康/资产/主动计数与任务检查点；3×5 点阵字做顶部模块序号；方块 SVG 做工具图标；7×7 画布像素徽标做品牌与头像。中文一律黑体栈（`Microsoft YaHei UI` → `Microsoft YaHei` → `Noto Sans SC`），等宽栈也补上黑体缺字回退；无像素中文字体。
- **唯一强调色橙色**：`--accent: #ff5a1f`；辅助仅为橙色浅底 `--accent-soft` / `--accent-faint`。旧青柠 `#b8ff66`、青 `#62e0d2`、玫瑰粉 `#ffa2c8` 全部清除；状态通过墨色点/橙点/墨底与文字标签配对，不用第二色相。
- **布局**：64px 顶栏（右留 150px 系统窗口区）→ 主舞台 + 可拖 10px 分隔线 + COMMS。`--comms-w: clamp(400px, 32vw, 500px)`，1440×900 默认 461px；拖动后保存到新 key `voidia.grid.commsWidth`，不继承旧的 605px+ 暗色版宽度。舞台头 88px，右侧常驻 20 格加载条。
- **总览重构**：焦点任务卡（右侧橙色点阵步数）→ 四个统计块（计数/费用点阵，路由/沙箱正常黑体）→ 大号 `TOKEN ACTIVITY` 点阵柱图与 `CONTINUITY` → `TASK QUEUE` + `RUNTIME` → 全宽 `RECEIPTS`。柱图直接取 `cost.activity.days` 最近 16 个活跃日，未虚构用量。

## 2. 文件职责

| 文件 | 本轮变更 |
| --- | --- |
| `renderer/pixel/motion.js` | 新增（约 830 行）：点阵字形、纯算法、DOM 增强器与六项帧动效；UMD 导出供 `node:test` 直测 |
| `renderer/pixel/app.js` | 接入 `VoidiaMotion`；重写 `renderOverview`；`refreshPanel` 改为数据到达后 `enhance` + 溶解替换；逐字光标与富文本裁剪；动作栏/弹窗/页签图标换像素方块；数值占位 `dotNum`；debug 接口加入动效快照 |
| `renderer/pixel/pixel.css` | 全新冷灰白令牌与组件样式；点阵数字、四档网点、溶解层、加载条、点阵柱图；全局 `animation:none / transition:none`；容器查询和窄屏规则 |
| `renderer/pixel/index.html` | 舞台头/右侧工具区重排；新增 `#frameLoader`、图标槽位；引 `motion.js`；`meta theme-color` 新底 |
| `main.cjs` | `pixel` 默认窗口：背景 `#eef0f0`，标题栏 overlay 高 64，`voidia:chrome` 同步 64；新增 stdout/stderr EPIPE 保护；重启 serve 时只传存在的可选 JSON 配置路径（不再回落到退役 `config\prts.yml`） |
| `dev/mock-main.cjs` | mock 会话改为内存 `partition: 'voidia-mock'`（不被上一轮拖拽宽度污染）；新增 `pixel-motion` 场景（17 张、可重复的时序脚本）；支持第 4 列 `before` 偏移精确触发脚本；sanitize 旧 mock 里的绿色 emoji |
| `theme-chrome.cjs` | `pixel` 标题栏色改为 `#eef0f0 / #141817` |
| `test/motion.test.cjs` | 新增 10 条纯算法契约（滚动顺序/方向、柱图顺序、洗牌、裁切路径、加载格、四档、逐字、点阵 SVG、无平滑） |
| `test/pixel-ui.test.cjs` | 更新颜色/宽度/key/动画接入断言；保留原协议/直操/A1 契约，新增 PIXEL-09/10 |
| `test/protocol-contract.test.cjs`、`pipe-client.cjs` | 对齐 system 新增的 `m4-trial`；测试词表正则允许连字符（原正则把 `m4-trial` 截成 `m4`） |
| `DESIGN.md` | 替换为 FIELD GRID 设计系统，含六项动效的帧规则 |

## 3. 六项动效实现

1. **点阵数字滚动** — `enhanceNumbers` 扫 `[data-dm-key][data-dm-value]`，用全局 `numberValues` 保存旧显示值；`digitRollPlan(from, to, direction, 40)` 将数字位从右到左编号，每个变化位逐帧 +1/−1 mod 10；结束帧必须严格大于低位结束帧（不足就加 10），所以个位先停、十位后停、百位最后停。滚动中的位加 `.is-rolling` 显示橙色，停下后除英雄位外回墨色。
2. **点阵柱图** — `chartFor(days)` 生成 `[data-dot-chart]`，`mountChart` 每列 10 点（8px 圆点）；`chartRevealOrder` 按列左→右、列内自下而上生成点亮序列；rAF 每帧只点亮一个，旧 `.is-latest` 让位，新点 `is-on is-latest` 橙色；最终最后一颗保持橙色。`replayCharts()` 可重播（`pixel-motion` 用）。
3. **像素溶解转场** — `refreshPanel` 保留旧页直到新查询返回；`M.enhance(node)` 先挂点阵/柱图 DOM，`dissolveReplace(panel, node, {duration:400})` 克隆旧/新层，按约 24px 网格（实测 1116–1240 格，随面板矩形变化）随机洗牌。0–200ms 旧层剩余格子用 `clip-path:path(...)` 逐帧减少（随机逐格消失），200–400ms 新层按另一随机序逐格出现；400ms 定时兜底移除 overlay。下方先放点阵底盖层，所以前 200ms 不透出新页面。
4. **四档渐变网点悬停** — 全局 `pointerover/out` 委托；上浮 1→2→3→4（每 55ms 一档），移开立即 3→2→1→0（每 45ms），减到 0 去掉属性。CSS 四档各有独立 `background-image`（点半径/间距/橙度不同）+ 静态 `mask-image`（右下渐变）；`opacity` 始终 1。`prefers-reduced-motion` 直接最高档/清零。
5. **逐字光标** — `tickTypewriter` 16ms 轮询，`typewriterFrame`：前 280ms 按 70ms 亮灭两轮；随后保持实心、按可用文本长度自适应 8–26ms/字逐字；`typeText` 先完整 markdown 渲染，`highlightDigitsIn` 把数字包成 `.num`（橙色），`clipDomToChars` 按已输出比例截断可见文本并把橙色方块光标放到截断处；`turn-end` 之后仍继续到全部显示完毕，`complete` 才移除 `tw` 与光标并恢复完整 markdown。
6. **20 格帧加载条** — `createFrameLoader` 固定 20 个 `<i>`；每个 rAF 恰好点亮一格，`loaderPercent(c)=c*5%`。查询开始 `start()` 自动走到 18 格（90%）停住；真实数据返回（或抛错）时 `complete()` 继续逐帧到 20 格并切换到 7×6 像素对勾（14 个 SVG 方块）。`aria-valuenow`、`aria-valuetext` 与可见百分比同步；不设宽度补间。

全局 CSS `*, *::before, *::after { animation: none !important; transition: none !important; }`，`html { scroll-behavior:auto }`；`motion.js` 没有缓动函数或 CSS 关键帧。`prefers-reduced-motion` 已用于点阵数字/柱图/溶解/悬停的直接落位。

## 4. 实机（mock）验证

运行环境提示：本机环境变量里 `ELECTRON_RUN_AS_NODE=1` 会让 `electron.cmd` 走 Node 路径；本轮在 PowerShell 子进程里先清空该环境变量，再直接调用 `node_modules\electron\dist\electron.exe dev\mock-main.cjs ...`。这是宿主环境问题，不是产品改动。

```powershell
cd C:\prts-desktop
npm test
node --check renderer/pixel/app.js
node --check renderer/pixel/motion.js
node --check dev/mock-main.cjs
$env:ELECTRON_RUN_AS_NODE = $null
.\node_modules\electron\dist\electron.exe dev\mock-main.cjs --theme=pixel --shot=.shots\final --scenario=pixel
.\node_modules\electron\dist\electron.exe dev\mock-main.cjs --theme=pixel --shot=.shots\motion-final --scenario=pixel-motion
```

### 4.1 单测与静态检查

- `npm test`：**68/68 pass，0 fail**（含新增 `motion.test.cjs` 10 条；`pixel-ui.test.cjs` 14 条；`protocol-contract`、owner v2 client、desktop-shell 等其余原有用例）。
- `node --check`：`app.js`、`motion.js`、`mock-main.cjs` 通过。
- CSS：`transition` 声明只有 `none`，无 `@keyframes`；`motion.js` 的纯算法无缓动函数引用（MOTION-10）。

### 4.2 `pixel-motion` 场景回读（`deliver-motion.log`）

| 项 | 脚本回读 / 截图 |
| --- | --- |
| 柱图 | `mo-02` 在重播后 280ms 回读 `lit:18 / total:140`，最新点 `{col:6,row:4}`；先列后行，每帧一点；`mo-03` 全亮，最后一列最高点为橙色。 |
| 四档悬停 | `mo-04` 依次 `level 1→2→3→4`，`bgSize 14px→11px→8px→6px`，对应网点 `rgb(255,215,196)→…→rgb(255,90,31)`，每档 `opacity:"1"`；`mo-05` 移开回读 `3→2→1→0→null`；`mo-06` 归零。 |
| 点阵数字 | `mo-07` 把 `overview.open` 从 `4` 改 `128`：计划 `unitsStopMs=560 / tensStopMs=880 / hundredsStopMs=1240`；`mo-07` 三档橙色翻滚中，`mo-08` 个位先停、十/百位仍橙，`mo-09` 全部停稳为 `128`。 |
| 20 格加载条 | `mo-10` 重播后 55ms：`count:5, percent:25%`，5 格 `.is-on`、`pct:"25%"`、对勾不可见；`mo-11` complete 后 `count:20, state:"done", percent:100%`，对勾可见且 7×6 图标里有 14 个 SVG rect。截图 `mo-11` 显示 20 格全橙 + 100% + 橙色对勾。 |
| 400ms 溶解 | openPanel('tasks') 后 160/260/360/460ms 回读：先 `phase:"out"`、`removed` 增加（旧页随机缺格），再 `phase:"in"`、`shown` 增加（新页随机出现，如 `elapsed 331.6ms shown 801/1240`），至 `mo-14` overlay 为 0；`duration` 字段始终 400；`mo-12` / `mo-13` 分别截到旧页缺格与新页缺格。 |
| 逐字光标 | `mo-15` 发送「核对 12 项结果，3 分钟后汇报」：69 次 28ms 轮询得到可见性转换 `true@257ms → false@342 → true@399 → false@485 → true@542（shown=1）→ false@1259`；即两轮亮灭后逐字输出并完成消失；最终 `highlightedNumbers:["12","3"]`、`cursorPresent:false`、`typingBodies:0`、`tw:false`。`mo-16` 截到逐字中途（12、3 为橙色 + 实心橙色光标），`mo-17` 正文完整、无光标、两位数字均橙色。 |
| 十屏巡检 | `pixel` 场景 11 张 1440×900：总览 / 任务 / 记忆 / 主动 / 演进 / 设备 / 哨兵 / 运行 / 探索 / 文件 / 普瑞赛斯，全部生成；无 renderer console error / load-failed。 |
| 原有交互 | `pixel-actions`：task.reject 回读 `phase:"active", rev:8, rejection:"验收缺 MTF 汇总与低透过组标注", modal:false`；memory.pin 回读两条 receipt 与按钮；send 回读 `lastText:"（预览模式）已收到：检查当前任务状态", busy:false, turns:2`；effort 回读 `low`。`pixel-approval`：允许后 `approvalCleared:true, phase:"idle", busy:false` 且后续文本到达。`pixel-wide`：默认 461 → 拖后 557 → chat-max 时 1440，`shellClass:"shell chat-max"`。`pixel-a1`：X-Ray、来源硬标签（2 条）、Undo（2 个快照、回执）、审批超时不自动放行均通过。 |

### 4.3 截图位置

本轮正式证据图放在 `docs/m4/field-grid-shots/`：`overview.png`（干净总览，取自 `pixel-motion/mo-01`）、`overview-with-chat.png`、`tasks.png`、`memory.png`、`health.png`、`priestess.png`、`approval.png`、`motion-chart-revealing.png`、`motion-hover-level4.png`、`motion-number-unit-stopped.png`、`motion-number-settled.png`、`motion-loader-complete.png`、`motion-dissolve-out.png`、`motion-dissolve-in.png`、`motion-cursor-blink.png`、`motion-cursor-typing.png`、`motion-cursor-done.png`。原始 17 张在 ignored `.shots/deliver-motion/`（`pixel` 全屏巡检在 `.shots/deliver-pixel/`）。

## 5. 真实系统接线（2026-12-16）

按博士「做这版和系统的接线」要求，本轮在真实 `C:\prts-data` + `C:\prts-workspace` 上启动了 `src/cli/chat-supervisor.ts`（`VOIDIA_OWNER_V2=1`、`VOIDIA_ENGINE=native`、`model-profile.json` 为 `deepseek`，凭据由本机 `secrets/deepseek.key` 加载；不读取/记录密钥内容），并用真实 Electron 主进程 `main.cjs` 连接 Owner v2 端点（`owner-v2.endpoint`，协议 2.1）。**未改 `voidia-system` 任何源码**：真实 `domain.query` 返回的 `tasks` / `continuity` / `cost.activity.days` / `health` / `model` / `sessions` / `memory` / `kb` / `provenance` / `context.xray` 等字段与渲染层期望一致。

### 5.1 真实 Electron 巡检（CDP，1440×900 模拟视口）

- 启动方式：`node_modules\electron\dist\electron.exe . --remote-debugging-port=9333`（独立于 mock，同一已启动的真实 supervisor）；探针/回读在 ignored `.shots/real-cdp-suite.cjs`、`.shots/real-ui/real-run.json`，截图在 `.shots/real-ui/`（含真实任务标题/记忆，仅留本地，不放公开 docs）。
- 链路：`link:"up"`、`phase:"idle"`、model `deepseek / deepseek-flash / high`、sandbox `workspace-write`、loader 20 格 done。
- 真实数据巡检（全部 `errorBoxes: []`，无 renderer runtime exception）：总览；任务 24 条（14 完成 / 10 已取消，0 开放；任务详情选中正常）；记忆搜索「光学」20 条命中；主动留言空态；演进资产 1 条；设备空态；哨兵 healthy；会话 118 条；探索/后台空态；文件列表 20 项。`xray` 真实返回 `sessionId/generatedAtMs/task/latest/attention/recent`（当前新会话尚无 attention，显示空态）；`provenance` 对一条有 K1 证据的真实任务打开成功，读到 4 条 `K1 EVIDENCE`。
- **空任务态修正**：真实 24 条任务全部结束导致 `focus=null` 时，原空态文案说“下方按钮”却没有按钮。现为 `.empty-focus`：`新建任务`（走 `/task` 建草案）与 `打开任务面板` 两个入口；真实截图 `01-overview.png` 可见。
- **模型闭环**：通过渲染层 `sendText` 发「仅回复 FIELD GRID REAL OK，不要调用任何工具，也不要解释。」→ DeepSeek 真实流式回复 `FIELD GRID REAL OK`（18 字符）。轮询在 typewriter 中途抓到 `tw:true, shown:4, cursor:true, streaming:false, loader:"finishing"`，完成态 `tw:false, cursor:false, loader:"done"`；从发送到最终显示约 **2.60s**。`cost.model.usd` 从 `0.085769404` → `0.088227524`（约 `$0.002458`）。

### 5.2 真实宿主中发现并修复的 EPIPE

- 现象：后台任务宿主在 Electron 启动后关闭 stdout 管道时，`main.cjs` 的 `console.log('[voidia-ui]', ...)` 触发 `Error: EPIPE: broken pipe, write`；Electron 弹主进程错误框并冻结 owner 链路（用户截图所示）。
- 修复：`main.cjs` 启动即给 `process.stdout` / `process.stderr` 安装 `error` 监听；`log()` 与增量文本 `writeStdout()` 只在 `stdoutAlive()`（未 destroyed/ended/不可写）时写入并捕获 `EPIPE` / `ERR_STREAM_DESTROYED`。日志故障只丢诊断输出，不影响 IPC/owner 通道。
- 复验：`.shots/test-epipe.cjs` 用真实 Electron 子进程 + 真实 owner 连接，启动后主动 `destroy()` 父侧读取端，再触发 `openPanel('tasks')`；回读 `{"link":"up","rendered":"tasks","overlay":false,"loader":{"count":20,"state":"done","percent":100},"taskItems":24}`，子进程仍存活，无错误框（`.shots/test-epipe.log`）。后续用 `taskkill /T` 清掉本次探针。
- 真实 supervisor 验证后经 owner 管道下发 S2（`{"type":"stopped","id":"field-grid-s2","level":"S2","durationMs":12}`），`owner-v2.endpoint` / `supervisor.endpoint` / `terminal.endpoint` 均已消失，serve/supervisor 进程（pid 6192 / 26956）均已退出。

### 5.3 后续：桌面入口启动失败的配置路径根因

- 博士回报「点击桌面入口进不去」。实测 `Voidia.lnk → C:\prts-desktop\voidia-desktop.cmd`：16:19:57–16:20:00 连续 4 次 `chat:serve` 都在发布 v1 端点后立刻重启，`owner-v2.endpoint` 从未出现，随后 supervisor 报 `守护状态进入 failed，清理并退出`。
- 根因：`voidia-desktop.cmd` 把 `VOIDIA_CONFIG` 默认设成已不存在的 `C:\prts-system\config\prts.yml`；`chat-supervisor.ts` 把 `VOIDIA_CONFIG` 解析为 `configPath` 并以 `VOIDIA_CONFIG_PATH` 传给子进程；强类型 JSON 配置加载器对**显式**路径缺失会抛 `configured file does not exist`，于是 `chat:serve` 在 `startRuntime` 阶段死亡、supervisor 重试耗尽。
- 修复：`voidia-desktop.cmd` 不再写死 YAML；若显式 `VOIDIA_CONFIG_PATH` / `VOIDIA_CONFIG` 指向不存在的文件则清空，仅当 `<dataRoot>\prts.config.json` 存在时才选用，并把两者对齐为同一有效路径（无配置则空）。`main.cjs` 的 serve 重启通道同样只从存在的 `VOIDIA_CONFIG` / `VOIDIA_CONFIG_PATH` / `<dataRoot>\prts.config.json` 中选路径，并把 `VOIDIA_CONFIG_PATH` 与选定路径对齐。
- 复验：真实执行 `voidia-desktop.cmd --shot=C:\prts-desktop\.shots\launcher-check.png`（清掉旧端点后从冷态开始），约 2s 内同时出现 `owner-v2.endpoint`（2.1）、`supervisor.endpoint`、`terminal.endpoint`，supervisor pid 14384 / serve pid 21928 存活；截图 `link/phase` 为已接入/待命，模型 `deepseek-flash`、任务/用量/图表均有真实数据。回归断言加入 PIXEL-13（ASCII + CRLF + 配置路径）。
- 最终实测：用 `Start-Process C:\Users\Administrator\Desktop\Voidia.lnk` 直接模拟双击入口，Electron 主进程 pid 24336 打开 `Voidia · 点阵工作台`（进程 Responding=true）；CUA 截屏回读顶栏 `已接入 / 待命`、`100%` 对勾、点阵图表有真实用量。**该窗口与真实 supervisor/serve 目前保持运行**（最新 pid 以 `supervisor.endpoint` / `owner-v2.endpoint` 为准），供博士直接使用；确认不再需要时可用托盘退出 UI，并经 supervisor 所有者管道发 S2 停机。

### 5.4 后续：顶栏窗口拖动失效

- 博士回报「怎么拖动不了」。原因：FIELD GRID 的 CSS 从零重写时漏掉了旧版的 `-webkit-app-region: drag`；且 brand 从旧版静态标识改成了可点击 `<button>`（no-drag），顶栏几乎全被交互元素占满，只剩几像素空隙，导致窗口无法拖动。
- 修复：`.topbar` 重新设为 drag；brand 改回拖动手柄区（`div#brand`，不再是首页按钮，首页回到 `01 总览` 或 `Ctrl+1`）；新增 18px 点阵抓手 `#windowDrag`（`title="按住拖动窗口"`）；`.tabs` 容器与顶栏空白也可拖，每个 `.tab` / `.top-right` / `.shell` 明确 `no-drag`，输入框、分隔线、按钮不受影响。顺带把紧凑顶栏断点改到 1320px：1282px 真实视口下十个模块全部可见（此前“00 文件”被挤出视口）。
- 回读：真实 Electron（临时 `--remote-debugging-port=9335`）的 `getComputedStyle('-webkit-app-region')`：`.brand= drag`、`.window-drag= drag`、`.topbar= drag`、`.tabs= drag`；`.tab= no-drag`、`.top-right= no-drag`、`.shell= no-drag`；`elementFromPoint(抓手中心)` 返回 `window-drag`；1282×897 视口 `tabsVisible=10`、`commsWidth=410`。同一实例用 CDP 指针拖分隔线实测 comms **410→506**，随后清掉 localStorage 宽度并重载恢复 410。**原生 OS 窗口移动**无法用窗口级模拟输入触发（CUA 的 `drag` 只派发窗口内事件），需真实鼠标按住品牌区 / 抓手 / 顶栏空白验证；CSS drag 区域与命中元素已核验。

## 6. 已知边界 / 未验证

- 真实链路本轮覆盖的是只读查询、真实 `xray`/`provenance` 打开 + 一条短云对话 + EPIPE 回归 + launcher 冷启动；未逐一在真实生产数据上执行写操作（accept/reject/pin/rollback/undo 等），这些路径由 mock 场景与既有 owner-v2-client 套件覆盖。真实环境的列宽、长文逐字和失败分布仍可能与 mock 不同。
- 本轮未做 WCAG/屏幕阅读器审计、真实用户测试或性能基准；68/68 仅说明自动化断言通过。
- `pixel` 基础巡检的 `px-01` 截图仍带 4.5s 的 mock 后台动作卡 toast；干净总览见 `field-grid-shots/overview.png`。mock 中「玻璃盒」「像素工作台」等示例数据文案未全部改写（仅影响 demo 文本，不是界面 chrome）。
- 旧 `renderer/workbench/`、旧主题、旧 `docs/m4/pixel-implementation.md` 与旧截图保留为历史/冻结对照；默认路径已完全走新 FIELD GRID。`docs/m4/README.md` 中旧的 605px / 青柠等数字属于 12-14 历史记录，不代表当前实现。
- 未修改 `voidia-system` 侧的任何代码；系统 `owner-protocol.ts` 的 `m4-trial` 词表上一轮已同步到桌面 header 注释与 PC3 正则。
