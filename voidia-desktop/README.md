# 空想 · Voidia 桌面端 (`voidia-desktop`)

## 当前桌面（2026-12-20）

顶栏可直接切换「工作区」「并排」「对话」。默认并排显示，窄窗和宽窗分别记住左侧栏是否展开。总览先列出本次摘要中所有需要关注的事项。点「需关注」筛选，展开受阻事项后可把标题、原因和下一步引用到当前草稿，确认后再发送。点「今日费用」查看用量明细。可查看[新版桌面截图和复测方法](./docs/m4/desktop-focus/README.md)。

按 **Ctrl+K** 查找功能或会话，**Ctrl+M** 打开神经画布，**Ctrl+B** 使用自由白板。最近会话区分「继续对话」和「查看记录」。预览记录后关闭即可回到原处，草稿按会话保留。

「演进与插件」分「内置插件」「组合插件」「扩展插件」三个入口。「内置插件」可搜索 11 组工具、切换启停并撤销待生效的变更；开关在服务重启后生效。「组合插件」可导入 `voidia-package/1` 清单、含 `manifest.json` 的文件夹或单个 `SKILL.md`，把多个 CLI 命令、MCP 服务与配套 Skill 作为一个功能包审阅、启停、回退或卸载，也可引用已有共享 MCP 服务。安装默认停用，启用需重启 VOIDIA 服务，停用立即生效。「扩展插件」可导入核心仓的 `examples/mean.plugin.json`，或点「生成草案」调用配置的模型，审阅源码、参数和隔离测试后批准并重启加载。使用说明见核心仓的 `docs/guides/native-plugins.md`。运行 `npm run test:desktop -- --plugins` 可离线复测管理界面。

双击桌面 VOIDIA 或运行 `voidia-desktop.cmd`。默认入口是 `src/renderer` 的 React 工作台。左侧导航分为工作区、智能、系统三组。并排时可拖动分隔线调整对话宽度，双击复位。「项目与会话」优先展示当前会话所在的项目，点会话名查看记录，点「继续」切换。项目归类、归档和回收站也在这里。

首次使用请先运行 `npm ci`。启动器在构建入口缺失时执行 `npm run build`。更新源码后可用 `npm start` 重新构建并启动窗口。接入已有服务需要同一 `VOIDIA_DATA_ROOT`。运行 `npm run test:desktop` 在隔离环境检查七个入口。

