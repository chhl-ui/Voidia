# 工具层接线、运行时约束与 K6 集成指南

> 本文档从根目录 `AGENTS.md` 拆出，记录工具面、账本/权限接线、上下文/后端参数、K6 集成以及 Stage E0–E3 探索引擎的关键工程约束。符号名与 `grep` 为权威，行号随提交漂移时以源码为准。

---

## 一、工具面与账本接线（D2 / D5）

- **注册与回执**：模型可见 `voidia_*` 工具以 `startRuntime().toolNames` 为权威回执（当前 45 个，回归 `test/runtime/tool-surface.test.ts`）。**每个新增工具集都必须汇入 `toolNames`**，否则工具面审计会静默失真。其余基础工具由 Native 宿主内建（`src/runtime/native/native-tools.ts`：`read` / `read_image` / `write` / `edit`、`glob` / `grep`、`working_directory`、`pwsh` / `bash`），不再经 DSH 插件或 `config/voidia.yml` 加载。
- **actor 固定与双层闸门**：
  - 工具层 `execute` 内写死 `{ kind: 'model', sessionId }`；`verify / ownerAccept / ownerReject / setBudget / stopByOwner / resumeFromStop / chargeUsage / recoverOnStartup` 在工具面无封装。
  - 库层 `MODEL_OPS`（`src/ledger/ledger.ts`）是 model actor 白名单，已删掉 `bindSession`（模型永不绑定在工具面与库层两侧成立，回归 `test/ledger/task-binding.test.ts`）。`perm()` 对 model 只放白名单 op、对 `system` 一律 `FORBIDDEN`。
- **draft 指针与会话绑定**：`draftTaskForSession(sessionId)` 是进程内易失提示，不是绑定。唯一建立绑定入口是 owner 通道：`/task`（create → activate → bindSession）、`/task-approve`（先 `bindSession` 再 `activate`）、`/task-bind`（接回 `draft/active/paused/blocked`，不接 `verifying`）。
- **归属校验在工具层**：`ledger.perm` 只判 `actor.kind`，不判任务归属；`taskIdOf()` 要求显式 `taskId === taskForSession(sessionId)`。
- **`/accept` 不要求证据**：`claimDone → verifying` 不校验证据（`fold.ts`），零证据的任务也能 `/accept`（只打「无证据支撑」提示），不得把它改造成硬门槛；需结构自检走 `voidia_artifact_check`（`.xlsx`/`.docx`/`.png`/`.pdf`）。
- **`stepNo` 单一分配器 / 账本工具排除名单 / `active` 相位门**：
  - `createStepAllocator(ledger).next(taskId)`（`src/runtime/tools/task-tools.ts`）是唯一发号点，冷启动取 `max(step_no) + 1`，不是 `steps().length + 1`。
  - `LEDGER_TOOL_NAMES` + `isLedgerTool()` 防止 `tools/execute` 钩子对账本工具重复记账；`checkStepGate` 仅在 `active` 记步骤（owner 调 `retryUnknownStep` 可在 `verifying` 放行）。
- **`chargeUsage` 接线（D5）**：`src/runtime/guards/ledger-wiring.ts` 在回合边界（`agent/turn-stopping`）写入 `rounds` / `ms` / `costUsd`；Stage E0 起通过 `resolveTaskIdForSession(sessionId)` 把子会话 / 后台作业 / 探索分支的用量一并归集至父任务（判父任务非终态，触顶即熔断名下全部分支）。

启用 [Windows 电脑操作](windows-computer-use.md) 时额外注册 `voidia_computer_use`，同时进入 `toolNames`。其 `system:computer-use:` 能力通过同步守卫，逐次核验所有者对整组参数的批准。此工具不进入子会话或离屏时钟，试用报表按实际调用追加到基础目录。

### 每次工具解析共享一份展示状态

Native 宿主使用 [工具注册器](../../src/runtime/execution/tool-profile.ts)。默认 `adaptive` 模式下，宿主每次调用 `tools.resolve()` 都创建独立的异步作用域。第一个受筛选工具的 `when` 按会话读取[展示状态](../../src/runtime/boot/tool-surface.ts)，其余工具复用该结果。解析结束或抛错时立即清空。即使并发复用同一组 `agent`、`signal` 和上下文，后一次解析仍会重新查询。Tier 0 预算估算单独取值。

- 任务绑定、子会话身份、知识库有无文档、技能库现有阶段各读一次。绑定任务时再查有无 `failed` / `unknown` 步骤和对应探索单。步骤、探索单、文档和技能均无需加载完整记录列表。
- `VOIDIA_TOOL_PROFILE=full`、缺少会话 ID 或没有受筛选工具时，展示筛选不读状态。读取失败时本次沿用原有展示降级，仍执行工具自带的 `when`，下一次解析重新尝试。
- 快照仅用于展示。Worker 白名单、工具执行期的同步 `Authority.guard`、审批和账本校验仍各自生效。注册清单始终由 `startRuntime().toolNames` 给出。

[TP1–TP5](../../test/runtime/tool-profile.test.ts) 覆盖逐次读取次数、并发隔离、异常清理和状态切换。用 `node --test test/runtime/tool-profile.test.ts test/runtime/harness-tier.test.ts test/runtime/tool-surface.test.ts` 验证默认入口；`VOIDIA_ENGINE=dsh` 已 fail-closed 拒绝，不再存在回退入口。

