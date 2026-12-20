# M4 · B3 14 天试用仪表（2026-12-16）

**结论：B3 的只读 M4 试用报表、起算标记 + 基线快照、五份台账取数入口已落地。** `voidia trial m4` 严格只读（空数据根不建文件、已有库只用 `readOnly`）；`voidia trial start` 写只追加哈希链起算标记；`voidia trial miss` 由 owner 显式记录记忆漏检样本。M4 阶段 B 的 B3 仪表门禁已有可复用入口。**尚未在 `C:\voidia-data` 真实起算**（没有落起算标记，14 天试用未开始）。

## 1. 命令

```sh
# 起算：写 m4-trial-events.jsonl 的 start 事件（含基线快照）；重复调用幂等
node src/cli/voidia.ts trial start --data-root <dataRoot> [--trial-id <id>] [--note <text>] [--target-days 14] [--json]

# M4 14 天只读报表（T0-a 的 `voidia trial report` 保持不变）
node src/cli/voidia.ts trial m4 --data-root <dataRoot> [--as-of <iso|ms>] [--scorecard <path>] [--json]

# 记忆漏检样本（只记录，不能把没发生的样本补造出来）
node src/cli/voidia.ts trial miss --data-root <dataRoot> \
  --category <missed-preference|old-value-override|temporal-disorder|semantic-gap> \
  --turn-id <turn_id> --memory-id <fact_id> [--session-id <id>] [--query <text>] [--note <text>] [--json]
```

- CLI 入口：[`src/cli/trial.ts`](../../src/cli/trial.ts)；库： [`m4-trial.ts`](../../src/runtime/owner/m4-trial.ts)（事件/起算/样本）与 [`m4-trial-report.ts`](../../src/runtime/owner/m4-trial-report.ts)（只读报表/格式化）。
- Owner v2 `query` 新增 `what: 'm4-trial'`，返回同一份只读报表（owner-query 接线）。

## 2. 起算标记与基线快照（append-only）

- 文件：`<dataRoot>/m4-trial-events.jsonl`，每行一个 JSON；每条含 `schema: voidia.m4-trial-event.v1`、`seq`、`kind`、`atMs`、`prevHash`、`hash`。
- `hash = sha256(prevHash + "\n" + canonicalJson(body-without-hash))`；首条 `prevHash = ZERO_HASH`。读取逐行验链，损坏/篡改 `valid=false`，`startM4Trial` 拒绝在坏链上追加。
- `start` 事件：`trialId`、`targetDays`（默认 14）、`note`、`atMs`、`baseline`。
- 基线快照 `collectM4TrialBaseline`：八个数据库文件存在/字节数 + 关键表计数（任务/步骤/证据/账本/检查点/快照/不可逆动作、记忆 turn/fact/event、费用条目/金额、探索 run/branch/tombstone/board、episodes 与工具调用/错误、proactive、KB docs/chunks/versions/relations、native session 文件数）。基线只存数字/文件名，不含内容。
- 幂等：已存在 start 时再次 `startM4Trial` 返回同一事件且不追加、不改写；`readM4TrialEvents` 可被外部验证。
- **没有**自动开始试用：B3 只提供仪表；真实起算日仍由博士在真正开始 14 天试用前执行 `voidia trial start`。

## 3. 五份台账（`voidia trial m4` 只读报表）

### 3.1 任务质量

窗口：试用起算 `atMs` 到报表 `nowMs` 之间至少有一条 `ledger_events` 的任务（旧任务不在窗口内）。每行：

- `acceptanceResult`：由 phase + 最后验收事件映射：`owner-accepted` / `verified-pass` / `rework-required` / `pending-verification` / blocked / cancelled / stopped / paused / draft 等；
- `reworkRounds`：`task.owner-rejected` 次数 + `task.verified{ok:false}` 次数；`doneClaims`：`task.done-claimed` 次数；
- `wallMs = tasks.updated_at - tasks.created_at`；`usage.rounds/ms/ledgerCostUsd` 取 `tasks.usage_json`；
- `tokens`：窗口内 `episodes` 按 `task_id` 汇总的 `prompt_tokens / completion_tokens / cache_read_tokens / cost_usd` 与 episode 数、toolCalls/toolErrors；
- `manualInterventions`：该任务 ledger event 中 actor.kind=`owner` 且非 `task.created` 的次数；
- `steps`：步骤状态计数；`evidenceCount`；`failure`：ownerRejections / verificationFailures / failedSteps / unknownSteps / toolErrors / blockedCode / lastRejection；`failureCategories`：owner-rejected / verification-failed / step-failed / step-unknown / tool-error / blocked。
- `summary` 聚合 taskCount / acceptedTaskCount / done / active / blocked / cancelled / rework / 人工介入 / 墙钟 / usage / tokens。

### 3.2 45 个 `voidia_*` 工具频次

