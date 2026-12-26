# Voidia 桌面布局与操作

> **快照说明**：本页记录 2026-12-20 的三种布局与复测命令，截图仍使用改名前 PRTS 品牌。最新功能说明（含权限与工具、测试数）见 [desktop-workspace.md](../desktop-workspace.md)。

2026-12-20 · React 工作台 · `e0a7a4c`

![并排视图，左侧查看工作动态，右侧阅读当前会话](desk-synapse.png)

## 选择合适的布局

| 使用场景 | 顶栏选择 | 操作 |
| --- | --- | --- |
| 看文档、整理画布、集中查看动态 | [工作区](desk-work.png) | 收起右栏。主页面足够宽时，工作动态和最近会话分两列显示。审批到达时会恢复对话。 |
| 对照证据追问 | [并排](desk-followup.png) | 默认布局。展开待办后点「引用到对话」，检查草稿中的标题、原因及下一步，再输入问题并发送。 |
| 阅读长回复或专心写作 | [对话](desk-wide.png) | Ctrl+反斜杠在对话与并排之间切换。上翻后切换布局不会主动跳到最新消息。 |

在 [960 × 600 的窗口](desk-960.png) 中，标题整合进顶栏，导航默认显示图标。点左上角可恢复文字。拖动中间分隔线或聚焦后按左右键调宽，双击、Home 或 Enter 复位。

## 处理工作动态

「需关注」统计本次摘要中的受阻、核验、失败、中断、到期提醒、知识变更及边注。默认显示前三项，所有需关注项都会保留。点「需关注」可单独查看，再点一次恢复预览。「全部」只展开本次摘要，不能代替完整账本。跨天提醒显示日期和时刻。

「查看记录」和 Ctrl+K 的会话结果打开原页预览。「继续对话」切换到可用的会话。项目页把当前会话所在项目排在前面，切换入口和归档、删除分开。切换时保留各自草稿。发生审批时，快速查找与记录预览会让出位置，仍由使用者决定允许或拒绝。

用量明细收在「今日费用」下。旧消息的常用操作可通过鼠标移入或 Tab 聚焦唤出。消息流上翻时，模型路由与回到最新的按钮同时可见。

## 复测

在桌面仓运行以下命令。首个 Electron 检查会重新构建。截图由 `--screens` 写入本地 `.shots/`。

```powershell
npm run typecheck
npm test
npm run test:desktop
node scripts/check-workspace.cjs --desk --screens
node scripts/check-workspace.cjs --chat --screens
node scripts/check-workspace.cjs --plugins
node dev/synapse-checks.cjs
node dev/stage3-checks.cjs
node dev/stage4-checks.cjs --screens
```

桌面单测 156/156，类型检查和七组隔离 Electron 检查通过。总览覆盖 1440 × 900、1280 × 800、960 × 600。截图来自模拟管道和临时工作区。没有接入生产模型，也没有测量真实使用效率。原始插画和上一版布局见[前版记录](../desktop-20261220/README.md)。
