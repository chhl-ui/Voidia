# 第一决定：默认引擎从 DSH 正式切换至 Native（运行与回退指南）

**生效日期**：2026-12-13（代码提交 `a23bf94`）；**复核更新**：2026-12-14（第二决定已完成）
**状态**：唯一运行时引擎为 **`native`**；`VOIDIA_ENGINE=dsh` 及任何非 `native` 值在入口 fail-closed 拒绝（不再回退）；**第二决定（清退 `@deepseek-ai/*` 旧依赖）已完成**（零 `@deepseek-ai/*` / `cordis` 依赖，`src/runtime/dsh/` 已删除）；`C:\voidia-desktop` 维持冻结于 `6f64b70`。

## 1. 引擎选择与数据隔离规则

- **单进程唯一引擎选择**（`src/runtime/boot/engine-select.ts`）：
  - 优先级：`StartRuntimeOptions.engine` > `process.env.VOIDIA_ENGINE` > 默认 `'native'`。
  - 除 `'native'` 外的任何值（包括旧的 `'dsh'`）均 fail-closed 直接拒绝启动；回滚只能 checkout 不可变 git tag `pre-dsh-removal`。
- **默认路径零 `@deepseek-ai/*` 运行时加载**：
  - 默认 `'native'` 路径走 `src/runtime/native/native-host.ts` + `native-tools.ts` + `native-mcp.ts` + `native-preflight.ts`，通过 `RuntimeHostSeam` 承接 19 个核心目录、45 个内建 `voidia_*` 工具（TS1）、受管外部 MCP 工具（`mcp__*`）、16 处注入器、记忆/人格/情感/探索/后台、Owner v1 命名管道。Owner v2 的独立验证见 [G14 指南](native-engine-step4-owner-v2.md)。
  - DSH / Cordis 启动代码与旧 `config/voidia.yml` 已删除；强类型配置源为 `<dataRoot>/voidia.config.json`（`src/runtime/config/voidia-config.ts`），env 仅作应急覆层。
  - `src/sandbox/workspace-acl.ts` 已切换至原生 `src/platform/win32/restricted.mjs`（与原 DSH `AclWriteGrant` 字节等价，锁文件移至 `os.tmpdir()/voidia-acl-locks/`）。
- **会话与数据根隔离**：
  - 12 个自有 SQLite 数据库（`core.sqlite`、`memory.sqlite`、`persona.sqlite` 等）由双引擎共享读写；
  - 原生会话日志独立落盘至 `<dataRoot>/native-sessions/*.sqlite`，**绝不改写既有 `<dataRoot>/dsh-home/sessions/*.v4.jsonl`**。
  - 任意入口设置 `VOIDIA_ENGINE=dsh` 都会被拒绝；旧 `dsh-home/sessions/*.v4.jsonl` 只作为历史数据保留，不参与运行时回退或自动迁移。

## 2. 验收命令与历史基线（提交 `a23bf94`，`dirty: false`）

```sh
npm run verify:default-native -- --out NEW_DIR   # 第一决定总控（ND1–ND8 零 DSH 实测 + 13 套通用集成直跑 Native + AB1–AB9/TS1 + typecheck + 双 E10 + G14）
npm run verify:native                            # 原生引擎隔离试验
npm run verify:step4:g14 -- --out NEW_DIR        # Owner Protocol v2 契约与背压验收
npm test                                         # 全仓分层回归
```

实测数据（`$0.00` 费用）：
- `npm run verify:default-native`：**PASS**（6/6 子门禁；默认 `startRuntime()` 独立子进程 `registerHooks` 实测加载 `@deepseek-ai/*` = **`0`**；45 工具 TS1 全绿；13 套通用运行期集成测试直跑 Native 通过；双 E10 exit 0；G14 PASS；`tsc -p .` 0 errors）。历史耗时以当次 receipt 为准。
- `npm run verify:native` 当时通过 73/73。`verify:step3*` 命令已随 DSH 回退路径删除。
- `npm test`：**398 文件 / 2,045 用例全过**（Tier 1 386 文件 1,979 例 + Tier 2 12 文件 66 例，0 失败 / 0 取消 / 0 跳过，`408.1s`）。

