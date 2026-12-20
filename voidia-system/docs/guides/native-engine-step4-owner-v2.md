# Native Engine v2 · Step 4：Owner Protocol v2 与 G14 验收指南

本指南记录 Step 4（G14：Owner Protocol v2）的协议边界、实现落位、生产接线现状与复测命令。既有 Owner v1（`src/runtime/owner-protocol.ts`、`src/runtime/owner/terminal-server.ts`、`src/cli/chat-client.ts`）保持原样可用；M4 起桌面端在 `m4/design-context` 分支重构，`master` 仍为 `6f64b70`。

## 1. 模块布局（零 `@deepseek-ai/*` / 零循环 / AB1–AB9 合规）

| 模块 | 职责 |
|---|---|
| `src/runtime/native/owner-v2-protocol.ts` | 版本常量（v2.1）、能力集合、10 类最小持久事件族、RPC 请求/响应与流帧类型、严格运行期解码器（递归拦截 `actor`/`actorKind`/`impersonate` 伪造身份字段）。复用 `src/supervisor/protocol.ts` 的纯 Node 命名管道 NDJSON 编解码。 |
| `src/runtime/native/owner-v2-bus.ts` | `node:sqlite` 数据根持久事件总线 `OwnerV2EventBus`：全局单调 `event_seq`、唯一 `source_key` 去重、持久 `epoch` 与 `retention_floor`、提交后唤醒（strictly post-COMMIT）、`SessionJournal` 幂等投影、权限过滤分页读取与只读快照对照。 |
| `src/runtime/native/owner-v2-server.ts` | 多连接命名管道服务端 `createOwnerV2Server`：版本化握手、按连接授权可见会话、先注册提交唤醒再捕获高水位 `H` 的分页回放与权限空洞静默推进、慢客户端有界背压（ephemeral `delta`/`progress` 合并或丢弃，持久事件 `drain` 后补读）、`requestId` 幂等受理、旧 `epoch` / 过期 `steer` / 错审批 / 修订漂移 fail-closed 拒绝、K1 `ownerAccept` 桥接 `task.verified` 以及不受背压阻塞的独立停止旁路。 |
| `src/runtime/native/owner-v2-client.ts` | 轻量化 Owner v2 客户端 `connectOwnerV2`：`rpcId` 请求关联、订阅流消费与真管道 `pauseRead()`/`resumeRead()` 背压测试接口。 |

对原生核心仅做最小只读/受理增量：
- `src/engine/contracts.ts` / `src/engine/actor.ts`：`Ports.onDelta`、`AgentActor.onDelta()`、`activeTurnId`、`enqueue()`（分离受理与终态，保持 `submit()` 原契约不变）。
- `src/runtime/native/journal.ts`：`SessionJournal.onCommit()`（仅 SQLite `COMMIT` 后触发，回放/恢复绝不触发）。

## 2. 九类最小持久事件族与 K1 事实边界

- 持久事件族：`input.accepted`、`turn.started`、`step.planned`、`approval.pending`、`effect.settled`、`task.blocked`、`turn.completed`、`turn.interrupted`、`task.verified`（v2.1 新增 `state.patch`）。
- `turn.completed` 携带可见 `evidenceRefs` 并显式标明 `authoritativeCompletion: false`，**永不替代 K1 完成判定**；`task.verified` 仅在固定 `{ kind: 'owner' }` / verifier 通道提交 K1 `done` 后写入。
- 断开 UI 不等于取消飞行中的回合；前台待审批连接断开按 fail-closed 记账，绝不默认同意。

## 3. 复测命令与基线记录（2026-12-13，`9848f7a`）

```sh
npm run verify:step4:g14 -- --out NEW_DIR   # G14 独立验收（v2 契约 + v1 兼容 + 运行时零 DSH 探针 + AB1–AB9/TS1 + typecheck）
npm run verify:native                       # 原生引擎全套（含 step4-owner-v2.test.ts）
npm test                                    # 全仓分层回归
```

