# M4 · PIXEL//OPS 实现与验证记录

> **历史档案（2026-12-14）**：本页记录暗色 PIXEL//OPS 首版，后又被 FIELD GRID 取代，均已不是当前桌面。当前桌面是 `src/renderer/` 的 React 工作台，现行设计见 [DESIGN.md](../../DESIGN.md)，操作说明见 [desktop-workspace.md](./desktop-workspace.md)。本页保留旧暗色 PIXEL//OPS 的文件/功能覆盖作为沿革，其中颜色、605px 对话栏、56px 顶栏与旧动效均不再代表当前实现。

日期：2026-12-14。分支：`m4/design-context`。当前状态：默认桌面渲染层已切换为全新 `renderer/pixel/`。

## 1. 设计定稿与取舍

博士从 D「点阵警报」/ E「像素纸片」之后给出的最终方向是 **简约科技像素风**。实现时选的是 D 的暗色控制台基因、去掉它的辨识噪音：倾斜巨字、大块橙绿撞色、复杂斜切、密集点阵都没有进入最终产品。E 的像素角色/贴纸拼贴也没有整屏搬运。最终风格由四件事构成：

1. **黑绿石墨底 + 单一青柠荧光**：`--bg #070c0c`、`--surface #0c1313`、`--accent #b8ff66`；其它色只承担语义。
2. **像素是信息材质**：点阵背景低透明度、卡片 8px 像素切角、左上小方块、总览右侧 5 格进度块与 64px LED 步数。LED 数字只展示真实 `resume.lastCompletedStep`，没有虚构 checks 总数。
3. **一屏一焦点**：总览的焦点任务卡占据主舞台上半屏；任务队列、连续性、运行态、回执是次级面。不是九张等权卡片，也不是聊天界面加挂件。
4. **状态先于对话**：左侧确定性直操，右侧流式 COMMS；主操作、危险操作与审批都在原位可达。

普瑞赛斯视图只换令牌：偏紫近黑底 `#0a080d` 与玫瑰粉 `#ffa2c8` 替换青柠，布局、信息架构与操作范围不变。`CHROME.priestess` 同步通知主进程换标题栏系统按钮配色。

## 2. 文件与职责

| 文件 | 职责 |
| --- | --- |
| `renderer/pixel/index.html` | 新 DOM 壳：topbar / main stage / comms / composer / modal / approval / toasts。无内联样式，无旧主题引用 |
| `renderer/pixel/pixel.css` | 全部令牌与视觉：背景场、topbar、卡片、focus、任务/记忆/资产/设备/健康/运行/探索/文件、COMMS、弹窗、responsive、reduced-motion |
| `renderer/pixel/app.js` | 单文件浏览器渲染逻辑：状态 S、缓存 RPC、push 分发、10 面板渲染、业务操作、对话框、审批、附件、命令面板、快捷键、init |
| `renderer/pixel/markdown.js` | 从旧渲染层复制的纯 markdown renderer（`window.VoidiaMarkdown`），只做消息正文渲染 |
| `main.cjs` | `THEME` 默认 `pixel`；`IS_PIXEL` 默认加载新入口；overlay 高度 56；默认/最小窗口 1440×900 / 960×600 |
| `theme-chrome.cjs` | 新增 `pixel: {color:'#080c0c', symbolColor:'#dfeee5'}` |
| `dev/mock-main.cjs` | `pixel` 全屏截图；`pixel-actions` 与 `pixel-approval` 交互冒烟 |
| `test/pixel-ui.test.cjs` | 新渲染层 7 个静态契约测试；`protocol-contract.test.cjs` 扫描范围加入 `renderer/pixel/**/*.js` |
| `DESIGN.md` | 新的简约科技像素风设计系统；旧玻璃盒设计副本在 `docs/m4/legacy-glass-DESIGN.md` |

没有扩展 preload 权限；`renderer/` 的旧 `workbench/` 与旧主题目录原样保留，供旧测试和历史对照。旧入口只在显式 `--theme=glass` / `arknights` / `endfield` 时可用。

## 3. 信息架构

