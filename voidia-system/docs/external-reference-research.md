# 外部参考检索与归档

实现本项目没有的能力、做技术选型、或需要为设计补外部依据时，按本文执行。目的是不重复造轮子，同时不把「别人这么做」当论据。

## 何时用

- 准备实现一个本项目没有的能力（记忆、检索、调度、语音、沙箱…）
- 两个以上候选方案要选型
- 想确认「业界怎么解这个问题」
- 需要为设计文档补外部依据

不要用于：语言语法、标准库用法、本仓源码能直接回答的问题。

## 检索

GitHub 三条路分工不同：

- **repo 搜索**看「有没有这个东西」
- **code 搜索**看「它到底怎么实现的」
- **issue 搜索**看「踩过什么坑、维护者怎么回应」

关键词先领域词 + 架构词（如 `episodic memory` + `event sourcing`），再加语言/框架限定。别一上来就加语言限定，会漏掉设计更成熟的异构实现。

网络：本机 GitHub 有 DNS 污染与时好时慢的问题，必要时 `/mirror china`（ghproxy/GitCode）；git clone 走镜像、push 仍走原地址。

论文：arXiv / Papers with Code / Semantic Scholar。优先挑**有开源实现**的论文——能对照代码验证说法。记录 arXiv id 与版本号，论文会改版。

## 评估

不只看 star 数。逐项过：

| 维度 | 看什么 |
|---|---|
| 许可证 | 能否闭源集成。GPL 会传染，专有许可等于只能借鉴设计不能借代码 |
| 活性 | 最近提交时间、issue 是否有人回应、是否 archived |
| 真实度 | 有测试吗、有可跑示例吗、还是只有 README 愿景 |
| 契合度 | 接口能否嵌进现有架构；引入要改几处 |
| 代价 | 依赖树大小、运行时版本要求、长期维护负担 |

结论必须落到四选一并写理由：**复用 / 适配 / 借鉴设计 / 自建**。「参考一下」不算结论。

## 归档

路径固定：`C:\Users\Administrator\Desktop\参考库\<项目名>`

- 记录来源 URL 与**固定 commit**，不记分支名——分支会动，commit 不会
- 归档目录只读，不在里面改代码、不把归档目录当依赖 import
- 新增前先看已有条目，避免重复下载

已有条目（截至 2026-11-14，**30 个**；此前一版写「13 个」已失真——2026-11-14 以磁盘枚举为准补录 14 条，见文末补录表）：

| 类别 | 目录 |
|---|---|
| agent 运行时与框架 | `Tianshu-harness` `agent-code` `deer-flow` `ruflo` `dsh-superagent-prototype` |
| 记忆与检索 | `hindsight` `mempalace` `codebase-memory-mcp` **`MRAgent`**（论文，arXiv:2606.06036v1，ICML 2026）**`AMB-agent-memory-benchmark`**（评测框架；**license=None**，仅记录来源、未克隆代码）`graphiti` `HippoRAG`（后两条 2026-11-14 补录，未评估） |
| 其他 | `ECC` `hallmark` `Understand-Anything` |
| UI 设计（2026-11-06 新增，服务 `C:\voidia-desktop` 改版） | `dsh-skin-voidia` `voidia-suite` `ArknightsUI-React-Template` |

**2026-11-14 补录（此前文档漏记，只录事实：commit / LICENSE / 未评估）**：

| 目录 | commit | LICENSE | 状态 |
|---|---|---|---|
| `HippoRAG` | `d5c8329`（2026-10-06） | 有（1088B） | 未评估 |
| `graphiti` | `16bf514`（2026-11-01） | 有（11325B） | 未评估 |
| `anthropic-skills` | `ca45fc4`（2026-10-28） | 无 | 未评估（无 LICENSE：只能看设计） |
| `ark-ui-skill` | `0b22e94`（2026-07-20） | 无 | 未评估（无 LICENSE） |
| `arknights-clone-fbwe425` | `905b5d9`（2026-09-06） | 无 | 未评估（无 LICENSE） |
| `arknights-ui-mashirozx` | `8fb68d3`（2020-05-06） | 有（1063B） | 未评估 |
| `ReEnd-Components` | `959fc10`（2026-07-08） | 有（1066B） | 未评估 |
| `RhineLabUI` | `12cc5e4`（2026-10-08） | 有（1063B） | 未评估 |
| `dsh-rhine-splash` | `9808714`（2026-11-04） | 有（1100B） | 未评估 |
| `dsh-theme-endfield` | `903f5fb`（2026-11-07） | 有（1067B） | 未评估 |
| `endfield-sayuriu` | `c576b7c`（2022-09-13） | 无 | 未评估（无 LICENSE） |
| `endfield-ui-skill` | `96702a3`（2026-10-18） | 无 | 未评估（无 LICENSE） |
| `rhine-lab-motion` | `6f89bf8`（2026-10-22） | 有（2007B） | 未评估 |
| `Tianshu-update` | 快照（无 `.git`） | 无 | 未评估 |

