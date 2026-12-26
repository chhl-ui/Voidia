---
name: Voidia 工作台
description: 冷灰绿工作台——白色卡片、深绿强调、圆角分层、线性图标与观测站主视觉
colors:
  bg: "#f6f8f7"
  bg-2: "#edf1ef"
  surface: "#ffffff"
  surface-2: "#f5f7f6"
  surface-3: "#e8eeeb"
  line: "#e1e7e4"
  line-strong: "#c6d0cb"
  ink: "#202e2a"
  ink-2: "#495952"
  ink-3: "#5e7068"
  accent: "#236957"
  accent-soft: "#dceee7"
  accent-faint: "#e9f3ef"
  priestess-accent: "#61517e"
  priestess-accent-soft: "#e9e4f3"
  priestess-accent-faint: "#f3f0f8"
  attention: "#fff2df"
typography:
  brand:
    fontFamily: "Segoe UI Variable, Segoe UI, Microsoft YaHei UI, Microsoft YaHei, sans-serif"
    fontSize: "19px"
    fontWeight: 650
    letterSpacing: "0.105em"
  page-title:
    fontFamily: "Segoe UI Variable, Segoe UI, Microsoft YaHei UI, Microsoft YaHei, sans-serif"
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1.35
  section-title:
    fontFamily: "Segoe UI Variable, Segoe UI, Microsoft YaHei UI, Microsoft YaHei, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.45
  body:
    fontFamily: "Segoe UI Variable, Segoe UI, Microsoft YaHei UI, Microsoft YaHei, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.6
  mono:
    fontFamily: "Cascadia Mono, Consolas, Microsoft YaHei UI, monospace"
    fontSize: "12–13px"
rounded:
  button: "7px"
  input: "8px"
  card: "12px"
  hero: "14px"
  dialog: "14px"
  composer: "15px"
spacing:
  xxs: "4px"
  xs: "8px"
  sm: "12px"
  md: "16px"
  lg: "22px"
  xl: "30px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "#ffffff"
    rounded: "{rounded.button}"
    padding: "6px 13px"
  button-default:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.button}"
    padding: "6px 13px"
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: "18px 20px"
  chat-composer:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.composer}"
    padding: "13px"
---

# Design System — Voidia 工作台

## Overview

**Creative North Star：「安静的光学观测站工作台」。**

2026-12-18 起，默认桌面由 `renderer/pixel/` 的旧点阵界面切换为 `src/renderer/` 的 React 工作台（electron-vite + React 19 + TypeScript + Tailwind v4）。视觉语言随之改为冷灰绿浅色工作台：浅灰绿底、白色圆角卡片、深绿单一强调、Segoe UI 系无衬线中文、线性 SVG 图标，以及总览焦点卡上的观测站插画。

信息架构是左侧导航（工作区 / 智能 / 系统三组）+ 顶栏 + 主页面 + 可收起的右侧对话栏。页面优先回答「当前会话是什么、下一步做什么」，再用工作动态、最近会话、用量与系统状态补足上下文。

**Key Characteristics：**

- 冷灰绿底 `#f6f8f7`，白色卡片 `#ffffff`，1px 细线 `#e1e7e4` 分层；卡片圆角 12–14px，浮层与输入框 7–15px。
- Voidia 使用深绿 `#236957` 和日间观测图案，普瑞赛斯使用灰紫 `#61517e` 和月相图案。人格名、图标与状态共同标识当前频道。执行时只有徽记上的光点绕行，减少动态效果设置下保持静止。
- 中文使用 `Segoe UI Variable` → `Segoe UI` → `Microsoft YaHei UI` 栈；等宽只用于代码、路径与机器值（`Cascadia Mono`）。
- 总览焦点卡使用本地打包的观测站插画 `src/renderer/components/observatory.png`，叠加浅绿渐变保证标题可读；不依赖远程资源。
- 动效克制：界面以即时状态切换为主，按钮只有 130ms 颜色过渡，`prefers-reduced-motion` 下关闭。`src/renderer/lib/motion.ts` 保留点阵数字/柱图/溶解/逐字光标/四档网点的确定性帧算法，供组件与旧算法等价性测试使用；它们不是当前页面的主视觉。

> 2026-12-16 的 FIELD GRID 冷灰白点阵设计已归档为 [legacy-field-grid-DESIGN.md](./docs/m4/legacy-field-grid-DESIGN.md)，不再代表当前桌面。