- 来源：窗口内 `episodes.sqlite` 的 `tool_traces_json`（`toolName`、`ok`、`durationMs`）；不是从模型自述或日志猜测。
- `voidiaTools` 永远列出**完整 45 个** `voidia_*`（零调用也在），另列 `otherTools`（内置 read/pwsh/write 等与外部工具）、`totalCalls`、`voidiaCalls`、`episodesInWindow`、`episodesWithTraces`。
- 45 目录从 [`tool-profile.ts`](../../src/runtime/execution/tool-profile.ts) 的注册分组 + 未分组的 core 工具名派生，避免手抄漂移；回归断言 `voidiaTools.length === 45`。
- 覆盖边界：episode 记录器只记录绑定任务回合与「有足够工具调用/错误」的未绑定回合；`note` 明写，不把未记录说成零调用。

### 3.3 记忆漏检样本（四类，允许空表）

- 分类固定：`missed-preference`（漏偏好）/ `old-value-override`（旧值覆盖）/ `temporal-disorder`（时间错乱）/ `semantic-gap`（语义词差）。
- 样本只来自 `m4-trial-events.jsonl` 中 owner 显式追加的 `memory-miss` 事件，必带 `turnId` 与 `memoryId`（可带 sessionId/query/note）；**没有自动语义判伪**，不推断漏检。
- 报表 `byCategory` 永远列四类计数（零也是 0）；`total=0` 时 `note` 明确写「无样本（未记录记忆漏检）」，不补造。
- 追加前必须已有 start；非法 category / 缺 turnId/memoryId / 时间早于起算均拒绝。

### 3.4 接力与分叉

- `checkpoints`：`task_checkpoints` 窗口内行（checkpointId/taskId/epoch/trigger/createdAtMs/tombstoneCount/milestoneCount/nextAction），`checkpointTriggers` 计数；
- `workspaceSnapshots` / `irreversibleActions`：`task_snapshots` / `task_irreversible_actions` 窗口内计数；
- `workspaceUndos`：`ledger_events` 中 `kind='workspace.undo-performed'` 的 payload（undoId/targetSnapshotId/restoredCount/deletedCount/reason/ts）；
- `exploration.sqlite`：窗口内 runs 数、branches 数 + `branchesByStatus`、`tombstones`（含 angle / falsificationCriterion / outcome / errorCode / summary / diffSummary / sourceTrust）、`tombstoneOutcomes`、`promotions`（winner_branch_id 非空 + 分支 `verification_verdict`）、`boardEntries`、`backgroundJobs`。
- 所有子项空时 `note` 写「无样本（窗口内无接力/分叉记录）」。

### 3.5 Charter 回执与 A12

- 读取默认 `C:/voidia-benchmark/charter-scorecard-2026-11-24.json`（可用 `--scorecard` 覆盖）的 `A01/A02/A04/A05` 行，返回 status/detail/evidencePath；对 evidence 路径现场校验存在性、字节数、sha256（不存在时 `evidenceExists=false` 且 sha=null，不把旧 scorecard 的 PASS 当作已核验回执）。
- `A12` 现场计算：`elapsedCalendarDays`（本地自然日差）、`windowComplete = elapsedCalendarDays >= targetDays`、`activeDays`（窗口内 ledger / mem_turns / cost / episodes / proactive 的本地自然日并集）、`taskCount` / `acceptedTaskCount` / `targetRealTasks=50` / `meetsTaskCount`；状态 `not-started | in-progress | window-complete`。`manualReviewRequired=true`：操作降幅等质量判断不由报表自动宣称 PASS。
- 当前本机旧 scorecard 的 A01/A02/A04/A05 回执路径若本机缺失，只报告缺回执；真实试用回执需之后由对应验证实际产生。

## 4. 测试与边界

- 新增 [`test/runtime/m4-trial-report.test.ts`](../../test/runtime/m4-trial-report.test.ts)（B3-T1..T4）：空根只读不建文件、起算/基线/幂等/篡改检测、五份台账真实多库夹具、无 start 的 miss 拒绝与链校验。
- 新增 [`test/cli/m4-trial-command.test.ts`](../../test/cli/m4-trial-command.test.ts)（B3-CLI1）：`trial m4/start/miss` 接线与幂等。
- 既有 `T0-a` `voidia trial report` 的 TR1–TR3 保持通过；`test/core/architecture-boundary.test.ts` AB1–AB8 通过（新文件无循环、无 DSH/Cordis）。
- 未做：真实起算 / 14 天试用、真实模型 Charter 新回执、自动语义漏检识别；不改 `C:\voidia-data` 生产数据（本轮仅在临时目录测试）。

**最终验证（2026-12-16 Session CO）**：`npm run typecheck` 0 errors；全量 `npm test` **417 文件 / 2,183 用例全过（0 失败，0 取消，0 跳过，448.6s）**，日志 `C:\voidia-benchmark\m4-b3-20261216\full-test-final.log`；`npm run docs:check` **files=153 · checked=384 · broken=0**。未起算真实试用、未产生 Charter 新真实模型回执。
