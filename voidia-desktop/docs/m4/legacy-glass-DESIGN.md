---
name: Voidia 工作台
description: 双人格纸张工作台——状态先于对话的战术编排
colors:
  primary: "#d92b2b"
  priestess-red: "#e03c2d"
  amber: "#e3a018"
  ink: "#141311"
  ink-soft: "#444039"
  ink-muted: "#7a7368"
  paper: "#f2efe7"
  paper-raised: "#fbfaf5"
  paper-soft: "#eae4d7"
  paper-inset: "#e0d9ca"
  night: "#12100f"
  night-raised: "#181412"
  ok: "#0e7a4e"
  warn: "#b36600"
  orange: "#c94712"
  danger: "#c81e1e"
typography:
  display:
    fontFamily: "Helvetica Neue, Segoe UI Variable Display, Microsoft YaHei UI, PingFang SC, sans-serif"
    fontSize: "30px"
    fontWeight: 900
    lineHeight: 1
    letterSpacing: "-0.03em"
  title:
    fontFamily: "Helvetica Neue, Segoe UI Variable Display, Microsoft YaHei UI, PingFang SC, sans-serif"
    fontSize: "15px"
    fontWeight: 900
    lineHeight: 1.3
    letterSpacing: "0.02em"
  body:
    fontFamily: "Helvetica Neue, Segoe UI Variable Display, Microsoft YaHei UI, PingFang SC, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: "JetBrains Mono, Cascadia Code, Consolas, monospace"
    fontSize: "10.5px"
    fontWeight: 800
    lineHeight: 1.3
    letterSpacing: "0.08em"
  metric:
    fontFamily: "JetBrains Mono, Cascadia Code, Consolas, monospace"
    fontSize: "12px"
    fontWeight: 800
    lineHeight: 1.5
    letterSpacing: "0.04em"
rounded:
  none: "0px"
  xs: "4px"
  sm: "8px"
  md: "10px"
  lg: "12px"
  xl: "18px"
  composer: "26px"
  pill: "99px"
spacing:
  hair: "4px"
  xs: "6px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  2xl: "32px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.paper-raised}"
    rounded: "{rounded.none}"
    padding: "6px 20px 6px 14px"
    typography: "{typography.title}"
  button-default:
    backgroundColor: "{colors.paper-soft}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    padding: "6px 14px"
    typography: "{typography.label}"
  chip-status:
    backgroundColor: "{colors.paper-raised}"
    textColor: "{colors.ink-soft}"
    rounded: "{rounded.pill}"
    padding: "4px 10px"
    typography: "{typography.label}"
  task-card:
    backgroundColor: "{colors.paper-raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xl}"
    padding: "18px 20px"
  composer:
    backgroundColor: "{colors.paper-raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.composer}"
    padding: "7px 7px 7px 16px"
---

> **历史档案**：本文是旧 `glass` 工作台设计稿的冻结副本，仅用于追溯，不代表当前桌面。当前设计见 [DESIGN.md](../../DESIGN.md)，现行操作说明见 [desktop-workspace.md](./desktop-workspace.md)。

# Design System: Voidia 工作台

## Overview

**Creative North Star: "作战室里的纸质飞行仪表"**

当前 `glass` / `workbench` 是一套编辑式构成主义工作台：暖纸底、炭黑目录柱、信号红楔形与极重无衬线大字。它不是把九块仪表做成九张平均卡片，而是把任务阶段、证据与下一步动作排成一张非对称的战术海报。左侧 01–09 目录柱是阅读顺序，主舞台是“当前判断”，右侧伴随对话是持续可用的旁路，而不是产品的主角。

系统自称 “Voidia 瑞士主义 × 构成主义先锋双人格工作台（Editorial Layout + Kinetic Motion）”。Voidia 态使用暖色纸面；`body[data-view="priestess"]` 切到近黑背景与暖白文字，同一套令牌换成夜间的陪伴态。两者的关系由令牌覆盖实现，不是两套 CSS。

**Key Characteristics:**

- 高密度、左对齐、强层级：小标签与巨大标题并置，13px 正文承载操作信息。
- 唯一热色：信号红用于当前导航项、主按钮、实时代理状态与关键数字；琥珀只作第二级状态。
- 非对称切角而非统一圆角：卡片 `18px 4px 18px 4px`，主按钮零圆角加右向楔形切角，胶囊用于可切换的状态。
- 纸张纹理 + 炭黑块面：大面积留白，但标题栏、rails 与 telemetry 带形成硬边。
- 动效集中在切换、按压与入场：`--ease` 是主平滑曲线，`--spring` 只负责小跳弹；所有动效都需服从 `prefers-reduced-motion`。