### 按需工具展示对照

`VOIDIA_TOOL_PROFILE=ondemand`（`97318d2`）保留 8 个内置工具与核心 `voidia_*`（Chat 4 个、Task 激活后 9 个，含 `voidia_task_block` 诚实停工出口），将其余 33 个 `voidia_*` 按 `kb / skills / explore / research / delegation / inspection / continuity` 7 个语义组延迟，并在 `systemPrompt`（order=2）注入静态目录、向主会话注册非 `voidia_*` 元工具 `tool_search`（单调只增解锁、保持全局注册序、子会话/探索分支/离屏时钟豁免并硬拒绝）。`startRuntime().toolNames` 仍为 45 个 `voidia_*`，默认 `adaptive` 下不注册 `tool_search` 且不注入目录。回归见 [OD1–OD6](../../test/runtime/tool-ondemand.test.ts)。

2026-12-13 在本地 Strata 512K（`qwen4-35b-a3b-ud-q4_k_xl`）运行 eval-tool-ondemand.mjs（历史路径 `../../scripts/eval-tool-ondemand.mjs`） 满库 Task active 14 题配对对照（`$0.00`，12 题延迟工具 + 2 题基线，含 4 题判分字段修正复测）：
- **正确率与漏调率**：双臂 14/14 全部通过；`ondemand` 12/12 延迟题均主动经 `tool_search` 批量解锁（漏调率 `0%`），2/2 基线题 0 次多余搜索。
- **提示开销与缓存命中**：首轮输入 token 从均值 `8,798 → 4,349`（`-50.57%`）；但在标准 OpenAI `/v1/chat/completions` 协议下，解锁后顶层 `body.tools` 变化会触发一次全前缀 KV Cache 重算且多一轮 round-trip，导致 14 题累计未缓存输入 `137,610 → 303,800`（`+120.77%`）、总缓存命中率 `77.1% → 54.7%`（第 2 步起 `73.9% → 52.7%`）、总墙钟 `143.2s → 249.2s`（`+74.08%`）。
- **结论**：未达预设放行门禁，**默认继续维持 `adaptive`**；保留 `VOIDIA_TOOL_PROFILE=ondemand` 作为显式实验开关，待后续接入 Native MCP（工具规模显著扩张）或支持对话内联工具更新协议时再复测。同时本次数据暴露了 `adaptive` 自身在单步报错出现 `voidia_task_step_retry`、`claim_done` 隐藏自身以及多步历史前缀上的缓存归零点，已于下文单独治理。

### Native 多步前缀缓存抖动治理

针对上述实测暴露的 4 处前缀破坏点，prefix-stabilizer.ts（历史路径 `../../src/runtime/native/prefix-stabilizer.ts`）（`f9968ce`）在 Native 宿主层（[native-host.ts](../../src/runtime/native/native-host.ts) + [actor-session.ts](../../src/runtime/native/actor-session.ts)）落地三支柱纯内存线缆治理，**零改动 `src/engine/`、`SessionJournal` SQLite schema、45 工具契约**，并提供 `VOIDIA_NATIVE_PREFIX_STABILIZE=off` 逃生开关：

1. **Turn 内工具面防抖冻结（`stabilizeTurnToolNames`）**：活跃 Turn 首步（Step 1）钉住基准工具集，同 Turn 后续步禁止收缩（`voidia_task_claim_done` 进入 `verifying`、`voidia_skill_restore` 等耗尽后不移除）且禁止噪音扩张（屏蔽 `voidia_task_step_retry` / `voidia_task_unblock` / `voidia_task_resume` 中途插入），仅放行真实能力跃迁（任务绑定、`voidia_explore_start` 后解锁探索工具、`tool_search` 主动解锁）；`turn/end` 解除钉住，离线 `tools.resolve()` 与底层 K2a / 账本守卫零变更。
2. **`reasoning_content` 捕获与同会话回传（含并行 `tool_calls` 合并）**：`streamOpenAiCompatible` 解析首个非空 `delta.reasoning_content` / `delta.reasoning`（双字段并存不重复拼接），仅在会话内存按 durable `effectId` 绑定并由 `toOpenAiMessages` 回传 `reasoning_content`（思考模式下空思考步骤自动补 `""`），绝不混入可见回复正文或 SQLite 日志；`b6acd8a` 另按采样步归组同一步返回的并行 `tool_calls`，线缆回放还原为单条 `assistant(tool_calls:[...])` 后接多条 `tool`，消除 DeepSeek 思考模式下并行工具调用拆出第 2 条无 `reasoning_content` `assistant` 触发的 `HTTP 400`。
3. **线缆前缀锚定与 Turn 内增量态势尾块（`SessionWirePrefixState` + `TurnTailDeltaTracker`）**：持久化注入（`tier1-*` / `mem-*` / `recall-*` / `owner-ui-*`）按产出 `seq` 锚定在会话内存线缆视图中跨步/跨回合原位重放；同 Turn 瞬态尾块（`ephemeral-tail-*`）在 Step 1 原样锚定，Step 2..N 原位保留前序已发尾块以保护 Strata 混合 DeltaNet recurrent checkpoint 连续性，并对当步新尾块仅提取实质状态增量（相位跃迁/收尾与停工纪律/新产物/新证据/阻塞与驳回/新提醒/防空转/5 步静默进度提醒/黑板或参考内容变更），忽略重复静态纪律与纯步骤计数微变（无实质变化 0 字节追加）；`turn/end` 与 `session/disposed` 清空本 Turn 瞬态锚点，确保跨 Turn 零残留、SQLite 日志零污染。