## 3. 生产回合与会话恢复（`62e160e`）

生产入口和隔离试验共用 [AgentActor](../../src/engine/actor.ts)。它串行受理输入、记录每次模型尝试及提供方返回的用量，处理停止和回合终态。[生产适配器](../../src/runtime/native/actor-session.ts) 通过 `RuntimePorts` 连接上下文注入、流式模型和异步工具。隔离试验继续用受限的 `Dispatcher` 校验特定副作用，生产工具仍逐次经过原有审批、同步守卫和账本钩子。生产每回合上限为 32 次尝试，隔离试验保留 12 次上限。回合结束后，K1 的任务验收仍需校验器或所有者确认。

### 模型断流、停止与工具执行

[生产传输层](../../src/runtime/native/llm-transport.ts) 按行读取 SSE。收到 `[DONE]` 就释放响应流，忽略其后数据。没有 `[DONE]` 的端点可以关闭连接，末行无需换行。两种方式都要求提供方给出一次有效的 `finish_reason`，结束原因之后仍可接收独立用量帧。非 JSON 的 `data:` 行按保活忽略；以 `{` 或 `[` 开头的坏 JSON 仍按流损坏处理。

| 模型响应 | 引擎行为 |
| --- | --- |
| 尚无输出，连接超时或收到 429、503 等可重试状态 | 按原有上限退避重试并立即取消响应体。其他 HTTP 错误最多等待 1 秒、累计读到 2048 个字符就停止，只回显结构化 JSON 中折叠换行并截到 200 字符的 `error.message` 或 `message`；非 JSON 响应体直接取消，不回显内容。 |
| 已有正文、推理、工具片段、结束原因或用量，随后断流 | 不自动重发请求。未正常结束的回合停下，已经收到的用量仍入账。 |
| 正文以 `stop` 结束 | 正常完成。仅有正文且以 `length` 结束时保留正文并附截断标记。 |
| 工具调用以 `tool_calls` 或 `tool-calls` 结束 | 校验整批调用的名称与 ID，逐次经过已有权限检查。参数 JSON 损坏的调用只返回错误回执。 |
| 工具调用以 `length` 结束 | 整批不执行，包括参数已完整的调用。能配对的批次逐条返回截断提示，模型可在本回合剩余尝试内重新提交。 |
| 工具调用以 `stop` 结束、同批调用 ID 重复或结束原因与内容冲突 | 阻止整批执行。接入自定义端点时应检查其流式结束原因和各调用的 `index`、`id`。 |

所有者纠正或中断后，旧采样的迟到正文不再推送。上下文压缩还要求摘要流以一次 `stop` 正常结束并通过质量检查。缺失或重复结束帧、截断或结束后继续生成时，保留原文，日志不写入该摘要。

### 长会话的读取和上下文装配

[会话日志](../../src/runtime/native/journal.ts) 在打开时校验哈希链和载荷，按请求、回合、分支和摘要建立内存索引。运行中只在 SQLite 提交成功后更新索引。Owner v2 通过回合索引查找工具与回执的关联。普通生产回合将 `settling` 和 `completed` 两条事件写入同一事务，事件顺序和序号不变。隔离试验在两条记录之间有 K1 结算，仍然分开提交。

[历史投影](../../src/runtime/native/native-history.ts) 在同一分支按游标读取新增事件。已提交消息的 JSON 长度只算一次，整组相加后再取整。当前用户附件、工具定义和动态注入仍在每步装配。模型请求得到可修改的副本，无法改动复用的历史。摘要指纹只对同一不可变前缀、分支、人格和覆盖范围复用。近期回合预算从尾部累计，切分点仍限定在已完成回合。

