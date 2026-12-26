# Product

<!-- impeccable:product-schema 1 -->

## Platform

desktop

## Users

博士是唯一的所有者和日常操作者。工作同时包含光学仿真、数据分析、文档产出、长期记忆和日常提醒；经常在长任务、探索分支、不同模型后端之间切换。坐在 Windows 桌面、以键鼠操作为主，需要一眼判断“现在什么在跑、哪里卡住、下一步批什么”，并能在不离开工作台的情况下直接改状态。

## Product Purpose

Voidia 是博士的个人综合智能工作系统；`voidia-desktop` 是它的桌面终端与双人格工作台。它把会话与任务、项目文件、记忆、探索、费用、设备与安全策略放进一个可操作现场：既能监督、推进和验收 Voidia 的工作，也能切到普瑞赛斯，在同一份长期记忆上继续另一段对话。

成功标准：关键状态一眼可读；常规状态修改不必绕经对话（确定性直操、零 Token）；长任务、危险动作、证据和撤销都可追溯；本地与云端路由、权限模式、隐私边界清楚。

## Positioning

一个所有者、两个共享长期记忆的人格、单一任务与审计事实源。桌面端不是聊天壳：状态本身就是可操作对象，审批、验收、撤销、接力都走可审计的 owner 通道；“状态先于对话”。

## Operating Context

- Electron + React 19 + TypeScript 工作台（electron-vite 构建，Tailwind v4 + 手写 CSS），主进程经 Windows 命名管道连 `voidia-system` 的 `chat:serve` 所有者通道；当前走 Owner Protocol v2.2，兼容 v2.1。
- 渲染层只经 preload 暴露的 `window.voidia` 调用查询、直操、对话与文件 IPC，不 import 受保护核心实现；CSP 为 `default-src 'self'`，资源本地可控。
- 模型后端为本地 Strata（`127.0.0.1:8080`）或 DeepSeek 官方 API；可在工作台切换模型、路由与思考强度。
- 常见对象：会话与分支、项目与文件、记忆与知识库、意图与提醒、演进资产与插件、设备数字孪生、系统健康、成本与用量、探索分支、专才编队和后台作业。
- 研究场景（光学仿真、数据分析、文档生成）与日常提醒并存；任务可能持续数分钟到跨天，需要在回来时能接上“上次做到哪”，长程接力与工作交接负责接续。
- 权限治理提供四档会话模式：`plan` 只读推演、`standard` 标准协作（默认）、`auto` 自主推进、`host-full` 全权排障（不跨重启）；只读叠压与安全锁优先于模式，审批按风险级决定可否授权。
- 目前没有多用户、远程协作或触屏优先的需求。

## Capabilities and Constraints