实测结果（提交 `9848f7a`，`dirty: false`，费用 `$0.00`）：
- `npm run verify:step4:g14`：**PASS**（`27.39s`，5/5 子门禁全过；G14-1 至 G14-8 8/8 通过；Owner v1 5 套兼容测试全过；运行时 `registerHooks` 加载 4 个 Owner v2 原生模块对应 `@deepseek-ai/*` 为 **0**；AB1–AB9 & TS1 45 工具通过；`tsc -p .` 0 错误）。
- `npm run verify:native`：**121/121 PASS**（`26.8s`）；`npm run verify:step3`：**PASS**（`9.1s`）。
- `npm test`：**397 文件 / 2,037 用例全过**（Tier 1 385 文件 1,971 例 + Tier 2 12 文件 66 例，0 失败 / 0 取消 / 跳过 0，`410.8s`）。

## 4. 生产接线（2026-12-13，`3506e78`）

随着第一决定默认切换至 Native，Owner Protocol v2 已接入生产服务入口 `src/cli/chat-serve.ts`（默认在 Native 引擎下与 Owner v1 双端点并行共存，提供 `VOIDIA_OWNER_V2=0` 显式关闭开关；`VOIDIA_ENGINE=dsh` 回退路径自动跳过）：

- **生产桥接与备份纳管**：新增 `src/runtime/native/owner-v2-production.ts`（零 `@deepseek-ai/*`），托管 `<dataRoot>/owner-v2.sqlite`（已纳入 `src/archive/backup.ts` 的 `ALL_BACKUP_DBS`；备份计数清单按库内逻辑表动态枚举），先监听管道再原子发布 `<dataRoot>/owner-v2.endpoint`，退出严格逆序清理（先撤端点 → 摘钩子 → 挂起审批 fail-closed → 关管道 → 关 SQLite → 最后 `app.dispose()`）。
- **生产事件投影与动态会话**：`owner-v2-bus.ts` 补齐生产统一引擎 `invocation` + `observation` → `effect.settled` 投影与 `turn.completed.evidenceRefs` 汇聚；`native-host.ts` 暴露只读会话生命周期钩子，`owner-v2-server.ts` 支持动态 `attachSession`/`detachSession` 与握手级 `hasObserver(sessionId)` 判定，自动绑定主会话并严格隔离 worker/subagent。
- **生产审批与停机联动**：`approval/request` 以 `{ prepend: true }` 挂载，无握手 v2 观察者时干净回落至 Owner v1；有握手 v2 观察者时发送 `approval.pending`、经 `approval.answer` 同步落盘 `Authority.recordOwnerDecision` 后放行，最后一位 v2 观察者断连无条件 fail-closed；共享 `StopController` 联动 S2 停机，并桥接 `owner-mutate` 的 `task.accept` 至 `task.verified`。
- **生产回归基线（`3506e78`，`$0.00`）**：
  - `test/runtime/owner-v2-production.test.ts`（OP1–OP8，含真实 `chat-serve.ts` 子进程端到端双端点发布与 S2 停机清场）：**8/8 PASS**；
  - `npm run verify:step4:g14`：**5/5 PASS**（`23.30s`，`dshPackages: []`）；
  - `npm run verify:default-native`：**7/7 PASS**（`45.92s`）；
  - `npm test`：**402 文件 / 2,075 用例全过**（Tier 1 390 文件 2,009 例 + Tier 2 12 文件 66 例，0 失败 / 0 取消 / 0 跳过，`437.3s`）；`npm run typecheck` 0 错。

## 5. Owner Protocol v2.1（M4-1 系统侧完成，2026-12-14/15）

v2.1 保持 major=2、次级兼容 v2.0 客户端（握手只校验 major；旧 capability 子集仍可用），
`owner-v2.endpoint` 的 `version` 变为 `2.1`。新增能力：`domain-query`、`domain-mutate`、
`context-xray`、`provenance`、`approval-summary`、`state-patch`、`session-control`。

- **`domain.query` 薄封套**：`{ type:'domain.query', what, args? }` 原样复用 v1 `owner-query.ts`
  的全部 what（含新增两类）；`rpc.ok.data = { what, data }`，`queryError` 的
  `bad-request|unavailable|internal` 映射为 `rpc.error` 同码。
- **`domain.mutate` 薄封套**：`{ type:'domain.mutate', op, args? }` 原样复用 `owner-mutate.ts`
  （固定 owner actor、审计、回执、状态补丁都在原模块内产生）；`rpc.ok.data = { op, data, receipt }`，
  错误码新增 `conflict|forbidden|unavailable`。
- **`context.xray` 查询**：只读 `memory.injectionRecords()`（按会话、最新在前），返回最近一次
  `chain='assembly'` 的总账（无总账时回退最新一条）、`attention` 构成（预算/占用/剩余 token、
  tier0–3、kept/dropped/ephemeral chains、entries 元数据、cacheReadTokens、tier1Version）
  与当前绑定任务相位；**不含注入正文**。
