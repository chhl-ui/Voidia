# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

博士是唯一的所有者和日常操作者。工作同时包含光学仿真、数据分析、文档产出、长期记忆和日常提醒；经常在长任务、探索分支、不同模型后端之间切换。坐在 Windows 桌面、以键鼠操作为主，需要一眼判断“现在什么在跑、哪里卡住、下一步批什么”，并能在不离开工作台的情况下直接改状态。

## Product Purpose

VOIDIA 是博士的个人综合智能工作系统；`voidia-desktop` 是它的桌面终端与双人格工作台。它把任务账本、记忆、探索、费用、设备与安全状态放进一个可操作现场：既能监督、推进和验收 VOIDIA 的工作，也能切到普瑞赛斯，在同一份长期记忆上继续另一段对话。

成功标准：关键状态一眼可读；常规状态修改不必绕经对话（确定性直操、零 Token）；长任务、危险动作、证据和撤销都可追溯；本地与云端路由、隐私边界清楚。

## Positioning

一个所有者、两个共享长期记忆的人格、单一任务与审计事实源。桌面端不是聊天壳：状态本身就是可操作对象，审批、验收、撤销、接力都走可审计的 owner 通道；“状态先于对话”。

## Operating Context

- Electron 壳经 Windows 命名管道连 `voidia-system` 的 `chat:serve` 所有者通道；当前工作台主要走 v1，Owner Protocol v2 已在 `voidia-system` 生产就绪，桌面端接入属于 M4 范围。
- 模型后端为本地 Strata（`127.0.0.1:8080`）或 DeepSeek 官方 API；可在工作台切换模型与思考强度。
- 常见对象：任务（草稿 / 进行中 / 待验收 / 受阻 / 已结束）、会话与轮次、记忆与偏好、意图与提醒、演进资产、设备数字孪生、哨兵、成本与试用、探索分支和后台作业。
- 研究场景（光学仿真、数据分析、文档生成）与日常提醒并存；任务可能持续数分钟到跨天，需要在回来时能接上“上次做到哪”。
- 目前没有多用户、远程协作或触屏优先的需求。

## Capabilities and Constraints

- 渲染层为手写 HTML/CSS/JS，不依赖 React/Vue；CSP 为 `default-src 'self'`，资源必须本地可控。
- 10 个状态面板（总览 / 任务 / 记忆 / 主动 / 演进 / 设备 / 哨兵 / 运行 / 探索 / 文件）+ 右侧 COMMS 伴随对话；2026-12-16 按博士要求重构为 **FIELD GRID 冷灰白点阵工作台**（仍在 `renderer/pixel/`），顶部模块栏 + 主舞台 + COMMS 的骨架保留。
- 确定性直操走 `owner/mutate`，状态增量走 `state/patch`，审批走 `approval.answer`，对话走 owner 协议。
- 快捷键已有：`Ctrl+1..9`、`Ctrl+0`（文件）、`Ctrl+Shift+P`、`F5`、`Y/N`、`Esc`、`/` 命令。
- 长流程需可恢复；确认、拒绝、停止、验收、撤销、接力不能因视觉改版失去明确入口。
- M4 明确目标：接 Owner Protocol v2（版本握手、`event_seq` 增量回放、背压隔离、真实审批），补 snapshots/workspace.undo 与 relay 面板，并支撑 14 天真实使用样本。当前默认桌面已接 v2.1 owner 通道、X-Ray / provenance / Workspace Undo；任务详情已可启动长程接力，探索面板展示棒次、检查点进度与下一步，14 天试用仍待验收。
- 已知边界：窄窗在 880px 以下把 COMMS 放到底部；主视口按 1440×900 桌面、键鼠输入设计，最小窗口 960×600。

## Brand Commitments

- 两个人格的名称和关系固定：“VOIDIA”（精准、战术、证据优先）与“普瑞赛斯”（温暖、陪伴、沉浸）；共享长期记忆，对话相互独立。
- 已选定视觉信号（2026-12-16，替代 12-14 暗色 PIXEL//OPS）：冷灰白底 + 18px 点阵网格；中文用正常黑体；像素只用于数字与图标；强调色只用橙色 `#ff5a1f`；全部六项动效按帧跳变、无平滑过渡。普瑞赛斯只把中性底色/纸面调暖，沿用同一橙色与布局。双人格和“不是聊天壳”的产品身份不能丢。
- 不能把确定性直操重新塞回对话，也不能把审批/验收做成自动通过。

## Evidence on Hand

- `README.md`：新桌面启动、10 个模块、主题与快捷键、验证命令与边界。
- `renderer/pixel/index.html`：现行 DOM 壳（`#tabs`、`#panel`、`#stream`、composer、modal / approval）；旧 `renderer/workbench/` 为冻结对照，不是当前设计依据。
- `renderer/pixel/pixel.css` 与 `DESIGN.md`：现行令牌、布局与组件样式（`--bg`、`--accent`、`--font-mono`、`body[data-view="priestess"]` 等）。
- `renderer/pixel/motion.js`：点阵数字/柱图/溶解/四档网点/逐字光标/20 格加载条；`test/motion.test.cjs` 纯算法契约。
- `dev/mock-main.cjs`：离线预览与固定演示数据；`pixel` / `pixel-motion` / `pixel-actions` / `pixel-approval` / `pixel-wide` / `pixel-a1` 场景可重现十屏截图、六项动效、直操与审批。
- `docs/m4/field-grid-shots/` 与 `docs/m4/field-grid-implementation.md`：FIELD GRID 视觉证据与覆盖/边界记录；`docs/m4/pixel-implementation.md` 是旧 PIXEL//OPS 历史。
- 2026-12-14 基线截图：`docs/m4/baseline/`（来自 mock 预览，不包含生产数据）。
- 未提供真实用户访谈、可用性测试或生产遥测；不要编造完成率、基准或用户评价。

## Product Principles

1. **状态先于对话**：能直接改的状态就不让博士先发一句话；对话是解释、协商和探索的入口。
2. **证据先于结论**：任务阶段、证据链、验收动作和模型回答同屏可读；“回合完成”不等于“任务已验证”。
3. **一个动作落地**：每个界面先回答“唯一主角是什么、下一步做什么”，其余动作降级，不做没有决策价值的仪表装饰。
4. **可逆与可追溯**：破坏性动作先有风险信息和确认；能撤销的要有回退；每个变化都落 K1/K4。
5. **本地优先与明示路由**：本地/云端、隐私锁、沙箱档位、模型选择都不能藏在二级弹层里让人猜。

## Accessibility & Inclusion

尚未确认正式的无障碍等级。本轮设计评审暂按 WCAG 2.2 AA 检查对比度、可见焦点、完整键盘操作与 reduced-motion；这不是既有实现已通过的声明，需在 M4 实现时用实际检查补齐。