```
56px topbar: Voidia PIXEL//OPS | 01总览 02任务 03记忆 04主动 05演进 06设备 07哨兵 08运行 09探索 00文件 | 人格切换 链路 阶段 时钟
─────── main stage (flex, container-query) ───────┼─── 7px drag rail ─── COMMS（默认 605px @1440）───
stage-head: 序号 页面名 英文副题                  │ header: 像素头像 名字 SESSION 新建/中止
panel-scroll: 当前模块，内部滚动                  │ stream: 事件/工具/消息，内部滚动
                                                 │ composer: 附件/textarea/发送|中止，命令面板
─────────────────────────────────────────────────┴────────────────────────────────────────
```

- 十个 tab 不是九个：旧的「文件」入口保留为 `00`，`Ctrl+0`。
- COMMS 宽度 `clamp(440px, 42vw, 720px)`：1440×900 下 605px；分隔线覆盖层使用 pointer capture，左右每步 24px，双击 / Home / Enter 复位，用户设置存 localStorage `prts.pixel.commsWidth`。COMMS 头部 ⤢ / `Ctrl+\` 切 `.chat-max`（隐藏 `.stage` 与分隔线，对话占 1440px）。`.stage` 是 inline-size container：≤900px 折成 2×2 统计，≤760px 折成单列焦点/主从/网格。
- 进入页面先 `query` 一次，再渲染；`state/patch` 后 180ms debounce 刷新当前面板。
- 默认视图 `overview`；`persona` 启动同步若返回 `priestess` 则切换主题与视图。

## 4. 功能覆盖

### 4.1 查询（已用的 literal QueryWhat）

`tasks, continuity, cost, health, persona, model, sandbox, sessions, transcript, memory, kb, intents, mcp, proactive, assets, evolution, devices, runs, background, trial`。

### 4.2 直操（已用 literal / 变量 op）

| 模块 | 操作 |
| --- | --- |
| 任务 | activate / pause / resume / unblock / cancel / accept / reject（对话必填理由）/ bind；每项带 `expectedRevision` |
| 人格 | `persona.switch {preset}`；切换前检查 busy/approval/link；独立 stream |
| 记忆 | `memory.pin {factId,reason:'pixel-pin'}` / unpin；更正与遗忘经 `/correct`、`/forget` 命令；KB 搜索、移除 `kb.remove`、导入 `kb.ingest` |
| 主动 | `silence.focus`；留言 `note.read`（存解锁正文到 `S.unlockedNotes`）/ `note.dismiss` |
| 演进 | `asset.approve`（带 revision 与 basis）、`asset.rollback`（原因必填）、`asset.sweep`、`evolution.capture`、`evolution.reflect`、`evolution.sync-skills`；展示 evolution counts/预算、资产阶段/gate/使用度 |
| 设备 | 期望/观测/安全态对照表、drift 高亮、`device.safe-reset`（二次确认） |
| 哨兵 | health.status / metrics / alerts、cost totals、trial gates；无假绿灯，按查询数据显示 |
| 运行 | `model.effort`、`model.select`（确认后写 preset）、`model.route`、`restartServe()`、会话列表→`transcript` 回看、`/switch` 命令 |
| 探索 | `run.steer`（指令 1..1000）、`run.prune`、`bg.resume`（有 actionCard 时带 `approveActionCard:true`）、`bg.cancel`、动作卡展示 |
| 文件 | `listWorkspace`、`previewWorkspaceFile`（文本/代码/图片/CSV/JSON/结构）、`openWorkspacePath`（open/reveal）、搜索、面包屑、上级 |
| MCP | `mcp.toggle`、`mcp.upsert`（serverName/transport/enabled/command|url）、`mcp.remove`、状态列表 |

### 4.3 Push / 对话 / 输入

- `link`：up → 清 banner + bootstrap；retry/busy/down → 顶栏状态与 banner。
- `status`：idle/running/awaiting-approval → 顶栏与 composer。
- `event`：delta 累积到当前 assistant（24ms 节流渲染），host 作为 mono 行，turn-end 结束 stream 并刷新面板。
- `tool`：call/result 按 callId 配对，显示耗时/✓✗/summary，有 preview output/diff 时可展开 `<details>`。
- `approval.request`：全屏审批卡，`window.voidia.answer(callId, allow)`，Y/N 快捷键，结算后 composer 解禁。
- `state/patch`：回执入 S.receipts，留言解除锁定，persona.active 更新，当前面板 debounce 刷新。
- `action.card` / `run.progress` / `desktop-action` / `desktop-notice` / `error` 均有处理。
- Composer：Enter 发送，Shift+Enter 换行；`/` 命令面板 ↑↓/Tab/Enter；输入框空时 ↑↓ 遍历本会话历史；`/abort` 与按钮中止；发送中按钮变■。
- 附件：`pickFiles`、拖入 `stageFiles`、移除 chip；发送时可读前缀与 wire attachments（`{path,kind,name?,mimeType?}`）；正文为空也可仅附件发送。
- 文件对话 `markdown.js` 支持标题、列表、表格、代码、blockquote、MathML；assistant 左侧线、user 右侧线。
- 对话框：`openDialog` / `confirmDialog` / `askText`；必填校验、Esc、Ctrl+Enter、遮罩。
- 快捷键：Ctrl+1..9、Ctrl+0、Ctrl+Shift+P、F5、审批 Y/N、Esc 关 palette；按钮有 title/aria-label；`prefers-reduced-motion`。

## 5. 实机（mock）验证

见 `docs/m4/README.md` 的完整命令行与输出摘要。核心回读值：

| 场景 | 操作 | 回读 / 证据 |
| --- | --- | --- |
| `pixel` | 依次 `openPanel` 十屏 + 切普瑞赛斯 | 11 张 1440×900 截图生成，exit 0 |
| `pixel-actions` | 任务详情点「驳回」→ textarea 填理由 → 提交 | mock log `mutate task.reject {taskId:'tsk_01JCX3',expectedRevision:7,reason:'验收缺 MTF 汇总与低透过组标注'}`；脚本回读 `phase:'active', rev:8, rejection:…, modal:false` |
| `pixel-actions` | 记忆搜「光学」→ 点永久钉住 | log `mutate memory.pin {factId:'fact_a1c9',reason:'pixel-pin'}`；receipt `记忆条目 fact_a1c9 已永久钉住` |
| `pixel-actions` | 输入「检查当前任务状态」→ 发送 | log `[mock] ⇒ 检查当前任务状态`；回读最后 stream 为 assistant「（预览模式）已收到：检查当前任务状态」，`busy:false, turns:2` |
| `pixel-actions` | sessions → effort LOW | log `mutate model.effort {effort:'low'}`；回读 `effort:'low'` 与成功 receipt |
| `pixel-approval` | 推 approval.request → 点允许本次 | log `[mock] ⇒ answer px-approval-1 true`；回读 `approvalCleared:true, phase:'idle', busy:false`，后续 assistant 事件到达 |
| `pixel-wide` | 默认 1440 布局 → 拖分隔线 → 点 ⤢ | 回读 `beforeDrag:605, afterDrag:701, chatWide:true, shellClass:'shell chat-max', commsWidth:1440` |

`npm test`：47/47 pass，约 228ms；`node --check renderer/pixel/app.js` 与 `dev/mock-main.cjs` 通过；`npx --yes @google/design.md@0.5.0 lint DESIGN.md` exit 0 / 0 errors / 11 warnings（未在 component 引用的 token 与缺 `colors.primary` 提示）/ 1 info。

## 6. 已知边界 / 尚未做

- **真链路未重跑**：验证数据来自 mock；未接真实 `C:\prts-data` 或 `chat:serve`，没有生产数据截图，也没有新的 `smoke.cjs`/`--autoprompt` 证据。
- **未覆盖的旧功能**：开机仪式/唤醒检查（有意去掉）、Object Pinning 引用对象、剪贴板贴图 `saveClipboardImage`、设备确认令牌两段流程、`run.promote` 按钮、snapshot / workspace.undo（协议注释补了 `snapshots`，但 preload/pipe-client 未接 Owner Protocol v2）。
- **可访问性**：未做 WCAG/屏幕阅读器评测；若干 mono 微标签 9–10.5px 是视觉信息层级的一部分，不能把“截图可读”当合规。已具备 focus-visible、title/aria-label、键盘关闭/确认与 reduced-motion。
- **旧冻结层**：`renderer/workbench/` 仍被旧测试作为文本/VM 目标；默认不会加载。
- `DESIGN.md` 已重写并重新 lint（结果见第 5 节）；旧 `glass` 的 lint 数字仅属于历史档案，不适用于新设计。