切换分支或重新打开会话时重新投影。遗忘会清空当前会话的历史缓存、前缀键、临时推理和注入锚点。若在装配期间发生遗忘，正在装配的回合会中断，下一次输入使用删减后的历史。已经发送给提供方的数据无法撤回。

预热后仍需按实际请求生成完整消息、计算前缀键并执行持久化写入。比较性能时请在空闲机器上运行 [回合基准](../../scripts/bench-native-turn.mjs)。它使用临时数据根和真实 SQLite，关闭自动压缩，使用进程内脚本模型。每种负载预热一次，再取 7 个连续回合的中位数。`readMs` 统计日志读取和复制，`commitMs` 包含序列化、哈希、SQLite 提交和同步通知。结果不含真实模型推理和网络往返。

2026-12-18 在同一台 Windows 主机上依次运行 `9052b2f` 和 `cadaa38`，Node 24.19.0。每次工具调用独占一步，最后再请求一次模型生成正文。

| 起始历史 | 工具调用 | 优化前耗时 | 优化后耗时 | 日志全量读取次数 |
| --- | --- | ---: | ---: | ---: |
| 20 轮 | 0 | 47.90 ms | 39.07 ms | 8 → 0 |
| 20 轮 | 5 | 207.99 ms | 192.73 ms | 23 → 0 |
| 1,000 轮 | 0 | 78.97 ms | 41.27 ms | 8 → 0 |
| 1,000 轮 | 5 | 300.03 ms | 207.16 ms | 23 → 0 |

千轮历史、5 次工具调用下，读取和复制日志的中位耗时从 76.395 ms 降至 0.235 ms，提交次数从 26 降至 25。提交仍占约 189 ms。缓存会增加活跃会话的内存占用，另一次使用相同千轮数据并显式回收垃圾的本机采样中，预热后的 Node 堆增量由 2.65 MiB 升至 3.14 MiB。

### 工具调度与任务收尾

**批量调用。** [调度器](../../src/engine/dispatch-batch.ts) 按模型顺序切分同一批工具。宿主只让原装 `read`、`grep`、`glob` 连续并行，每组最多 4 个。遇到写入、切换目录、命令、插件、同名替换工具或坏参数就分隔。每组先提交全部调用，等待已启动调用结束，再按输入顺序提交各自回执。任一结果未知时停止后续组。旧日志和新日志均还原为一条助手调用消息及按序配对的工具结果。