- 当前默认桌面是 `src/renderer/` 的 React 工作台，默认主题参数沿用兼容名 `pixel`；旧 `renderer/pixel/`（FIELD GRID 点阵）与 `renderer/workbench/`（glass）仅作为冻结对照和既有测试对象保留，不再默认加载。
- 左侧导航分「工作区 / 智能 / 系统」三组，共七个入口：总览、项目与会话、文件、认知画布、记忆与提醒、探索与后台、系统与扩展；系统与扩展含系统健康、演进与插件、设备三个子页。
- 布局有「工作区」「并排」「对话」三种，默认并排；待审批时对话自动显示并禁用工作区单栏。侧栏在窄窗默认收成图标，可拖分隔线调对话宽度。
- 总览展示当前会话与分支、归来交接/工作动态、最近会话、项目与会话计数、今日费用热力图与系统健康；工作动态可筛选需关注项并把标题、受阻原因、下一步引用到当前草稿。
- 确定性直操走 `owner/mutate`，状态增量走 `state/patch`，审批走 `approval.answer`，对话走 owner 协议（v2.2 支持运行中插话纠偏、会话分叉、DAG 拓扑、节点正文分页与支线结论回流）。
- 文件桌面支持本地预览 PDF、Word、PowerPoint、Excel 与图片，文本/Markdown/CSV 可编辑并防覆盖，支持新建、重命名、移动与撤销、拖入导入；Office/PDF 单文件上限 50 MiB，只读。
- 认知画布在服务提供 `canvas-layout` 时打开神经画布；Ctrl+B 随时打开离线无限白板（本机 IndexedDB 自动保存，可导出 `.voidia-board.json`）。
- 权限与工具面板提供当前会话策略与安全锁、默认权限配置（重启生效）、活跃授权吊销、L0–L4 工具总目录、内置插件组、宿主桥接、共享 MCP 与扩展/组合插件入口；输入框上方有会话权限模式胶囊。
- 长程接力支持固定约束、2/4/8/16 棒上限、检查点、恢复、授权、停止与历史回看；需要配套 `voidia-system` `1759b41` 或更新版本。
- 快捷键：`Ctrl+1..6`、`Ctrl+0`、`Ctrl+K` 快速查找、`Ctrl+M` 神经画布、`Ctrl+B` 自由白板、`Ctrl+\` 展开/还原对话、`Ctrl+Shift+P` 切换人格、`F5` 刷新、`/` 命令、`Y/N` 审批、`Enter/Shift+Enter` 发送或换行。
- 主视口按 1440 × 900 桌面、键鼠输入设计，最小窗口 960 × 600；默认主题沿用 `pixel` 兼容名。

## Brand Commitments

- 两个人格的名称和关系固定：“Voidia”（精准、战术、证据优先）与“普瑞赛斯”（温暖、陪伴、沉浸）；共享长期记忆，对话相互独立。切换走 `persona.switch`，各自保留流与草稿。
- 当前视觉语言（2026-12-18 起 React 工作台）：冷灰绿底 `#f6f8f7`、白色圆角卡片、深绿强调 `#236957`、Segoe UI 系无衬线中文、线性 SVG 图标、总览观测站插画；普瑞赛斯只把强调色换成暖棕 `#796053` 并轻微调暖主视觉。旧 FIELD GRID 橙色点阵与旧 glass 主题已归档，不再代表当前桌面。
- 不能把确定性直操重新塞回对话，也不能把审批/验收做成自动通过；权限模式与安全锁必须始终可见。

## Evidence on Hand

- `README.md`：当前启动、工作台入口、权限与工具、验证命令与文档导航。
- `docs/m4/desktop-workspace.md`：现行页面、白板、文件桌面、对话与快捷键、权限与工具、长程接力与验证范围。
- `docs/m4/desktop-focus/README.md`、`docs/m4/desktop-20261220/README.md`：2026-12-20 布局、交互与隔离 Electron 截图快照（截图仍显示改名前 PRTS 品牌）。
- `DESIGN.md`：当前 React 工作台的设计令牌、排版、布局、组件与动效；`src/renderer/styles.css`、`components/files.css`、`components/whiteboard.css` 是样式事实来源。
- `src/renderer/App.tsx`、`src/renderer/components/`、`src/renderer/lib/`：现行 React 壳层、页面组件与状态逻辑。
- `src/renderer/lib/motion.ts` 与 `test/renderer-motion.test.mjs`：从 FIELD GRID 移植的确定性帧算法及其等价性测试；`components/DotNum.tsx`、`DotChart.tsx`、`FrameLoader.tsx` 为保留原语。
- `docs/m4/legacy-field-grid-DESIGN.md`、`docs/m4/field-grid-implementation.md`、`docs/m4/pixel-implementation.md`、`docs/m4/legacy-glass-*`：历史设计与实现记录。
- 2026-12-14 基线截图：`docs/m4/baseline/`（来自旧 mock 预览，不包含生产数据）。
- 未提供真实用户访谈、可用性测试或生产遥测；不要编造完成率、基准或用户评价。

## Product Principles

1. **状态先于对话**：能直接改的状态就不让博士先发一句话；对话是解释、协商和探索的入口。
2. **证据先于结论**：任务阶段、证据链、验收动作和模型回答同屏可读；“回合完成”不等于“任务已验证”。
3. **一个动作落地**：每个界面先回答“唯一主角是什么、下一步做什么”，其余动作降级，不做没有决策价值的仪表装饰。
4. **可逆与可追溯**：破坏性动作先有风险信息和确认；能撤销的要有回退；每个变化都落 K1/K4。
5. **本地优先与明示路由**：本地/云端、隐私锁、沙箱档位、权限模式与模型选择都不能藏在二级弹层里让人猜。

## Accessibility & Inclusion

尚未确认正式的无障碍等级。设计评审暂按 WCAG 2.2 AA 检查对比度、可见焦点、完整键盘操作与 reduced-motion；这不是既有实现已通过的声明，需要在实际检查中补齐。