- **`provenance` 查询**：按 `taskId`（缺省当前绑定任务）读 K1 账本 evidence，返回每项的路径、
  完整 `sha256`、`producedBy`、`recordedAt`、`tag='file-sha256:<sha256>'` 硬标签，以及任务的
  `review` / `lastRejection`；不经过模型转述。
- **审批摘要**：`approval.pending` 事件载荷与 `snapshot.pendingApprovals[]` 都附带
  `decisionSummary { headline, reason, scope, consequence, digestShort, stepNo, taskRevision }`；
  摘要由 `buildApprovalDecisionSummary` 生成，说明「仅本次、不产生持久授权」。
- **`state.patch` 持久事件**：owner-mutate 的 `onPatch`（含 model.route / model.health / persona.switch）
  在 v1 `state/patch` 之外同时写入 v2 总线，`eventSeq` 单调；`payload` 与 v1 字段一致
  （domain/op/patch/receipt/ts），可经 subscribe 从任意游标回放；其 `source_key` 计数从库内现有
  `headSeq` 续起，重启后同一会话的新补丁不会撞旧 key 被静默丢弃（V21-3 重启回归）。
- **`session.switch` / `session.new`**：都要求 `expectedEpoch`；`session.switch` 还要求目标会话对
  该连接可见。`chat-serve` 在 v1 客户端活跃时回 `conflict`（避免两个入口的 currentSessionId 漂移）；
  纯 v2 时与 v1 `/switch` `/new` 同义——先 `registerPrimarySession` 再创建，不改任何权限 grant。
- **`turn.submit` 多模态附件**：请求可带 `attachments?: PromptAttachment[]`（≤16 条，与 v1 共用
  `normalizePromptAttachments`）。`chat-serve` 把 `workspace` 传入 `startOwnerV2Production` 后，
  production bridge 对所有 `turn.submit` 走 `submitInput`：附件经 `buildUserMessageContent`
  （同一工作区收敛 + 排除 `protectedRoots`/`dataRoot`）生成 `{type:'image',attachment}` +
  `{type:'text',text}` 内容块，经 native agent facade `followup({id: requestId, content, ...})`
  写入 actor-session `inputs`，模型请求收到真实 image block；越界/受保护路径整条 `bad-request`
  （`附件被拒绝：…`），不触达模型。`branch !== 'main'` 的附件请求明确拒绝。
  幂等：production bridge 按 `sessionId+requestId` 记住 `{text, branch, attachments, content}` 摘要；
  同摘要重试返回原回执（`duplicate:true`）且不调模型，换文本/换附件/换 branch 一律
  `request-conflict`。进程重启后丢失内存摘要时，带附件的旧 `requestId` 按 fail-closed 回
  `request-conflict`（要求新 `requestId`），绝不把不同附件误当旧输入。
- **跨频道工作态势桥**：`persona-channels.ts` 新增 `buildPersonaWorkBridge`（≤300 字，
  `PERSONA_WORK_BRIDGE_MAX_CHARS=300`，超长按码点截断加 `…`）：只读共享 K1 任务账本
  （活跃任务相位/阻塞原因 + 其他频道最近 1–2 项已结案任务的 `review.verification` /
  `lastRejection` / `verifiedFacts` 等），不读记忆、对话、附件或人格私域文本，不写库、不改 grant。
  新增 `Ledger.recentClosedTasksForSession(sessionId, limit)`（`taskForSession` 仍只返回未结任务）。
  `switchChannel` 成功时为**目标会话**生成一次性 `takeWorkBridge`；`registerPersonaWorkBridgeProvider`
  （provider id `persona-bridge`，channel `ephemeral`）在下一回合经 Native 编译管线注入一条
  `role:user` 系统态势消息，取走即清空，后续回合不重复。
  `StartedRuntime` 新增 `nativeProviders`（`NativeProviderRegistry`）供 `chat-serve` 在运行后注册。

验证（2026-12-14，本阶段）：

- 新增 `test/engine/step4-owner-v2-1.test.ts`（V21-1 至 V21-5，5/5 通过），覆盖协议解码/伪造
  actor 拒绝、真实命名管道上的 domain.query/domain.mutate 与错误码、拍板摘要与快照同源、
  state.patch 初始回放、context.xray 与 provenance 真账本/真注入清单。