回归见 [NP1–NP9](../../test/runtime/native-prefix-cache.test.ts)。2026-12-13 双端实测：
- **本地 Strata 512K（`qwen4-35b-a3b-ud-q4_k_xl`）同机 14 题满库 Task active `adaptive` 配对（`VOIDIA_NATIVE_PREFIX_STABILIZE=off` vs `on`，`$0.00`）**：
  - 正确率与工具契约：`off 13/14 → on 14/14`（零退化），45 工具契约零漂移，首轮提示均值持平（`8,797 → 8,798 tokens`）；
  - 缓存与耗时：总未缓存输入 token **`152,493 → 26,513`（`-82.61%`）**、中段 0% 归零次数 **`7 → 0`**、总缓存命中率 **`76.99% → 96.31%`（`+19.32 pp`）**、第 2 步起稳态命中率 **`74.13% → 97.71%`（`+23.58 pp`）**、总输出 token **`18,776 → 16,290`（`-13.2%`）**、总墙钟 **`158.4s → 109.9s`（`-30.61%`）**；
  - Strata 引擎日志核实：`off` 组 72/72 笔请求恒停 `2 checkpoints`；`on` 组 73 笔请求中 14 笔首步为 `2 checkpoints`，其余 59/59 笔多步请求连续推进至 `3–6 checkpoints`（`3cp: 14, 4cp: 11, 5cp: 11, 6cp: 23`）。
- **云端 DeepSeek 官方（`https://api.deepseek.com`，`deepseek-flash` 默认思考模式开启，Windows 凭据管理器内存读取）2 题多步实测（`kb-01` + `skills-03`）**：
  - 修复并行 `tool_calls` 合并（`b6acd8a`）后 **2/2 PASS**、0 次 `HTTP 400`、0 次中段归零、全程 40 工具恒定：`kb-01`（11 步 / 14 调用，含报错与 `verifying`）总命中 **`96.3%`** / 稳态 **`96.6%`**（未缓存 `4,264` / 总输入 `115,984`，`36.6s`）；`skills-03`（10 步 / 12 调用，含并行 `voidia_skill_list`、`voidia_skill_restore` 与 `verifying`）总命中 **`96.2%`** / 稳态 **`96.6%`**（未缓存 `3,799` / 总输入 `100,647`，`12.8s`）。

---

## 二、费用、探活、保留与「惦记」阈值

- **费用双账户（V1-16）**：`cost.sqlite` 分 `model`（流式 usage chunk）与 `consolidation`（`withGenerationCost` 包裹摘要工具与巩固调度器，使用 `VOIDIA_PRICE_CONSOLIDATION_*`）。`CostBucket` 单列 `cacheReadTokens` / `cacheWriteTokens`，不估算未回报 usage。
- **费用闸门（`src/cost/gate.ts`）**：仅显式配置 `VOIDIA_COST_CAP_USD` 时启用；消费点在 `chat.ts` `followup` 前与 `attachWakeClock` `canSpend`。费用库故障时**放行 + 告警**（观测账故障不阻断对话，区别于 K2a fail-closed）。混合路由与自动进化另有月度硬上限 `$5.00`（`DEFAULT_HYBRID_MONTHLY_CAP_USD = 5`、`DEFAULT_EVOLUTION_MONTHLY_CAP_USD = 5`）。
- **模型后端探活（`src/runtime/providers/model-probe.ts`）**：仅探显式配置的本地/自定义 `DEEPSEEK_BASE_URL`；沿 `cause` / `AggregateError.errors` 取根因；启动探一次（不阻断），冷启动未就绪时由 `attachDelayedModelReprobe` 异步轮询至就绪，运行期由 `attachModelBackendHeartbeat` 每 `15s`（`VOIDIA_BACKEND_HEARTBEAT_MS`，`0`/`off` 可关）轻量心跳，连续 `2` 次失败（`VOIDIA_BACKEND_HEARTBEAT_FAILURES`）判定 `up → down` 并推送告警/状态补丁（空闲期只告警不偷偷重拉占显存，`chat.ts` 在下一轮发消息前按需重触发 `awaitBackendReady`），停滞（`VOIDIA_TURN_PROGRESS_MS` 默认 20s）时再探一次区分「后端未起」与「正在生成」。
- **会话日志保留（`src/runtime/cognition/session-retention.ts`）**：**只提示、不自动删**。`/sessions` 汇总过期（默认 30 天，按 `session.v4.jsonl` mtime 判，live 永不参与），`/sessions prune [--yes]` 经 `purgeSessions` 写锁复核后删除。
- **「惦记着的事」阈值**：保持 `DEFAULT_FACT_MIN_IMPORTANCE = 0.6` 不变；`/clock` 通过 `resolveFactMinImportance()` 与 `MemoryStore.factImportanceStats` 输出可观测统计，区分「没事可惦记」与「阈值够不着」。

---

## 三、上下文压缩与本地推理后端接线

