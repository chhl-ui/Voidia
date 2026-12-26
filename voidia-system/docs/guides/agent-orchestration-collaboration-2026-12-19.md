# Agent 编排协作：专才编队共享黑板与依赖波次（2026-12-19）

**结论：`voidia_fanout` 从一次性并行扇出补成可回查的专才编队。** 每个批次落持久
`team-*` 记录、成员回执与共享黑板；非盲验成员通过既有 `voidia_board_post/read`
交换发现、死胡同与候选产物，宿主每步注入黑板摘要并沿用 external 污点单调传染。
`dependsOn` 按拓扑波次调度，上游完成后才创建下游。普通成员接收有界摘要与产物路径。
2026-12-22 起，盲验成员只接收题面、直接依赖 ID 和筛选后的数值。主会话按产出成员查看核验状态。
失败回执不再被 `waitIdle` 误判为完成，下游会显式 `skipped`。`voidia_*` 工具面仍是
**45 个**，没有新增模型工具。

## 1. 问题与边界

此前 `voidia_fanout` 的 worker 白名单虽含 `voidia_board_post/read`，但工具面状态只有
`hasExplorationRun` / `isExplorationSession` 两路，fanout 子会话两者皆 false，工具被隐藏；
即使直调，`voidia_board_post/read` 也只认探索 runner 的 branch，返回 FORBIDDEN。结果是：

- 子任务之间没有共享渠道，父会话只能在 `Promise.all` 后拿 summary 与产物；
- 没有依赖编排，scout → coder → verifier 只能由主会话多次调用手工拼接；
- `waitIdle` 只看 `agent.status === 'idle'`，不检查 `lastTurn.status`，失败或 S2 中断可能记成 completed；
- `verifier` 的 `allowReadPaths` 为空时在 Authority 中退化为「不限读」，且拿不到同批 coder 的随机目录产物；
- fanout 状态全在内存，崩溃即失；runner 的 `sessionToBranchId` 修复轮次也不被 `isExplorationSession` 覆盖。

边界仍是 Charter §七的单智能体优先：本能力不自动触发、不证明净收益、不改变默认路由或
深度=1；只补齐宿主托管工具的参数与一致性。没有自由聊天室；成员间只通过强类型、只追加、
500 字上限的黑板协作。

## 2. 实现契约

### 2.1 持久编队（`exploration.sqlite`）

新增三张表，由 `src/exploration/team-store.ts` 在 `ExplorationStore` 同一连接、WAL 中管理：

| 表 | 关键字段 | 用途 |
| --- | --- | --- |
| `team_runs` | `team_id`、`task_id`、`parent_session_id`、`mode`、`goal`、`status`、时间 | 批次状态；`running / completed / partial / failed / cancelled / timeout / interrupted` |
| `team_members` | `team_id`、`member_id`、`session_id`、`profile`、`objective`、`depends_on_json`、`status`、`work_dir`、路由、摘要、错误、产物、耗时 | 每成员回执；`queued` 预登记，终态由实际结果回写 |
| `team_board_entries` | `seq`、`entry_id`、`team_id`、`member_id`、`kind`、`title`、`content`、`evidence_refs_json`、`source_trust`、`request_id`、时间 | 只追加编队黑板；`(team_id, request_id)` 唯一 |

`ExplorationStore.recoverInterruptedOnStartup()` 同事务把未终结 `team_runs`（running）与
成员（queued/running）置 `interrupted`，不会自动重放。与探索运行分表，因此 fanout 不会
让主会话误触发 `voidia_explore_*`，也不会进入 `exploration_runner.listRuns()` 的探索视图。
备份按 `PRAGMA table_list` 动态覆盖这些表。

`voidia archive export/import`（`src/cli/archive.ts`）的 `EXPLORATION_TABLES` 同步纳入三张 team 表，
导出计数/导入核对不会漏掉编队与黑板。

Owner 只读查询新增 `what: 'teams'`（可选 `args.teamId`，兼容 `runId` 过滤），返回
`teams[{...run, members, boardEntries, boardCount}]` 与 `hasActiveTeam`。查询直接读表，
不触发黑板污点写入、不改账本或审计。

### 2.2 `voidia_fanout` 入参与回执

- `tasks[].id`：可选，缺省 `f1..fN`；仅 `[A-Za-z0-9_-]`，最长 24；重复 id 在执行前报错。
- `tasks[].dependsOn`：可选同批任务 id 列表；未知/自依赖/环/重复依赖冲突都会在执行前报错。
- `mode: 'race'` 不支持 `dependsOn`；竞速要求候选互相独立。
- `tasks` 仍硬限 1..4；超过 4 项现在显式报错，不再静默截断。
- 同批复用要求角色、去掉首尾空白后的目标、路由、结果文件名、依赖顺序、输入路径与内容版本均相同。大小写和内部空白保留。输入无法安全读取时不复用。
- `race`、`verifier` 和 `independent: true` 始终分别执行。`independent` 只关闭复用。需要隔离上下文时使用 `verifier`。

