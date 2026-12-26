# PRTS UI 设计 Token（蒸馏版）

> **已停用（2026-11-06）**：v1/v2 是「PRTS 终端 × 终末地」混合风格，博士判定不符合明日方舟美术风格，
> 且要求两套主题分开。它对应的旧主题规格见 `docs/themes/arknights.md` 与 `docs/themes/endfield.md`（同样仅属旧渲染层历史档案）；
> 当前 React 工作台的设计见 [DESIGN.md](../DESIGN.md)。本文的终末地来源（§7）
> 留给日后单独的终末地主题参考，色板与签名元素不再用于任何现行主题。

提炼自参考库三个归档，供本仓 UI 改版直接取用。**借鉴设计，不复制素材**——
不含任何游戏原画/音频/字库文件，全部是 CSS 数值与构成手法。

来源（固定 commit，目录 `C:\Users\Administrator\Desktop\参考库\`）：

| 来源 | commit | 许可 | 取了什么 |
|---|---|---|---|
| `QinpanWan/dsh-skin-prts` | `c135e52` | CC BY-SA 4.0 | **全套色板 + 签名元素 CSS 手法**（权威规格，照其自称的 design-concept-revised.md v2） |
| `lzx1523/prts-suite` | `0f4fcc8` | 见仓内 LICENSE | 环境层元素清单（数据网格/粒子/光标/开机动画） |
| `Cromemadnd/ArknightsUI-React-Template` | `302c1f0` | MIT（注意第三方素材） | 字体选型参考 |

> 许可注意：CC BY-SA 要求同许可共享——我们只取设计参数不取代码资产，落到自有实现上；
> 若日后整段搬运 CSS，需评估 SA 义务。两仓均为粉丝同人作品，禁止搬游戏原生素材。

## 1. 设计语言一句话

**深色工业终端 / 航空控制台**：直角矩形面板、半透明深灰底、硬偏移阴影、
青色强调色只在「激活/可进入/高优先级」出现，装饰仅扫描线与菱形，无圆角、无渐变堆叠、无模糊。

## 2. 色板（暗色主题，本仓当前形态直接对应）

```
层级底  bg0 #07080A  bg1 #0C0F12  bg2 #111519  bg3 #181D22  bg4 #242629
面板    panel rgba(25,27,29,.82)   panel-solid #242629
品牌暗红棕  deep #211516  brown #3A211F  rust #5A302B   （侧栏激活底/用户气泡结构边）
文字    t1 #F2F1EC  t2 #C5C9CC  t3 #858D94  t4 #555E66
强调青  cyan #11AFCF  hi #1DE1E9  dark #0A7F9B          （仅激活/高优先级/焦点）
辅助蓝  blue #6CA9D9                                    （思考/次级信息）
状态    success #61D9D0  warning #FF5A19  error #D82432  neutral #8A959D
边线    base #3A4142  dim #20272C  light #73797A  brand #4A2927  cyan #17B7CF  focus #9CEFE0
辉光    cyan #11AFCF40  blue #6CA9D933  error #D8243240
扫描线  #9CEFE02A
```

prts-suite 的深青变体（`#2a3550`/`#7fd3e8`/`#45d6c8`/`#FFCE3A`）是「信息之海」
另一种解读，更蓝更亮——本仓取 dsh-skin-prts 的工业控制台色系，更接近游戏内
PRTS 终端气质，也与我们现有暗色壳差距最小。

## 3. 签名元素（实现手法都验证过，纯 CSS）

1. **硬阴影**：`box-shadow:5px 6px 0 rgba(0,0,0,.28)`，大件 `7px 8px 0`。无模糊、纯偏移——控制台感的核心。
2. **直角 + 斜切**：`border-radius:0`；右上斜切 `clip-path:polygon(0 0,calc(100% - 12px) 0,100% 12px,100% 100%,0 100%)`（用户气泡 12px、侧栏激活项 9px）。
3. **嵌套菱形身份标 ◇**：14px 方块 `transform:rotate(45deg)`，`border:2px solid cyan` + `box-shadow:inset 0 0 0 2px panel, inset 0 0 0 4px cyan`——双层环效果。放助手消息前。
4. **输入壳上缘扫描线**：`::before` 2px 高渐变条 `linear-gradient(90deg,transparent,scanline,transparent)`，`background-size:240px`，active 相位 2.8s `linear infinite` 从左扫到右，空闲近不可见。
5. **侧栏激活项**：暗红棕底 + `border-left:4px solid cyan` + 右上 9px 斜切。
6. **用户气泡 = 操作员指令卡**：直角 + 右上斜切 + 暗红棕结构边（`border-brand`）+ 实心底。
7. **助手正文 = 终端面板**：`border-left:2px solid cyan` + 半透明 panel 底。
8. **思考块 = COGNITIVE TRACE**：`border-left:2px solid blue` + 蓝 7% 混合底，头行 11px、`letter-spacing:.12em`、全大写、蓝色。
9. **输入壳底部橙条**：`::after` 6px 全宽 `warning #FF5A19`（暗色限定）——唯一的橙色装饰位。
10. **背景巨型字标**：「PRTS」`min(26vw,340px)` 800 重、`letter-spacing:.42em`、opacity .06、cyan text-shadow 辉光，`z-index:0` 压在面板下。
11. **选区/焦点**：`::selection` 青底黑字；`:focus-visible` `outline:2px solid cyan`。
12. **滚动条**：10px 直角，thumb 用 `border:2px solid transparent + background-clip:padding-box` 做内缩。