「未评估」是状态，不是结论：按本文纪律，没读实现就不能落「复用 / 适配 / 借鉴设计 / 自建」。
补录只做了一件事——以磁盘为基准把文档数字改对（30 条、commit 与 LICENSE 文件实测）。

UI 三仓判定（均为 VOIDIA/明日方舟同人皮肤仓，蒸馏产物在 `C:\voidia-desktop\docs\voidia-ui-tokens.md`）：

| 目录 | commit | 四选一 | 理由 |
|---|---|---|---|
| `dsh-skin-voidia` | `c135e52` | 借鉴设计 | 完整 VOIDIA 终端设计 token（五层底阶、`#11AFCF` 青、暗红棕品牌色）+ 签名元素 CSS 手法（硬阴影/斜切/菱形标/扫描线），与桌面端聊天壳结构同构；CC BY-SA 只取参数不搬代码 |
| `voidia-suite` | `0f4fcc8` | 借鉴设计 | 环境层元素清单（数据网格/粒子/手套光标/开机动画）；色系是「信息之海」深青变体，未采纳其色板 |
| `ArknightsUI-React-Template` | `302c1f0` | 借鉴设计 | 字体选型参考（Bahnschrift 已入 token）；React/Tailwind 技术栈与本仓 vanilla 渲染器不同构，只取字体清单 |

记忆与检索那一组已做过代码级对账（2026-11-01，对照架构需求 §5.3 的十三项），
逐格证据与判定在 `docs/memory-landscape.md`。三家结论：

| 目录 | 四选一 | 理由 |
|---|---|---|
| `hindsight` | 借鉴设计 | 写时结构化 + 后台巩固 + 结构化库上的四路召回，是 §5.3 最接近的实现样本；但强绑 PostgreSQL（pgvector / JSONB / `db_url.py` 拒绝非 PG），与 TS + `node:sqlite` 的部署假设不兼容 |
| `mempalace` | 借鉴设计 | wings/rooms 分层作用域、协议层「回答前先查」、删除连带清派生索引三项可用；强制 `chromadb` 依赖；README 自称「不做摘要/抽取」与代码冲突（`general_extractor.py` 存在） |
| `codebase-memory-mcp` | 不适用 | 代码库结构记忆。`nodes` DDL 无自由文本列、无主体列、无事实时间列，填不了 §5.3 任何一格 |

对账同时确认四格零覆盖：关系记忆、技能与经验、意图库、「明说 vs 推断」的 provenance。
前两格还有候选没拉（Letta、Generative Agents），后两格在架构需求 §9 的候选表里没有对应条目，判为自建。

上下文装配（§5.3 后半段）与人格情感（§5.1）两块的对账在 `docs/context-and-persona-landscape.md`，两块都判「借鉴设计」，无一处可复用。最值得拿的三条：DSH 的工具结果卸载（spill）、宿主装配的前缀冻结、Tianshu-harness 的全域共享白名单（16 个 `toolWhitelist` 实测去重后只剩 1 种、692 字符）。情感状态量本地零实现，且本轮论文证据只到搜索摘要级（代理 fake-IP 拦截），不能作为动工依据。

多 Agent 编排与异构路由对账（2026-12-04，服务 VOIDIA 深度=1 星形多专家扇出与并发控制）：

| 目录 | commit | 四选一 | 理由 |
|---|---|---|---|
| `Tianshu-harness` | `2d0b22e0` | 借鉴设计 | 借鉴 `profile-registry.ts` 单源角色蓝图、`delegate-batch.ts` 批量扇出硬限幅与去重、以及 `aggregation.ts` `detectVerificationGap` 缺失盲验提示；拒绝其进程级全局 `AsyncLocalStorage` 状态，保留 VOIDIA 显式 SQLite 账本与 `Authority` 守卫 |
| `deer-flow` | `e64bc8a3b` | 借鉴设计 | 借鉴 `batch_acceptance.py` 逐项验收与 `finally` 确定性租约清理语义；Python 运行时与 VOIDIA 纯 TS + DSH 不兼容，不移植代码 |

Agent Harness 极简化与模型自管理上下文对账（2026-12-08，服务 Wave 5A 瞬态仪表盘与按模型能力分层的 `guided / thin` 工具与注入面）：