## Colors

令牌定义在 `src/renderer/styles.css` 的 `:root` 与 `@theme inline`；组件样式补充在 `components/files.css`、`components/whiteboard.css`。

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--bg` / `--bg-2` | `#f6f8f7` / `#edf1ef` | 主页面底 / 布局切换器与内嵌块 |
| `--surface` / `--surface-2` / `--surface-3` | `#ffffff` / `#f5f7f6` / `#e8eeeb` | 卡片与对话栏 / 悬停与详情块 / 分段控件与弱填充 |
| `--line` / `--line-strong` | `#e1e7e4` / `#c6d0cb` | 细线 / 可交互边界与分隔线手柄 |
| `--ink` / `--ink-2` / `--ink-3` | `#202e2a` / `#495952` / `#5e7068` | 主文字 / 正文 / 辅助信息与微标签 |
| `--accent` | `#236957` | 唯一强调色：主按钮、当前导航项、链接、焦点环、选中态 |
| `--accent-soft` / `--accent-faint` | `#dceee7` / `#e9f3ef` | 当前导航底 / 标签、用户气泡与弱强调底 |
| 普瑞赛斯覆盖 | `#61517e` / `#e9e4f3` / `#f3f0f8` | 强调色和弱底色，辅以浅灰紫侧栏和深色提醒标题 |

语义色按需局部使用：需关注 `#fff2df` 底 + `#884c0a` 字；在线/健康 `#479479`；警示 `#b6864a`；危险 `#b3261e`；风险级 `R4` 红、`R3` 橙、`R1/R0` 绿。语义始终配合文字或图标，不只靠颜色。

## Typography

- **Brand**：左侧栏徽标旁 `Voidia` 19px / 650，字距 0.105em。
- **Page / Section**：页面标题 24px / 600；卡片标题 16px / 600；总览焦点标题 `clamp(20px, 3.1cqw, 28px)` / 650，最多两行。
- **Body**：14px / 1.6；对话流 1.8；辅助信息与时间 12.5px，微标签 11–12px。
- **Mono**：`Cascadia Mono`，用于代码块、工具名、路径与策略值；Markdown 代码块带语法高亮与单独复制按钮。
- **Icons**：`components/Icon.tsx` 的 24×24 线性 SVG（`currentColor`），无第三方图标依赖。

## Layout