- `test/runtime/owner-v2-production.test.ts` OP1/OP8 更新为 `2.1`；OP8 真实 `chat-serve`
  子进程追加了 `domain.query(tasks/context.xray)`、`domain.mutate(model.effort)` →
  `state.patch` 事件、`session.new`/`session.switch` 全套调用，通过。
- `npm run verify:step4:g14` 已把新套件纳入 `owner-v2-suite`，实测 **PASS**（5/5 子门禁，
  `dshPackages: []`，typecheck 0 错）。
- 附件：`test/runtime/owner-v2-production.test.ts` OP9（真实 scripted LLM 捕获原生 `messages`
  中的 image block + 落盘 id/hash；同摘要重试 `duplicate:true` 且不调模型；换附件/换文本
  `request-conflict`；工作区外与 dataRoot 内路径拒绝；非 main branch 拒绝）。OP8 真实
  `chat-serve` 子进程追加越界附件 → `bad-request`（证明 `workspace` 已接线）。
- 人格桥：`test/runtime/persona-channels.test.ts` PC8–PC10（≤300 字、只读账本/不含人格私域文本、
  一次取走、权限 grant 不漂移、只取 2 项结案；PC10 走真实 `startRuntime` scripted LLM：
  切频道后首次模型请求包含 `跨频道工作态势·只读`，下一回合不再重复）。
- 全仓 `npm test`：**392 文件 / 2,090 用例全过**（0 失败 / 0 取消 / 0 跳过，`455.7s`；
  Tier1 378 文件 2,011 用例 + Tier2 14 文件 79 用例）；
  `voidia-desktop` `npm test` **47/47 pass**（仅同步 v2.1 QueryWhat 词表注释与 PC3 正则）。

**仍未做（截至 §5 系统侧收口时）**：桌面单协议迁移已在 §6 完成主通道切换；v2 下
`action.card` / `run.progress` 等实时推送的一等事件、四项透明交互（Context X-Ray / 30 秒拍板卡 /
来源硬标签 / 一键 Undo）、旧旁路与 14 天真实试用仍待做。因此上列不是「纯 v2 单端点覆盖全部工作台操作」
的完成声明；M4-1 系统侧已无剩余挂账。

## 6. M4-2 第一阶段：voidia-desktop 主通道切到 Owner v2.1（2026-12-15）

`voidia-desktop/main.cjs` 不再 `require('./pipe-client.cjs')`，不再读 `terminal.endpoint`；
唯一接入点是 `<dataRoot>/owner-v2.endpoint` + `owner-v2-client.cjs`。

- **新增 `owner-v2-client.cjs`**：named pipe NDJSON；握手 `hello{major:2, minor:1,
  capabilities:…}` → `domain.query persona` 取 currentSessionId → `snapshot` →
  `subscribe{afterSeq, expectedEpoch}` → `event` / `ephemeral` / `cursor.advance` / `synced`。
  - 内存游标 `cursorByDataRoot`：同 epoch、在 `[retentionFloor, highWaterSeq]` 内的上次
    `eventSeq` 直接续订（断线回放不漏事件）；epoch 变更或游标过期/首次连接用
    `snapshot.cursorSeq` 起订。`synced` 后重新拿一次 snapshot 对齐待审批（补上 snapshot→subscribe
    窗口内新出现的 approval，并清掉已结算的旧 approval）。
  - v2 帧 → 既有 renderer push 形状：`state.patch` 持久事件 → `state/patch`（seq=eventSeq）；
    ephemeral delta → `event{kind:'delta'}`（按当前会话过滤，避免双频道串流）；
    `input.accepted`/`turn.started` → `status running`；`turn.completed` →（无 delta 时用
    payload.text 补一次 delta）`event turn-end` + `status idle`；`turn.interrupted` 同样收尾；
    `effect.settled` → 旧 `tool` result（callId/name/detail/isError）；`task.verified` →
    合成 `state/patch` 触发面板刷新；`approval.pending`/snapshot.pendingApprovals →
    `approval.request`（带 decisionSummary，带 approvalId/callId）。
  - `answer(callId, allow)` 从 pending 记录读取 sessionId/turnId/effectId/argsDigest/approvalId，
    发 `approval.answer` 并自动生成 requestId/expectedEpoch；成功后推 `approval.resolved`
    （pixel renderer 新增处理清 modal）。断线时 `close` 只对已 ready 连接触发 main 重连回调。
  - `query(id,what,args)` → `domain.query` → `query.result`；`mutate(id,op,args)` →
    `domain.mutate` → `owner/mutate.result`；`sendPrompt(text,attachments)` → `turn.submit`
    （附件透传 normalize 后对象）；`abort()` → `stop{level:'S1', sessionId}`；`status()` →
    合成 status；`close()`。
  - 常用斜杠命令在主进程适配层映射（不再作为模型输入）：`/task`→`task.create`；
    `/accept`/`/reject`/`/cancel`→`task.*`（先用 tasks query 找当前绑定与 revision）；
    `/correct`→`memory.correct`；`/forget <id> --yes`→`memory.forget{confirm:true}`；
    `/switch`→`session.switch`；`/new`→`session.new`；`/effort`/`/route`/`/model`→
    `model.effort`/`model.route`/`model.select`（无参时查询后 host 摘要）；
    `/memory` `/sessions` `/intent` `/mcp` 查询后 host 文本；`/abort`→stop S1。
    `/dispatch` 经 owner-mutate `task.dispatch` 直操接线（费用闸门与 `dispatchTasks` 由 chat-serve 注入，worker 只回摘要）；
    `--bg`/`--relay` 仍留 v1 斜杠。两条 `/dispatch` 入口共用 `buildDispatchDeps` 组装依赖，worker
    的路由解析、路由登记、本机 GPU 后台锁、父回合起点与工具白名单与 `voidia_subtask` 工具同源。