| 目录 | commit | LICENSE | 四选一 | 理由 |
|---|---|---|---|---|
| `FreeHand`（`https://github.com/microsoft/FreeHand`，论文 arXiv:2612.02442） | `8606c8c9` | MIT | 借鉴设计 | 经源码审查（`prompt.md` / `runtime/agent.py` / `runtime/progress.py` / `runtime/calltrace.py` / `docs/security.md`）：借鉴其每轮单行资源仪表盘（Meter）、静默进度搭便车提醒（`progress.py`）与按前沿/弱模型分层的薄工具与提示面思路；拒绝其零沙箱/无审批执行模型、shell 直写 `transcript.json`（违反 VOIDIA `dataRoot` K2a 保护红线）与 POSIX 强依赖（`bash` / `fcntl` / `killpg`，原生 Windows 未支持），不移植代码 |

按需工具展示与前缀缓存边界对账（2026-12-13，服务系统层 P1 `VOIDIA_TOOL_PROFILE=ondemand` 对照评估）：

| 目录 | commit | LICENSE | 四选一 | 理由 |
|---|---|---|---|---|
| `pi-mono`（`packages/coding-agent/src/extensions/tool-search/tool.ts`、`packages/ai/test/transcript-tool-changes.test.ts`、`packages/evals/evals/codemode-tools.eval.ts`） | `31e801b2` | MIT | 借鉴设计 | 借鉴 `deferred` 暴露与 `tool_search` 单调加入会话活跃集设计；其传输测试证实仅 Anthropic `inline-tools` / OpenAI Responses / Kimi K3 支持会话中内联追加工具，标准 OpenAI `/v1/chat/completions` 修改顶层 `tools` 会触发前缀重算 |
| `codex`（`codex-rs/app-server/tests/suite/v2/dynamic_tools.rs`） | `2a2254ef` | Apache-2.0 | 借鉴设计 | 借鉴 `defer_loading` 与命名空间分组思路；其依赖 OpenAI Responses API 专属协议字段，不适用于本地 Strata |
| `opencode`（`packages/plugins/figma/skills/*/SKILL.md`） | `7b47262c` | MIT | 借鉴设计 | 借鉴一次批量加载多个延迟工具（`select:`）减少 round-trip 与前缀抖动的原则 |

Native 多步前缀缓存抖动治理对账（2026-12-13，服务 `src/runtime/native/prefix-stabilizer.ts` 与 `native-host.ts` 思考保真改造）：

| 目录 | commit | LICENSE | 四选一 | 理由 |
|---|---|---|---|---|
| `pi-mono`（`packages/ai/src/api/openai-completions.ts:502-550, 1254-1310`） | `31e801b2` | MIT | 借鉴设计 | 借鉴流式解析首个非空 `reasoning_content` / `reasoning` 避免双字段重复叠加，并在多步 `tool_calls` 历史中按原字段回传以对齐 Qwen4/DeepSeek 思考模板与 KV 前缀 |
| `codex`（`codex-rs/core/src/context/world_state/mod.rs`、`context_manager/updates.rs`） | `2a2254ef` | Apache-2.0 | 借鉴设计 | 借鉴 append-only 上下文更新与差量状态片段（WorldStateUpdate）思路：不删改前序已发送上下文，仅在状态发生实质变化时于末尾追加紧凑增量块，保护混合线性注意力模型（Strata Qwen4 DeltaNet）的 checkpoint 连续性 |

长任务注意力接力、检查点父子链与全局工作区撤销对账（2026-12-14，服务 M3-1 `TaskCheckpoint` + `EpochRelay` 与 M3-3 双引擎 `workspace-undo.ts`）：