同一连续读段内，工具、当前目录和规范 JSON 参数完全相同才可共享底层读取。每个调用仍独立经过审批、同步守卫、K1 和后处理，拒绝者拿不到共享内容。每次模型采样重新开始。借鉴 [pi-mono 固定版本的串并行分流](https://github.com/badlogic/pi-mono/blob/31e801b2da2f006fd438de2623228bd31f34134d/packages/agent/src/agent-loop.ts)，分组策略及持久化自行实现，以保留 VOIDIA 的权限和恢复边界。

**恢复与收尾。** [检查点索引](../../src/runtime/native/checkpoint.ts) 按分支、任务分别保留已知回执和最近一次只有未知结果的回合。任务 B 完成后，任务 A 仍能接续。索引只保存回合 ID，重开或遗忘时从日志重建。

收到新输入才继续推理。以「继续」「接着」「恢复」或英文 continue、resume 开头时，[回合进度](../../src/runtime/native/turn-progress.ts) 承接待修项。模型只回复文字、尚未执行工具就中断或只产生未知结果时，上次未通过的校验仍然有效。先核对未知操作的实际效果，重启后覆盖原文件前要重新读取。新话题和回合内改口会重置原目标，完成时只清除当前分支和任务的检查点。

- 连续 2 步只得到重复读结果或重复错误时提示停滞，连续 3 步时只允许答复。目标文件名不符或连续 3 次检索没有匹配任务关键词时提示核对方向。关键词与文件名都可能误判，偏移提示不触发强停。
- 剩 2 次模型尝试时提示收尾，最后一次只允许答复。K1 任务时间或费用达到正额度的 90% 时也只允许答复。任务回合按一次用户输入计算，到最后一个任务回合时提醒保留核验时间。当前会话尚未结算的费用和时间计入预判，结算仍在回合结束时进行。无法预知下一次推理的真实用量。
- 明确目标按工作区相对路径归一化（Windows 忽略大小写）。带目录的目标只匹配同一路径，只有不带目录的文件名才匹配任意同名文件。
- 工具错误区分权限、文件版本、路径、参数、截断、不可用、暂时故障、核验、循环和其他执行错误。明确命名的目标经内置写入、编辑或补丁产生时，对支持的格式做结构自检。`md-heading-skip`、`csv-utf8-bom`、`csv-blank-header` 只作非阻断告警，写入结果和 `voidia_artifact_check` 都会回告，但不暂缓交付；其余校验问题或目标写入版本冲突会暂缓发布答复。剩余尝试足够时最多追加一次定向修正机会，仍未解决则阻塞。所有修正操作都走正常工具路径。
- 模型调用 `voidia_task_claim_done` 时，按路径检查最新登记的证据是否存在、SHA-256 是否一致，对 JSON、CSV、Markdown、Word、Excel、PNG、PDF 复查结构。改动后需要重新登记。未登记证据的任务仍可提交所有者裁决。上述三个版式或编码告警不阻断认领；空文档、语法或结构损坏、缺失必需部件仍会拒绝。结构检查无法判断内容的事实准确性。

本机对照使用脚本模型、SQLite 临时会话和 4 个约 240 KB 的文本文件。一次采样按相同顺序读取两遍，每次只返回首行。串行对照通过重新注册同一读取实现关闭并行与共享。两组各预热 1 次，交替运行 7 次，回合中位耗时从 190.83 ms 降至 91.27 ms，底层读取从 8 次降至 4 次。两组都有 8 次守卫检查和 8 条逐一核对的回执。此结果不包含模型推理或联网耗时。

### CSV 校验和本地模型对照

[CSV 校验器](../../src/artifacts/csv.ts) 以引号外的换行分隔记录，支持 LF、CRLF、CR、引号内的换行、逗号及双写引号。统计行数包含表头，忽略记录之间的空白行。列数错误报告原文件中的起始行，超过 10 条时只列前 10 条和总数。未闭合引号、未加引号字段内的引号和闭引号后的多余字符均会报错。[回归测试](../../test/artifacts/csv.test.ts) 覆盖这些边界。

2026-12-18 使用 Python 标准库 `csv.writer` 生成 1,000 份含多行表头及随机字段的 CSV，另为每份追加一个未闭合的引号字段。用 `csv.reader(strict=True)` 核对预期。提交 `49bf928` 的公开校验入口正确识别 2,000/2,000 份，合法样本的记录数与列数均一致。

本机 Qwen4-35B-A3B（`qwen4-35b-a3b-ud-q4_k_xl`）关闭思考，使用 Native 宿主和临时 SQLite 会话。两组都保留测试开始前的本地改动，基线为 `1d22e40` 加这些改动，修复组另加 `49bf928` 的代码。每题重复 3 次，按题交替先后顺序。每回合最多 9 次推理，仅提供 `read`、`write` 和 `voidia_artifact_check`，只允许操作题内文件。通过条件为回合已完成且实际文件与独立预设值相符。JSON 比较解析值，CSV 统一 CRLF 并忽略尾部空白后比较正文。

| 题目 | 修复前通过 | 修复后通过 | 修复前后推理次数中位数 |
| --- | ---: | ---: | ---: |
| 四文件取数并按序写入 JSON | 3/3 | 3/3 | 3 → 3 |
| 保留 CSV 字段内部换行 | 0/3 | 3/3 | 9 → 2 |
| 修复 CSV 缺失的闭引号 | 0/3 | 3/3 | 2 → 5 |
| 修复 JSON 末尾多余的逗号 | 3/3 | 3/3 | 5 → 4 |

旧版对合法 CSV 两次阻塞，一次把字段内换行改成了逗号。缺闭引号的文件三次都被旧版放行，修复后三次均先报错、再读写并显式复检。JSON 修复组三次均通过写入时的自动检查，模型均未再次调用显式检查工具。样本仅覆盖这四道固定题，不能估计日常任务成功率或速度。

本地 Strata 就绪时运行 `node scripts/verify-native-delivery.mjs`，可用[同一组题](../../scripts/verify-native-delivery.mjs)检查当前版本。脚本报告实际工具序列、批次数、推理次数与写入自检通过次数，任一交付失败会返回非零退出码。脚本不启动服务，不读取生产数据根。

### 重新打开会话

- 使用原数据根、工作目录和会话 ID。首次创建可用 `agents.create({sessionId})`，同 ID 重新创建会读取已有日志。`agents.resume({resumeSessionId})` 仅打开已有会话，缺失时拒绝。原生生产日志从已提交事件重建对话和工具回执，旧日志只能恢复当时记录的内容。
- 传给 `followup` 的消息 `id` 用作请求 ID。重发同一请求不会再次调用模型，复用相同 ID 提交不同正文会报冲突。新生成的 ID 表示新请求。
- 工具执行前写 `invocation`，结束后写 `observation`。提供方调用 ID 用于模型消息配对，系统另分配唯一的操作 ID 关联审批与记账。若在两条事件之间退出，重开时标记结果未知并中断旧回合。核对账本、工作区和外部回执后再决定是否发起新操作。系统不会自动重放未决工具，也无法据此证明外部动作是否已经生效。
- 后台作业挂起后释放活句柄，保留会话身份。所有者显式恢复时打开原会话并提交续接指令。工作目录、父会话和 Worker 身份必须与已记录的范围相符。工具白名单在展示和执行时各检查一次，恢复后取已保存范围和本次策略的交集。终态释放子会话身份。
- 原生会话恢复只覆盖相同 ID 的原生日志。DSH 回退路径已删除，无法切换到 DSH；旧 `.v4.jsonl` 只作历史留存。Owner v2 独立协议测试与生产接线仍分开验收。桌面端保持冻结。

### 核验

```sh
node --test test/runtime/native-unified.test.ts test/runtime/native-stream.test.ts test/runtime/native-llm-resilience.test.ts test/runtime/native-compaction.test.ts test/runtime/native-hot-path.test.ts test/runtime/native-progress.test.ts
node --disable-warning=ExperimentalWarning scripts/bench-native-turn.mjs
npm run verify:default-native -- --out NEW_DIR
```

提交 `49bf928` 的干净工作区通过默认引擎验收 6/6，耗时 51.36 秒。`verify:native` 独立通过 78/78。生产入口与回合套件共 63/63，包含 ND1–ND8、[统一回合 U1–U10](../../test/runtime/native-unified.test.ts)、[流式传输 NS1–NS8](../../test/runtime/native-stream.test.ts)、[重试与截断 NLR1–NLR6](../../test/runtime/native-llm-resilience.test.ts)、[压缩 NC1–NC7](../../test/runtime/native-compaction.test.ts)、[长会话 NH1–NH7](../../test/runtime/native-hot-path.test.ts) 和[调度、恢复与交付 20 项](../../test/runtime/native-progress.test.ts)。这些门禁使用脚本模型、本机 HTTP 服务和临时数据根，外部模型调用为 0。本地 Qwen4 对照单独运行。

## 4. Native MCP 薄接线（`1d62ad3`）

默认 Native 宿主通过 [native-mcp.ts](../../src/runtime/native/native-mcp.ts) 接入受管外部 MCP Server，基于已锁定的 `@modelcontextprotocol/sdk@1.30.1` 与零 DSH 的 [mcp-registry.ts](../../src/runtime/guards/mcp-registry.ts)（`<dataRoot>/mcp-servers.json`，全部预置默认关闭）：

- **零 DSH 与懒加载**：零 `@deepseek-ai/*`、零 `node:child_process`、零 `src/sandbox/*`；无启用条目时跳过 `@modelcontextprotocol/sdk` 模块加载，不影响默认启动耗时。
- **双传输与故障隔离**：支持 `stdio`（`getDefaultEnvironment()` 环境变量白名单 + `<dataRoot>/secrets/*.key` 注入 + stderr 排空采样）与 `streamable-http`（自定义 Header 透传）；单 Server 缺密钥、启动失败或超时均隔离为 `error` 并不阻断 VOIDIA 启动，失败启动与 `dispose()` 均等待 `closedPromise` 与子进程退出，杜绝 Windows 孤儿进程。
- **工具命名与安全护栏**：确定性公共名 `mcp__<serverName>__*`（≤ 64 字符，超长或含非法字符截断并拼 12 位 SHA-256），不计入 45 个 `voidia_*` 契约；支持 `tools/list` 分页（上限 20 页）；全量经 K2a `Authority.guard`、`EgressFirewall`、`readOnlyTools` 与 `tools/result` `taintOnHit`（仅成功返回触发，MCP `isError: true` 不误打污点）；Worker/Subagent 与自主时钟会话按白名单自动隔离；意外断连转 `error` 并摘除工具（无后台重连定时器，不向 `systemPrompt` 注入外部 `instructions`）。
- **核验**：[native-mcp.test.ts](../../test/runtime/native-mcp.test.ts)（NM1–NM4）、[native-mcp-agent.test.ts](../../test/runtime/native-mcp-agent.test.ts)（NM5–NM7）与 [native-mcp-sandbox.test.ts](../../test/runtime/native-mcp-sandbox.test.ts)（NM8）已纳入 `npm run verify:default-native` 的通用集成；DSH 回退路径已删除，不再维护旧 `mcp-security.test.ts` 双通口径。

## 5. M1 生产底座硬化与安全封边（2026-12-14，`ccea7b6`–`88985e9`）

- **M1-1 工具层硬化（`ccea7b6`）**：[native-tools.ts](../../src/runtime/native/native-tools.ts) 复用 [files.ts](../../src/execution/files.ts) 的沙箱 `@vscode/ripgrep`（淘汰 2,000 文件同步遍历）与原子临时文件替换；落地会话级观测版本锁（未读 `FS_NOT_OBSERVED` / 并发改盘 `FS_STALE_VERSION`）；补齐 `working_directory` 内置工具；`pwsh` 超时上限放宽至可配置 300s（全受 S2 控制）。验收：[native-tools-hardening.test.ts](../../test/runtime/native-tools-hardening.test.ts)（NTH1–NTH6）。
- **M1-2 传输弹性与自愈（`2187263`）**：抽离零依赖 [llm-transport.ts](../../src/runtime/native/llm-transport.ts)，实现首字节前 429(`Retry-After`)/5xx/网络错有界指数退避重试（已吐任意 delta 绝不静默重发）、可配流空闲超时、坏工具参数 JSON 转结构化 `isError: true` 当轮自纠（绝不执行工具本体）、`finish_reason === 'length'` 保留正文并附显式截断标记落账。验收：[native-llm-resilience.test.ts](../../test/runtime/native-llm-resilience.test.ts)（NLR1–NLR6）。
- **M1-3 多模态与 `read_image`（`10ffff3`）**：[prompt-attachments.ts](../../src/runtime/context/prompt-attachments.ts) 去除 `@deepseek-ai/dsh-attachment` 类型依赖；`attachmentsService` 补齐 `readImage(id)` 白名单格式校验；`SessionJournal` 仅存轻量 `attachmentId` 引用（零 base64 原文）；支持 `image_url` data URI 编码与纯文本/无视觉端点显式降级占位（本地回环按 `/v1/models` `input_modalities` 动态探测）；新增 `read_image` 内置工具（K2a `fs.read` + 魔数校验 + 20 MiB 上限），并将 MCP `image` 块落盘为轻量引用。验收：[native-multimodal.test.ts](../../test/runtime/native-multimodal.test.ts)（NMM1–NMM5）+ 本机带视觉编码器 Strata 端到端双路径看图实测。
- **M1-4 扩展安全封边（`5dd1d81`）**：[mcp-registry.ts](../../src/runtime/guards/mcp-registry.ts) 新增 `sandbox: 'strict' | 'workspace' | 'host-bridge'`（默认 `strict`）并硬拒 `@latest` 参数漂移；新建 [sandboxed-mcp-transport.ts](../../src/runtime/native/sandboxed-mcp-transport.ts) 基于 `openRuntimeProcess` 实现 Win32 AppContainer 物理拒读 `VOIDIA_DATA_ROOT` 与 Job Object/S2 整树回收零孤儿 PID；标记 l3-plugins.ts（历史路径 `../../src/runtime/boot/l3-plugins.ts`） 废弃并在默认 Native 路径关闭同进程动态 `import()`。验收：[native-mcp-sandbox.test.ts](../../test/runtime/native-mcp-sandbox.test.ts)（NM8）。
- **M1-5 L0 `local-only` 隐私不出境硬闸（`843340b`）**：[authority.ts](../../src/authority/authority.ts) 新增 `localOnlyRoots`、会话/任务 `local-only` 单调锁（跨子会话自动继承、仅 owner 可清）与外网/MCP 工具出站拦截；`mem_facts` 平滑补 `sensitivity` 列，记忆注入与 `voidia_memory_recall` 命中即自动上锁；[egress-firewall.ts](../../src/runtime/guards/egress-firewall.ts) 与 `native-host.ts` 物理拦截非回环云端 LLM 出站，切回本地回环 Strata 放行。验收：[privacy-egress-gate.test.ts](../../test/authority/privacy-egress-gate.test.ts)（PEG1–PEG4）。
- **测试瘦身（`a498bec` / `88985e9`）**：移除已过时的 479 题 LongMemEval 检索门禁、一次性历史冻结/诊断脚本、`test/bench/` 与已闭环 Step 3 过渡夹具（91 文件净减），全仓 `npm test` **381 文件 / 2,026 用例全绿**，`verify:default-native` **7/7 PASS**（`50.78s`），`typecheck` 0 错。

## 6. M1–M3 加固（2026-12-14，Session BN）

- **备份计数全覆盖**：`src/archive/backup.ts` 不再维护残缺的 `TABLE_GROUPS` 手写白名单，改为 `PRAGMA table_list` 动态枚举每个库的全部逻辑表（含 FTS 虚拟表，排除 `sqlite_*` 与 FTS shadow 表），manifest/恢复逐表核对真实行数。BT1 守卫覆盖全部 `ALL_BACKUP_DBS`、未来新增表与恢复往返（`test/archive/backup-table-coverage.test.ts`）。
- **认知投影 sensitivity 继承**：`mem_policy_rules` / `mem_timeline_events` / `mem_world_states` 新增 `sensitivity`。来源 turn/fact 含 local-only 则派生行必须为 local-only（同值合并、更新与重复编译均单调保持）；旧库打开时自动补列并按 `source_turn_ids` / `source_fact_ids` 回填。local-only turn 不进入偏好抽取生成器提示词，`localOnlyRoots` 配置也不再整体禁用认知编译。CGS1–CGS3 覆盖。
- **local-only 运行时闭环**：`buildTier1SnapshotFromMemory` 返回实际收录的 `localOnlyIds`，上下文装配在注入前锁会话；`[认知记忆摘要]` 含 local-only 条目时回调 `onCognitiveLocalOnly` 锁定，未接线/锁失败则丢弃该摘要；`voidia_memory_recall` 的 `world_state` / `timeline` / `observations` / `search` 命中 local-only 均先锁会话，锁回调缺失时 fail-closed 拒绝返回内容。CGSR1–CGSR4 覆盖。

## 7. P0 备份/归档覆盖面补齐（2026-12-20）

- **加密备份纳入 `native-sessions/*.sqlite`**：`createEncryptedBackup` 在 14 个 sqlite 库 + `workspace-snapshots` 之外，逐个打包原生会话日志（`kind: 'payload'`，键 `native-sessions/<name>`）；离线库走 `VACUUM INTO` 并校验哈希链，在线会话持有 EXCLUSIVE 锁时退化为原始文件 + `-journal` 热拷贝。恢复时先全部落位，再以读写连接回放热日志、`PRAGMA integrity_check` 并验链，失败即拒绝。
- **V1-12 归档改为动态枚举**：`exportArchive` / `importArchive` 按数据根实际内容搬全部 `*.sqlite`（不再手写 9 库白名单，补齐 proactive / reminders / cost / owner-v2 / canvas-layout）并附带 native-sessions（同样支持热拷贝回退）；manifest `counts` 同步按每库逻辑表动态计数，导入逐库核对条数、对带链库验链、对会话库回放后验链。sha256 覆盖全部导出文件，任一被篡改即拒绝且不落任何字节。
- 回归：`test/archive/p0-coverage.test.ts`（P0-2a/P0-2b）。真机 `C:\voidia-data` 干跑：备份 14 库 + 52 份会话日志全部通过链校验并还原可读；归档 14 库 + 52 份会话日志导入全新目录全部通过。

## 8. P1-3 / P1-4：`/dispatch` 依赖组装收敛与全仓行数门禁（2026-12-20）

- **`/dispatch` 依赖单一来源**：新增 [dispatch-deps.ts](../../src/runtime/execution/dispatch-deps.ts) 的 `buildDispatchDeps`，两条 `/dispatch` 入口（`chat.ts` 斜杠命令与 `chat-serve.ts` 的 owner-mutate `task.dispatch`）统一经它组装 `SpawnSubtaskDeps`；`buildOwnerDispatchConfig`（[owner-chat-deps.ts](../../src/cli/owner-chat-deps.ts)）从运行时句柄带入 `workerRouteResolver`、`onWorkerSessionRoute`、`gpuMutex`、`turnStartedAtMs`（映射为 `parentTurnStartedAtMs`）与 `policyBundle.subtaskAllowedTools`，与 `voidia_subtask` 工具、探索 runner、后台 Actor 池同源。`StartedRuntime`（[runtime-types.ts](../../src/runtime/boot/runtime-types.ts) / [start.ts](../../src/runtime/start.ts)）新增暴露 `workerRouteResolver`、`onWorkerSessionRoute`、`turnStartedAtMs`。此前 `/dispatch` 的 worker 无视路由策略、不登记路由、不占本机 GPU 后台槽位，也不按父回合剩余预算裁剪超时。
- **全仓行数门禁 AB10**：`test/core/architecture-boundary.test.ts` 新增 `AB10a` 自证夹具与 `AB10` 全仓扫描——`src/**/*.ts` 默认硬上限 1000 行；当前 7 个存量超限文件列入 `SRC_LINE_DEBT` 冻结台账（`owner-v2-server.ts` 2320、`owner-v2-protocol.ts` 1561、`native-host.ts` 1116、`workspace-undo.ts` 1103、`layout-store.ts` 1099、`owner-mutate.ts` 1050、`ledger.ts` 1025），只许降不许涨；拆到 1000 行以内或删除文件后必须删台账条目，否则门禁报红。
- 回归：`test/runtime/dispatch-deps.test.ts`（DD1 组装字段与改名映射、DD2 斜杠命令端到端路由/路由登记/GPU 锁/父回合起点/工具白名单、DD3 两条入口接线守卫）、`test/cli/owner-chat-deps.test.ts` 新增 builder 带入 `/dispatch` 句柄断言、AB10a/AB10。
