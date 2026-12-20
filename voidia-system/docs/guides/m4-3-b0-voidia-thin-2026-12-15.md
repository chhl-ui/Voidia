# VOIDIA M4-3 / B0 · 残差修复：apply_patch + deepseek 默认 thin（2026-12-15）

**范围**：承接 Session BX 的 VOIDIA 单臂 12/12，但尝试 133 vs DSH 67、工具 147 vs 79 的残差。本轮只修 harness，不重跑 DSH。VOIDIA 单臂共跑了 4 次：guided+apply_patch 一次（诊断），thin 手动 env 一次，deepseek profile 自动 thin 一次（最终验证），另有一次 4 热点 thin 诊断。旧 B0 / BX 结果未覆盖。

## 找到的两处真实差异

1. **VOIDIA 没有 `apply_patch` 工具，DSH 有。** B0 DSH 总共用了 3 次 `apply_patch`、4 次 `edit`；VOIDIA 20 次 `edit`、0 次 `apply_patch`。典型 R04：DSH 2 次 apply_patch 把两个 hunk 一起改完，VOIDIA 9 次 edit + 多次重跑。`authority/classify.ts` / worker-policy / loop-guard 都早已认识 `apply_patch`，但 native-tools 没注册处理器。
2. **deepseek 云端仍走 `guided` harness。** `harness-tier.ts` 的注释写明 guided 面向本地 35B、thin 面向云端前沿模型；A0 已把默认模型切到 deepseek-flash，但 `profileEnv` 没跟着给 thin，默认仍是 guided。B0 里 VOIDIA 多了 16 次 `voidia_artifact_check`（thin 会隐藏它），guided 还会挂 skill/meta/emotion/intent 等教学型注入。对前沿云模型可能是枷锁。

## 已做的修复（提交 `64e4e9d`）

### 1. 原生 `apply_patch`（`src/execution/apply-patch.ts` + `src/runtime/native/native-tools.ts`）

- 支持 `*** Begin Patch` / `*** End Patch`、`*** Add File:`、`*** Update File:` 的多 `@@` context hunks、`*** Move to:`、`*** Delete File:`。
- 走现有 `resolveSafePath` / protectedRoots；update/delete 仍要求先 read（`FS_NOT_OBSERVED`），并做 `FS_STALE_VERSION` 校验；成功后更新观测版本。
- 工具描述明确建议多 hunk 改动优先用它，而不是多次 edit。
- 回归 NTH9：单次 patch 更新两个 hunk + 新建文件通过；未读文件被拒且原文件未变。
- 模型确实会用：guided 诊断跑里 `apply_patch` 用了 5 次（R01 1、R02 1、R04 3），`edit` 从 20 降到 9，R04 工具 25→16。**但只加 apply_patch 不够**：该次总尝试 133→126（-5%），工具 147→150、墙钟 206.7→236.9s；D01 13→19、R05 14→17 反升，是单次波动。不能只凭这一次判定收益。

### 2. deepseek profile 默认切 thin（`src/runtime/providers/model-profile.ts`）

- `profileEnv`：`deepseek` → `VOIDIA_HARNESS_TIER=thin`；`strata` → `guided`。这样文件里有 `model-profile.json=deepseek` 的正式启动自动用 thin，不再依赖手设 env。
- `applyProfileEnv`：如果显式 `VOIDIA_HARNESS_TIER=guided|thin` 已存在，则显式值优先（A/B/调试逃生口）。显式 env 不会被 profile 覆盖。
- 测试：MA1/MP7 断言 deepseek→thin、strata→guided；MP1 断言本地 profile 写 guided；MP10 断言显式 guided 可覆盖 deepseek 默认。
- guided 仍是 `DEFAULT_VOIDIA_CONFIG` 默认（本地无 profile 的启动不受影响）。`voidia.config.example.json` 未改。**实际 `C:\voidia-data\model-profile.json=deepseek` 会生效 thin。**

## thin 的实测（同题同模型同 240s；只 VOIDIA，DSH 未重跑）

两次 thin 完整跑：`b0-voidia-thin-full-20261215`（手动 `VOIDIA_HARNESS_TIER=thin`）和 `b0-voidia-thin-default-20261215`（**不再手设 env**，由 deepseek profile 自动 thin）。两次都 **12/12 PASS**。