- **生活**　按 Ctrl+7 打开。首页的山间小屋随当地时间切换日夜。今日安排和生活记录在左，心愿推荐和未来七天在右，窄窗收成一列。日历用边框标出选择，用实心圆标出今天，冲突同时显示文字。时光轴按日期排列，长期记忆用星标和文字注明。[界面实测](./docs/m4/life/README.md)
- **实验室**　在项目全景内切换实验记录、数据分析和科研报告。左边选择实验、坐标列或报告章节，右边核对参数差异、图表选区与引用版本。图表用颜色和实验编号区分各组，差值标明基准。报告目录用「待复核」标出受影响的章节。[界面实测](./docs/m4/experiments/README.md)
- **研究资料**　输入框上方只显示匹配数。展开后按条查看项目、状态、匹配词、摘录与估算用量。已选记录移到前面。发送预览沿用聊天的 Markdown 引用格式。切换项目或分支后，过期的选择必须先移除。
- **研究推演与体检**　研究问题下每个假设独占一列。虚线框聚合方案与对应的实验结果，琥珀色和文字标出反证及证伪，修正版在标题注明前一条假设。右侧保留节点的原始依据。体检按六类记录筛选，点击后展示原因、建议和对应的来源链接。[界面实测](./docs/m4/research-lab/README.md)
- **知识网络**　全局图谱按项目分列，结论依照首次记录时间排列，修订后仍在原位。项目色块和灰色树线表示归属，彩色箭头从依据指向引用方，线型和文字区分支持、对照及反证。右侧查看原始依据和多跳路径，底栏保留时间滑块。关联、复核和研究脉络各自使用独立滚动的索引和详情区。[界面实测](./docs/m4/atlas/README.md)
- **随手记与陪伴面板**　616 × 410 的独立置顶窗显示当前人格和目标。陪伴面板宽 402 像素，固定标题与静音操作，列表独立滚动。收起侧栏时保留徽记和提醒数。见[实测截图](./docs/m4/companion/README.md)。
- **项目全景**　项目名、九个视图入口、刷新与关闭留在固定顶栏，内容区独立滚动。全景左侧按会话绘制实际分支关系，右侧优先展示可继续的现场和待验证问题。结论页并排显示索引与依据。决策页按方案分列，窄窗仅对照区横向滚动，新增方案自动进入视野。采用与备选、依据与反证、待复核均带文字标识。时间轴和成果页左侧固定索引，右侧就地对照。版本差异用加减号与颜色共同标注。影响图沿实际引用连接节点，区分直接与间接关系。
- **窗口**：默认 1440 × 900，最小 960 × 600。主壳层为 CSS Grid：左侧栏 `clamp(180px, 14vw, 214px)` + 右侧内容区，顶栏高 48px，标题栏右侧预留 156px 给系统窗口按钮。
- **左侧栏**：品牌徽标、快速查找（Ctrl+K）、三组导航（工作区：总览 / 项目与会话 / 文件 / 认知画布 / 生活；智能：记忆与提醒 / 探索与后台；系统：系统与扩展）、底部连接状态。宽度不足 1020px 时默认收成 68px 图标栏，可手动展开；两种宽度分别记住偏好。
- **顶栏**：当前页面标题与日期、刷新、工作台布局切换器（工作区 / 并排 / 对话）。`Ctrl+\` 在并排与对话之间切换；审批到达时自动显示对话并禁用「工作区」单栏。
- **主页面**：`.content` 最大宽 1060px（总览 1200px），两侧留白随容器查询收缩；窄窗时摘要四列、卡片与列表自动换行。
- **对话栏**：`clamp(348px, 32vw, 540px)`，最宽 `calc(100% - 442px)`，与主页面之间有 1px 可拖分隔线；「对话」模式占满全宽。
- **响应式**：主页面与侧栏用容器查询与 `1150px` / `1020px` / `1140px` 媒体查询折叠；矮窗（≤ 735px / 700px）压缩导航、焦点卡与输入区。

## Components

### 总览

- **焦点卡**：观测站插画背景 + 浅绿渐变；显示当前会话状态（当前会话 / 执行中 / 等待审批 / 工作区）、项目与分支，主动作为「继续对话 / 查看进展 / 查看审批」与「新建会话」。
- **工作动态**：默认预览三项，需关注事项全部保留；可切换「需关注」筛选或展开全部。任务行可展开受阻原因、下一步与上次驳回，并把标题、原因、下一步「引用到对话」。空会话给出三个可填入空白草稿的建议。
- **最近会话与摘要**：最多三个其他会话，区分「继续对话」与「查看记录」；摘要四格为项目、会话、今日费用、系统健康。今日费用展开 `TokenHeatmap` 年度用量热力图（`lv1`–`lv4` 绿色梯度）。

### 对话

- **消息流**：用户消息为浅绿气泡（右下小圆角）；回复为白底正文，支持 Markdown、代码块复制、查找高亮（`::highlight`）、引用追问与分叉。
- **输入区**：`composer` 圆角 15px，含附件、斜杠命令、模型与思考强度选择、权限模式胶囊（`PolicyCapsule`）、长程接力入口与发送/中止按钮；命令面板浮在输入框上方。
- **审批卡**：浅暖底卡片，列出工具、能力、原因与风险级；R4 与污点跨界只提供单次允许或拒绝，等待期间禁用工作区单栏。
- **策略胶囊与徽标**：显示当前模式（推演 / 标准 / 自主 / 全权）、只读叠压、涉密锁、污点与全权排障；点开可热切模式或进入「权限与工具」面板。

### 文件、白板与画布

- **文件桌面**：支持图标/列表两种视图；列表行含类型图标、名称、修改时间与大小；阅读器在对话旁打开，PDF / Office 只读预览，文本可编辑并防覆盖。
- **无限白板**：纸片便签六色（黄 / 绿 / 蓝 / 紫 / 橙 / 白），便签顶部有同色系短横线；画布为浅色点阵底；顶部为白板切换、重命名、导出导入菜单。
- **神经画布**　主干和支线分列向下延伸。分支栏、卡片和分叉箭头共用分支色，标签标明来源，紫色虚线指向合并结论。紧凑布局保留问题与状态，窄窗把详情移到画布下方。同一项目的两个会话分栏对照，各自保留分支关系。
- **多面板**　主区用细分隔线划分文件、画布、项目笔记和总览。32 像素标题栏承载换位、独立窗口、最大化和收起。宽高不足时改用标签，保持最近使用的面板可见。右侧对话沿用原有宽度控制。
- **暂存与现场**　暂存区从底部展开，收纳后仍显示条数。浅绿底和勾选框共同标明所选材料。布局按钮用分区图示预览五种预设。现场列表优先显示标题、分支、文件位置和下一步，历史笔记按需展开。

### 浮层与反馈

- 对话框 `dialog` 圆角 14px、白色底、遮罩 `#192a2440`；快速查找对话框顶部对齐、带搜索图标与分组结果。
- 提示条（`.notice`）固定在底部居中，深绿底白字，可带「打开神经画布」等动作与关闭按钮。
- 所有交互元素有 `:focus-visible` 深绿 2px 焦点环；禁用态统一 `opacity: .5`。