回执在原有字段上增加：

- `teamId`：`team-*`；`mode`、`total/completed/failed/skipped/dedupedCount`、`tainted`；
- `boardCount` 与 `boardEntries`（最新最多 20 条，运行结束后供主会话直接查看；也可用
  `voidia_board_read` 按 `teamId` 回读）；
- 每项 `dependsOn`、`workDir`，以及仅执行过的成员才带 `routeTarget/model`；`skipped`
  成员带 `error: 'upstream-not-completed:<ids>'`。

`partial` 表示有成员完成、另有 failed/timeout/skipped；race 中胜者完成、其余被取消按
`completed` 计。执行状态与核验状态分开。工具回执的 `verification` 对每个已完成的
`coder` 或 `analyst` 列出 ID、直接复核员、状态和原因。有可比文件时同时列出路径、
内容摘要和输入摘要。任何一项未通过都会保留 `verificationGap`。

| 状态 | 判定方式 |
| --- | --- |
| `pending` | 没有直接依赖该成员的复核员，间接依赖也不算覆盖 |
| `insufficient` | 缺少可比较材料或完整回执、只说 PASS、复核未完成，或批量 FAIL 无法定位到单项 |
| `failed` | 结果不一致或有明确指向该项的 FAIL。其他复核员的通过意见不能抵消反例 |
| `stale` | 比对时发现已捕获的输入或结果内容变化或不可读 |
| `passed` | 所有直接复核员都返回完整的逐项数值和依据，宿主确认输入版本、顺序和该项结果一致 |

### 2.3 共享黑板与作用域

复用现有 `voidia_board_post/read`（不新增工具）：

- 探索分支 / 探索运行：原契约不变；`voidia_board_*` 工具面仍由 `hasExplorationRun` /
  `isExplorationSession` 激活。
- fanout 成员：`team_members.session_id` 自动锁定所属 `team_id` 与 `member_id`，无需也不可
  自报其他团队；`voidia_board_post` 的 `evidenceRefs` 仍走工作区路径收敛与存在性校验。
- fanout 成员每步由 `agent/pre-step` 的 `explore-board-*` 瞬态链注入最新 12 条摘要
  （标题「专才协作黑板」）；**不写入会话日志**。读取含 `external` 条目会调用
  `Authority.markSessionTainted`，写入自动继承 `external`，主会话读回也会被污染。
- 创建成员前若主会话已带 external 污点，或任一上游结果 `tainted`，新会话会先继承
  同一污点再启动；因此上游只读 KB/网页染污、未写黑板，下游也不能把后续写入洗成 local。
- 主会话可用 `runId = teamId` 读写自己发起（或同任务）的编队黑板；其他主会话/其他队成员
  一律 FORBIDDEN。
- Clean-Room `verifier` 成员不读写黑板，保持独立复算；工具执行层也硬拒。
- `requestId`（≤120 字符）为可选幂等键。同一黑板内，成员、类型、标题、正文、证据引用和信任级别
  归一化后相同的重试返回首条，其他情况报 `requestId conflict`。探索黑板与编队黑板共用规则。旧 `exploration.sqlite`
  打开时自动补 `request_id` 列与唯一索引。
- `SessionToolProfileState.isBoardMemberSession` 只放宽 `voidia_board_post/read` 两个工具：
  探索管理工具仍要求探索单/探索分支；fanout 成员不可见 `voidia_explore_*`。修复轮次
  （`branchForSession` 可回查但不在 `liveBranches`）也获得同一 board 可见性。

### 2.4 依赖波次与上游交接

`normalizeFanoutTasks()` 校验后用 Kahn 拓扑分层，按波次 `Promise.all` 执行：

1. 依赖全部 `completed` 的成员才进入本波；上游失败、超时、取消或跳过时，下游直接记
   `skipped`，不创建目录、不注册会话、不调用 `agents.create`；
2. 普通下游 prompt 增加 `[上游已交付 · 仅供引用，自述未经独立核验]`，含每个上游的
   `id/profile/status`、有界 summary（单条 ≤1200 字、合计 ≤3600 字）与产物路径；
3. `collectDirArtifacts()` 改为有界递归（深度 ≤4、最多 24 个非空文件，跳过 `.git` /
   `node_modules` / 虚拟环境等），嵌套脚本与结果可随上游交接；
4. 编队 `verifier` 使用全新原生会话。读权限只锚定自己的隔离目录，禁读直接上游的目录。
   宿主关闭全部工具，跳过普通上下文装配，不发送上游摘要、代码、产物、路径、记忆和黑板。
   主会话应给出不含答案的题面和原始数值。宿主无法判断题面是否暗示答案，也无法证明两个文件来自独立实验。

### 2.5 失败、摘要与取消语义

- `waitIdle` 返回后先检查 `itemAbort`，再检查 `handle.agent.lastTurn`：
  `interrupted` 记 `cancelled`，其余非 `completed` 记 `failed`，错误带
  `worker-<status>: <reason>`；旧 fake agent 无 `lastTurn` 时保留 completed 兼容。
