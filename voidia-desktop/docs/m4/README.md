# Voidia 桌面端 · M4 重构实现

> **历史档案（2026-12-14 至 12-16）**：本目录保存 M4 期间三代旧界面的设计、实现与截图记录（PIXEL//OPS → FIELD GRID → 旧 glass 主题），均已不代表当前桌面。
>
> 当前桌面是 2026-12-18 起在 `src/renderer/` 落地的 React 工作台：现行操作说明见 [desktop-workspace.md](./desktop-workspace.md) 与 [desktop-focus/README.md](./desktop-focus/README.md)，现行设计见 [DESIGN.md](../../DESIGN.md)，产品定义见 [PRODUCT.md](../../PRODUCT.md)。
>
> 本页及 `pixel-implementation.md`（暗色 PIXEL//OPS）、[legacy-field-grid-DESIGN.md](./legacy-field-grid-DESIGN.md) 与 [field-grid-implementation.md](./field-grid-implementation.md)（冷灰白 FIELD GRID）、[legacy-glass-DESIGN.md](./legacy-glass-DESIGN.md) / [legacy-glass-README.md](./legacy-glass-README.md)（旧 glass）、`direction-cards*.md`、`directions/`、`baseline/` 与各旧截图目录均为历史档案；其中 605px 对话栏、青柠/玫瑰色、56px 顶栏、橙色点阵等数字与描述仅代表当时实现。

日期：2026-12-14。分支：`m4/design-context`（基于 `master` `6f64b70`，`master` 未动）。
**当时状态（2026-12-14）：M4 已完成一版可交互的整壳重构，定稿风格「简约科技像素风」落到旧渲染层 `renderer/pixel/`。该入口已被 React 工作台取代。**

## 先看什么

| 路径 | 内容 |
| --- | --- |
| `renderer/pixel/index.html` / `pixel.css` / `app.js` | 当时的新桌面：独立 DOM、独立设计令牌、完整状态机。旧的 `renderer/workbench/` 只保留作回归与历史对照，默认不再加载 |
| `legacy-field-grid-DESIGN.md` | 旧 FIELD GRID 设计系统存档（原 2026-12-16 版 `DESIGN.md`）；当前设计见根目录 [DESIGN.md](../../DESIGN.md) |
| `docs/m4/final-shots/` | 用 `dev/mock-main.cjs` 生成的功能截图：总览、任务、普瑞赛斯视图、审批、整窗对话 |
| `docs/m4/pixel-implementation.md` | 信息架构、功能覆盖、逐项冒烟证据、诚实边界 |
| `docs/m4/legacy-glass-DESIGN.md` / `legacy-glass-README.md` | 旧 `glass` 设计稿与旧 README 的冻结副本，仅供对照 |

已确认方向的来历：第一轮 A/B/C 与第二轮 D/E 见 `direction-cards*.md` 与 `directions/`。博士从 D/E 之后选定的是 **「简约科技像素风」**；最终实现没有照搬 D 的倾斜巨字/橙绿海，也没有照搬 E 的拼贴，而是收成黑绿石墨底 + 单一青柠强调 + 克制点阵与像素切角。

## 这次改了什么

