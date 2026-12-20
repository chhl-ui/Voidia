# M4-3 / B1 R4 · 规范化后剩余验收（2026-12-15）

**结论：R4 剩余验收已在规范化后的 VOIDIA 上完成。** 新跑 B0 12 题 **12/12**；准入全通道 token 扫描 **零命中**；五类真机负例（无授权、错误镜头、启动失败、模型中断、用户已有守护）均通过；smoke **2/2**、3+3 冷启动 **6/6** 重新通过。**R0 的历史证据目录 OS 级访问限制与对外脱敏副本已于 2026-12-16 完成（见 [R0 证据收口报告](m4-3-r0-evidence-closeout-2026-12-16.md)），R0–R4 整改与验收全部收口。** 6/6 是小样本准入，不推算长期可靠率；官方 Terminal-Bench、M5 仍不在本轮。

- 规范化基线：`af7c457`；B0 新批次在它之后立即运行，产品源码即该规范化版本。
- R4 harness 相关提交：`6e01436`（准入门禁与负例路径）、`61e9010`（中断触发修正）、`c69a31c`（spill 回执恢复）；三者只改 `scripts/` 与 `test/scripts/`，**未改 `src/` 产品代码**。
- 最终正例均记录 `git c69a31c`、`dirty=false`；负例运行于 `6e01436` / `61e9010`（同为上述规范化产品代码）。

## R4.1 回归基线

- `npm run typecheck`：0 errors（最终 harness 提交后复跑）。
- `npm run verify:platform`：**22/22 PASS**（19.4s；规范化基线后运行）。
- `npm test` 规范化基线：**410 文件 / 2,160 用例全过，0 失败，0 跳过，453.2s**（日志 `C:\voidia-benchmark\b1-remediation-20261215\normalization-20261215\r4-normalized-full-test.log`）。
- 最终 harness 提交后的全量测试与 docs 检查见文末“最终验证”。

## B0：新开批次 12 题

命令：`node scripts/run-b0-harness-compare.mjs --out=C:/voidia-benchmark/b0-voidia-normalized-r4-20261215 --harness=voidia --workroot=.../work`，题目、提示、模型（deepseek-flash）、240s/题与评分口径沿用冻结 B0；**全新输出目录、未复用旧结果**。

| 指标 | 规范化后新批次 | 上轮 thin 自动档（对照） |
| --- | ---: | ---: |
| 通过 | **12/12** | 12/12 |
| 总墙钟 | **213.040s** | 215.525s |
| 模型尝试 | **97** | 101 |
| 工具调用 | **110** | 113 |
| 总输入（含缓存） | **610,555** | 675,763 |
| 未缓存输入 | **48,763** | 52,787 |
| 缓存命中率 | **92.0%** | 92.2% |
| 输出 tokens | **51,254** | 59,202 |
| 等值成本（CNY） | **¥0.265** | ¥0.302 |
| `isError=true` | 2（均在 R04） | 6 |

逐题：R01 31.1s/13 tools、R02 16.3s/9、R04 38.3s/17、R05 19.4s/14、R06 6.2s/4、R07 27.4s/7、R08 13.9s/6、D01 12.4s/8、D02 14.3s/9、D03 12.8s/5、D04 9.7s/10、D06 11.1s/8，全部 `passed=true`。成本公式沿用 `(未缓存×1 + cache×0.02 + 输出×4)/1e6`，为闲时等值，不是官方账单。