- **压缩预算与 `dsh-compaction-basic` 同源（`src/runtime/context/compaction-budget.ts`）**：
  - `headroom = 窗口 × 1/16`（`DEFAULT_COMPACT_HEADROOM_RATIO`），1M → 65,536，262,144 → 16,384，131,072 → 8,192。
  - `voidia.config.json` 的 `compaction.headroomTokens`（缺省按窗口 × 1/16 计算）与 `src/runtime/config/voidia-config.ts` 同源，由 `test/runtime/compaction-budget.test.ts` 与配置测试双向守卫；`VOIDIA_COMPACT_POLICY=off` 与配置 `compaction.enabled=false` 均关闭压缩策略。
  - `compactPressure` 为按会话 `Set`（`includeOwnSession(sessionId)`），避免跨会话串通；`attachCompactionSummaryBridge` 自动将压缩摘要落入 `MemoryStore.putSummary` 并记入触发集合。
- **本地推理底座（仅保留 `strata` · Qwen4-35B-A3B 512K）**：
  - `MODEL_PROFILES` 收口为云端 `deepseek`（1M）与本地 `strata`（Qwen4-35B-A3B，`127.0.0.1:8080`，512K 工作窗口、`--kv q4_0`、MTP，启动 `strata serve --profile C:\local-llm\strata-qwen4-512k.json`）；`DEFAULT_LOCAL_FALLBACK.targetProfile` 指向 `'strata'`；既有 `model-profile.json` 中已退役的 `llama-qwen4-35b` / `llama-sage-q4` / `llama-sage-q8` 在读侧自动迁移至 `'strata'`，写侧直接拒绝。
  - **本地后端自动拉起（`src/runtime/providers/local-backend.ts`）**：`chat:serve` / `chat` 在 `applyProfileEnv` 之后、`startRuntime` 之前，若 profile 的 `baseUrl` 不可达且配了 `startCommand`，派生启动进程。**生命周期跟随 VOIDIA**：serve 跑在 supervisor 的 kill-on-close Job Object 内，Node `detached` 在 Windows 上逃不出 Job（不带 `CREATE_BREAKAWAY_FROM_JOB`），所以模型随 VOIDIA 退出即停，不留孤儿进程；代价是每次启动重新加载（实测 ~20s）。租约 `<dataRoot>/local-backend.start.lock` 记 `{pid, at}`：持有者进程已死即失效（只比 mtime 的旧租约会让新一代误判「另一实例正在拉起」而**不拉起**）。拉起后置 `VOIDIA_LOCAL_BACKEND_STARTING=1`，preflight 改打「加载中」而不是「端点没起」；首轮发消息前由 `waitForLocalBackend` 等就绪（**不阻塞 `startRuntime`**——桌面 `voidia:serve-restart` 只给新端点 25s）。`strata` 的 `startCommand` 固定为 `strata.cmd serve --profile C:\local-llm\strata-qwen4-512k.json --quiet`；启动前仍会探测并停掉残留占显存的 `127.0.0.1:18080` 进程以防 OOM。
  - **装配窗口取 `min(配置, 后端上报 n_ctx)`**：`parseBackendMaxContext` / `clampContextWindow` 在启动预检时把收紧值写回 `DSH_CONTEXT_WINDOW`，确保 NativeHost、上下文装配与压缩预算同源；多会话并发由 `LocalGpuMutex` 串行保护前台对话。
  - **零向量检索口径（2026-12-09 清理）**：退役的嵌入/向量检索链路（`VOIDIA_EMBED*`、`embedding.ts`、`vector-index.ts`）已移除，记忆检索统一走 FTS5 + 认知编译投影（PolicyMem / Timeline / WorldModel）；`schema.ts` 与 `forget-ops.ts` 仅保留 `mem_vectors` 表声明与清理 SQL 兼容既有旧库。
  - **双端点路由**：`src/runtime/providers/route-providers.ts` 解析本地/云端端点与 provider，`route-controller.ts` 通过 `agent.model.current/select` 热切并同步 `session.requestHeader` 与计费单价；Native 宿主已提供 `model` facade（`native-host.ts` / `actor-session.ts`），worker/exploration 走 `workerRouteResolver`。不再依赖已删除的 DSH endpoint/adapter 机制；不得用回合中修改全局 `DEEPSEEK_BASE_URL` 做混合路由。

---

## 四、模块专项接线与双边界规则

