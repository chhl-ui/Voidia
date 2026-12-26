# 新版 Voidia 交互桌面

> **历史快照（2026-12-20）**：本页记录当时的 React 工作台布局与隔离检查，截图仍使用改名前 PRTS 品牌。当前操作说明见 [desktop-workspace.md](../desktop-workspace.md)，当前设计见 [DESIGN.md](../../../DESIGN.md)。

2026-12-20 · React 工作台 · 桌面提交 `8842c5a`

## 已验证的交互

下面是 Electron 在隔离工作区的实际截图。对话、状态、文件和数值均来自测试样例。

[总览与对话](desk-synapse.png) · [快速查找](desk-jump.png) · [远景星图](desk-star.png) · [中景画布](desk-canvas.png) · [空消息流](desk-1440.png) · [最小窗口](desk-960.png)

![当前会话、工作交接、最近会话和对话并排](desk-synapse.png)

| 想做的事 | 入口和结果 |
| --- | --- |
| 隔天继续工作 | 总览的交接区优先列出受阻、核验、到期和知识变更。点待办展开已有的原因和下一步，点提醒进入意图，点知识变更进入活知识库。 |
| 暂时离开当前对话 | Ctrl+K 搜索功能和会话，打开历史记录不会发送消息或切换当前会话。左栏和右侧对话独立，切换页面保留草稿。 |
| 看一条支线或文件证据 | Ctrl+M 进神经画布，点「适应窗口」重算镜头。展开文件后可返回中景。Ctrl+B 随时切到自由白板。 |
| 决定是否授权 | 审批到达时快速查找自动关闭。点「查看审批」只把焦点放在审批卡，允许一次或拒绝仍由所有者选择。 |
| 新开话题 | 空消息流提供按人格区分的建议，点一下填入空白草稿。发送前可修改。输入框上方标出本地、云端或自定义远程接口。 |

## 设计取舍

七个入口沿用 12 月 20 日的空间工作台规格。日常操作在总览和右栏完成，涉及多条分支、上下文连线和文件切片时再展开画布。费用和年度用量仍可在总览下方查看。工作区配色沿用当前 React 版本的灰绿，普瑞赛斯使用暖色强调。

直接复用 `useWorkspace`、`useComms` 与原生 Owner 查询。首页使用 `continuity.returnHandoff`，缺省时取 `proactive.returnHandoff`，不另扫账本。参考本地固定版本 OpenCode 的 `screen-layout.ts`（`7b47262c`）和 dsh-synapse 的 `ensureCanvasGraph`、`conversation-focus.test.js`（`516cc068`），借鉴侧栏独立调整和完整布局后再聚焦的思路。沿用现有 React 组件、IPC 和画布坐标，未引入依赖。

## 验证与边界

在桌面仓执行以下命令。构建后各组 Electron 检查使用各自的临时目录与模拟管道。

```powershell
npm run typecheck
npm test
npm run test:desktop
node scripts/check-workspace.cjs --desk --screens
node scripts/check-workspace.cjs --chat
node scripts/check-workspace.cjs --plugins
node dev/synapse-checks.cjs
node dev/stage3-checks.cjs
node dev/stage4-checks.cjs --screens
```

桌面单测 150/150。七组 Electron 检查通过。新版总览检查覆盖 1440×900、1280×800、960×600。截图输出在 `.shots/`。

核心的 `buildReturnHandoff` 对待办、提醒、近期作业与探索分别最多取 5 条。首页「全部」仅指本次摘要内的条目。星图最多列出 12 个最近会话，只有存在明确归属时才显示待办数。画布沿用 18% 缩放下限，跨度特别大的布局仍需平移或聚焦。未连接生产模型，未开展长期使用评估。

## 插画来源

使用内置 imagegen 生成[本地观测站插画](../../../src/renderer/components/observatory.png)，由 Vite 打包。生成提示如下。

> A premium ultrawide 3.5:1 panoramic editorial landscape illustration to fill a slim desktop app masthead. Artwork only, absolutely no text, no typography, no border, no logos or interface. A quiet remote alpine radio astronomy research station at early morning. A single distinct ivory parabolic radio telescope with elegant fine truss supports, facing up-left, sits on a cliff among tiny facility buildings, aerials, deep evergreen pine trees at the RIGHT EDGE around x=80% of the frame, subtle amber beacon. Delicate fine lines of a couple of dotted celestial orbital arcs and a few tiny pinprick stars, a pale golden sun disk at x=66%, layered misty jade forest ranges descending to a winding fjord, snow-dusted high mountains above. Art directed like a modern Japanese screenprint travel poster, exquisite graphic layered silhouettes with restrained detail and fine grain paper texture, soft light, muted tonal celadon and cool deep pine teal, touches of warm butter ivory, slightly retro science fiction landscape. The whole LEFT 44% must be very light pale mist mint sky, blank negative space with only wisp of pale distant mountain low along the bottom for future dark copy. Keep every strong dark shape concentrated at the lower RIGHT. Frame the telescope entirely inside the middle 60% of the image HEIGHT, leave space above and below for a shallow wide crop. No people. Luminous, crisp, beautiful and serene.
