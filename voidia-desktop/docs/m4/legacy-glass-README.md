# voidia-desktop

> **历史档案**：本页是旧 `glass` 工作台 README 的冻结副本，仅用于追溯，不代表当前桌面。当前桌面是 `src/renderer/` 的 React 工作台，见 [desktop-workspace.md](./desktop-workspace.md)、[DESIGN.md](../../DESIGN.md) 与 [PRODUCT.md](../../PRODUCT.md)。

空想（Voidia）桌面终端。Electron 壳，主进程经 Windows 命名管道
连 `voidia-system` 的 `chat:serve` 所有者通道——UI 不 import 受保护核心任何内部实现，
只依赖管道协议（契约抄在 `pipe-client.cjs` 头注释，与
`voidia-system/src/runtime/owner-protocol.ts` 对齐）。

## 启动

```cmd
C:\prts-desktop\voidia-desktop.cmd
```

serve 未运行时脚本会自动在新窗口拉起 `npm run chat:serve`（按 endpoint 里的 pid 探活，残留的 endpoint 文件不会误判）。
脚本必须保持 ASCII + CRLF（`.gitattributes` 已固定），cmd.exe 按 GBK 解析，写中文会让标签错位。

## 主题与工作台形态

```cmd
voidia-desktop.cmd                                         :: 默认：glass（玻璃盒工作台）
voidia-desktop.cmd --theme=endfield                        :: 启动脚本会把参数原样传给 Electron
node_modules\.bin\electron.cmd . --theme=arknights       :: 或 set VOIDIA_THEME=arknights
```

- `glass`（默认，位于 `renderer/workbench/`）：**玻璃盒工作台（ADR-14）**。左侧九大状态面板（总览 / 任务 / 记忆与意图 / 主动性与普瑞赛斯留言 / 演进资产 / 物理设备数字孪生 / 可露希尔哨兵 / 会话与运行控制 / 探索与协作）+ 右侧伴随对话栏。
  - **状态先于对话**：任务阶段切换、记忆永久钉住、专注静默、人格切换、留言解锁、资产审批/回滚、高危设备确认令牌、安全态复位与探索分支引导/剪枝/晋升/动作卡续跑均走 `owner/mutate` 确定性直操（固定 `owner` actor，0 Token 即时落库），经 `state/patch` 增量同步并排入 `[owner-ui]` 回执。
  - **双人格自适应视图**：Voidia 态默认三栏战术玻璃工作台；切入普瑞赛斯态柔化为居中沉浸对话 + 顶部任务胶囊（点击胶囊或按快捷键以玻璃抽屉呼出完整面板）。
  - **开场序列**：Canvas 几何环与粒子矩阵 + 字符矩阵解码 + 四步核心自检与命名管道真实状态联动（点击或 `Esc` 可跳过）。
  - **快捷键**：`Ctrl+1..9` 切换九大面板、`Ctrl+Shift+P` 切换人格视图、`F5` 刷新、`Y/N` 审批、`Esc` 关闭浮层或抽屉；点击面板中的「引用」可将对象钉入下一条对话（Object Pinning）。

保留旧版终端样式表（`renderer/themes/<名>.css`，互不混用）：

| 主题 | 样子 | 规格 |
|---|---|---|
| `glass` | 玻璃盒工作台（默认）：双人格自适应磨砂工作台 + 确定性直操面板 | `renderer/workbench/` |
| `arknights` | 明日方舟首页式：浅色磁贴、宋体大标题、右侧透视菜单 | `docs/themes/arknights.md` |
| `endfield` | 终末地式：纸面与墨、单一明黄、切角按钮、左侧导航竖条 | `docs/themes/endfield.md` |
| `rhinelab` | 嵌入 RhineLabUI 应用 | `renderer/themes/rhinelab.css` 头注释 |

标题栏底色登记在 `theme-chrome.cjs`；主题专属文案（开机三行等）在 `renderer/theme.js` 的 `COPY`。

`arknights` 想要完整字形：自行安装 Novecento Sans Wide 与 Bender（仅限桌面使用的许可，不随仓分发），未安装时回落到 Bahnschrift。
`endfield` 用的 Saira 是 OFL 字体，已随主题目录分发。

手动方式（调试用）：

```cmd
rem 终端 1：起服务端
cd C:\prts-system
set VOIDIA_DATA_ROOT=C:\prts-data && set VOIDIA_WORKSPACE=C:\prts-workspace && ^
set VOIDIA_CONFIG=C:\prts-system\config\prts.yml && set VOIDIA_SANDBOX_BACKEND=appcontainer
npm run chat:serve

rem 终端 2：起 UI
cd C:\prts-desktop
node_modules\.bin\electron.cmd .
```

## 验证