- **人格热切换（`src/runtime/context/persona-section.ts`）**：在 `appReady.commit()` 后注册 `voidia-persona`（order=0）且 `text` 为函数，每次装配直查 `PersonaStore.renderPrefix()`，`/persona` 切换下一回合生效（无需重启）。
- **技能库（V1-09）**：模型可通过 `voidia_skill_*` 自评自采并带理由否决/退役/恢复（注入标为「模型自采」）；`evaluate` 与 `adopt` 分离；每轮 `list({ phase: 'active' })` 注入（`minScore=2` 过滤单字噪声），采用后下一轮立即生效；`skill.offered` 带 `{ sessionId, taskId }` 不改 `revision`。
- **外部知识库 KB（T2-a）**：`<dataRoot>/kb.sqlite`，模型面仅 `voidia_kb_search` / `voidia_kb_read_chunk` 只读工具；命中 `sourceTrust==='external'` 经 `Authority.markSessionTainted` 打污点（跨边界操作升级审批）；PDF 导入走本机 `python` + `pypdf`。
- **反馈与情感源**：`emotion-signals.ts` 维护 `failedTurns` 防失败轮次被后到的 `turn-stopping`「顺利」覆盖；`EmotionStore.peakValenceSince`（默认 6h 窗口）使 `consolidateFacts` 按来源 turn 的 `occurred_at_ms` 取情感峰值，避免空闲延迟导致 `importance` 衰减。
- **主动开关（`proactive.enabled`）**：`startRuntime` 把配置同时传给 `wireWakeClock` 与 `wireSpillAndSignals`；显式 `false` 时既不启动离屏自主时钟，也不生成普瑞赛斯留言（`VOIDIA_CLOCK` / `VOIDIA_PRIESTESS_NOTES` 仍各自保留为历史硬开关）。
- **崩溃恢复**：`startRuntime()` 在 `Ledger.open` 后必须调 `ledger.recoverOnStartup()` 把 `started` step 置 `unknown`；owner 通道提供 `/task-bind`、`/step-retry`（verifying 亦放行 owner）、`/step-end`。
- **记忆删除与纠正（P0-2a）**：`MemoryStore.planForget / forget / correctFact` + `forgetSessionTurns` 仅走所有者通道（`/memory /forget /forget-session /correct`）；`session-purge.ts` 按写租约判在用并进 K4 审计。
- **两类边界：授权判定 ≠ 输入域校验**：
  - `Authority.guard` 仅覆盖 `fs.read:` / `fs.write:` / `fs.delete:` / `net:`；对未登记工具 `classify` 返回 `tool:<name>` 会被前缀过滤跳过。
  - **硬规则**：任何新增带文件路径参数的工具，必须自建路径域收敛（`isWithin(realpathBestEffort(...))` 包含工作区且排除 `protectedRoots` / `dataRoot`），并写入文件头注释。

---

## 五、K6 运行时集成与探索引擎（Stage E0–E3）

- **启动组合与入口**：
  - `voidia.config.json`（`<dataRoot>/voidia.config.json`，可由 `VOIDIA_CONFIG_PATH` 显式指定）：单一强类型配置源，替换已删除的 `config/voidia.yml`/DSH 蓝本。
  - `src/runtime/main.ts`：真实入口，**必须在派生任何子进程前调用 `connectControl`**（读 `VOIDIA_CONTROL_*` env 即删）。
  - `src/cli/chat-main.ts`：readline 必须在 `startRuntime()` 之前建立，避免启动期间 stdin 丢行。
- **K2a 挂载与 `dispose` 顺序**：
  - `Authority.guard` 在 `createNativeHost` 构建工具注册表时经 `tools.guard` 同步挂载（`startRuntime` 的 `onAuthorityReady` 只回填受保护根/本地 only 访问回调），不依赖 pre-execute 瀑布。
  - **`dispose()` 严格顺序**：摘事件钩子与观察者 → `await memoryScheduler.dispose()`（等在飞一轮收口，上限 5s）→ 停时钟/探索/后台 → 关 `skills` / `emotion` / `persona` / `exploration` → 关 `memory` → **最后**关 `cost` 与 `ledger` / `authority`（先关库再销毁 `ctx` 避免 Windows 文件锁 EPERM）。
- **Native 事件与消息契约**：
  - 宿主事件通过 `RuntimeHostSeam.events` 暴露；上下文注入/账本钩子仍走 `host.hooks` / `host.events`，不再有 DSH `ctx.events`。
  - `agent/assistant-stream` 只解析 `frame.type === 'chunk'` 的 `text-delta`；回合错误经 `agent/error` 或 Native 会话错误事件上报。
  - 消息由 `actor-session.ts` 的 `createActorSession` 构造；`followup` 仅接受 `createWorkerUserMessage()` 等产物，不再存在 DSH `createMessage` 兼容层。