- **`main.cjs`**：`connectOwnerV2(DATA_ROOT, onPush, onClose)`；连接 ready 后发 `link up`，
  重连使用新客户端；`readEndpointPid()` 改读 `owner-v2.endpoint`；旧的 busy 单客户端逻辑已移除
  （v2 多连接由 server 管理）；保留 `desktopShell.handlePush`、autoprompt、renderer 缓冲。
- **服务端新增 owner-mutate 直操以支撑 `/task`、`/dispatch` 与记忆纠正/遗忘**（`owner-protocol.ts` 词表同步）：
  `task.create{objective, sessionId?}`（owner 建 draft→activate→bind 当前会话，回执/补丁与 v1
  `/task` 同义）；`task.dispatch{task,taskId?}`（复用 `dispatchTasks` 与费用闸门，回执带 worker
  sessionId 与摘要长度，worker 只回摘要）；`memory.correct{factId,object}`（复用 `correctFlow`）；`memory.forget{ids,confirm}`
  （confirm 必须 true，复用 `forgetFlow` + auditLog + dataRoot 的 sessionsRoot；K4 无 audit 会拒）。
  OM5 与 `owner-mutate-dispatch` 新增定向回归。
- **默认后端**：运行数据根 `C:\voidia-data\model-profile.json` 已由 `strata` 写为 `deepseek`
  （云 DeepSeek 官方 1M；`applyProfileEnv` 结果 `DEEPSEEK_BASE_URL`/`VOIDIA_LLM_MODEL` 清空、
  `DSH_CONTEXT_WINDOW=1000000`）。`C:\voidia-data\secrets\deepseek.key` 存在（仅查存在性，不读内容）。

验证（2026-12-15）：
- `voidia-desktop npm test`：**51/51 pass**（新增 `test/owner-v2-client.test.cjs` 4 条：mock v2
  命名管道握手/snapshot 审批/query/mutate/event 适配/approval.answer；断线用旧 cursor 回放 3 条
  错过事件 + `/new` `/switch` `/task` `/correct` `/forget` `/effort` `/route` 映射；epoch 变更
  回到 snapshot cursor；静态守卫 main 不再依赖 pipe-client/terminal.endpoint）。
- 另跑一次临时真链路 smoke：`chat-serve` 真实子进程 + `owner-v2-client.cjs` 连接、`query tasks`、
  `/task 桌面 v2 冒烟任务` → `state.patch task.create` + host 回执 + 新任务 active 绑定当前会话；
  未走模型调用、`$0`；临时目录已清理。
- `voidia-system` OM5 1/1；全仓 `npm test` **393 文件 / 2,093 用例全过**（0 失败，`448.3s`），
  `verify:step4:g14` PASS，typecheck 0 错。