## Elevation & Depth

- 层级由「底色 → 白色卡片 → 浅灰绿内嵌块」与 1px 细线建立；不使用毛玻璃或大阴影。
- 浮层（下拉、命令面板、对话框）使用白色底 + 细线 + 轻阴影；总览主视觉与文件桌面插画是仅有的两处图片背景。
- 选中与当前态使用浅绿底、左侧 3px 深绿内阴影或深绿描边，而非提高阴影。

## Motion

- 按钮颜色过渡 130ms；`prefers-reduced-motion: reduce` 下关闭。
- 白板卡片与画布连线保留 120ms 边框/底色过渡；神经画布失效节点使用 `syn-stale-pulse` 虚线呼吸提示。
- `src/renderer/lib/motion.ts` 提供确定性帧算法（`digitRollPlan`、`chartRevealOrder`、`loaderPercent`、`halftoneNext`、`typewriterFrame`、`dissolveClipPath`、`seededShuffle`），`test/renderer-motion.test.mjs` 校验其与旧 `renderer/pixel/motion.js` 等价；`useHalftone` 用于运行面板的网点悬停。
- 不使用平滑滚动或大范围淡入淡出。

## Do's and Don'ts

### Do

- Do 用深绿标记「当前 / 可操作 / 主操作」，其余用墨色与细线分层；语义色必须配文字。
- Do 复用 `src/renderer/styles.css` 的 CSS 变量与 `@theme inline` 令牌，新增组件优先组合现有 `.box` / `.btn` / `.segments` / `.icon-btn` 类。
- Do 保持键盘可达：所有交互可 Tab 聚焦、有可见焦点环，弹窗支持 Esc 关闭与焦点约束。
- Do 修改后运行 `npm run typecheck`、`npm test` 与相关 `npm run test:desktop -- --<场景> --screens`，截图放 ignored `.shots/`。
- Do 保持 `src/renderer` 与受保护核心的隔离：只经 `window.voidia` 调用查询、直操与对话。

### Don't

- Don't 在 React 工作台里重新引入旧 FIELD GRID 的橙色强调、点阵底或无圆角硬边风格；那是已归档的 `renderer/pixel/` 设计。
- Don't 直接复制 `renderer/pixel/` 或 `renderer/workbench/` 的类名与 DOM 结构；它们只作为冻结对照与旧测试对象。
- Don't 用颜色单独表达风险或状态，Don't 用大阴影、毛玻璃或远程字体/图片破坏本地 CSP。
- Don't 把审批、验收等正式动作做成自动通过或隐藏在二级弹层里。

## 文件与验证

- `src/renderer/styles.css`：令牌、布局、总览、对话、项目与权限面板样式；`components/files.css`、`components/whiteboard.css`：文件桌面、画布与白板。
- `src/renderer/App.tsx`：壳层、导航、布局、快捷键、画布入口与对话框；`components/`：各页面与控件。
- `src/renderer/components/observatory.png`：总览焦点卡插画（Vite 打包，本地资源）。
- `src/renderer/lib/motion.ts`、`lib/dissolve.ts`、`components/DotNum.tsx`、`DotChart.tsx`、`FrameLoader.tsx`：保留的帧动效原语与测试对象。
- `docs/m4/desktop-workspace.md`、`docs/m4/desktop-focus/README.md`：现行操作说明与布局截图。
- 历史设计：[FIELD GRID 设计稿](./docs/m4/legacy-field-grid-DESIGN.md)、[旧 glass 设计稿](./docs/m4/legacy-glass-DESIGN.md)。