| 目录 | commit | LICENSE | 四选一 | 理由 |
|---|---|---|---|---|
| `langgraph`（`https://github.com/langchain-ai/langgraph`，`libs/checkpoint-sqlite/langgraph/checkpoint/sqlite/__init__.py`、`libs/langgraph/langgraph/pregel/_loop.py`） | `5bb7f06ed48d` | MIT | 借鉴设计 | 借鉴 `(thread_id, checkpoint_id, parent_checkpoint_id)` 检查点父子链与 `GraphInterrupt` 挂起待人裁决语义；拒绝 Python 生态与通用 Pregel 图状态机，VOIDIA 直接落 K1 只追加哈希链投影表 `task_checkpoints` |
| `temporal-python`（`https://github.com/temporalio/sdk-python`，`temporalio/workflow/_workflow_ops.py`、`temporalio/workflow/_context.py`） | `4cfe7c3f7700` | MIT | 借鉴设计 | 借鉴 Continue-as-New 与服务端压力建议信号：由阶段收敛/证伪/投毒/压缩压力驱动打包最小状态、彻底释放旧会话并拉起全新干净执行棒；拒绝外部 Temporal Server 与确定性协程重放模型 |
| `dbos`（`https://github.com/dbos-inc/dbos-transact-ts`，`src/system_database.ts`、`src/dbos-executor.ts`、`schemas/system_db_schema.ts`） | `fd0ab21592c4` | MIT | 借鉴设计 | 借鉴 `rewindableStatus`（存在活跃写作业时禁止回滚）与步级输出持久化思路；拒绝 PostgreSQL 强依赖及重启自动盲目重放（VOIDIA 坚守 A06 fail-closed，崩溃重启落 `interrupted`） |
| `opencode`（`packages/core/src/snapshot.ts`、`packages/core/src/git.ts`） | `7b47262c93fc` | MIT | 借鉴设计 | 借鉴独立 shadow Git 目录（`GIT_DIR` + `GIT_WORK_TREE` + 临时 `GIT_INDEX_FILE` + `write-tree`）捕获内容寻址树并按路径还原/清理新增文件，零污染用户 `.git` 与 stash；拒绝 `effect` 框架依赖并补齐单文件快路径及非 Git 工作区 file-cas 兜底 |
| `pi-mono`（`packages/durable/docs/spec.md`、`packages/durable/src/harness/parks.ts`、`packages/coding-agent/examples/extensions/git-checkpoint.ts`） | `31e801b2da2f` | MIT | 借鉴设计 | 借鉴 `parks.ts` 挂起态与失败/结果态严格互斥语义；拒绝 `git-checkpoint.ts` 直接操作工作区 `git stash`（非 Git 目录不可用且易撞 VOIDIA `.git` ACL 保护） |
| `codex`（`codex-rs/history/src/compaction_checkpoint.rs`、`codex-rs/core/src/session/guardian_checkpoint.rs`） | `2a2254ef8be2` | Apache-2.0 | 借鉴设计 | 借鉴换窗检查点记录显式窗口序号与前窗 ID 链、及损坏检查点显式暴露原则（绝不静默回落旧授权） |

### Windows 电脑操作（2026-12-18）

- 用户提供的 `dsh-computer-use-0.3.0-rc.4`（DeepSeek，MIT）中，`dsh-cua/src/protocol.ts`、`coordinates.ts`、`native-client.ts` 与 `dsh-cua-windows/src/native-runtime.ts` 定义了操作参数、坐标换算、分帧、握手和关闭协议。复用协议 1 和相同版本的独立 Windows 辅助程序。VOIDIA 自行管理工具、审批、会话、污点和附件。版本指纹与验证命令见 [Windows 电脑操作](guides/windows-computer-use.md)。
- 本机参考库 `codex`（`2a2254ef8be259c1048d78068eac7c7de47f6b3c`，Apache-2.0）中 `codex-rs/app-server-protocol/src/protocol/v2/config.rs` 单独声明电脑操作与持久批准选项。参考配置分离方式，VOIDIA 仅增加一个工具开关，沿用 K2a 的单次批准。

### 空间对话地图与非线性工作台（2026-12-20）

| 目录 | commit | LICENSE | 四选一 | 理由 |
| --- | --- | --- | --- | --- |
| `dsh-synapse`（`https://github.com/liangmianya/dsh-synapse`，`v0.5.13`） | `516cc0684d1bd42015d98ead21d45144801251a0` | MIT | 借鉴设计 | 经全量核心源码审查（`index.js`、`session-bodies.js`、`browser-cache.js`、`client.js`、`app.js`、`styles.css` 与 25 个测试文件；零 npm 依赖）：借鉴 8 项设计——唯一事实源与读坏 fail-closed、预览/正文分离与严格字节预算（含 `ownString` 防大行驻留）、`RegionIndex` 视口裁剪 + 优先级 `BodyLoader` 防死循环、正文原生滚动/选词 vs 5px 阈值拖拽零冲突与 `Esc` 分层关闭、最小选区容器冻结刷新、工具按 `(turn, step, callId)` 折叠、先全图布局再聚焦/嵌套折叠、谱系竞态去重与来源过滤。拒绝其 DSH/Cordis + `.jsonl.zstd` + iframe `postMessage` + 1s 轮询 + 单文件 JSON/`localStorage` 分裂存储 + 3839 行单体无框架 `app.js`，并补齐其缺失的「划句分叉」、支线结论回流与磁盘状态漂移治理。配套总规格书见本地 `C:\Users\Administrator\Desktop\设计和计划\VOIDIA-空间认知工作台与Synapse总架构规格书-2026-12-20.md` |

## 引用纪律

- 引用外部结论前，用 grep / read_file 独立核实该断言在当前代码库里成立
- 「文档没提 X」≠「X 没做」；「README 说支持 Y」≠「Y 已实现」。要看实现和测试
- 借鉴设计时标注来源与版本，让别人能回到原文
- 归档 ≠ 采纳。采纳必须改代码并跑验证，归档只是素材

## 反模式

- 搜了一堆，设计文档里一个都没引用
- 只看 star 数和 README 就下结论，没读实现
- 把归档目录当依赖路径直接 import
- 抄了设计但改了前提条件，语义已经不对
- 把「别人这么做」当论据，不说为什么适用于当前约束