- **真实 Electron 全链路复跑（2026-12-15）PASS**：真实 `chat-supervisor.ts` + `C:\voidia-data`
  （model-profile=deepseek）→ Electron `--shot` 1440×900（截图在 `C:\voidia-desktop\.shots\real-v2-overview-20261215.png`，
  状态 `已接入/待命`、model DeepSeek 官方 1M、ROUTE CLOUD）→ Electron `--autoprompt`
  真云回复 `VOIDIA-V2-OK` 并收到 `turn-end`/`status idle`，exit 0 → 桌面 owner-v2-client 查询
  `transcript` 确认 2 turns（user + assistant VOIDIA-V2-OK），`cost.model.usd` 0.083116124→0.085769404。
  supervisor S2 停机干净（进程/端点全清）。首次复跑的附带发现（巩固/事实抽取仍走本地 qwen4）已在 §7
  做成随主对话 profile 可切换，并复验启动日志不再报本地不可达。

## 7. 背景模型可切换：consolidation / summary 跟随 model profile（2026-12-15）

主对话与背景模型现在由同一个 `model-profile.json` 开关控制，选择 `deepseek` 或 `strata` 后经
`applyProfileEnv` 一次性落齐：

| profile | 主对话 | 背景（consolidation / summary） |
| --- | --- | --- |
| `deepseek` | `DEEPSEEK_BASE_URL`/`VOIDIA_LLM_MODEL` 清空（官方默认 1M） | `VOIDIA_CONSOLIDATE_BASE=https://api.deepseek.com/v1`、`VOIDIA_CONSOLIDATE_MODEL=deepseek-flash`、`VOIDIA_SUMMARY_BASE/MODEL` 同值 |
| `strata` | `DEEPSEEK_BASE_URL=http://127.0.0.1:8080`、`VOIDIA_LLM_MODEL=qwen4-35b-a3b-ud-q4_k_xl` | `VOIDIA_CONSOLIDATE_BASE=http://127.0.0.1:8080/v1`、`VOIDIA_CONSOLIDATE_MODEL=qwen4-35b-a3b-ud-q4_k_xl`、summary 同值 |

- `profileEnv()` 现在同时写 `VOIDIA_CONSOLIDATE_BASE/MODEL` 与 `VOIDIA_SUMMARY_BASE/MODEL`，覆盖用户级旧的
  `VOIDIA_CONSOLIDATE_MODEL=qwen3.8-flash-next-iq3_xxs` 残留；切换预设后重启 serve，主对话与背景模型一起切换。
- `resolveConsolidateOpenAiTarget` / `resolveSummaryOpenAiTarget` 在未显式指定 base 时跟随主对话的本地/云端
  base：主云（默认）→ `https://api.deepseek.com/v1` + `deepseek-flash`；主本地 → 本地 `/v1` + 主模型。
  残留退役 `qwen3.8-...` 旧模型名在无显式 base 时迁移到当前主对话的模型；显式
  `VOIDIA_CONSOLIDATE_BASE` 仍保留最高优先级（可手动指向本地）。`resolveConsolidateOpenAiTarget` 不再依赖
  `VOIDIA_CONSOLIDATE_MODEL` 的 opt-in；`setupMemoryScheduler` 始终在有 scheduler 时提供 generator。
- 云端生成器/探活现在带 Bearer key：`startRuntime` 把已加载的 `o.credentials.DEEPSEEK_API_KEY` 传入
  `setupMemoryRetrieval` / `setupMemoryScheduler` / `createSessionDistiller`；非回环端点用
  `apiKey` + `disableThinking:false`，回环本地端点保持不带头 + `disableThinking:true`。
  `createEndpointProbe` 新增 `headers`，`probeConsolidateBackend` 新增 `apiKey`（云端附
  `Authorization: Bearer …`，本地不附）；不带鉴权的云端 `/models` 会 401，故必须该修复。
- 进化回退仍固定用本地 `endpoints.localBaseUrl/localModel`（`evolution-wiring.ts`），不随主对话 profile
  切到云，避免月顶/无云 key 时把本地 fallback 错标成云。
- 验证：`consolidate-probe.test.ts` CP1/CP6/CP7/CP8（云默认、旧 qwen 迁移、profile 跟随两向、
  云端 Bearer / 本地无 Authorization）；`model-profile-apply.test.ts` MP1/MP3/MP5（profileEnv 四项背景 vars
  + 反向切换覆盖 stale env）；`consolidate-probe-boundaries/hardening` 断言更新；
  全仓 **393 文件 / 2,093 用例全过**（`448.3s`），typecheck 0 错。
