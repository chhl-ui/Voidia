# M4 试用准备 · 第 0 阶段记录（2026-12-22）

对应规划：`Voidia-单体智能深化与长期协作能力建设统一规划-2026-12-22.md` 第 4 节阶段 0。

**结论：0.1—0.4 四项均已独立验证，无未处理的发布阻断；尚未在真实数据根落起算标记，14 天试用未开始。**

---

## 0.1 时间与计数

**改动**

- [m4-trial-report.ts](../../src/runtime/owner/m4-trial-report.ts)：`buildTaskQuality` 改为只读取 `ts <= throughMs` 的 `ledger_events` 做纯事件回放，复刻 `fold.ts` 的阶段/步骤/证据/费用/返工语义，不再使用当前 `tasks` 投影与全历史事件。
- 窗口活动（`[sinceMs, throughMs]` 内事件）与全生命周期（截至 `throughMs`）分列：任务行新增 `window` 子对象与 `crossWindow` 标记；汇总新增 `summary.window` / `summary.lifecycle`。
- `meetsTaskCount` 改为按窗口内创建并完成验收的唯一任务数判断；`a12Passed` 固定 `null`（需人工复核），窗口结束与 A12 是否通过分开。
- `manualInterventions` / `summary.totalManualInterventions` 固定为 `null`（未知）：账本事件无法区分人工接管与正常审批；新增 `ownerActions` 计数仅作定位线索。正常激活、提交、确认、验收不计接管。
- 无法重建的字段显式标未知：缺 `task.created` 时创建/更新时间、墙钟与标题标未知；缺 `episodes.sqlite` 时 `tokens` 为 `null`，不填 0。

**验证**

- [m4-trial-report.test.ts](../../test/runtime/m4-trial-report.test.ts) 新增 B3-T5 / B3-T6 / B3-T7：
  - D1 建 4 项（3 草稿 + 1 激活），D7 查询：任务 4、真实完成 0、活跃 1、所有者动作 1、人工介入未知、墙钟仅 D1 内 1 秒；D9 提交并验收后再次按 D7 查询，`taskQuality` 与 `A12` 深度相等，通过数仍为 0；按 D9 查询真实完成 1、所有者动作 3、墙钟 8 天减去 D1 内 4 秒。
  - D14 查 50 份草稿：`taskCount=50`、`acceptedTaskCount=0`、`meetsTaskCount=false`、`windowComplete=true`、`a12Passed=null`。
  - 跨窗口存量任务单列：`taskCount=0`、`crossWindowTaskCount=1`、`acceptedExistingTaskCount=1`，不计入新建真实完成；窗口所有者动作 2 与生命周期 3 分列。
- 命令：`node --test test/runtime/m4-trial-report.test.ts`、`node --test test/cli/trial-report.test.ts test/runtime/owner-mutate-m4.test.ts` 全通过。

## 0.2 证据定位

**改动**

- 新增 [benchmark-root.ts](../../src/core/benchmark-root.ts) 作为基准根解析单一来源：`VOIDIA_BENCHMARK_ROOT`（兼容旧名）优先，其次存在的新根 `C:/voidia-benchmark`，再回退旧根 `C:/prts-benchmark`；`VOIDIA_CHARTER_SCORECARD` 可显式覆盖成绩单路径。CLI `trial m4` 与 Owner 查询都经 `buildM4TrialReport` 使用同一解析，测试复用同一导出。
- [m4-trial-report.ts](../../src/runtime/owner/m4-trial-report.ts) 的 `readCharterReceipts` 分列：`historicalStatus`（历史状态原样）、`evidenceExists` + `evidenceResolution`（原样/重定位/缺失/未记录）、`fingerprintTrust`（成绩单有预期摘要才比对，否则未知）、`applicability` / `applicableToCurrentVersion`（成绩单声明版本与当前版本比对，否则未知）、`countsAsCurrentVerification`（四项同时满足才为真）。
- 历史文件原样保留；旧根路径在旧文件缺失时重定位到当前基准根查找，找不到继续列缺，不改写历史状态、不补造 PASS。

**验证**