- **整壳重写**：`renderer/pixel/` 从空白搭起。顶部 10 个模块入口（01 总览…09 探索、00 文件）→ 主舞台 → 右侧 COMMS。旧 `renderer/workbench/` 的 DOM、CSS、类名与状态机不复用；只把纯函数 `markdown.js` 复制到新目录用于消息渲染。
- **默认入口切换**：`main.cjs` 默认 `THEME='pixel'`，`IS_PIXEL` 分支加载 `renderer/pixel/index.html`、标题栏 overlay 高度 56、默认窗口 1440×900（min 960×600）。`theme-chrome.cjs` 登记 `pixel` 配色。旧主题只有显式 `--theme=glass|arknights|endfield` 时才走冻结分支。
- **真实 owner 通道**：新 UI 仍只经 preload 暴露的 `window.voidia`：`onPush` / `ready` / `query` / `mutate` / `send` / `answer` / `abort` / `chrome` / 附件与工作区 IPC。没有扩权，也没有绕开 owner/mutate。
- **10 个功能面**：总览、任务、记忆/知识/意图/MCP、主动与留言、演进资产、设备孪生、哨兵、运行/会话、探索/后台、文件。核心直操见 `pixel-implementation.md` 的覆盖表。
- **双人格**：同一结构，`body[data-view="priestess"]` 只覆盖令牌；Voidia 为石墨+青柠，普瑞赛斯为偏紫近黑+玫瑰粉。`persona.switch` 走 owner 直操，两个人格各留 stream。
- **对话栏加大且可调**：默认 `clamp(440px, 42vw, 720px)`（1440 下约 605px，原实现是固定 384px 的右侧小栏）；新增 7px 可拖拽分隔线、双击复位、键盘左右调宽、`Ctrl+\` 与 COMMS 头部 ⤢ 的整窗对话模式；主舞台用容器查询在变窄时自动折叠双列。
- **对话与控制**：流式 delta / host / turn-end / 工具 call→result 配对 / 审批 `Y/N` 与按钮 / 命令面板 / 附件选择与拖拽 / 自动增高 composer / 超时和错误提示 / 状态栏连接态。

## 验证记录（2026-12-14）

### 自动化测试

在 `C:\prts-desktop`：

```powershell
npm test
```

- 结果：**47 tests / 47 pass / 0 fail**，耗时约 228ms（Node v24.19.0，包含 `test/pixel-ui.test.cjs` 新建的 7 个静态契约测试与扩展后的协议词表扫描）。
- `test/protocol-contract.test.cjs` 的 `rendererFiles` 已加入 `renderer/pixel/**/*.js`；新的 `query('…')` / `mutate('…')` 字面量全部落在 `voidia-system/src/runtime/owner-protocol.ts` 的 `QueryWhat` / `OwnerMutateOp` 内。
- `pipe-client.cjs` 头注释补齐了 `snapshots`（此前与 voidia-system 的 QueryWhat 词表漂移，合约测试原本 C3 失败；本次只改注释，不改行为）。
- `test/pixel-ui.test.cjs` 覆盖：默认入口与标题栏配色、全新 DOM、十模块/令牌、IPC 与全部 push 类型、关键直操与验收/驳回/审批、人格切换、mock 场景可用。
- **DESIGN.md lint（当时文件，现为 legacy-field-grid-DESIGN.md）**：`npx --yes @google/design.md@0.5.0 lint DESIGN.md` → **exit 0 / 0 errors / 11 warnings / 1 info**。warning 全部是未被 component 引用的颜色/层级 token（如 `surface-3`、`line`、`cyan`、`warn`、`danger`、`priestess-accent`）与缺 `colors.primary` 的提醒，不是语法/令牌错误。

### 渲染层真实 Electron 冒烟（mock 数据，不碰生产服务）

```powershell
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
cd C:\prts-desktop
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=pixel --shot=.shots\pixel-final
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=pixel --scenario=pixel-actions --shot=.shots\pixel-actions-final
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=pixel --scenario=pixel-approval --shot=.shots\pixel-approval-final
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=pixel --scenario=pixel-wide --shot=.shots\pixel-wide-final
```

- `pixel` 场景：11 张 1440×900 巡检截图全部生成（总览、任务、记忆检索、主动、资产、设备、哨兵、运行、探索、文件、普瑞赛斯视图），进程 exit 0，无渲染器未捕获异常日志。
- `pixel-actions` 脚本回读：`task.reject` 后 `phase=active, rev=8, lastRejection='验收缺 MTF 汇总与低透过组标注'` 且弹窗关闭；`memory.pin` 后收到「记忆条目 fact_a1c9 已永久钉住」回执；对话发送后最后一项为 assistant「（预览模式）已收到：检查当前任务状态」，`busy=false, turns=2`；`model.effort low` 后模型状态为 `low` 且收到成功回执。
- `pixel-approval` 脚本回读：`approval.request` 后出现审批遮罩；点击「允许本次」调用 `answer callId allow=true`，随后 `approvalCleared=true, phase=idle, busy=false`，mock 继续推送工具结果和 `turn-end`。
- `pixel-wide` 脚本回读：1440×900 下默认对话宽 **605px**，拖分隔线后 **701px**；点击 COMMS 的 ⤢ 后 `chatWide:true`、`shellClass:"shell chat-max"`、`commsWidth:1440`。
- 已观察截图：总览（焦点任务/STAT/队列/脉络/运行/回执）、任务主从、记忆三命中、主动留言、资产、设备、哨兵、运行、探索、文件、普瑞赛斯变色、审批遮罩均正常渲染。`docs/m4/final-shots/` 选取其中 5 张（含 `pixel-wide` 的整窗对话截图）。

## 诚实边界

- 截图来自 `dev/mock-main.cjs` 的**模拟数据**，没有连生产数据根或真实 `chat:serve` 取值；IPC 形状与旧 preload 一致，但**本轮没有重新跑真链路的 `smoke.cjs` / `--autoprompt`**。
- 未实现项：旧 UI 的部分旁路功能没有一对一复刻——开机仪式、Object Pinning「引用到对话」、剪贴板贴图（`saveClipboardImage`）、设备确认令牌的完整两段流程、`run.promote` 按钮、全局 snapshot/workspace.undo 入口（协议查询词表已在注释同步，但 `pipe-client`/preload 尚未接 v2 snapshots）。所有**主要**状态面板、核心直操与审批均在新 UI 可用。
- 未做正式无障碍审计 / 用户访谈；界面中 9–10.5px mono 英文微标签用于装饰性与数据标注，高密度巡检截图可读，但不应视作 WCAG 合规结论。
- 旧 `renderer/workbench/`、旧主题与旧测试文件保留未删；由于旧测试直接读旧文件，这是刻意冻结而非"双重默认 UI"。如果之后不再需要对照，可单独清理。
- 旧 `DESIGN.md`（现 `legacy-field-grid-DESIGN.md`）重写后的 lint 结果如上（0 errors）；warning 是未在 component 中引用的 token 提示。旧 `glass` 文档的 lint 数字仅留在历史档案中，不代表当前文件。

## 仍保留的设计研究档案

`PRODUCT.md`、`direction-cards.md`、`direction-cards-round2.md`、`directions/`、`baseline/`、`legacy-glass-*` 都保留，作为 M4 方向研究与旧基线证据，**不是当前实现指引**。

## 追加：M4-2 单协议迁移（2026-12-15）

默认桌面主通道已从 v1 `terminal.endpoint`/`pipe-client.cjs` 切到 **Owner Protocol v2.1**：

- `main.cjs` 只 `require('./owner-v2-client.cjs')` 并读 `owner-v2.endpoint`；旧的 busy 单客户端重连逻辑
  删除（v2 支持多连接）。`readEndpointPid()` 也改读 v2 endpoint。
- 新 `owner-v2-client.cjs`：hello(2.1 capabilities) → `domain.query persona` 取当前会话 →
  snapshot → subscribe(afterSeq, expectedEpoch) → event/ephemeral/cursor.advance/synced。
  同一进程断线重连用上次 `eventSeq` 续订；epoch 变更或游标失效才回退 snapshot.cursorSeq；
  `synced` 后再 snapshot 对齐待审批。
- 旧 renderer push 形状由主进程适配：`state/patch`（seq=eventSeq）、`event delta/turn-end`、
  `status`、`tool result`（来自 `effect.settled`，暂无 call 阶段）、`query.result`、
  `owner/mutate.result`、`approval.request`（带 `decisionSummary`）。批准时 `answer(callId,allow)`
  自动补齐 v2 五元组并走 `approval.answer`；成功后推 `approval.resolved`，pixel renderer 清 modal。
- 常用斜杠命令在主进程映射到 v2：`/task`→`task.create`、`/correct`→`memory.correct`、
  `/forget --yes`→`memory.forget`、`/switch`→`session.switch`、`/new`→`session.new`，
  以及 `/accept` `/reject` `/cancel` `/effort` `/route` `/model` `/memory` `/sessions` `/intent` `/mcp`。
  `/dispatch` → `task.dispatch`（worker 只回摘要；`--bg`/`--relay` 仍留 v1）。
  服务端相应新增 `task.create` / `task.dispatch` / `memory.correct` / `memory.forget`
  四个 owner-mutate 直操（`owner-protocol.ts` 词表同步）。
- v2.1 `turn.submit` 的附件已在 voidia-system 落地，桌面 `sendPrompt(text, attachments)` 继续透传附件。
- 验证：`npm test` **51/51 pass**（新增 `test/owner-v2-client.test.cjs` 4 条真实命名管道 mock v2
  回归：握手/snapshot 审批/query/mutate/state.patch/tool result/approval.answer、断线 cursor 回放、
  slash 命令映射、epoch 变更回退、main 不再依赖 v1）。另做了一次真实 `chat-serve` 子进程 smoke：
  连接 + `query tasks` + `/task` → `state.patch task.create` + host 回执 + 新任务 active 绑定当前会话。
- **真实 Electron 全链路复跑（2026-12-15 00:48–00:51）**：
  - 用 `chat-supervisor.ts` 起真实生产数据根（`VOIDIA_DATA_ROOT=C:\prts-data`、
    `VOIDIA_SANDBOX_BACKEND=appcontainer`），等待 `owner-v2.endpoint`/`supervisor.endpoint` 发布。
  - `electron . --shot=.shots\real-v2-overview-20261215.png`：exit 0，日志 `已接入 Owner v2（C:\prts-data）`；
    截图 1440×900 显示 `已接入 / 待命`、model `DeepSeek 官方（1M 上下文）· deepseek-chat`、
    ROUTE `CLOUD`、sandbox `workspace-write`、cost cap、`continue/session` 等真实数据面板渲染正常。
  - `electron . "--autoprompt=请只回复：Voidia-V2-OK。不要调用任何工具，不要创建任务。"`：
    exit 0；日志收到 ephemeral delta `Voidia-V2-OK`、`turn-end`、`status idle`，随后自动退出。
    之后用桌面 `owner-v2-client` 查询真实 `transcript`：2 turns = user 该提示 + assistant `Voidia-V2-OK`；
    `query cost`：model usd 由 0.083116124 → 0.085769404（+$0.00265328，真实云调用记账）。
  - 用 supervisor owner pipe 发 S2 停机：`{"type":"stopped","id":"…","level":"S2","durationMs":20}`，
    `chat-serve`/`chat-supervisor` 进程退出，owner-v2/supervisor/terminal endpoint 均已清理。
  - 首次复跑发现的背景模型缺口（用户级 `VOIDIA_CONSOLIDATE_MODEL=qwen3.8-flash-next-iq3_xxs` 令巩固/事实抽取
    仍指向本地 qwen4）已随后续系统侧改动闭环：`model-profile.json` 的 `deepseek`/`strata` 切换现在同时
    落齐 `VOIDIA_CONSOLIDATE_BASE/MODEL`、`VOIDIA_SUMMARY_BASE/MODEL`，云端 generator/probe 带 Bearer key +
    `disableThinking:false`；真实 serve 启动日志已不再报本地事实抽取不可达（详见 voidia-system §7）。
- **仍待做**：四项透明交互（Context X-Ray 抽屉、30 秒拍板卡、来源硬标签、一键 Undo）、
  v2 下 `tool call` / `action.card` / `run.progress` 的一等事件、`/dispatch --bg/--relay` 旁路、14 天试用。
  默认模型后端运行数据根 `C:\prts-data\model-profile.json` 已由 `strata` 改为 `deepseek`
  （云 DeepSeek 官方 1M），本追加未改代码内默认 profile（本来就是 deepseek）。

## 追加：A0 模型适配 / A1 透明交互 / A2 过程推送（2026-12-15）

### A0 · DeepSeek-V4.1-Flash-1214

- 服务端 `voidia-system` 统一 `deepseek-flash` 模型名（`deepseek-chat` 旧别名退役）；`/effort` 的
  `low/high/max/off` 现在真送到官方云请求体（`thinking` + `reasoning_effort`，off 真关闭思考）；
  `deepseek-flash` 云图像输入打开（`supportsVision:true`，官方端点 + flash 模型才默认判定）。
- 桌面端可见结果：真实 Electron 首屏 MODEL 显示 `DeepSeek 官方（1M 上下文）· deepseek-flash`；
  `C:\prts-desktop\.shots\real-a0a1-overview-20261215.png`（ignored）。

### A1 · 四项透明交互（pixel）

- **Context X-Ray 抽屉**：顶栏 `X-RAY` 按钮 / Esc 关闭；读 `query('context.xray')` 展示当前会话的
  TASK、USED/BUDGET/REMAINING/CACHE READ、Tier 0–3、kept/dropped/ephemeral chains、manifest 元数据与最近装配；
  不含正文。turn-end、session 变化、link bootstrap、人格切换后刷新。
- **30 秒拍板卡**：审批弹窗渲染 `decisionSummary`（headline / reason / scope / consequence /
  digestShort / stepNo / taskRevision）与 30 秒倒计时；倒计时只展示，到期**不会自动放行或拒绝**。
- **来源硬标签**：任务详情 / 总览「来源」按钮 → `query('provenance')` 展示 path / sha256 /
  producedBy / recordedAt / tag / repro / owner review；无 evidence 明示「无来源标签」。
- **一键 Undo**：任务详情 / 总览「Undo」按钮 → `query('snapshots')` 列表（含 affectedPaths 与不可逆动作警告）
  → 确认后 `mutate('workspace.undo',{taskId,snapshotId,reason})`；回执与 back-end 硬拒原因原样显示。

### A2 · Owner v2 过程推送

- `owner-v2-client.cjs` 新增 `ephemeral kind:'ui'` 的结构化 payload 适配：
  `tool.call` → 旧 renderer `{type:'tool',phase:'call',...}`（callId/name/detail/title/preview）；
  `run.progress` / `action.card` 原形透传。
- `effect.settled` → tool result 的 `callId` 改为持久 `effectId`（provider callId 只在其响应内唯一，
  不能做稳定配对键）；与 v1 attachToolFeed 的持久 id 口径一致。旧 renderer 的 call→result 配对因此能接上。
- pixel：tool call 阶段显示 preview；后台 job 行显示 `actionCard` 的 tool/reason；恢复后从 `cards` 移除。
- pixel：活跃任务详情可通过 `bg.relay` 启动长程接力；`background` 查询返回精简棒次、里程碑、产物计数与下一步，探索面板显示接力进度。`/dispatch` 已接 `task.dispatch`（`--bg`/`--relay` 仍未接线）；`voice.state` 留 M6。

### 验证（2026-12-15）

- `npm test`：**52/52 pass**（PIXEL-08 覆盖上述查询/直操/决策摘要/倒计时静态契约；V2D1 覆盖
  `ui` ephemeral 三映射与 effectId tool result）。
- `node --check renderer/pixel/app.js`、`owner-v2-client.cjs`、`dev/mock-main.cjs` 通过。
- mock Electron：`electron.cmd dev/mock-main.cjs --theme=pixel --scenario=pixel-a1 --shot=.shots\a1-20261215`
  exit 0；脚本回读：X-Ray 6 sections，provenance 2 条，Undo 2 snapshots + irreversibleWarn，
  回退回执 `已回退到 snap-optics-0002（恢复 2 项，删除 0 项）`，审批卡摘要显示；
  超时文本「已超过 30 秒 · 仍不会自动放行」且 `approval` 仍 pending。截图在 ignored `.shots/a1-20261215/`。
- 真实服务端（临时真实数据根 + 真实云 `deepseek-flash`）→ Electron CDP 真机：
  X-Ray 显示真实 USED 9,298 / budget 981,010 / entries；provenance 返回 1 条真实 sha256 的
  `file-sha256` 标签；Undo 对话框列出 1 个真实快照，确认后回执
  `已回退工作区至快照 snap-6f6a243891ae4af3（还原 0 项、清理新增 1 项；保护快照 snap-54923ea961b744ac）`
  并删除真实写入的文件；真实 UI 回合 `voidia_task_list` 的 `tool` call 帧在 result 前到达
  （主进程日志 `"phase":"call"`，stream item 保留 preview）。真实链路截图在 ignored `.shots/real-a0a1-20261215/`。