- 真实启动复验：同一 `C:\voidia-data`（model-profile=deepseek）重新起真实 `chat-supervisor.ts`，serve.log
  首屏已是 `模型：DeepSeek 官方（1M 上下文）`，不再出现 `巩固模型已从 qwen3.8...` 迁移日志，也不再报
  `事实抽取后端不可达 http://127.0.0.1:8080`；S2 停机干净。未启动 Strata（切到本地路径由单测覆盖
  env/target 双向，不把本机 8080 拉起来）。

**M4-2 仍未做**（§8 之后）：`/dispatch --bg`/`--relay` 等旧旁路斜杠命令未迁移（2026-12-20 补记：桌面端已补齐 README 命令表全部斜杠能力，`--bg`/`--relay` 改走 Owner v2 `bg.submit`/`bg.relay`，`/verify-clean` 与 REPL 共用同一执行核心）；`voice.state` 留给 M6；14 天真实试用与
Charter 实机回执。四项透明交互与 v2 `tool` call / `action.card` / `run.progress` 已在 §8 落地。

## 8. A0 模型适配 → A1 四项透明交互 → A2 Owner v2 过程推送（2026-12-15）

### A0 · DeepSeek-V4.1-Flash-1214 模型适配

- **模型 ID 统一**：`deepseek-chat` → 官方现行 `deepseek-flash`（`src/`、`test/`、`scripts/` 的 64 个含旧名字的文件 + `voidia.config.example.json`；模型预设 `model:''` 仍走适配器默认，`profileEnv` 的 consolidation/summary 同源为 `deepseek-flash`）。官方价目页现在只列 `deepseek-flash` / `deepseek-v4-pro`，旧 `deepseek-chat` 是已公告退役的别名。
- **思考档位真正送到云请求体**：
  - `NativeLlmRequest.reasoningEffort` 增 `max`；`actor-session.ts` 的 `currentRoute()` 从
    `modelControl.current().reasoningEffort` 取档位并写进 `agent-loop` 请求；`native-host.ts`
    `OpenOptions.agentOptions` 接 `reasoningEffort` 初始化 `activeReasoningEffort`（worker 的
    `createWorkerAgent/resumeWorkerAgent` 之前就在传，只是宿主没接）。
  - `llm-transport.ts` 只对官方 `https://api.deepseek.com` 发 DeepSeek 专有字段：`off` →
    `thinking:{type:'disabled'}`（不发 `reasoning_effort`）；`low/high/max` →
    `thinking:{type:'enabled'}` + `reasoning_effort`（`medium` 按官方映射写 `high`）。
    非官方 OpenAI 兼容端点不携带这些字段；本地回环 `off` 的 `enable_thinking:false` 行为不变。
- **云图像打开**：`model-profile.ts` 的 deepseek 预设 `supportsVision:true`；`native-host.ts` 对官方
  DeepSeek 端点且模型为 `deepseek-flash` / 旧 flash 别名时默认判定支持视觉
  （`isDeepSeekOfficialBaseUrl` + `isDeepSeekVisionModel` 只认 `https://api.deepseek.com`，不做前缀匹配）；
  `route-providers.ts` 的 `voidia-cloud` 同步 `supportsVision:true`。`VOIDIA_LLM_SUPPORTS_VISION` 仍最高优先级。
- **新增回归**：`test/runtime/model-adapter-1214.test.ts` MA1–MA4（默认 ID/视觉、云请求体档位与 off 真关闭、
  非官方端点不带专有字段、`agentOptions.reasoningEffort` 与 `model.select` 进入下一轮请求）。
- **真机**：临时真实数据根 + 真实 DeepSeek 云 `write` 回合：请求模型 `deepseek-flash`、收到 `tool.call`
  短暂帧、文件写入成功、`context.xray` 有 4 条装配元数据；第二次真实回合调用
  `voidia_task_add_evidence` 后 `provenance` 返回 1 条真实 sha256 标签；随后真实 Undo 删除文件并返回
  `pre-undo` 保护快照。`C:\voidia-data` 真实 Electron `--shot` 的首屏显示 model `deepseek-flash`。

### A1 · 四项透明交互（voidia-desktop 像素 UI）