在对话栏按 **Ctrl+F** 查找当前会话已加载的消息。选中一段文字后点「引用」即可追问，消息下方也可以复制或引用整条原文。代码块右上角可单独复制代码。上翻阅读时新回复不会打断阅读，点「有新消息」或「回到最新」继续跟随。详见[对话与快捷键](./docs/m4/desktop-workspace.md#对话与快捷键)。

联网工具运行时，对话状态行显示正在搜索网页、读取网页或检索文献，并附服务名或目标主机。进度只跟随当前会话和当前回合，不显示查询词或 URL 路径；工具结算、回合结束或切换会话后恢复。详见[对话与快捷键](./docs/m4/desktop-workspace.md#对话与快捷键)。

按 **Ctrl+B** 打开[无限白板](./docs/m4/desktop-workspace.md#无限白板)。双击空白处写便签，按 **Tab** 接出分支。也可以拖入对话中的文字、手绘，或从思维导图开始。拖动空白处平移，滚轮缩放，按 **F** 找回全部内容。白板自动保存在本机，离线可用。换电脑前，请从「白板选项」导出备份。

按 **Ctrl+3** 打开文件桌面。单击即可在对话旁查看 PDF、Word、PowerPoint 和 Excel，按 **Ctrl+F** 查找正文。可新建文件夹和文本文件、拖入文件、移动并撤销、按 F2 改名，或拖到对话草稿。文本、代码、Markdown、JSON、CSV 等可直接编辑，按 **Ctrl+S** 保存。Office 和 PDF 为本地只读预览，编辑请用「系统打开」。更新旧工作副本时请先执行 `npm ci` 安装阅读器依赖。

点击输入框底部的模型名可选思考强度。输入框上方的「长程接力」可从文字草稿启动后台任务，设置固定约束与棒数上限，查看检查点、结果和历史，或处理暂停的作业。需要配套的 `voidia-system` 版本 `1759b41` 或更新版本。

[操作、布局及验证说明](./docs/m4/desktop-workspace.md)

## 历史版本记录

以下为旧界面的设计、调试和测试记录。当前默认入口及支持范围以上面的工作台说明为准。

VOIDIA 桌面终端。Electron 壳，主进程经 Windows 命名管道连 `voidia-system` 的 `chat:serve` 所有者通道——渲染层只使用 preload 暴露的 `window.voidia`，不 import 受保护核心实现。

**M4 当前状态（2026-12-16 起）**：默认桌面重构为 **VOIDIA · FIELD GRID（点阵工作台）**，仍位于 `renderer/pixel/`；冷灰白底 + 18px 点阵网格、中文正常黑体、像素只用于数字和图标、唯一橙色强调色、全部动效按帧跳变。旧 `glass` 工作台与旧主题保留为冻结对照，不再默认加载。设计与实现记录：

- [FIELD GRID 设计系统](./DESIGN.md) · [FIELD GRID 实现与验证](./docs/m4/field-grid-implementation.md) · [M4 索引与截图](./docs/m4/README.md)
- 历史版本：[PIXEL//OPS 实现记录（旧暗色版）](./docs/m4/pixel-implementation.md)
- 旧 `glass` 文档副本：[legacy-glass-DESIGN.md](./docs/m4/legacy-glass-DESIGN.md)、[legacy-glass-README.md](./docs/m4/legacy-glass-README.md)

## 启动

```cmd
C:\voidia-desktop\voidia-desktop.cmd
```

serve 未运行时脚本会自动在新窗口拉起 `npm run chat:serve`（按 endpoint 里的 pid 探活）。
`voidia-desktop.cmd` 必须保持 ASCII + CRLF（`.gitattributes` 已固定）。

```cmd
node_modules\.bin\electron.cmd .                         :: 默认 pixel，新渲染层
node_modules\.bin\electron.cmd . --theme=glass           :: 仅显式指定时加载旧冻结工作台
set VOIDIA_THEME=arknights                                 :: 旧主题仍可显式指定
```

手动方式（调试用）：

```cmd
rem 终端 1：起服务端
cd C:\voidia-system
set VOIDIA_DATA_ROOT=C:\voidia-data && set VOIDIA_WORKSPACE=C:\voidia-workspace && ^
set VOIDIA_CONFIG=C:\voidia-system\config\voidia.yml && set VOIDIA_SANDBOX_BACKEND=appcontainer
npm run chat:serve

rem 终端 2：起 UI
cd C:\voidia-desktop
node_modules\.bin\electron.cmd .
```

在 IDE 终端里跑 Electron 前要清掉 `ELECTRON_RUN_AS_NODE`：`Remove-Item Env:\ELECTRON_RUN_AS_NODE`（bash 用 `env -u ELECTRON_RUN_AS_NODE`）。

## 当前桌面：FIELD GRID 冷灰白点阵

- **布局**：64px 顶栏（像素徽标 + 10 模块点阵序号/中文名、X-RAY、VOIDIA/普瑞赛斯、链路/阶段/时钟）→ 主舞台 + 10px 可拖分隔线 + 右侧 COMMS。对话栏默认 `clamp(400px, 32vw, 500px)`（1440×900 下实测 **461px**）；拖动或键盘 ←/→ 可改宽，双击 / Home / Enter 复位，`Ctrl+\` 或对话头部展开按钮把对话切到整窗。默认窗口 1440×900，最小 960×600；标题栏 overlay 高 64。整页不滚动，主面板与消息流各自滚动；舞台用 `inline-size` 容器查询在 820px / 650px 两档折叠。
- **十个模块**：`Ctrl+1..9` 依次是总览 / 任务 / 记忆 / 主动 / 演进 / 设备 / 哨兵 / 运行 / 探索，`Ctrl+0` 是文件。旧 README 的“九大面板”漏算的文件入口在新 UI 里保留为 `00 文件`。
- **视觉**：冷灰白底 `#eef0f0` + 18px 径向点阵；纸片卡 `#fafbfa`、1px 线框、硬偏移阴影；唯一强调色为橙色 `#ff5a1f`（浅橙只做它的同色系底）。中文用正常黑体栈；5×7 点阵数字、3×5 序号与方块 SVG 图标是仅有的像素语言。普瑞赛斯把中性底调暖，**不换强调色**。
- **总览**：焦点任务卡（标题、目标、NEXT、主操作、右侧橙色点阵 `lastCompletedStep`）→ 四个统计块（开放的计数/费用为点阵，路由/沙箱用正常黑体）→ 大号 `TOKEN ACTIVITY` 点阵柱图 + `CONTINUITY` → `TASK QUEUE` + `RUNTIME` → `RECEIPTS`。预算条为 20 段橙墨格；任务阶段、阻塞与上次驳回都来自真实查询。
- **状态先于对话**：主舞台是确定性直操；COMMS 是持续使用的旁路。任务验收/驳回/暂停/绑定，记忆检索与钉住，专注静默与留言，资产审批/回滚/反思，设备安全复位，模型 effort/profile/route，探索 steer/prune，后台 resume/cancel 都走 `owner/mutate`，回执进 RECEIPTS。
- **六项帧动效**（`renderer/pixel/motion.js`，全部由 rAF/帧函数改 DOM，无 CSS 补间）：点阵数字按位上下滚动、个位先停高位后停；点阵柱图按列左→右、列内自下而上逐点点亮，最新点为橙；切页旧页随机逐格消失→新页逐格出现，总时长 400ms；卡片悬停四档渐变网点（1→2→3→4，移开逐档退回），不靠 opacity；逐字光标先闪两轮，再逐字出字、数字橙色高亮、完成消失；20 格加载条逐格点亮、百分比每格 +5%、完成显示像素对勾。
- **双人格**：VOIDIA 冷灰白 + 橙；普瑞赛斯只把中性底/面调暖（`#f0eeeb` / `#fbf9f6`），布局与橙色强调色不变。切换经 `persona.switch`，各自保留 stream；快捷键 `Ctrl+Shift+P`；主进程标题栏系统按钮配色随视图切换。
- **对话**：Enter 发送、Shift+Enter 换行；`/` 触发命令面板，↑↓ 选择，Tab/Enter 补全；输入为空时 ↑↓ 翻本会话历史。流式回复先完整排好 markdown（标题/表格/公式/代码），`clipDomToChars` 逐字露出、数字橙色高亮，`turn-end` 后等光标消失；host 与工具事件分样式，`tool` call→result 按 `callId` 配对并显示耗时/状态，可展开 output/diff。
- **审批**：`approval.request` 全屏遮罩卡，列 capability 与 reason；v2 的 `decisionSummary` 会展开 headline / reason / scope / consequence / digestShort / stepNo / taskRevision 并显示 30 秒仅展示倒计时（到期不自动放行）。按钮或 `Y` 允许 / `N` 拒绝，经 `approval.answer {callId, allow}` 回传；等待期间 composer 禁用。
- **附件与文件**：选择文件或拖入 `stageFiles` 后成为 chip；发送时附可读前缀 + wire attachments（空正文也可只发文件，本版未接到剪贴板贴图）。文件面板可浏览/搜索工作区、预览文本/代码/图片/CSV/JSON/PDF·DOCX·XLSX 结构、系统打开/定位。
- **其它快捷键**：F5 刷新当前面板；审批期间 Y/N；Esc 关命令面板/弹窗；所有模态支持 Esc 与 Ctrl+Enter。

设计系统与六项动效的帧规则见 [DESIGN.md](./DESIGN.md)。旧 `renderer/workbench/` 的类名/CSS/DOM 与旧主题不在新 UI 中复用；只有纯工具 `markdown.js` 被复制到 `renderer/pixel/`。

## 验证

```cmd
npm test                                           :: 68 用例：旧测试 + protocol contract + pixel-ui + motion
npm run smoke                                       :: 纯 node 协议冒烟（需服务端端点）
node_modules\.bin\electron.cmd . --autoprompt=测试  :: Electron 真链路，发一条后退出
```

2026-12-16 FIELD GRID 重构实测：`npm test` **68/68 pass**（含 10 条纯算法动效契约与 14 条静态渲染/启动契约），`node --check renderer/pixel/app.js`、`motion.js`、`dev/mock-main.cjs`、`main.cjs` 通过；mock Electron 的 `pixel`（11 屏）、`pixel-motion`（17 张六项动效证据）、`pixel-actions`、`pixel-approval`、`pixel-wide`、`pixel-a1` 全部通过，脚本回读见 [FIELD GRID 实现记录](./docs/m4/field-grid-implementation.md)。

**真实系统接线（2026-12-16）**：在真实 `C:\voidia-data` / `C:\voidia-workspace` 上以 `chat-supervisor.ts`（Owner v2.1、Native、model-profile=`deepseek`） + 真实 `main.cjs` Electron 连接成功；`link:"up"`，总览 / 任务 24 条 / 记忆命中 20 条 / 会话 118 条 / 文件 20 项 / 健康 / 运行 / 演进 / 设备 / 主动 / 探索全部渲染且无 error box；真实 `xray`、`provenance`（4 条 K1 证据）可打开。通过真实渲染层发送一条无工具短 prompt，DeepSeek 回复 `FIELD GRID REAL OK`，typewriter 中途与完成后回读正常（约 2.60s，cost +$0.002458）。期间真实数据“全部任务已结束”暴露的空焦点文案已改为带「新建任务 / 打开任务面板」按钮。另修复了两个启动链路问题：后台宿主关闭 stdout 后 main 进程 `console.log` 触发 EPIPE 弹错冻结链路（`main.cjs` stdout/stderr 守卫，`.shots/test-epipe.log` 复验通过）；桌面入口 `voidia-desktop.cmd` 默认指向已退役且不存在的 `config\voidia.yml`，supervisor 把它转成显式配置路径导致 `chat:serve` 启动即退（已改为只传存在的可选 JSON 配置，并在冷态下实测 `voidia-desktop.cmd --shot` 能启动真实 v2 端点并接入）。详细回读与清理记录见 [FIELD GRID 实现记录](./docs/m4/field-grid-implementation.md) §5。

后续已直接启动桌面快捷方式验证：窗口 `VOIDIA · 点阵工作台` 正常打开并显示 `已接入 / 待命`，当前 UI 与真实 supervisor/serve 保持运行，可直接使用；要重启时再次点击桌面入口即可（已在运行的实例会被提到前台，或复用已运行服务）。

## 界面预览（不连服务端）

```cmd
npm run preview                                                               :: 点阵工作台 mock，可手动交互
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=pixel --shot=.shots\field-grid-final
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=pixel --scenario=pixel-motion --shot=.shots\motion-final
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=pixel --scenario=pixel-actions --shot=.shots\pixel-actions-final
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=pixel --scenario=pixel-approval --shot=.shots\pixel-approval-final
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=pixel --scenario=pixel-wide --shot=.shots\pixel-wide-final
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=glass --shot=.shots      :: 旧冻结工作台巡检
node_modules\.bin\electron.cmd dev\mock-main.cjs --scenario=offline --shot=.shots :: 链路不在线表现
node_modules\.bin\electron.cmd . --shot=.shots\real.png                             :: 连真服务端，4.5s 后截图退出（独立 userData）
```

- `pixel`：11 张 1440×900 全屏巡检（总览/任务/记忆/主动/资产/设备/哨兵/运行/探索/文件/普瑞赛斯）。`docs/m4/field-grid-shots/` 存 FIELD GRID 的选定截图。
- `pixel-motion`：六项帧动效确定性巡检，17 张证据图 + `[mock:script]` 回读（数字结束帧 560/880/1240ms；悬停四档 opacity 恒 1；加载格 4/20→20/20；溶解 400ms；光标可见性两轮明灭→逐字→消失；数字 12、3 橙色高亮）。
- `pixel-actions`：在 Electron 里真实点击任务驳回并填理由、记忆检索+钉住、发送对话、切 effort；`mock-main` 会打印 `[mock:script]` 回读值（脚本核对，见实现记录）。
- `pixel-approval`：推送一条审批 → 遮罩 → 点击允许 → 工具结果 / turn-end 到达。
- `pixel-wide`：实测默认对话宽 **461px**（1440×900）→ 拖分隔线 96px 后 **557px** → 点展开后 `shell chat-max`、对话宽 **1440px**；回读 `chatWide:true`。mock 使用内存 session，每轮不继承上一轮拖拽宽度。

`dev/fake-serve.cjs <数据根>` 是「连上即推」的假服务端，用来复现渲染页晚于连接就绪的时序。

## 现状边界

- 2026-12-16 动效与样式证据来自 mock Electron；同日真实系统接线已另行验证（真实只读查询 + `xray` / `provenance` + 一条短云对话 + EPIPE 回归）。真实生产数据上的写操作（accept / reject / pin / rollback / undo 等）本轮未逐项执行，仍由 mock 场景与既有 owner-v2-client 套件覆盖；未做正式 WCAG/屏幕阅读器审计或用户访谈。真实巡检截图与回读留在 ignored `.shots/real-ui/`，因含真实任务与记忆内容未复制到 docs。
- 旧 UI 部分旁路功能仍未一对一复刻：开机仪式、Object Pinning、剪贴板贴图、设备确认令牌两段流程、`run.promote`、`/dispatch --bg/--relay`。snapshot / `workspace.undo` 已接入「一键 Undo」。旧覆盖表与缺口见 [pixel-implementation.md](./docs/m4/pixel-implementation.md)（历史）；本轮变更见 [field-grid-implementation.md](./docs/m4/field-grid-implementation.md)。
- 旧 `renderer/workbench/` 与旧主题还在仓库中，仅作为显式 legacy / 旧测试对象；默认 `main.cjs` 走 `IS_PIXEL` 的 `renderer/pixel/index.html`。旧文档中的九大面板、玻璃盒、开机仪式等描述不再代表默认桌面。
- 默认桌面主通道是 Owner Protocol v2.1（`owner-v2.endpoint`，支持多连接与 `event_seq` 回放）；`chat:remote` 仍可走 v1 `terminal.endpoint`，两者由 `chat:serve` 双端点共存。桌面端单实例，重复启动只把已有窗口提前。
- 主进程连接通常早于渲染页加载完成：推送先缓冲，渲染页发 `voidia:ready` 后补发。
- 链路状态由主进程 `type:'link'` 本地推送；`status` 是服务端相位；`turn-end` 后重新查询当前面板。工具 preview 可展开的 output/diff 受协议字段与旧服务端能力限制。