| 指标 | guided 单臂（BX） | thin run1（手动 env） | thin run2（profile 自动） | DSH 首轮基线 |
| --- | ---: | ---: | ---: | ---: |
| 通过 | 12/12 | 12/12 | 12/12 | 12/12 |
| 墙钟 | 206.713s | 189.083s | 215.525s | 195.520s |
| 模型尝试 | 133 | 96 | 101 | 67 |
| 工具调用 | 147 | 111 | 113 | 79 |
| 总输入 | 1,143,082 | 611,073 | 675,763 | 717,601 |
| 未缓存输入 | 62,762 | 56,321 | 52,787 | 36,385 |
| 缓存命中率 | 94.5% | 90.8% | 92.2% | 94.9% |
| 输出 tokens | 56,210 | 50,717 | 59,202 | 42,105 |
| 闲时等值成本 CNY | ¥0.309 | ¥0.270 | ¥0.302 | ¥0.218 |
| `isError=true` | 8 | 1 | 6 | 0 |

> 成本 = `(未缓存*1 + cache*0.02 + 输出*4)/1e6` CNY，按 1214 闲时价，非官方账单。thin 的两次里工具/尝试/总输入都稳定低于 guided：平均尝试 **98.5 vs 133（-26%）**、工具 **112 vs 147（-24%）**、总输入 **643,418 vs 1,143,082（-44%）**、未缓存 54,554 vs 62,762（-13%）、输出 54,960 vs 56,210（-2%）、墙钟 202.3 vs 206.7s（-2%）、成本 ¥0.286 vs ¥0.309（-7%）。墙钟波动大（189 vs 216s），单次差异不应当成稳定效应；通过率两次都是 12/12。
>
> 对 DSH 首轮基线：thin 平均 total input 643k **低于** DSH 717k，wall 202s ≈195.5s；仍多 1.47× 尝试（98.5 vs67）、1.42× 工具（112 vs79），uncached 1.50×、output 1.31×、成本 1.31×。残差比 guided 小，但没归零。thin 还有个别题波动：D01 工具 8 vs18、D06 6 vs12、R04 6 vs9；两次 thin 都是 12/12，说明对任务验收未伤。
>
> 4 热点诊断（R04/D02/D01/R05，thin）也 4/4 PASS：通过数未掉，多数热点轮次下降（如 R05 16/20→5/13、D01 14/21→8、D02 22/12→13/11），R04 在不同 run 间 6–19 次。

## 验证

- `npm run typecheck`：0 errors。
- 模型/profile 专项（MA1–MA4 + 三个 profile 测试文件，含新 MP10）**21/21**；NTH1–NTH9 **9/9**。
- 全量 `npm test`：**395 文件 / 2,105 用例全过，0 失败，447.7s**（Tier1 381 /2,026，Tier2 14/79）。
- 仍无 DSH 本次重跑；官方 Terminal-Bench 仍因无 Docker/WSL 不可运行；DSH baseline 为 Session BT 首轮、独立一次运行。

## 结论 / 下一步

- 先修的两项已落：`apply_patch` 原生工具（补 DSH 已有、VOIDIA 缺失的多 hunk 编辑）+ deepseek profile 自动 thin（把云端模型从本地 35B 的 teaching scaffolding 档切到薄档）。
- 效果：thin 两次 12/12，平均尝试比 guided 少 26%、工具少 24%、总输入少 44%，总墙钟基本持平；比 DSH 首轮多 1.47× 尝试但总输入已更低。**不能说残差全消**，但这是比 guided 更合适的默认档；显式 env 仍可回 guided。
- 未做：DSH 同次重跑、官方 Terminal-Bench、裸 harness 档、B1/B2/B3。

## 产物

- `C:\voidia-benchmark\b0-voidia-thin-full-20261215\`（手动 env thin，12/12）
- `C:\voidia-benchmark\b0-voidia-thin-default-20261215\`（deepseek profile 自动 thin，最终验证，12/12）
- `C:\voidia-benchmark\b0-voidia-applypatch-20261215\`（guided+apply_patch 诊断）
- `C:\voidia-benchmark\b0-diag-thin-4tasks-20261215\`（4 热点 thin 诊断）
- 前棒：`b0-postfix-voidia-20261215`（guided 12/12，BX 报告）；`b0-harness-compare-20261215`（旧 B0 + DSH 基线）。