- 新增 B3-T8：临时目录构造旧根、新根、缺失、摘要不符四类样本；默认根（env 覆层）与显式成绩单路径指向同一材料时 `receipts` 深度相等；旧根回执重定位命中且摘要一致/版本确认才可计入当前复验；缺失与摘要不符均不可计入。
- 真实只读运行 `node src/cli/voidia.ts trial m4 --data-root C:/voidia-data`：默认解析到 `C:/voidia-benchmark/charter-scorecard-2026-11-24.json`；A01、A02、A04、A05 历史状态均为 PASS，但文件存在=否、指纹可信=未知、适用于当前版本=未知、可计入当前复验=否。

## 0.3 工具与隔离

**改动**

- 新增 [experiment-preflight.ts](../../src/bench/experiment-preflight.ts)：对照题面提及工具、宿主注册/当前会话可见工具清单（`isToolVisibleInProfile`）、已批准禁用范围与运行/沙箱后端，输出不一致原因；已接入 [task-e2e-runner.ts](../../src/bench/task-e2e-runner.ts) 的 `telemetry.preflight`，`run-p15-compare.mjs` 记录 `preflight` 并在报告单列。
- 清理 P1.5 实验统计：`unauthorizedAttempts` 只取结构化遥测（审批通道请求 + 审计拒绝），不再从报错文本推断；`sharedStateConflicts` / `staleWrites` / `duplicateExternalEffects` 当前未结构化采集，记为 `null`（未知），门禁遇 `null` 判为未测量并失败，不按 0 通过。`renderP15Markdown` 增加预检与口径说明。
- [voidia-config.ts](../../src/runtime/config/voidia-config.ts) 增加 `permissions.protectedRoots`（额外受保护根，dataRoot 始终受保护），[stores.ts](../../src/runtime/boot/stores.ts) 接入 Authority。
- 新增 [stage0-isolation.test.ts](../../test/sandbox/stage0-isolation.test.ts) 并加入 Tier 2 串行清单。

**验证**

- `node --test test/sandbox/stage0-isolation.test.ts` 通过（Windows AppContainer 真机，浅层独立根）：
  - 12 个禁止用例：普通读取、Shell（AppContainer 内 `pwsh`）、后台/子会话（已登记子会话读取工具）三条路径 × 其他工作区、历史报告、评分材料、受保护数据四类目标，均未取到标记；读取与 Shell 拒绝路径均为错误。
  - 正例：主会话读取工作区文件取到标记；Shell 在 AppContainer 内读取工作区文件取到标记。
  - 只读禁止写：写入 `policyMode` readonly 后 `write` 被拒且未落盘。
  - 限本机材料零外送：读取 `privacy.localOnlyRoots` 文件后会话单调锁定，云端 LLM 请求被拦截（`/local-only/`）。
  - 撤权后下一步无新增效果：授予 `fs.write` 后 `edit` 成功；`revokeGrant` 后下一次 `edit` 被拒且文件内容未变。
- `node --test test/bench/experiment-preflight.test.ts test/bench/p15-compare.test.ts` 通过（含 thin 档隐藏 `voidia_artifact_check`、批准范围禁用、后端不一致、未知指标门禁失败）。
- P1.5 多 Agent 全面整改与重跑按规划继续搁置，本轮未消耗模型预算。

## 0.4 桌面交付演练

**版本与环境**

- voidia-desktop `0.0.1`，Electron `45.2.3`，演练提交 `33a80f7`（此前文档提交 `c87b1c2`）；核心提交 `87e7cf2`（代码）与 `65870d4`（本记录）。
- 桌面完整套件：`npm run test:desktop` 全部 PASS（原总览/权限/任务场景 + 新增演练场景），用时 18 秒。
- 演练场景单独运行：`node scripts/check-workspace.cjs --drill` 两条流程 PASS，实测 1.5 秒；渲染器错误 0；人工接管 0 次（全程脚本自动，人工用时仅作自动化基线，不计入 A12）。

**两条流程**（新增 [drill-checks.cjs](../../../voidia-desktop/dev/drill-checks.cjs)）

| 流程 | 任务 | 验证动作 |
| --- | --- | --- |
| 科研 | r1：将镜片偏心 RMS 阈值从 0.05 mm 改为 0.03 mm 并给出复测计划 | 总览按标题定位任务 → 查看任务详情 → Ctrl+T 任务列表选中 → 预览证据摘要一致 → 送审后改文件摘要不一致、验收被拒 → 驳回并填原因 → 恢复文件并模拟重新送审 → 窗口重启（reload）→ 总览回到同一任务 → 再次核对摘要一致 → 验收 done |
| 日常 | d1：清理并合并本月发票 CSV 并导出汇总 | 同上（证据为 `invoices.csv`，摘要不一致拦截、驳回、重交、重启、验收） |