## Colors

暖纸中性色承载 90% 的界面；信号红只占少量面积，却始终标记“当前 / 待决 / 需要你”。Voidia 基础令牌位于 `renderer/workbench/workbench.css` 的 `:root`，普瑞赛斯态由 `body[data-view="priestess"]` 重新映射 `--bg-0` / `--surface` / `--ink-0` 等变量。

### Primary

- **Signal Red** (`#d92b2b`): 当前目录项的楔形底、主按钮、等待中的回合点、关键批注。它不用于大面积背景。
- **Amber Accent** (`#e3a018`): 序号、待验收/提醒、次级强调；与红同时出现时面积更小。

### Neutral

- **Ink** (`#141311`): 标题、正文主色、深色目录柱与遥测带。
- **Ink Soft** (`#444039`): 次级正文与控件文字。
- **Ink Muted** (`#7a7368`): 说明、时间戳、不可用状态。
- **Paper** (`#f2efe7`): 主画布。
- **Paper Raised** (`#fbfaf5`): 卡片、对话舱、输入框。
- **Paper Soft** (`#eae4d7`): 卡片内嵌、胶囊按下前的底。
- **Paper Inset** (`#e0d9ca`): 更深一层的凹面与标签底。
- **Night** (`#12100f`) / **Night Raised** (`#181412`): 普瑞赛斯态背景与面块。

### Semantic

- **OK** (`#0e7a4e`), **Warn** (`#b36600`), **Orange** (`#c94712`), **Danger** (`#c81e1e`) 分别对应已连接/就绪、待验收/等待、受阻、危险操作。文字与状态点配对使用，不能只靠颜色区分。

## Typography

**Display / Body:** `Helvetica Neue`, `Segoe UI Variable Display`, `Microsoft YaHei UI`, `PingFang SC`, sans-serif。展示与标题使用 800–900 字重；正文 13px、行高 1.55；长文阅读使用 1.72。
**Label / Mono:** `JetBrains Mono`, `Cascadia Code`, `Consolas`, monospace。用于大写英文副题、时间、计数、键位提示、机器可读值；字号 9.5–12px、字距 0.04–0.22em。

### Hierarchy

- **Display**: H1 30px / 900 / -0.03em；`boot` 首屏大字可达 68px，属于一次性仪式，不用于日常标题。
- **Title**: 卡片头 14.5–15px / 900；面板标题靠字号和红色小副题形成对比。
- **Body**: 13px / 400 / 1.55；对话正文 13px / 1.72。
- **Label**: 10.5px mono / 800 / 0.08em，全大写英文副题常用 0.22em。
- **Metric**: 数字用 mono / 800，表格数字与对齐值不允许跳动。

## Layout

- 标题栏 44px（`--tb-h`），左侧红色品牌块带斜切尾；中间是人格切换与任务胶囊；右侧是连接、阶段、模型、档位与时钟。
- 主体 `.shell` 是 `var(--rail-w) minmax(0, 1fr) 6px var(--comp-w)` 的四列网格：目录柱 / 主舞台 / 可拖拽分栏条 / 伴随对话舱。
- 目录柱 136px，可折叠为 58px 图标轨；九个面板使用 `01`–`09` 的等宽序号、线性图标与右侧容量徽标。
- 对话舱宽度 `clamp(490px, 46vw, 760px)`，可拖拽；主舞台和对话舱之间保留 6px 的命中区。
- 主舞台内边距约 24px、标题区 18px 上边距；卡片之间 16px 间隙。卡片按 12 栏网格取 `span 6 / 7 / 5`，不是 `auto-fit` 均分。
- 主舞台是容器查询上下文；当它窄于 660px 时 12 栏卡片退为单列。
- 固定壳层 `height: 100vh`，内容在 `.panel` / `.stream` 内部滚动，不让整页滚动。

## Elevation & Depth

不是软阴影卡片体系。层级先靠面块明度、1px hairline 与硬边对比建立：

- **Hairline**: `--rule` = `rgba(20, 19, 17, 0.14)`；更深的结构线用 `--rule-heavy` (`#141311`)。
- **Card**: `box-shadow: 0 1px 0 var(--rule)`；hover 才抬到 `0 10px 26px rgba(20, 19, 17, 0.08)`，只抬 2px。
- **Focus**: composer focus-within 用 `0 0 0 3px var(--accent-tint)` 加红色边框；这是必须可见的焦点，不是装饰。
- **Overlay**: 抽屉/弹层用 `0 24px 64px rgba(20, 19, 17, 0.28)` 等深阴影 + scrim `rgba(20, 19, 17, 0.42)`；不把阴影撒在每个小卡上。
- **Depth in the dark（普瑞赛斯）**: 深色面的边界主要靠 `rgba(242,235,224,0.13)` 细线与红色强调，不引入第二种发光色。