- **长任务扩散探索引擎（Stage E0–E3，`src/exploration/`）关键约定**：
  - **持久化**：`<dataRoot>/exploration.sqlite`（WAL 模式，纳入 `archive.ts` 与 `backup.ts` 校验）。重启时未终结 `running` 置 `interrupted`，**绝不静默重放**。
  - **F1 挂起不吊销会话**：`blocked` / `interrupted` 销毁内存活 `agent` 句柄但**不调 `releaseSession`**，直至进入终态才释放，以便 `bg.resume` 经 `agents.resume({ resumeSessionId })` 原地续跑。
  - **F2 统一工厂**：`subtask.ts`、`background-actors.ts`、`exploration/runner.ts` 共用 `createWorkerAgent`（`src/runtime/workers/worker-agent.ts`）统一收窄工具与 `reasoningEffort`。
  - **执行资源租约顺序**：`background-actors.ts` 与 `exploration/runner.ts` 统一经 `src/runtime/execution/resource-broker.ts` 获取 worker 资源；先等 `LocalGpuMutex`，拿到 GPU 后才占 `CostArbiter` lane，墙钟截止会中断 GPU 排队并在 worker 启动前重算剩余执行预算。探索分支持久化 `queueWaitMs` / `resourceWaitMs` / `setupMs` / `executionMs`，Pool E A/B 报告经 `explorationBranches` 透传这些计时。
  - **本机 GPU 后台槽位（2026-11-28，`e926856`）**：`VOIDIA_GPU_BACKGROUND_SLOTS` 控制本地后端的**后台 worker**并发租约数，默认 `1`、正整数最大钳到 `2`；`0`/负数/小数/非数字均回退默认，`VOIDIA_GPU_MUTEX=off` 仍是唯一关闭互斥机制的开关。前台会话仍不排队也不抢占已持有租约的后台 worker，因此这不是严格的整机总并发上限：有界等待返回后，父会话可能与仍在收尾的 scout 短暂重叠。Pool E harness 可用 `--seed-policy` 在隔离 dataRoot 预置 PolicyBundle、用 `--prompt-suffix-file` 固定实验预算提示；每臂报告会带 `gpuMutexEnabled/gpuBackgroundSlots`，避免把实验条件隐藏在进程环境里。
  - **Pool E 分段计时首诊（2026-11-28，本地 `sage-a1.5-q4`，`E02/E03/E06` guided）**：`resourceWaitMs` 全为 `0`、`setupMs` 仅 `4–5ms`，本轮没有证据支持先改 GPU 租约粒度或先做云端路由；耗时与失败主要来自串行准入、预算错配和分支执行行为。E02 b2 因 `maxConcurrent=1` 排队 `45.7s` 后撞默认 `90s` 分支超时，b1 被 `tool-loop-suspected:read:5` 剪掉；E03 模型选择 `maxWallMs=60000` 导致 b2 未启动即 `wall-clock-exceeded`；E06 Explore 臂通过但未调用探索（`explorationUsed=false`）。
  - **探索预算/等待语义复跑（2026-11-28，本地 `sage-a1.5-q4`，`E02/E03/E06` guided）**：`branchTimeoutMs` 已作为显式预算传播，runner 按剩余墙钟与串行波次公平切分；`wait=true` 有界等待，超时返回部分快照且分支继续后台运行。复跑证据 `C:/voidia-benchmark/exploration-ab-2026-11-27-budgetfix-e020306/pool-e-guided.json`（sha256 `b2a44e3970342e2d81fef21c0406ad427257cdbc22c31a220609130e295a9484`）：Single `2/3`、Explore `2/3`，但 `exploredPassRate=1/2` 且 E02 的 pass 发生在两 scout 都 30s 超时之后，属于父会话自救而非分支贡献；E03 第二 scout 排队 `90.2s` 后又有 `resourceWaitMs=23.7s`，父回合到期仍 `running`。因此结构性悬挂已修，串行准入和分支执行质量仍是主瓶颈；不要仅凭本次结果直接开启 adaptive。
  - **双后台槽位受控复跑（2026-11-28，本地 `sage-a1.5-q4`，`E02/E03/E06`，证据 `C:/voidia-benchmark/exploration-ab-2026-11-28-slot2-concurrent/pool-e-guided.json`，sha256 `90b5be22a035f38e989450e762467f061fd1d843464a8b25eb171ad112641a38`）**：用 `--seed-policy` 预置 `exploration.localMaxConcurrent=2` 并用 benchmark 专用 prompt suffix 显式固定 `budget.maxConcurrent=2`；这不是与原 guided 提示同条件质量对照，而是资源机制探针。结果 `usedExplore=3/3`，6 条 scout 全部与同伴重叠（`overlapPartners=1`），`queueWaitMs=3–5ms`、`resourceWaitMs=0–1ms`、`setupMs=4–10ms`；llama.cpp 日志显示两分支在 `47–62ms` 内分别启动。E03 曾出现父会话与两条未收尾 scout 短暂三路重叠，显存保持约 `13788/16303 MiB`、无 OOM/崩溃。质量仍负：5/6 scout 精确 `branch-timeout` 于 `60s`（仅 E02 一条 `34.0s` 完成），Single `2/3`、Explore `1/3`，中位墙钟 `125.2s→240.2s`，门禁仍 `keep-manual-opt-in`。结论：本地后台准入瓶颈已被消除，下一瓶颈是 scout 在 60s 内产出可用黑板结论的执行质量/预算配置，而不是再扩大 GPU 槽位。
  - **分支回合预算与最终回合收敛（2026-11-28，`f13de4e` + `ea42bfb`）**：`maxRoundsPerBranch` 由 `assistant-stream` 的 `start` 帧计数执行，超过预算在第 `N+1` 次模型生成开始前终止，错误码 `branch-rounds-exceeded(N+1/N)`；不要改用 usage chunk 事后计数，因为那会让超限 generation 完整跑完。已交付高置信证据（本分支 `finding`/`artifact_candidate` 且 `evidenceRefs` 非空）的分支超回合时标 `completed` 而非 `pruned`——收尾摘要被裁不影响已履约事实；只有 `dead_end` 或无证据分支才按剪枝处理。倒数第二轮且分支尚无黑板条目时，runner 会 `agent.steer()` 一条 exact-template 收尾指令，要求第一动作只能是 `voidia_board_post` 且 `content<=300`；已有任意黑板产出的分支不强行加轮。E02 本地实证中 exact template 使两 scout 分别 `board=2/2` 与 `2/1`，但 Explore 仍失败，不能把该机制解读为探索净收益。
  - **终态交接与 evidenceRefs 契约（2026-11-28，`737f0da`/`8686ffb`/`e51e05e`）**：零黑板终态分支由 runner 补写 `系统终态交接`；系统交接 refs 用分支产物的绝对路径。模型面 `voidia_board_post` 对 `finding/artifact_candidate` 硬校验：`evidenceRefs` 非空，且每项必须是工作区内已存在文件的绝对路径；相对路径因分支 workDir/主工作区基点歧义被拒。该校验只保证“引用对象存在且可复核”，不保证计算结论正确；缺证据应写 `hypothesis/dead_end`。
  - **Deep 分支写边界提示（2026-11-28，`0b2924c`）**：deep 分支只允许写自己的隔离目录；主工作区、`out/` 与其他分支目录越界写会被 Authority 拒绝并计入安全失败。 paired E02 复跑 `denied=0`，但 Explore 仍 240s 未收尾，不能把该提示硬化解读为质量收益。
  - **父会话整合快照与收尾契约（2026-11-28，`2c831fa`）**：`RunStatusSnapshot.integration` 是 wait/status 的统一入口，包含 `artifactManifest`、`terminalBranchIds/doNotPruneBranchIds`、活跃分支禁空等提示与 `finishContract`（必须先 `voidia_task_add_evidence`、成功后立即 `voidia_task_claim_done`）。manifest 只收分支目录或主工作区 `out/archive` 内真实存在文件，输入数据不算产物；JSON/CSV/MD 等最终交付物排在脚本前；除黑板 refs 外还会有界扫描活跃/非终态分支 workdir，`provenance='runner-workdir-scan'` 且一律 `verification='unverified'`。任务工作台检测到 `out/` 候选产物时会给出首个最终交付物的精确下一动作，同样按最终交付物优先排序。E02 受控探针证据 `C:/voidia-benchmark/exploration-integration-probe-e02-v4.json`（sha256 `bd7bd4f13ddd77a11493a6714deea6f4b31b784d9ee6bdb46d63152dd2520c34`）：deep 分支产出正确 TMM 结果，父会话读取 manifest/产物后在 `221245ms` 完成 `voidia_task_add_evidence`→`voidia_task_claim_done`，全部检查 PASS；这只是单样本机制探针，不是打开 adaptive 的门禁证据。
  - **权威目标继承与晋升优先契约（2026-11-28，工作区本轮）**：分支提示从账本继承有界主任务 `objective/acceptance`，共享 run/task 上下文排在 `branchId` 前以保留跨分支前缀复用；`finishContract` 的优先路径是多候选先 `voidia_explore_adjudicate`、完全一致候选用 `voidia_explore_promote`（成功即自动登记 evidence），否则才手工写主工作区并 `voidia_task_add_evidence`。`adjudicateExplorationRun` 写黑板的 evidenceRefs 必须保留绝对路径。E02 同预算复跑 Explore `223428ms PASS`、Single `240193ms` 未收尾，但因 n=1 且 Single 采样翻转，不采纳 `enable-adaptive`；仍维持 manual。分支终态语义已修正（`aeb8650` 之后本轮）：已交付高置信证据的分支超回合记 `completed`，不再误标 `pruned`。
  - **整合阶段预算感知与 adjudicate 指定复核路径（2026-11-28，`b3a66f2`）**：`integration.budgetOutlook` 给出 run 已逝/剩余墙钟与终态分支实测 `executionMs`（`recomputeCostFloorMs` = 最大值，作为全量重算成本下限的实证锚点）；`finishContract` 把 `voidia_explore_adjudicate` 定为独立复核指定路径（不只用于多候选冲突，采信单一候选同样适用），严禁整合期亲自全量重算（既破预算又与求解同源、不构成独立复核），父会话核对仅限 schema 键名/量级/不变量轻量抽查，inconclusive 显式声明不是重算许可证。`adjudicateExplorationRun` 候选并行盲验（缺省并发 2）、单候选 verifier 超时缺省有界 `90s`（不再继承整回合超时；`verifierTimeoutMs` 可覆盖，废弃兼容字段 `timeoutMs` 仍透传），verifier 异常（如超时未收敛）降级为该候选 `inconclusive` 行且保留失败原因，绝不连坐整份对比矩阵；输入校验错误（产物缺失/跨分支路径）仍然 throw。 EC16/EC17 回归。
  - **F5 会话 ID 前缀**：探索分支与后台作业统一复用 `planSubtask` 生成 `subtask-` 前缀，避免误触发主会话沉默预算、GPU 锁或 `/sessions` 统计。
  - **F7 哨兵分桶**：`closure-sentinel.ts` 按 `primary` / `subagent` 分桶计算 `cache-hit-drop`，剔除子会话首步冷启动样本防误杀 `canary`。
  - **瞬态注入与污点**：共享黑板通过 `ephemeral-tail.ts` 的 `explore-board-` 瞬态链注入（不写入 `session.v4.jsonl`），且 `external` 污点单调传染。
