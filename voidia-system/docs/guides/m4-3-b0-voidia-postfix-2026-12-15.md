# VOIDIA M4-3 / B0 · 修复后 VOIDIA 单臂完整复跑（2026-12-15）

**范围**：Session BU 修完前三项 + Session BW 更正 token 口径后，VOIDIA 单臂重跑冻结的 12 题 B0（`--harness=voidia`）。**DSH 没有重跑**，对照使用 Session BT 的首轮 DSH 基线（同一台机器、同一模型、同一题面、同一 240s 上限）。旧 VOIDIA 首轮保留在 `C:\voidia-benchmark\b0-harness-compare-20261215\`，本次结果在 `C:\voidia-benchmark\b0-postfix-voidia-20261215\`。

## 结果（先看）

- **VOIDIA 修复后 12/12 PASS**（240s 内，全 checks 过，`timedOut=false`）；DSH 首轮基线 12/12。修复前 VOIDIA 10/12。
- 墙钟总量 **206.713s**（修复前 1297.956s，-84.1%），DSH 基线 195.520s（VOIDIA/DSH **1.057×**）；中位 19.182s vs DSH 9.762s（1.97×）。**无 >20s 事件停顿**（修复前 15 次、912.6s），最大 43.718s。
- 工具调用 147 vs 旧 VOIDIA 213、DSH 79；模型尝试 **133 vs DSH 67（1.99×）**。每轮平均输入 **8,595 vs DSH 10,710（VOIDIA 小 20%）**，每轮平均未缓存 472 vs 543、平均输出 423 vs 628。**token 总量仍高 1.59× 的来源仍是轮次，不是每轮上下文更大。**
- 总输入（含缓存）**1,143,082 vs DSH 717,601（1.59×）**；未缓存 **62,762 vs 36,385（1.73×）**；缓存命中 **94.5% vs 94.9%**；输出 **56,210 vs 42,105（1.33×）**；闲时等值成本 **¥0.309 vs ¥0.218（1.42×）**。
- `effect.settled.isError` 第一次不再全是 0：**8 次真实错误**（R01 1、R04 2、R05 3、D02 2）被正确标为 `isError=true`；修复前 213 次工具调用却 0 次错误标记。错误样本包括 `[exit code:1]`、`edit old_string not found`、`edit FS_NOT_OBSERVED`，是真实失败而不是假成功回执。
- 所以：**同题同模型同预算下，修复后的 VOIDIA 单臂在这 12 题上达到 DSH 首轮基线的 12/12 分数**；但 DSH 没在同一次里重跑（run-to-run 有波动），且这是本地冻结小样本、不是官方 Terminal-Bench。不能把它写成官方榜单或统计显著结论。

## 逐题

| 题 | VOIDIA 修复前 | VOIDIA 修复后 | DSH 首轮基线 |
| --- | --- | --- | --- |
| R01 | PASS 160.6s / 30 tools | PASS 19.797s / 13 tools / 10 attempts | PASS 17.051s / 7 tools / 8 attempts |
| R02 | PASS 203.8s / 20 | PASS 9.097s / 7 / 7 | PASS 6.207s / 3 / 4 |
| R04 | FAIL 240.0s / 8 | **PASS 43.718s / 25 / 24** | PASS 28.376s / 9 / 9 |
| R05 | PASS 23.3s / 19 | PASS 21.048s / 16 / 14 | PASS 9.762s / 11 / 6 |
| R06 | PASS 7.7s / 6 | PASS 4.080s / 4 / 4 | PASS 3.926s / 3 / 3 |
| R07 | PASS 50.2s / 12 | PASS 21.629s / 9 / 8 | PASS 69.414s / 8 / 9 |
| R08 | PASS 159.4s / 24 | PASS 13.903s / 9 / 8 | PASS 9.300s / 3 / 4 |
| D01 | PASS 169.6s / 29 | PASS 19.182s / 14 / 13 | PASS 8.949s / 5 / 4 |
| D02 | FAIL 240.1s / 36 | **PASS 21.462s / 22 / 20** | PASS 11.925s / 7 / 6 |
| D03 | PASS 20.9s / 8 | PASS 16.715s / 9 / 8 | PASS 17.993s / 6 / 6 |
| D04 | PASS 13.2s / 13 | PASS 8.679s / 11 / 9 | PASS 6.051s / 12 / 4 |
| D06 | PASS 9.2s / 8 | PASS 7.403s / 8 / 8 | PASS 6.566s / 5 / 4 |

> 新 VOIDIA 的单题未缓存输入 / 总输入 / 输出（token 口径已修，`inputTokens` = cache miss）：R01 8,216 / 87,960 / 6,479；R02 2,317 / 38,925 / 2,249；R04 14,014 / 326,206 / 11,718；R05 6,602 / 130,634 / 6,208；R06 931 / 17,955 / 797；R07 5,248 / 63,232 / 6,295；R08 3,643 / 51,387 / 3,791；D01 6,333 / 105,149 / 5,301；D02 6,279 / 168,327 / 4,780；D03 5,317 / 61,765 / 4,670；D04 1,890 / 48,354 / 2,171；D06 1,972 / 43,188 / 1,751。

## 聚合对照

| 指标 | VOIDIA 修复前 | VOIDIA 修复后 | DSH 首轮基线 | 修复后 / DSH |
| --- | ---: | ---: | ---: | ---: |
| 通过 | 10/12 | **12/12** | 12/12 | 同分 |
| 总墙钟 | 1297.956s | **206.713s** | 195.520s | 1.057× |
| 中位墙钟 | 159.432s | **19.182s** | 9.762s | 1.97× |
| 工具调用 | 213 | 147 | 79 | 1.86× |
| 模型尝试 | 189 | 133 | 67 | 1.99× |
| 总输入（含缓存） | 1,708,277 | 1,143,082 | 717,601 | 1.59× |
| 其中未缓存输入 | 64,245 | 62,762 | 36,385 | 1.73× |
| 缓存命中率 | 96.2% | 94.5% | 94.9% | — |
| 输出 tokens | 80,614 | 56,210 | 42,105 | 1.33× |
| 平均每轮输入 | 9,039 | 8,595 | 10,710 | 0.80× |
| 平均每轮未缓存 | 340 | 472 | 543 | 0.87× |
| 平均每轮输出 | 427 | 423 | 628 | 0.67× |
| 闲时等值成本 CNY | ¥0.420 | ¥0.309 | ¥0.218 | 1.42× |
| `isError=true` | 0 | 8 | 0 | — |
| >20s 事件停顿 | 15 次 / 912.6s | **0** | 0 | — |

> 注：旧 VOIDIA 的 `cost.inputTokens` 是 DeepSeek `prompt_tokens`（总输入）；这里旧 VOIDIA 的未缓存值按 `prompt_tokens - cacheReadTokens` 重算，DSH 原本 `inputTokens` 即未缓存。修复后 VOIDIA 在 `llm-transport.ts` 已改为 cache-miss，所以新结果可直接比较。成本公式 `(未缓存*1 + cache*0.02 + 输出*4)/1e6` CNY，按 1214 闲时价，非官方账单。

## 判断 / 下一步

- 修复前两个失败题（R04 超时缺交付物、D02 attempt limit）在这轮同题里都正常 PASS；60s 假停顿清零，墙钟总量已与 DSH 基线基本持平（1.057×）。
- **剩余真实差距是轮次和 token 总量**：VOIDIA 133 次尝试 / 147 次工具 vs DSH 67 / 79；R04（24 attempts / 25 tools vs 9 / 9）、D02（20 / 22 vs 6 / 7）、D01（13 / 14 vs 4 / 5）、R05（14 / 16 vs 6 / 11）是主要残差。每轮上下文更小、缓存命中率几乎一致，说明不是 system prompt/45 工具必然更大；更像是模型在任务里多绕了几圈。要根因还需看这几题的事件/工具回执。
- 这轮是 **VOIDIA 单臂**；DSH 没有重跑，首轮 DSH 与本次 VOIDIA 是两次独立运行，不能拿微小墙钟差下显著性结论。官方 Terminal-Bench 仍无 Docker/WSL；裸 harness 档未跑。
- 建议在进 B1 前：只针对上述多轮回合热点（R04/D02/D01/R05）查一轮「为什么多走」；若是上下文/工具提示导致可修，否则按计划进 B1 薄 CLI，不再把 token 总量差异误写成 47×。

## 产物

- `C:\voidia-benchmark\b0-postfix-voidia-20261215\summary.json`、`results\voidia-*.json`、`work\voidia\*\...`。
- 旧 B0：`C:\voidia-benchmark\b0-harness-compare-20261215\`；修复后只复测两题：`C:\voidia-benchmark\b0-fix-retest-R04-D02-20261215\`。
- 本轮无 DSH 运行；同一冻结题集 `bench/b0-harness-compare-20261215.json`，`--harness=voidia --timeout=240000`。评分沿用冻结 verifier + 理想 stub ledger。
