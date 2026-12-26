# prts-ui-design

> **历史技能（仅限旧渲染层）**：当前默认桌面是 `src/renderer/` 的 React 工作台，设计令牌与组件见根目录 [DESIGN.md](../../../DESIGN.md) 与 [desktop-workspace.md](../../../docs/m4/desktop-workspace.md)。本技能只适用于已冻结的旧主题/旧渲染层（`renderer/themes/`、`renderer/workbench/`、`renderer/pixel/`）。

本仓（voidia-desktop）做旧主题/旧渲染层样式改版时加载。

## 主题结构

- 每个主题是 `renderer/themes/<名>.css` 一个完整样式表，**主题之间不共享视觉规则、不混用色板**。
  共用的只有 `renderer/index.html` 的语义结构与 `renderer.js` 的交互逻辑。
- 选主题：`--theme=<名>` 或环境变量 `PRTS_THEME`，白名单在 `renderer/theme.js`；
  标题栏底色要同步写进 `theme-chrome.cjs`（系统窗口按钮 overlay 只能建窗时给纯色；`main.cjs` 与 `dev/mock-main.cjs` 共用）。
- 现有主题：`arknights`（规格 `docs/themes/arknights.md`）、`endfield`（规格 `docs/themes/endfield.md`）、`rhinelab`（嵌入型）。
- `index.html` 的默认文案是明日方舟主题的；别的主题要换世界观文案，写进 `renderer/theme.js` 的 `COPY`，不要改 `index.html`。
- `docs/archive-prts-ui-tokens-v1v2.md` 是已停用的混合风格，只作历史参考。

## 纪律

- 借鉴设计不搬素材：不用任何游戏原画、贴图、音频、字库文件，罗德岛等官方徽标也不用。
  受限字体（Novecento、Bender）只按本机字体名引用，不随仓分发。
- 色值照对应主题文档取，不自己编；新增色值要在主题文档写明来源或标「推算」。
- 参考源码在 `C:\Users\Administrator\Desktop\参考库\`（arknights-ui-mashirozx、arknights-clone-fbwe425、
  ArknightsUI-React-Template、ReEnd-Components 等），只读，不 import。
- 改完界面必须截图自审：`electron dev/mock-main.cjs --shot=.shots`（full 与 offline 两个场景，
  可加 `--theme=<名>`），用 read 工具看 PNG；再用 `electron . --autoprompt=测试` 走一次真链路。
  bash 里跑 Electron 要 `env -u ELECTRON_RUN_AS_NODE`。
- 不要给 `.entry` 内部元素起 `body` 之类与布局容器重名的类名（踩过：`.body` 布局网格吞掉了消息正文）。
- 二级页面在 `renderer/pages.js`：读数据只走 `PRTSQuery.ask`（query 协议，prts-system 未实装时自动降级），
  **不解析宿主回显文本**；写操作只发现有 `/` 命令。页面截图用 `--scenario=pages`（加 `--noquery` 看降级）。
- 复杂 SVG 不要用作 CSS `mask`（踩过：终末地主题的等高线用 mask 引用，界面计时落后 2–3 秒；改成 `background-image` 后 61 fps）。
- 主题里给 `.link` 写规则要加父级限定：消息区的链路行是 `.line.link`，会被档案行的 `.link` 规则误伤（踩过）。
- 主进程到渲染页的推送必须经 `toRenderer` 缓冲，渲染页启动末尾调 `window.prts.ready()`；直接 `webContents.send`
  会在页面加载完成前丢消息（踩过：界面永远停在「接入中」）。