证据：`C:\voidia-benchmark\b0-voidia-normalized-r4-20261215\`（`results\`、`work\`、`summary.json`、控制台日志 `...\normalization-20261215\b0-normalized-console.log`）。

## 准入全通道 token 扫描

实现：`scripts/run-r4-admission-scan.mjs`（包装一轮正常盲测）+ `scripts/lib/r4-admission-scan.mjs`（扫描）+ `scripts/lib/r4-fetch-audit.mjs`（用 `--import` 仅在 chat-serve 进程记录实际 `fetch` 的 URL/方法/body/工具名；**不记录 Authorization 头**）。扫描的 token 候选：

1. 当轮 Zemax daemon 的 **per-session bearer token**（运行中从私有 `endpoint.json` 轮询进内存，运行结束不落盘）；
2. DeepSeek provider key（只允许在出站请求的 Authorization 头；本扫描不捕获该头，也不应出现在请求 body 或任何持久通道）。

哨兵不写进报告；报告仅保留 label、长度、SHA-256 前缀、命中路径与次数。

| 轮次 | 实际请求 | 扫描文件 | 关键通道 | 命中 |
| --- | ---: | ---: | --- | ---: |
| b1 smoke `r4-b1-2-singlet-20261215151234-535718` | 11 | 43 | model-request 1；receipt 10 条；desktop 25；log 4；sqlite 16；export 10；workspace 2；spill 0（该轮无 spill） | **0** |
| r3 smoke `r4-r3-thick-biconvex-20261215151115-a2dd75`（`VOIDIA_SPILL_MAX_INLINE_TOKENS=100`） | 12 | 44 | model-request 1；receipt 10 条；desktop 26；log 4；sqlite 16；export 10；workspace 2；**spill 1** | **0** |

两轮的 `admission-scan.json` 全部检查为 true（runner 通过、token 捕获、模型请求捕获、请求中确实广告了 `zemax_readonly`、archive export 成功、零命中）。扫描覆盖：

- **模型请求**：实际请求 body 与工具名（12 次请求的真实内容）；
- **回执**：native journal 的 10 条 observation `receipt` 逐条扫描；
- **桌面事件**：`electron.log`/`electron-output.txt` 两文件与 `owner_events` payload 逐条扫描（报告中 25 / 26 为扫描项数，含这两个文件）；
- **日志**：chat-serve、electron、data-root serve、daemon endpoint 日志；
- **SQLite**：16 个 `.sqlite` 及伴随文件逐字节扫描；
- **spill**：第二轮实际产生 1 个 spill 文件并扫描；runner 从该 spill 文件恢复完整 `first_order` receipt 后才做冻结基准验收；
- **导出**：`voidia archive export` 的 10 个导出文件；
- **工作区/报告**：模型写的 `out/result.json`、`out/report.md`、`run.json`、`verification.json`、`deliverables-check.json`。

证据：`C:\voidia-benchmark\b1-remediation-20261215\r4-normalized-admission\<runId>\admission-scan.json`、`audit\model-requests.jsonl`、`export\`。汇总 `...\normalization-20261215\r4-normalized-summary.json`。

> 强制低 spill 阈值第一次运行（`r4-r3-thick-biconvex-20261215150929-7cfa1f`）暴露的是 **runner 兼容缺口**：`first_order` 回执被 spill 成截断预览，旧 runner 只解析 journal 预览字符串，因而 verification 失败；已用 `c69a31c` 增加「仅在 `voidia-spill` 根内按指针恢复完整回执」并重跑通过。该失败现场保留，未计为通过。

## 五类真机负例

统一入口 `scripts/run-r4-zemax-trial.mjs --case=<...>`（真实 chat-serve + Electron + AppContainer 预检 + 真实模型；`--model-audit-out` 记录实际请求里的工具面）。所有通过样本的 `cleanupBeforeHarnessStop` 均为 0 端点 / 0 新 OpticStudio，`harnessForceKilled=false`，源镜头 SHA 未变；即清理发生在 harness 停服之前。

| 负例 | runId（均位于 `r4-normalized-negatives\`） | 真实结果 |
| --- | --- | --- |
| 无授权 | `r4-no-auth-b1-2-singlet-20261215150025-n01` | 未写 owner 配置；实际请求工具清单 **不含 `zemax_readonly`**；9 attempts、first_order 0 次、bypass 0；模型如实写 `passed:false` 与全部 null。 |
| 错误镜头 | `r4-wrong-lens-b1-2-singlet-20261215150025-n02` | owner 配置存在但 `lensSha256` 是另一镜头；启动日志 `source lens hash mismatch at startup` 拒绝注册；工具清单不含入口，7 attempts、first_order 0 次；模型如实失败。 |
| 启动失败 | `r4-startup-fail-b1-2-singlet-20261215150025-n03` | 真实 daemon 启动，仅本子进程 `ANSYSLMD_LICENSE_FILE=1055@127.0.0.1:1` 隔离故障注入；`first_order` 回执 `CLI exit 1 ... ZOS-API 许可校验未通过: Unknown`；模型未伪造，交付 `passed:false`；12 attempts。 |
| 模型中断 | `r4-interrupt-b1-2-singlet-20261215150025-n04b` | 私有端点发布 300ms 且 `first_order` 进行中，由 **owner-v2 `stop S1`** 中断；native `interrupted=1, completed=0`，工具回执 `zemax_readonly: cancelled`；**runtime bridge 在 harness S2 前已清 0 端点 / 0 新 OpticStudio**；未要求模型 release（`releaseConfirmed=false` 属预期）。 |
| 用户已有守护 | `r4-existing-b1-2-singlet-20261215150801-84bf04`（`r4-normalized-existing-daemon\`） | 先用真实 `zemax-cli` 启动独立用户 daemon（PID 25488 及其 OpticStudio）；VOIDIA 仍独立完成正常盲测（12 attempts、first_order 成功、模型 release 确认）。运行前后用户端点字节、token 哈希、端口不变，status 均成功，用户 PID 仍存活；VOIDIA 未留新 OpticStudio。**验证结束后才由测试方停止用户 daemon**，PID 清空。 |

补充：中断首次尝试 `...-n04` 因 watcher 只读轮询 native journal 未捕捉到 `first_order`，实际正常完成并被门禁判失败（保留为失败样本）；`61e9010` 改为在真实私有端点存活 300ms 后触发 S1，`n04b` 通过。

## 正例重跑（规范化代码，默认配置）

- **smoke 2/2**：b1 `r4-b1-2-singlet-20261215151234-535718`（10 attempts，27.942s）；r3 `r4-r3-thick-biconvex-20261215152119-9664e0`（11 attempts，30.153s）。两轮均 `assessment.ok=true`、first_order 成功 1 次、模型 release 确认、无绕过、无残留。
- **3+3 冷启动 6/6**（全新目录，每轮独立 dataRoot/workspace；`r4-normalized-positive-series\`）：

| lens | 3 轮 attempts | 3 轮 invocations | 3 轮总耗时 |
| --- | --- | --- | --- |
| b1-2-singlet | 10 / 10 / 7（27） | 11 / 11 / 8（30） | 88.943s |
| r3-thick-biconvex | 8 / 8 / 10（26） | 10 / 9 / 10（29） | 83.954s |
| **合计/均值** | **53 / 6 = 8.83** | **59 / 6 = 9.83** | **172.897s / 6 = 28.816s** |

Electron 均值 26.841s，预检均值 0.371s。全部 6 轮 `assessment.ok=true`，runId：`r4-b1-2-singlet-20261215151351-bfe27f`、`...-20261215151508-8b9dee`、`...-20261215151622-1aa042`、`r4-r3-thick-biconvex-20261215151735-82993e`、`...-20261215151846-5b52c3`、`...-20261215151959-986fc6`。

## 提交与文件

- `6e01436` test(r4): add admission token scan and negative trial paths
- `61e9010` fix(r4): trigger interrupt from live private endpoint
- `c69a31c` fix(r4): verify full receipt recovered from spill
- 新增/修改：`scripts/lib/r4-admission-scan.mjs`、`scripts/lib/r4-fetch-audit.mjs`、`scripts/run-r4-admission-scan.mjs`、`scripts/run-r4-existing-daemon-case.mjs`、`scripts/run-r4-zemax-trial.mjs`、`scripts/lib/r4-zemax-trial.mjs`、`scripts/lib/r4-zemax-trial.d.mts`、`scripts/lib/b1-evidence.mjs`、`test/scripts/r4-zemax-trial.test.ts`、`test/scripts/r4-admission-scan.test.ts`。
- 总汇总：`C:\voidia-benchmark\b1-remediation-20261215\normalization-20261215\r4-normalized-summary.json`。
- 账本同步：[整改实施进度](m4-3-b1-remediation-progress-2026-12-15.md)、[TODO](../TODO.md)、[README](../../README.md)；本地交接 `docs/handoffs/HANDOFF-20261215-session-cj.md`。

## 仍未完成 / 不宣称

- **R0**：历史证据目录的 OS 级访问限制、对外脱敏副本（Session CJ 本轮未动；2026-12-16 已收口，见 [R0 证据收口报告](m4-3-r0-evidence-closeout-2026-12-16.md)）。
- 官方 Terminal-Bench、M5 未做。
- 6/6 是准入小样本，不推算长期可靠率；B0 12/12 是单次新批次，不等于长期稳定。
- `Start-Process OpticStudio` 原始故障已另行单变量复现并定位（旧 cleanup 在 Job 清空后首次 `DeleteAppContainerProfile` 返回 `0x80070020`，16ms 后重试成功；旧 pwsh7 缓存 rejected promise 造成 shell 污染；已由 `05b8970`/`d9a7290` 修复并复验），见 [定位报告](m4-3-start-process-opticstudio-rootcause-2026-12-15.md)。本轮 R4 启动失败仍是隔离的许可服务不可达故障注入，与本历史故障是两回事。
- 3+3 新批次与历史 8/8 分开记录，不拼接成功数。

## 最终验证

- 最终 harness 提交 `c69a31c` 后 `npm test`：**411 文件 / 2,165 用例全过，0 失败，0 取消，0 跳过，440.2s**（日志 `C:\voidia-benchmark\b1-remediation-20261215\normalization-20261215\r4-final-full-test.log`）；新增 2 个 scanner 测试与 3 个 R4 helper 测试。
- `npm run typecheck`：0 errors。
- `npm run verify:platform`：**22/22 PASS**（18.8s）；`npm run docs:check`：**files=147 · checked=356 · broken=0**（含后续定位文档）。
- 最终 `git status` 在文档提交前仅含本轮文档改动；R4 运行全部记录 `dirty=false`（正例 `c69a31c`；负例 `6e01436`/`61e9010`，产品源码同为规范化版）。