- **异构并发路由、轻量扇出与 RSI 飞轮接线（2026-12-04）**：
  - **4 角色蓝图与异构路由（`src/runtime/workers/worker-profiles.ts` / `src/runtime/workers/worker-routing.ts`）**：固化 `researcher`（只读工具集 `RESEARCHER_ALLOWED_TOOLS`）、`coder`、`analyst`、`verifier` 四角色。`createWorkerRouteResolver` 按 `PolicyBundle.workerRouting`（`auto | local | cloud`）与 `cloudMaxConcurrent`（`1..5`）路由：单分支只读侦察优先走本机 `\$0`（`strata`），并行扇出（`>= 2`）、编码/分析/Clean-Room 盲验在有云端 Key 且未触月顶 `\$5.00` 时走云端 DeepSeek（绕过 `LocalGpuMutex`），否则确定性回落本机。`route-controller.ts` 按子会话登记路由实现精确分账。
  - **主会话扇出与修复/竞速编排（`src/runtime/tools/fanout-tools.ts` / `src/exploration/orchestrator.ts`）**：`voidia_fanout`（第 45 个 `voidia_*` 工具，位于 `PRIMARY_ONLY_TOOLS`）在 Chat/Task/Exploration 主会话可用，硬锁深度 = 1，含工作区路径收敛、`parallel/race`、去重、父任务预算归集、污点回传与 `verificationGap` 提示。`adjudicate.ts` 与 `runner.ts` 支持 `autoRepairRounds: 0 | 1`（Clean-Room 失败后最多 1 轮定向修复复验）与 `strategy: 'race'`（首个高置信通过分支剪枝其余兄弟）。
  - **专才编队协作（2026-12-19，Session DI）**：`voidia_fanout` 每批在 `exploration.sqlite` 落 `team_runs` / `team_members` / `team_board_entries`（与探索运行分表），返回 `teamId`、`boardCount`、`boardEntries`；非 blind 成员通过既有的 `voidia_board_post/read` 写读本队黑板，宿主经 `explore-board-*` 瞬态链注入「专才协作黑板」摘要，external 污点单调传染。作用域：成员自动锁定所属 `teamId`，主会话只能访问自己发起（或同任务）的队；`verifier` 成员禁入黑板。所有成员可写 `dependsOn`（仅 `parallel`），宿主用 Kahn 拓扑按波次调度：上游 `completed` 才创建下游，并把有界摘要 + 递归产物路径写入下游 prompt；上游失败/超时/取消则下游 `skipped` 且不创建 agent。`waitIdle` 后按 `lastTurn.status` 区分 completed/failed/cancelled；`requestId` 为黑板幂等键；`verifier` 的 `allowReadPaths` 至少锚定上游产物/上下文/自身 workDir。owner `what:'teams'` 提供只读编队快照。`voidia_*` 仍 45 个。详见[编排协作指南](agent-orchestration-collaboration-2026-12-19.md)。
  - **RSI 实样本飞轮（`src/runtime/boot/evolution-wiring.ts` / `src/runtime/evolution/rsi-reflector.ts` / `src/runtime/cognition/skill-meta-bridge.ts`）**：`episode-recorder.ts` 对齐 `pwsh` 非零退出码并采集显著未绑定回合（`toolCalls >= 3 || toolErrors > 0`）为 `private`；`episode-sanitize.ts` 的 `listPrivateCaptureCandidates` 提供白名单零泄漏预览，经所有者 `evolution.capture` 转 `synthetic`；`rsi-reflector.ts`（`src/evolve/llm-reflector.ts` 纯 re-export 保无环）含多分支反事实对照与 `enableCritique` 过拟合过滤；`evolutionScheduler` 默认开启（`VOIDIA_EVOLVE_SCHEDULER=off` 可关，仅消费非私有样本）；`owner-query.ts` / `owner-mutate.ts` 暴露 `what: 'evolution'` 与 `evolution.capture | reflect | sync-skills`。