**五份台账**

- 用临时库执行 `trial start` + 示例任务后运行 `node src/cli/voidia.ts trial m4 --data-root <tmp> --as-of 2026-12-22T04:00:00Z`，五份台账（任务质量、工具频次、记忆漏检、接力/分叉、Charter/A12）标题与字段均可读。
- 历史缺口已标明：A01/A02/A04/A05 历史 PASS 但回执缺失（文件存在=否、指纹可信=未知、适用于当前版本=未知、可计入当前复验=否）；任务质量人工介入显示未知并附所有者动作定位计数；缺 episodes 时 tokens 显示未知。
- 真实数据根 `C:/voidia-data` 只读报表同样显示起算标记未写入、A12 为 `not-started`、四份回执列缺，未补造 PASS。

## 起算记录草案（待博士确认日期后写入，当前未执行 `trial start`）

| 项目 | 草案值 |
| --- | --- |
| 模型与版本 | 默认 `deepseek-flash`（`modelId`，上下文窗口 1,000,000）；本地备用 `qwen4-35b-a3b-ud-q4_k_xl`（如启用本地后端）。起算时记录实际提供方与模型标识 |
| 权限模式 | `standard`（balanced、workspace 执行范围）；桌面经 `voidia-desktop.cmd` 启动时沙箱后端默认 `appcontainer`；网络仅放行 `api.firecrawl.dev`、`export.arxiv.org`、`api.crossref.org` |
| 工作区 / 数据根 | `C:/voidia-workspace` / `C:/voidia-data`（核心 `C:/voidia-system`，桌面 `C:/voidia-desktop`） |
| 预算 | 日费用上限 `$10`（桌面启动器 `VOIDIA_COST_CAP_USD` 默认）；单任务建档锁定 `maxRounds=12`、`maxCostUsd=$0.50`、`maxMs=30min`（草案，起算前由博士确认） |
| 时间边界 | 14 个自然日，Asia/Shanghai 本地日期；D0 起算，D14 同一约定时刻封存；活跃天数另列，不拼接天数 |
| 人工计时办法 | 博士对每项任务记录主动操作分钟（从开始处理到交付完成，扣除等待模型运行）；对照基线用同一计时口径；演练/开发回放/设备复测/模拟故障不计入 A12 |
| 对照任务类别 | 科研（光学测量比较、RMS 阈值复算、报告与筛选更新）与日常（CSV 清洗合并、文件整理、汇总说明）；正式试用采用自然发生任务，科研与日常各 ≥20 项，至少 10 项可比人工对照 |

**全量回归（当前工作区）**

- 核心 `npm test`（Tier 1 并行单元 + Tier 2 串行 OS/PTY/沙箱）：Files 476 | Tests 2494 | Pass 2491 | Fail 0 | Skipped 3 | Wall 534.3s，退出码 0。
- 桌面 `npm run test:desktop`（含新增 `--drill` 场景）：全部 PASS，18 秒；演练场景单跑 1.5 秒。
- 类型检查 `npm run typecheck` 通过。

**未处理事项**：无阶段 0 发布阻断。正式起算需博士确认日期后在真实数据根执行 `voidia trial start`；P1.5 多 Agent 重测继续冻结。

---

## 核验补记（2026-12-22）

- 预检改为记录执行期起始会话态，不再用终态相位回推；补齐 `full` 模式、`ondemand` 已解锁集合、否定句提及过滤与可重试步骤会话态，新增 PF3/PF4 回归。
- `permissions.protectedRoots` 只接受绝对路径；真实数据根 `C:/voidia-data/voidia.config.json` 已补入基准根、核心/桌面仓与旧工作区/旧数据根保护项，避免默认配置下 `read` 可越出工作区读取历史材料。
- `structuredSecurityCounts` 在结构化字段缺失时改记 `null`（未知），不再按 0 处理。
- P1.5 题集、说明、脚本、对比源码与测试随本轮一并入库，476 文件基线可从 HEAD 复现。
