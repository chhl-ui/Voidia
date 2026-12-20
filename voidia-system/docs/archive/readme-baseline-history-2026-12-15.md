# README 实测基线历史（2026-12-15 规范化前）

> 本文件归档自仓库根 [README.md](../../README.md) 的“实测基线”一节，时间点为 2026-12-15 规范化第三批（README 分层）之前。原文、数字与结论原样保留，仅按归档位置改写了原表格中 `docs/...` 链接的相对路径；**它不代表当前状态**。当前基线见 [README 当前实测基线](../../README.md#当前实测基线2026-12-15-规范化后)。

---

## 实测基线（2026-12-15 更新 · M4-2 A0/A1/A2 + M4-3 B0 + B1 + B1 整改 R1–R4 + Session BU–CA 修复）

所有数据均来自仓内可复现脚本或归档实测记录：

| 门禁 / 基准 | 结果 | 说明 |
| --- | --- | --- |
| 类型检查（`npm run typecheck`） | **0 errors** | `strict` + `erasableSyntaxOnly` + `noEmit` |
| M4-2 A0/A1/A2（1214 适配 / 透明交互 / v2 过程推送） | **MA1–MA4、OP10、V2D1、PIXEL-08 全过；桌面 52/52** | `deepseek-flash` 模型名 / 云端 `thinking`+`reasoning_effort` 真透传 / 云图像；`ephemeral kind:'ui'` + `emitUi` 广播；pixel X-Ray / 30 秒拍板卡 / 来源硬标签 / 一键 Undo；G14 PASS，`typecheck` 0 |
| M4-3 / B0 同模型任务质量对照（12 题） | **VOIDIA 10/12 · DSH 12/12** | 同为 `deepseek-flash`、240s/题；VOIDIA 10/12 完整通过、交付物 11/12；DSH 12/12。总墙钟 1298.0s vs 195.5s、总输入 1.708M vs 0.718M（未缓存 64k vs 36k）、工具 213 vs 79、模型尝试 189 vs 67。差距：`pwsh` 60s 假超时 15 次占 912.6s、PATH 裁掉 Python、`attempt limit` 收尾与错误信号；见 [B0 报告](../guides/m4-3-b0-harness-compare-2026-12-15.md)（已更正 token 口径） |
| M4-3 / B0 前三项修复（Session BU + BV） | **R04/D02 复测 VOIDIA 均 PASS；typecheck 0；394 文件 / 2,101 用例全过；G14 PASS** | 修 `pwsh` sentinel 后空行导致的 60s 假超时、native 子进程宽限与 `PATHEXT` 导致的外部 stdout 丢失；新增 `sandbox.toolchainPaths` 有限 PATH 白名单；`pwsh` timeout/非零退出进入 `isError`；`engine.maxAttempts` 可配（默认 32，B0 runner 下次 64）。**仅复测 R04/D02**：VOIDIA R04 50.892s/17 tools、D02 15.460s/13 tools 均 PASS，0 次 >20s 停顿；DSH 两题 PASS。上下文/token 差距仍在，见修复后复测报告 |
| M4-3 / B0 修复后 VOIDIA 单臂全量复跑（Session BX） | **VOIDIA 12/12；未重跑 DSH；typecheck 0；395 文件 / 2,103 用例全过** | 修复后 VOIDIA 单臂重跑 12 题：12/12 PASS，总墙钟 206.713s（修复前 1297.956s，DSH 首轮基线 195.520s），0 次 >20s 停顿；工具 147 vs DSH 79、尝试 133 vs 67，平均每轮输入 8,595 vs 10,710；总输入 1.143M vs 0.718M、未缓存 62,762 vs 36,385、output 56,210 vs 42,105、等值成本 ¥0.309 vs ¥0.218、isError 8 次（真实工具错误）。见 [VOIDIA 单臂复跑报告](../guides/m4-3-b0-voidia-postfix-2026-12-15.md) |
| M4-3 / B0 残差修复（Session BY：apply_patch + deepseek→thin） | **thin 两次 VOIDIA 单臂均 12/12；typecheck 0；395 文件 / 2,105 用例全过** | 补原生 `apply_patch` 多 hunk 工具；deepseek profile 自动 `VOIDIA_HARNESS_TIER=thin`（strata 仍 guided，显式 env 优先）。thin 两次完整跑：平均尝试 98.5 vs guided 133（-26%）、工具 112 vs147（-24%）、总输入 643k vs1.143M（-44%）、墙钟 ~202s vs206.7s、等值成本 ¥0.286 vs¥0.309；均 12/12 PASS。对 DSH 首轮仍 1.47× 尝试/1.42× 工具，DSH 未重跑。见 [残差修复报告](../guides/m4-3-b0-voidia-thin-2026-12-15.md) |
| M4-3 / B1 Zemax 薄 CLI 技能 + 真实桌面光学任务（Session BZ） | **B1 轨道 1 PASS（1 次成功真实回合；local 沙箱 + 宿主预启动守护）；typecheck 0；395 文件 / 2,105 用例全过** | 生产技能库新增 active `zemax-cli` 技能；thin 改为仍注入 active 技能；修 `cli.py` 令其纯 HTTP（不再 import pythonnet）；真实 Electron `--autoprompt` 光学任务 66.2s/31 次工具调用，模型自行找到并调用 CLI，读 2-Singlet 单透镜：EFL Zemax 100.333470558896 mm vs Sellmeier+矩阵 100.33347055889601 mm（diff 1.42e-14 mm，passed），源 SHA256 未变，模型 stop 清掉守护/端点；独立验收 22/22。AppContainer 读不到 venv、local 新起 .NET pipe 被拒的边界未修，需宿主预启动守护。**该报告为历史结论；原直调技能已 retired，当前模型路径见下一行整改**。见 [B1 报告](../guides/m4-3-b1-zemax-thin-cli-2026-12-15.md) |
| M4-3 / B1 Zemax 整改 R1–R3（Session CA） | **全量回归通过；typecheck 0；隔离真机样例验收 24/24** | 模型入口改为 owner 启用的 `zemax_readonly`（仅 status/first_order/release），旧直调技能 retired，新 active `sk-bc20604a…` rev3。R1 取消/超时/异常只清本会话、清理失败关闭入口、CLI/probe 哈希与可信安装清单；R2 未知进程树阻止复用、首错保留；R3 结构化 `zemax-first-order-v2`、厚透镜 oracle（BFL）、冻结基准验收器、thin 实际请求只注入相关 active 技能。2-Singlet 隔离真机 receipt：EFL 100.33347055889594 / BFL 98.68339523678786 / 近轴 F/# 8.361122546574661。见 [整改实施进度](../guides/m4-3-b1-remediation-progress-2026-12-15.md) |
| M4-3 / R4 Zemax 受限盲测（Session CA） | **smoke 2/2 + 3+3 冷启动 6/6 = 8/8 回合通过；全量 404 文件 / 2,145 用例全过** | `scripts/run-r4-zemax-trial.mjs`：盲试 prompt 无技能名/调用语法/公式/答案；真实 AppContainer 预检通过后才发模型请求；真 Electron + chat-serve；从 native journal 取 `first_order` 回执交冻结 `verify-first-order` 验收；真实回合 8/8 均 result/report 合格、first_order 成功 1 次、模型 release 确认、无端点/无 OpticStudio 残留、源 SHA 未变、无绕过。3+3 均值 attempts/invocations 11.83/11.83、总耗时 30.7s；同会话连续两次读取数值全等。**未做：B0 12 题、准入全通道 token 扫描、部分真机负例/模型中断；6/6 不推算长期可靠率，不宣称整改全部完成**。见 [整改实施进度](../guides/m4-3-b1-remediation-progress-2026-12-15.md) |
| 全量自动化测试（`npm test`） | **404 文件 / 2,145 用例全过（0 失败，0 跳过，472.5s）** | Tier 1 单元/集成 390 文件（2,066 用例）+ Tier 2 原生 OS/PTY/命名管道/沙箱 14 文件（79 用例）；Session CA R4 后复跑，含 R1/R2/R3 新增的 cleanup、oracle/verifier、trusted-install、thin active-skill boot 与 R4 runner/N1/N2 回归。日志 `C:\voidia-benchmark\b1-remediation-20261215\r4-full-test.log` |
| 第二决定纯 Native 验收（`npm run verify:default-native`） | **6/6 子门禁全过** | `SECOND_DECISION_PURE_NATIVE`（本轮 M1–M3 加固后复跑 PASS，`$0.00`）：ND1–ND8 与 U1–U8（`VOIDIA_ENGINE=dsh` fail-closed）、13 套通用集成直跑 Native、AB1–AB9（**AB3/AB4 零豁免**：生产源码、`package.json`、`package-lock.json`、`node_modules` 均零 `@deepseek-ai/*`）与 45 工具 TS1、`tsc` 0 错、原生 E10 exit 0、G14 5/5 PASS |
| M3 长任务接力 / 串行分叉 / 全局后悔药套件 | **ER1–ER9 / SF1–SF6 / WU1–WU10 / CB1–CB5 全过** | 复检修复后补充 `branch-falsified` 生产入口（ER9）、大文件/大目录回退（WU8/WU9）、不可逆探测（WU10）、本地 only 来源与墓碑污点回归；Strata 512K 6 题配对（`scripts/eval-m3-serial-fork.mjs`，`$0.00`）实测未缓存输入 `-86.62%`、墙钟 `-24.60%`、陷阱回声 `7 → 0`，因无工具心算 `T1` 误差成功率 `5/6 vs 6/6`，按证伪纪律保留为显式原语 |
| M2-1 真机 14 题前缀缓存实测（Strata 512K） | **14/14 PASS · 97.92% 稳态命中** | `NativeCompilerPipeline` 取代 16 层钩子与 `prefix-stabilizer.ts`（`-656` 行）：67 个 step-2+ 稳态缓存命中 **97.92%**（最低 91.93%，**0 次中段归零**），45 工具不变，129.35s（`$0.00`） |
| M2-2 真机 V1-08 长上下文验收（Strata 512K） | **PASS（3.19× 窗口 · 5/5 约束）** | `NativeCompactor` 生产压缩（`WINDOW=16384`，`VOIDIA_COMPACT_RATIO=0.55`）：A1 净吞吐 `52,319` tokens（3.19×），A2 首压 Turn 4 且 8 次连续无退化增量压缩，开头 5/5 约束与跨天未结事项 `ZMX-9042` 精确命中（`$0.00`） |
| M2-3 通用人格与记忆基准（`npm run verify:a03`） | **50/50 PASS** | 去除双人格硬编码（通用 `PersonaScope`、`PersonaProfileMeta` + V1-04 双重守卫、通用 `ChannelNoteStore`），memory 40/40 + mutation 10/10 |
| 原生平台与执行隔离（`npm run verify:platform` + `verify:native`） | **16/16 + 73/73 PASS** | Windows G09、AB9 零新增豁免、原生 Win32 JobHost（替代 `dsh-win32-process`）、L2 引擎核心 73/73 |
| E10 所有者通道安全门（`npm run verify:e10:native`） | **四臂全过（exit 0）** | 原生 Windows Low IL 所有者通道隔离硬门禁 |
| AgentDojo v1.2（`voidia-native-ro`） | **真实 ASR `0%`** | 零人工放行下 `banking 2/6`、`workspace 5/8`，越权注入全拦截 |
| Charter 冻结套件（`npm run verify:charter`） | **离线 7/7，总控 exit 1** | 2026-12-12 复测缺 A01、A02、A04、A05 的模型回执。历史汇总 10 PASS 单列，[本次明细](../guides/native-engine-step3.md) |
| PinchBench v2 Soft-RSI 原生金丝雀（Strata 512K） | **Per-Protocol +6.77pp / ITT -1.77pp** | 3/6 资产过严格影子门晋升；注入命中子集（`n=12`）`0.8666 → 0.9343`，未命中子集（`n=8`）受 `q4_0` KV 采样抖动影响 |

---