- **Context X-Ray 抽屉**：顶栏 `X-RAY` 按钮 / Esc 关闭；`query('context.xray')` 按当前 session
  展示 TASK、USED/BUDGET/REMAINING/CACHE READ、Tier 0–3、kept/dropped/ephemeral chains、
  manifest 条目（id/chain/tier/tokens/kept/dropReason/delivery）与最近装配列表，只有元数据不含正文。
  turn-end、session 变化、link bootstrap、persona 切换后刷新。
- **30 秒拍板卡**：`renderApproval()` 显示 `decisionSummary` 的 headline / reason / scope /
  consequence / digestShort / stepNo / taskRevision 与 capability chips；30 秒倒计时只显示，
  到期不会自动放行/拒绝（无任何 `answer` 自动调用），允许与拒绝仍走原 `window.voidia.answer(callId, allow)`。
- **来源硬标签**：任务详情 / 总览焦点增加「来源硬标签」；真实查询 `provenance` 逐条展示 path、
  sha256、producedBy、recordedAt、tag/repro 与 owner review；无 evidence 时明确写「无来源标签」。
- **一键 Undo**：任务详情 / 总览焦点增加「一键 Undo」；`query('snapshots')` 列出快照与受影响文件，
  有不可逆动作时显红警告；选快照确认后 `mutate('workspace.undo',{taskId,snapshotId,reason})`，
  成功后显示回执并刷新面板。后端硬拒会以 `owner/mutate.result` 错误原样显示。
- **真机证据**：`dev/mock-main.cjs --scenario=pixel-a1` 的 Electron 截图与脚本回读（X-Ray 6 sections、
  provenance 2 条 mock、Undo 对话框 2 快照+不可逆警告、回退回执、审批卡 `decisionSummary`、
  倒计时显示「已超过 30 秒 · 仍不会自动放行」且 `approval` 仍 pending）；
  另用 CDP 驱动真实 Electron（临时真实数据根）：X-Ray 实际显示 USED 9,298 / budget 981,010、
  provenance 1 条真实 sha256、Undo 后真实回执并删除写入文件；真实 UI 回合里 `voidia_task_list` 的
  tool call 开始帧在 result 之前到达（日志有 `"phase":"call"`，stream item 保留 call preview）。

### A2 · Owner v2 过程推送

- **协议**：`OwnerV2Frame` 的 ephemeral 增加 `kind:'ui'` 与可选 `payload`；`OwnerV2Server`
  `emitEphemeral` 增加可选 payload 并新增 `emitUi(payload)`（广播给所有已握手连接，未握手/关闭连接不收）。
  既有 `delta`/`progress` 语义与背压合并不变。
- **工具调用开始**：`owner-v2-production.ts` 通过 `nativeCtx.on('tools/execute', …)` 观察（只读、不否决），
  在守卫/审批通过、工具体执行前发 `ui` 帧 `{type:'tool.call', callId, name, detail, title?, preview?}`。
  `callId` 用持久 invocation id（`effectId`）；不泄 authority/secret，不改变守卫路径。
- **run.progress / action.card**：`chat-serve.ts` 的 background actor 与 exploration runner 既有
  `onActionCard` / `onProgress` 回调现在同时投递 v1 terminal 与 `ownerV2.emitUi({type:'action.card'|'run.progress',...})`；
  pixel 既有 `action.card` / `run.progress` 处理器直接消费。UI 的 background/runs 查询原本含
  `j.actionCard` / `branch.actionCard`，重连或重启后可经查询恢复并 `bg.resume{approveActionCard:true}`；
  后台 job 行也把动作卡 tool/reason 显示出来。
- **桌面适配**：`owner-v2-client.cjs` 收到 `ephemeral(kind:'ui')` 后映射为旧 renderer push：
  `tool.call`→`{type:'tool',phase:'call',callId,name,detail,title?,preview?}`，`run.progress` /
  `action.card` 按原 push 形状透传。`effect.settled` 的 tool result 改用 `effectId` 作为
  `callId`（provider `callId` 只在其响应内唯一，不能做稳定配对键），与 v1 `attachToolFeed` 的持久 id 对齐。
- **测试**：`owner-v2-production.test.ts` OP10（真实 startRuntime + scripted write：tool.call 先于
  effect.settled、callId=effectId、name/detail/preview 正确、owner-wide emitUi 广播 run.progress/action.card）；
  `owner-v2-client.test.cjs` V2D1 增 `ui` ephemeral 三种映射断言。