## Shapes

形状承担层级，不是统一的“圆角随意”：卡片与消息用双轴不对称切角，按钮/标签按角色分圆与硬楔。

- 卡片 `18px 4px 18px 4px`；服务端消息 `2px 18px 18px 18px` 泡泡；空态 `24px 4px 24px 4px`。
- 主按钮 `border-radius: 0` + `clip-path: polygon(0 0, calc(100% - 10px) 0, 100% 50%, calc(100% - 10px) 100%, 0 100%)` 形成向右的箭头楔形；次按钮与 chip 为 99px 胶囊。
- 目录激活项也用向右楔形、hover 时从 10px 提到 15px 的左内边；这是一处可识别的手势语言。
- 圆形用于头像、发送键、仅图标的 ghost button；不要给标题块加圆角。
- 线宽：结构分隔 1px，强调分隔 1.5–2px，红色条不单独用作单边装饰。

## Components

### Primary Button / 次按钮

主按钮红底白字，`padding: 6px 20px 6px 14px`，hover 变炭黑并右移 3px，内部有一道 110° 光扫；active `scale(0.95)`。次按钮为 paper-soft 胶囊，hover 反相。危险操作用 `--danger` 或 danger-ghost，不改用红色主按钮冒充。

### Status Chips

顶部状态 chip 是 `4px 10px` 的 paper 胶囊，前缀 6px 圆点；连接中/运行中用脉冲点（步骤动画），待审批用琥珀底，断线/阻塞用 danger。状态只能由实际数据驱动，不预设“正常”。

### Task / Evidence Cards

卡片 `18px 20px` 内边距、不对称切角、右上暗编号水印（不抢正文）。标题使用 900 字重，正文说明与下一步紧跟；卡片内不出现整排同权按钮。数字和状态表用 mono。

### Companion / Composer

右侧对话舱是独立纸张面：头部含头像、`Voidia` 名字、会话号；消息有明确的 user（深底、右对齐、18px 圆角泡）与 assistant（纸底、左红线、18px 切角）身份。composer 是 26px 圆角、70% 以上宽度的大输入框；发送键为 36px 红圆，hover 旋转 −14°。

### Navigation Rail

深炭底，编号 mono 琥珀，标签 12.5px/800；激活项信号红楔形探出到主舞台。带未读数量用 17px 圆形/胶囊徽标。折叠为 58px 后仍保留每个图标的可达名称。

### Boot / 开场

一次性仪式：Canvas 几何环 + 粒子矩阵、`Voidia` 字符解码、四步自检、进度 00–100。它只出现一次、点击/Esc 可跳过；不能挡住恢复现场。

## Do's and Don'ts

### Do:

- **Do** 保持“状态先于对话”：先给可读的阶段、证据、唯一主动作，再给解释性文字。
- **Do** 用 `--accent` 只标记当前/待决的关键位置；在同一屏内限制红色面积。
- **Do** 让按钮、chip、每个可交互元素有 hover / focus-visible / active / disabled 状态，并保留 32px 以上命中区（常用操作 36–44px）。
- **Do** 用 mono 对齐时间、数量、任务号和模型参数；用 `tabular-nums` 防跳动。
- **Do** 保留 `prefers-reduced-motion` 下的静态等价反馈，保留键盘快捷键与可见焦点。
- **Do** 用数据和对象命名（任务号、会话号、链路、`pending`/`blocked`），不用装饰性的空文案。

### Don't:

- **Don't** 把九个状态面板推平成九张同权圆角卡片；每屏先选一个主角。
- **Don't** 在正文里堆 emoji、彩色标签或渐变光晕；状态由点 + 文字 + 语义色组成。
- **Don't** 让主舞台退化成纯聊天记录；确定性直操和对话是两条不同通道。
- **Don't** 去掉危险/审批/停止/验收的可达性来换“清爽”；这些是产品本身。
- **Don't** 用统一的大圆角和柔和阴影把所有面块磨平；本系统的辨识来自硬边、非对称切角与纸面。
- **Don't** 把普瑞赛斯态当第二套主题硬编码；它只覆盖令牌，不改组件结构。