```cmd
npm run smoke                                  :: 纯 node 层协议冒烟（不开窗）
node_modules\.bin\electron.cmd . --autoprompt=测试   :: Electron 内真链路验证（开窗发一条自动退出）
```

## 界面预览（不连服务端）

```cmd
npm run preview                                                           :: 开窗，玻璃盒模拟推送/query/mutate，可手动交互
node_modules\.bin\electron.cmd dev\mock-main.cjs --shot=.shots            :: 玻璃盒巡检（开场/总览/任务/主动性/设备/普瑞赛斯）6 张 PNG
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=arknights --shot=.shots :: 旧版主题预览截图
node_modules\.bin\electron.cmd dev\mock-main.cjs --scenario=offline --shot=.shots :: 服务端不在线时的表现
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=arknights --scenario=pages --shot=.shots   :: 旧版二级页面预览
node_modules\.bin\electron.cmd dev\mock-main.cjs --theme=arknights --scenario=pages --noquery --shot=.shots :: 模拟当前未实装 query 的服务端
node_modules\.bin\electron.cmd . --shot=.shots\real.png :: 连真服务端，就绪 4.5s 后截图退出（独立 userData，不抢单实例锁）
```

`dev/fake-serve.cjs <数据根>` 是「连上即推」的假服务端，用来复现渲染页晚于连接就绪的时序。

在 IDE 终端里跑 Electron 前要清掉 `ELECTRON_RUN_AS_NODE`（设成空串不算清掉，bash 用 `env -u ELECTRON_RUN_AS_NODE`）。
预览也接受 `--theme=<名>`。

## 二级页面（任务 / 会话 / 记忆 / 意图）

首页右侧磁贴打开独立页面，首页模糊后退、页面放大收拢进入；`返回` 或 `Esc` 回首页，对话状态不丢。

- **读**：走只读查询协议 `{type:'query'}`，**voidia-system 已实装**（`src/runtime/owner-query.ts`，
  `a39a545`）。字段形状以 `pipe-client.cjs` 头注释与 `voidia-system/src/runtime/owner-protocol.ts`
  为准。
  实装前的老服务端回 `error{bad-request}`，桌面端吞掉并显示说明 + 「在终端执行 /tasks」入口；
  要直连管道验一次用 `dev/probe-query.cjs <endpoint> [what]`，消息形状见该文件头。
- **写**：全部发现有 `/` 命令（`/accept` `/cancel` `/task-approve` `/switch` `/forget-session` `/forget` `/correct` `/intent cancel`），
  删除类先跑不带 `--yes` 的计划、在确认带里给你看过再执行。回显照常进消息区，同时显示在页面右下角。
- 任务页的「驳回」只对本会话绑定的任务出现：`/reject` 目前不接受 taskId。

## 交互

- `Enter` 发送，`Shift+Enter` 换行；输入框为空或光标在开头时 `↑`/`↓` 翻历史
- 输入 `/` 弹命令列表（命令表抄自 `voidia-system/src/cli/chat.ts`），`↑↓` 选择，`Tab`/`Enter` 补全；无参数命令直接发送
- 审批卡出现时 `Y` 允许、`N` 拒绝
- 开机接入后出现「开始唤醒」，点击、`Esc` 或稍候自动进入；连接状态在档案行，断线重试原因写进消息区
- 右侧磁贴：沙箱三档、任务、会话、意图、新会话直接发送；「记忆」只把 `/memory ` 填进输入框等你补检索词
- VOICE 框显示 Voidia 最近一句播报（宿主回显首行 / 链路变化 / 审批）
- 消息区上翻时不抢滚动，有新内容时出现「有新消息」按钮

## 现状边界

- 工具活动经 `type:'tool'` push 渲染成流水行（call→result 按 callId 配对改色）；detail 是截断参数或错误摘要
- 侧栏是 `/sandbox`、`/tasks` 等 owner 命令的快捷按钮——本来就走 prompt 通道，回显以 host 文本到达；档位 chip 从回显文本解析，协议还没有结构化状态查询
- 服务端只推 `idle`/`awaiting-approval`，「运行中」是客户端推断（发出对话或收到 delta/工具活动 → 运行中，`turn-end` → 待命）
- `type:'link'` 是主进程发给渲染进程的本地推送（`up`/`retry`/`down`），不属于管道协议
- 服务端单客户端：本 UI 与 `chat:remote` 同时只能连一个；被占用时标题显示「被占用」并按 1–5s 退避重试。桌面端本身单实例，重复启动只会把已有窗口提前
- 主进程连接通常早于渲染页加载完成：推送先缓冲，渲染页发 `voidia:ready` 后补发
- 窄窗（< 900px）收起右侧磁贴，二级页面暂时只能经 `/` 命令在终端里看
- 审批请求以卡片形式弹出，「允许本次/拒绝」经 `approval.answer` 回传 callId