## 4. 字体

dsh-skin-prts 栈：`"DIN Next","Bahnschrift","Roboto Condensed","Noto Sans SC",sans-serif`——
本机 Windows 自带 Bahnschrift（工业窄体，正合适），Noto Sans SC 免费可内嵌。
ArknightsUI-React-Template 另记思源黑体 CN VF / 8BitOperator / Novecento Wide，
可作标题/数字位补充。**正文等宽场景仍用 Consolas/Cascadia**。

## 5. 环境层元素（prts-suite 清单，可选加料）

45° 漂移数据网格、噪点膜、四角角标、右上 HUD 打字日志、底部编年刻度条、
鼠标光晕/扫描针、多列数据流（`[T+0001] NODE SYNC`、hex 流）向上滚动、
粒子场鼠标扰动、低多边形白手套光标、开机帧动画、8 分钟息屏待机。
——全部客户端装饰，与协议无关，想做时按清单挑，别一次全上。

## 6. 映射到本仓现有结构

| 现有元素 | 套用什么 |
|---|---|
| `.bubble.assistant` | 签名 7（左青线终端面板）+ 签名 3（菱形标） |
| `.bubble.user` | 签名 6（操作员指令卡） |
| 侧栏按钮激活态 | 签名 5（红棕底+青竖线+斜切） |
| 输入区壳 | 签名 4（扫描线）+ 签名 9（橙底条） |
| 审批卡 | error 色板 + 硬阴影 + 直角 |
| 相位灯 | cyan idle / warning running / error awaiting |
| 工具流水行 | t3 灰字 + success/error 着色 |
| 档位 chip | 边框 + 文字用 cyan（edit）/ neutral（view）/ error（full） |

## 7. v2 增补（2026-11-06）：终末地结构语汇 + 交互与动效

新增来源（同在参考库，只读）：

| 来源 | commit | 许可 | 取了什么 |
|---|---|---|---|
| `VBeatDead/ReEnd-Components` | `959fc10` | MIT | 终末地设计系统：黄 `#FFD429`、对角双切 `clip-corner`、角标 `corner-brackets`、菱形状态点、缓动曲线 |
| `sayuriu/endfield` | `c576b7c` | 无 LICENSE（仅阅读，不搬代码） | 官网复刻的转场节奏参考 |
| `anthropics/skills` frontend-design | `ca45fc4` | 见仓内 LICENSE.txt | 方法：动效只给一次编排时刻 + 回应操作的局部动效；错误/空状态写成「怎么办」 |

**色板增补**：`amber #FFD429 / amber-dark #B8961A` 取代 v1 的 `warning #FF5A19`——
暖色只留一个，含义固定为「运行中 / 宿主操作回显 / 警示条」。v1 的输入壳底部橙条随之去掉。
三色分工：青 = 激活/已接入，黄 = 运行/操作，红 = 危险/审批。

**新签名元素**：

13. **对角双切** `--cut-2x`：右上 + 左下 10px，用在 PRTS 正文与审批卡（v1 右上单切留给博士指令卡与侧栏）。
14. **角标**：面板对角两段 2px 青折线；输入壳聚焦时从内收 3px 处弹出到位，空状态卡常驻。
15. **警示条**：审批卡顶 5px 黄黑 45° 斜纹，待审批期间匀速平移，表示「这里要你处理」；只在审批卡出现。
16. **菱形状态点**：工具行左侧 7px 菱形——黄框转动 = 进行中，实心青 = 完成，实心红 = 失败。
17. **40px 数据网格**：`rgba(255,255,255,.025)`，径向蒙版只在中上部可见。

**动效清单**（全部在 `prefers-reduced-motion` 下关闭）：

| 时刻 | 动效 | 触发 |
|---|---|---|
| 启动 | 三重菱形描线 → 标题上浮 → 自检日志逐行 → 等真实接入 → 上下快门分离 → 标题栏/侧栏/消息区/输入壳依次就位 | 主进程 `type:'link'`；连上开闸，连续失败 2 次也开闸并在消息区给出原因与处理方法 |
| 新条目 | 从左向右 `clip-path` 切入 220ms | 每条消息/系统行 |
| 流式输出 | 正文末尾青色块光标闪烁 | 正在追加的 PRTS 正文 |
| 运行中 | 标题栏底边黄色扫描 + 输入壳上缘扫描线 + 相位菱形转动 | 客户端推断 busy（服务端不推 running） |
| 审批 | 卡片自上而下展开 + 警示条平移 | `approval.request` |
| 计数 | 侧栏计数器数字闪青 | 回合结束 / 工具调用 |

缓动：`--ease-out cubic-bezier(.2,.8,.2,1)`，快门 `cubic-bezier(.7,0,.2,1)`。

**字体**：显示 Bahnschrift；正文 Microsoft YaHei UI / Noto Sans SC；等宽 Cascadia Mono / Consolas（均为本机已装，2026-11-06 核对）。