- 摘要优先用 `lastTurn.text`；无正文时读 journal，出现正文即收；`seq` 连续 8 个 25ms
  轮询不变才提前结束，正文迟到不再因 `read.seq > 0` 被丢弃。会话结束前仍受
  `summaryWaitMs` 上限约束（默认 10s，等待不超过 5s）。
- race 首胜会 abort 兄弟并调用 `agent.cancel({kind:'system'})`；超时同理。取消/失败成员
  在 `finally` 中更新回执，子会话污点在释放前传染回主会话。
- 预算、CostArbiter、GPU 互斥与 `resolveTaskIdForSession` 归集沿用原路径；`abortTaskSessions`
  仍用于任务预算熔断。

### 2.6 数值复算示例与最终验收

工作区的 `raw.json` 内容为 `[3,4]` 时，可以提交以下参数。

```json
{
  "tasks": [
    {"id":"a","profile":"analyst","objective":"计算输入之和","contextFiles":["raw.json"],"resultFile":"value.json"},
    {"id":"v","profile":"verifier","objective":"计算输入之和","contextFiles":["raw.json"],"dependsOn":["a"]}
  ]
}
```

产出成员在自己的工作目录写入 `value.json`，内容为 `7`。复核员仅根据输入独立返回
`{"checks":[{"id":"a","result":7,"reason":"3+4"}]}`。宿主读取产物并比较两侧数值。
复核多项时，`checks` 中每个直接依赖应各有一条。明确的反例可写
`{"checks":[{"id":"a","verdict":"FAIL","reason":"漏加第二行"}]}`。

- 产出者和复核员必须显式声明相同且非空的有序输入。宿主以父会话权限读取工作区内单链接普通文件，
  每个文件最多 64 KiB。盲验只接受纯数值 JSON 或无表头的数值 CSV、TSV、TXT，排除
  `.voidia-subtask` 下的文件，序列化后合计最多 16,000 字符。非法盲验材料会被拒绝。
- 每个产出成员最多声明一个 `resultFile`，只接受工作目录根下的 JSON 文件名。
  结果限有限数值或非空数值数组，按 JavaScript 数值精确比对。需要容差、代码审查、文档核对或多个文件时，
  应另做专项检查。该回执只说明指定数值一致，不能确认科研方法正确，也不会自动触发 K1 验收。
- 所有者验收和自动验收都会重读各登记路径的最新证据。文件缺失、内容改变或送审后新增证据时，
  所有者验收保留待审状态，请驳回、重新登记再送审。自动验收失败则回到 `active` 并记录原因。
  旧的无证据所有者任务仍可人工确认。`/verify-clean --apply` 另行检查送审版本，不能把前一轮裁决套在新提交上。
  验收核对的是读取时的文件内容，未对后续文件修改加锁。

## 3. 验证与证据

- 2026-12-22 的 `fanout-verification.test.ts`、`fanout-collaboration.test.ts` 和
  `native-unified.test.ts` 覆盖不同输入、独立执行、回执冲突、逐项核验、原生请求隔离与黑板重试。
  `delivery-freshness.test.ts` 和 `background-and-cleanroom-commands.test.ts` 覆盖验收前文件变化、
  驳回重交、旧裁决拒绝和同内容不同来源的失效传播。

- 新回归 `test/runtime/fanout-collaboration.test.ts` **FC1–FC12**：跨队/跨父会话作用域、
  盲验禁入、污点传染与父/上游污点继承、持久黑板的成员/摘要/重开回查、依赖波次与
  verifier 读隔离、`lastTurn` 失败/interrupted 与 skipped、非法 DAG、最新 12 条注入、
  去重别名、启动 interrupted 恢复、requestId 幂等、owner `teams` 只读视图、旧库迁移与
  archive 计数。
- 2026-12-19 历史定向回归：编排/探索/工具面/架构边界/owner-v2 生产接线/归档 **119/119**（见当日 handoff）；
  全量 **428 文件 / 2,290 项全部通过（499.4s，0 失败/跳过）**，`typecheck` 0 错。
- **未调用真实模型**，所有协作路径由确定性
  fake agents + 真实 SQLite/Authority/Ledger 验证。真实模型下的协作收益与成本尚未测量。

## 4. 未做 / 明确边界

- 未新增异步启动/轮询/恢复 `voidia_fanout` 的工具；当前仍是一次阻断式工具调用。
  持久 team 记录用于回查、恢复标记与后续扩展，不是自动续跑协议。
- 未做跨队通信、自由聊天室、成员间直接 `agent.steer`（探索分支的 `voidia_explore_steer`
  不变）；保持「主会话发起/整合、成员单跳」。
- 未改桌面 UI；owner 侧可经 `what:'teams'` 读取编队快照。
- S1/S2 仍由 `createStopHooks.cancelAllTurns()` 取消全部 agent；本轮的
  `lastTurn` 判定保证被取消的 fanout 成员不会被记成完成，未新增独立批量 abort 钩子。