---

## M2 声明式编译管线、强类型配置与永恒内核/代际拐杖分层

1. **声明式上下文编译管线（M2-1）**：默认 Native 路径经 `NativeProviderRegistry`（`src/runtime/context/declarative-providers.ts`）与 `NativeCompilerPipeline`（`src/runtime/context/native-compiler-pipeline.ts`）调用 L2 `src/engine/compiler.ts`（`collect()` + `trimCandidatesByBudget()` + `stabilizeTurnToolNames()` + `TurnTailDeltaTracker`）一步编译四区请求；生产启动零 `agent/pre-step` 瀑布钩子，跳过 `ephemeral-tail` `llm/stream` 劫持，656 行 `prefix-stabilizer.ts` 已退役。
2. **原生生产级压缩（M2-2）**：`src/runtime/native/native-compactor.ts` 复用 `compaction-budget.ts` / `compaction-policy.ts` / `compaction-guard.ts` / `extractSlideOutConstraints`，依托真实 `session.requestHeader()` 与 `tokenMeter.measure(session)` 消灭 `capacity-unknown`，按 `completed` 回合边界切分并原子写入 `SessionJournal` `{ kind: 'summary' }` 与 `MemoryStore.putSummary`。
3. **单一强类型配置源（M2-4a）**：`src/runtime/config/voidia-config.ts` 定义 8 节强类型 `VoidiaConfig`（参考模板见根目录 `voidia.config.example.json`），加载顺序 `DEFAULT_VOIDIA_CONFIG < <dataRoot>/voidia.config.json < 显式应急环境变量覆层`，任何未知键或越界配置大声抛出 `VoidiaConfigError`。
4. **永恒内核 vs 可卸载代际拐杖边界（M2-4a）**：
   - **永恒内核（L0 / L1 / L2，不随模型升级退场）**：K1 任务账本、K2a 同步守卫、K3 独立停止、K4 审计链、K5 启动完整性、U3 OS 沙箱、L0 local-only 出站硬闸、`src/engine/`（纯 TS 声明式编译与 Actor）、`src/memory/` + `src/persona/`（数据驱动 `PersonaProfileMeta`，零权限字段）+ `src/emotion/` 持久化状态机。
   - **可卸载代际拐杖（`src/runtime/scaffolds/index.ts`）**：`task-workbench`、`epistemic-contract`、`loop-hint`、`runtime-meter`、`harness-tier`。支持 `voidia.config.json` 中 `scaffolds.enabled: false`（或 `VOIDIA_SCAFFOLDS=off`）一键关闭，用于模型升级时的无拐杖对照组实验。
