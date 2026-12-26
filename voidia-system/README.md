# Voidia-Harness (`voidia-system`)

空想（Voidia）的受保护核心与运行时层：提供任务账本、只追加哈希链审计、同步权限守卫、分级停止、启动完整性校验与 OS 级运行沙箱，并在其上实现长期记忆、双人格与情感状态、技能演进（Soft-RSI）、长任务扩散探索与后台作业机制。

- **技术栈**：TypeScript（Node 24+ 原生类型剥离直跑 `.ts`，零构建步骤，平台层含裁剪的 MIT Win32 原语）、`node:sqlite` 持久化（只追加哈希链事件 + 同事务可重建投影）、**纯 Voidia Native Engine v2 运行时**（第二决定已完成：零 `@deepseek-ai/*` / `cordis` 依赖，全部 46 个旧包、DSH 回退路径与 `config/prts.yml` 已移除，回滚锚点保留在 git tag `pre-dsh-removal`）
- **协议**：[Apache License 2.0](LICENSE)
- **边界声明**：本仓是 Voidia 的核心与运行时，不包含桌面界面（桌面端位于独立仓库 `voidia-desktop`，仅通过 Windows 命名管道对接所有者通道）。产品目标与首版范围原文见 [`docs/reference/`](docs/reference/)。一条贯穿全仓的约束：**机制存在 ≠ 验收通过**。

---

## 核心特性

**第二决定（M2-4b）已完成：Voidia Native Engine v2 成为唯一运行时引擎，全仓零 `@deepseek-ai/*` 与 `cordis` 依赖（[架构与切换说明](docs/guides/native-engine-default-switch.md)）。** 默认 `startRuntime()` 与全部 CLI 入口（`chat` / `chat:serve` / `chat:supervised` / `runtime/main`）完全运行在原生宿主与声明式编译管线（`NativeCompilerPipeline`）上，内置原生生产压缩器（`NativeCompactor`）、单一强类型配置源（`voidia.config.json`）与可卸载代际拐杖清单；原生会话落盘至 `<dataRoot>/native-sessions/*.sqlite` 且不改写历史 `dsh-home/sessions/*.v4.jsonl`，显式传入 `VOIDIA_ENGINE=dsh` 将 fail-closed（不可变历史锚点位于 git tag `pre-dsh-removal`）。桌面端由独立仓库 `voidia-desktop` 的 React 工作台接入 Owner v2.1。

**原生回合已统一到 [AgentActor](src/engine/actor.ts)**。默认宿主通过 [生产适配器](src/runtime/native/actor-session.ts) 使用同一回合状态机。模型输出截断时，整批工具都不会执行，模型可按回执缩小请求后重试。断流时保留已回报的用量，未完成的摘要不会替换原文。重开会话可恢复已记录的对话和工具结果，未决调用标记为结果未知，等待核对。后台作业显式续跑时保留原有工具限制。详见[断流处理、会话恢复与验证](docs/guides/native-engine-default-switch.md)。

同一批连续的内置 `read`、`grep`、`glob` 最多并行 4 个，重复读取共享底层结果，每次调用独立审批和记账。长任务可从上次中断处继续，停滞或预算紧张时提前收尾。明确指定的交付物若校验失败，引擎会按失败原因引导修正，未解决时阻塞交付。详见[调度、检查点与验收边界](docs/guides/native-engine-default-switch.md#工具调度与任务收尾)。

### 1. 受保护护栏层（结构上不可绕过）
- **任务账本（K1）与审计链（K4）** 在 `core.sqlite` 内各有独立的事件表与哈希链。只有 `fold.ts` 能在追加事件的同一事务内更新状态。重建时逐条验链，遇到断点就回滚整个事务，保留重建前的状态。
- **同步权限守卫（K2a）**：`Authority.guard(call)` 同步直查 SQLite，覆盖 `fs.read` / `fs.write` / `fs.delete` / `net`，跨进程撤销即时生效；固定 actor 通道将模型侧与所有者/系统侧严格隔离，模型只能创建 `draft` 任务，无法自批或绑定会话。
- **分级停止与进程外守护（K3）**：进程内 `StopController` + Windows Job Object 守护进程，控制管道每次重启换新 token（`timingSafeEqual` 校验 + PID 绑定），所有者通道仅接受 `stop` / `status`。
- **启动完整性（K5）与运行沙箱（U3）**：受保护源码与包清单哈希锚定审计链；支持 Windows `AppContainer` 读写隔离与 `local` ACL 沙箱，支持 `/mode plan|standard|auto|host-full` 四档工作模式热切（`/sandbox view|edit|full` 保留为兼容别名）。

### 2. 认知与工作机制层
- **长期记忆与认知编译**：写入、巩固、检索（FTS5 + 认知编译投影）、纠错与遗忘，支持 PolicyMem / Timeline / WorldModel 投影与跨会话上下文装配。
- **双人格与情感状态**：Voidia / 普瑞赛斯独立频道维护各自 live 会话与短期上下文，共享长期记忆库；带情感状态追踪、主动开口时钟与前瞻意图提醒。
- **技能库与 Soft-RSI 演进**：候选技能与跨领域演进资产（`meta-assets.sqlite`）支持评估、影子验证、金丝雀采用、否决与回退；`episodes.sqlite` 默认 `private` 隔离。
- **长任务探索、语义接力与全局后悔药**：主会话限定深度恒为 1 的扩散探索（`voidia_explore_*`，本地默认串行 `maxConcurrent=1` + ≤5 行确定性失败墓碑自动注入洁净后继分支 + 落败 worktree 即时回收 + `promote` 独立核验门禁）、语义驱动多棒注意力接力引擎（K1 `TaskCheckpoint` + `EpochRelay` 四触发源与四道 L0 硬闸）、全局工作区双引擎快照与撤销（Shadow Git Tree + 文件 CAS 级联回退、外部不可逆动作物理硬拒、K1+K4 双哈希链 `/undo` 与 `workspace.undo`）以及 Clean-Room 盲验（`/verify-clean`）。
- **专才编队协作**。`voidia_fanout` 按角色、目标、输入路径与版本、路由、依赖和结果文件名判断能否复用。每批保留 `team-*` 记录、成员回执与共享黑板。普通成员按依赖顺序交接摘要和产物，继承 external 污点。复核员在无工具的新会话里根据题面和筛选后的原始数值独立复算。主会话可逐项查看核验结果和缺口。模型可见工具仍为 45 个，详见[编排协作指南](docs/guides/agent-orchestration-collaboration-2026-12-19.md)。
- **交付验收与科研血缘**。所有者和自动验收会重新核对已登记文件的最新内容摘要。送审后新增证据或替换文件须重新提交。同内容不同路径的来源分别追踪，修改其中一份只使相关下游过期。详见[血缘与失效传播](docs/guides/m5-3-research-lineage-and-living-kb-2026-12-16.md)。
- **知识库、联网与交付自检**：静态文献库页段级引用（命中外部文献自动打 `external` 污点）、免 Key 搜索与网页正文提取（DuckDuckGo）、直接读取公开网页、免 Key 学术检索（arXiv / Crossref）、可选 Firecrawl 联网、`.xlsx`/`.docx`/`.png`/`.pdf` 确定性结构校验与工具输出自动卸载（`spill`）。详见[联网与检索](docs/guides/web-access.md)。

---

## 系统分层

```mermaid
flowchart TB
  CLI["cli/  chat · chat-serve · chat-client · voidia"]
  RT["runtime/  start（boot 组合 · 守卫/审批/记账接线 · 注入链 · 所有者通道）"]
  GUARD["护栏层  ledger K1 · audit K4 · authority K2a · stop K3 · integrity K5 · sandbox U3"]
  MECH["机制层  memory · persona · emotion · skills · exploration · proactive · kb · artifacts · cost · spill"]
  DB[("VOIDIA_DATA_ROOT · *.sqlite")]
  SUP["supervisor/  进程外守护（Windows）：Job Object · 管道认证 · 重启限额"]

  CLI --> RT
  SUP -. 守护 .-> RT
  RT --> GUARD
  RT --> MECH
  GUARD --> DB
  MECH --> DB
```

| 层级 | 职责 | 主要目录 |
| --- | --- | --- |
| 护栏层 | 账本、审计链、同步守卫、分级停止、进程外守护、完整性校验、OS 沙箱 | `src/ledger/` `src/audit/` `src/authority/` `src/stop/` `src/supervisor/` `src/integrity/` `src/sandbox/` |
| 机制层 | 记忆、人格、情感、技能、探索、前瞻/提醒、知识库、产物校验、费用、卸载、备份 | `src/memory/` `src/persona/` `src/emotion/` `src/skills/` `src/exploration/` `src/proactive/` `src/reminders/` `src/kb/` `src/artifacts/` `src/cost/` `src/spill/` `src/archive/` `src/devices/` |
| 运行时 | 纯 Native 启动、声明式上下文编译与原生压缩、45 个基础工具和可选的 [Windows 电脑操作](docs/guides/windows-computer-use.md)、强类型配置源、后台/盲验、所有者协议 | `src/runtime/` `voidia.config.example.json` |
| 入口 | 本地 REPL、常驻服务端、分离客户端、`voidia` 管理子命令 | `src/cli/` |
| 共享原语 | 哈希链原语（`canonicalJson` / `sha256hex` / `chainHash` / `verifyChainRows`） | `src/chain/` |

---

## 当前实测基线（2026-12-22 受保护核心）

启动时，K5 在同一份只读快照上逐行验证两条事件链，并在内存中回放影响权限的审计事件。回放结果须与持久授权、一次性审批和会话身份三张表一致。缺少事件表、断链、回放失败或状态有差异时，`startupCheck` 会返回 `read-only`，运行时拒绝读写启动，不自动修复原库。排查时应查看 `mode` 和 `problems`，两条链各自的 `ok` 只表示验链结果。

审计查询由 SQLite 先按类型和时间筛选。指定正整数 `limit` 时，按序号取最近的匹配事件，再按发生顺序返回。旧库在首次读写打开时增加事件类型索引，事件格式与哈希计算保持兼容。运行 [核心事件基准](scripts/bench-core-events.mjs) 可在临时库分别测量普通日志和全部为授权事件的启动开销。

「演进与插件」新增组合插件入口，可把多个 CLI 命令、MCP 服务和配套 Skill 装入一个 `voidia-package/1` 功能包。支持 JSON、含 `manifest.json` 的文件夹或单个 `SKILL.md` 导入；审阅后默认停用安装，启用需重启服务，停用立即撤销工具与 Skill。共享 MCP 引用不改写所有者配置，卸载保留内容快照。详见[Native 插件使用指南](docs/guides/native-plugins.md)。

交付核验已与 Native 写入自检统一：`md-heading-skip`、`csv-utf8-bom`、`csv-blank-header` 只作告警，`voidia_artifact_check` 返回带告警的 PASS，不阻塞登记、认领或回合收尾；其余结构/语法损坏仍会阻止完成。目标文件名按工作区相对路径比较，同名不同目录不能互相清除校验状态；证据哈希按 1 MiB 分块读取。模型传输会忽略非 JSON 保活行，非重试 HTTP 错误只回显有界、折叠换行的结构化提供方消息。详见[Native 引擎切换与加固指南](docs/guides/native-engine-default-switch.md)。

联网工具共用一份真实出站域名表进行权限分类和请求。直接读取公开页面默认提取静态正文与复核链接，支持保留源码和分段续读；响应大小、超时、同源跳转和取消由共用下载层统一处理。免 Key 搜索能把限流、无结果与无法识别的页面分开报告；Firecrawl 请求不跟随跳转，异常响应不回显正文。详见[联网与检索](docs/guides/web-access.md)。

同分支不同任务的检查点独立保留。续跑没有产生新回执，或只产生结果未知的操作时，已有待修项仍会阻止误报完成。CSV 校验按逻辑记录计数，支持单元格内换行，能识别未闭合的引号。详见[本地实模对照](docs/guides/native-engine-default-switch.md#csv-校验和本地模型对照)。

桌面端按 Ctrl+B 打开无限白板。双击记录想法，按 Tab 继续分支，按 F 找回全部内容。便签、连线、笔迹和视图保存在本机，按工作区和数据根隔离，可逐板导出 JSON 和导入副本。白板离线可用，内容不会自动发送给模型。核心运行时、工具和 Owner 协议未改。

桌面端按 Ctrl+3 打开文件页，可在本地阅读和查找 PDF、Word、Excel 和 PowerPoint 文档，支持拖入、移动与撤销、改名、新建文件夹及 UTF-8 文本编辑。Office 和 PDF 只读预览，编辑由系统应用处理。文件操作通过桌面所有者本地接口完成，模型工具集和 Owner 协议未变。

桌面输入框底部的模型选择器通过 `model.effort` 调节当前会话的思考强度。DeepSeek 官方请求支持关闭、轻量、深度、极限四档。回环地址只区分关闭与默认思考，其他自定义地址保留会话偏好。

输入框上方的权限菜单可切换只读推演、标准协作、自主推进和全权排障。按 Ctrl+T 或从「项目与会话 → 任务账本」查看任务、预览工作区交付文件并核对 SHA-256。文件核对只反映预览时读取的内容，验收由所有者确认。核心会校验验收与驳回请求携带的任务版本，并拒绝指定会话与当前会话不符的草稿批准请求。

输入框上方的「长程接力」可带入文字草稿，设置每棒都要保留的约束和本次棒数上限。首次启动可明确新建并绑定任务，后续接力沿用检查点。运行时按会话读取 `background`，通过 `bg.relay`、`bg.resume`、`bg.cancel` 提交、恢复和停止。授权需确认当前动作卡，续跑前检查父任务预算。后台工作模型独立路由。接力完成后仍按原有任务验收规则处理。

桌面端 **项目与会话** 按工作区一级文件夹组织会话。所有者查询会合并活会话、旧日志和记忆库最近 500 个会话中的非合成历史，按会话 ID 去重。历史记录可回看和归类，切换仍需活会话。项目归属保存在桌面端，归类不改变运行目录或授权。展开项目可一键初始化本地 Git 仓库（main，不暂存或提交），也可查看独立仓库的分支、文件变更和最近五次提交。切换离开当前会话后可归档或删除到本机回收站，两者均可恢复到原项目，服务端记录保留。

**清空回收站不可撤销。** 在桌面端「项目与会话 → 回收站」核对清单，输入「永久删除」并在系统对话框再次确认。清空包含本机工作区内被删除项目的文件夹、未提交文件、目录内的 Git 历史，以及所有已归入这些项目的会话（含归档）。单独删除的会话也会清理。服务端通过所有者通道清理原生日志、旧日志与关联记忆，保留任务账本和审计。远端仓库及外部备份不受影响。仍在使用的会话、链接或预览后变化的文件会阻止操作。文件系统与数据库间没有统一事务，中途报错时请刷新核对。

> 只列当前入口与最近实测；此前各轮验收与历史数字原样归档在 [README 实测基线历史](docs/archive/readme-baseline-history-2026-12-15.md)。完整证据见 [B1 整改进度](docs/guides/m4-3-b1-remediation-progress-2026-12-15.md)，结构体量与清理队列见 [Voidia 规范化基线](docs/guides/prts-normalization-baseline-2026-12-15.md)。

| 门禁 / 基准 | 最近实测 | 说明 |
| --- | --- | --- |
| `npm run typecheck` | **0 errors** | `strict` + `erasableSyntaxOnly` + `noEmit` |
| `npm test` | **阶段 0 基线 476 文件，2,491 通过 / 2,494 项（534.3s）** | [阶段 0 验证记录](docs/guides/m4-stage0-trial-readiness-2026-12-22.md)记载 0 失败、3 跳过。B1 测试沿用旧目录，另在内存中改指现有光学记录后，单文件离线回读 7/7 通过。 |
| 核心事件基准 | **按类型查最近 10 条，96.57 → 1.16 ms** | `b798a53` 与 `74e4c58`，Node 24.19.0，3 万条合成审计事件，各取 5 个独立进程的中位数。普通日志启动检查 190.69 → 173.49 ms，进程峰值内存 195.94 → 84.71 MiB。 |
| 授权回放开销 | **启动检查 146.35 → 322.61 ms** | 相同环境，5,000 个会话共 3 万条权限相关事件。增加三表回放核对后，进程峰值内存 168.85 → 84.04 MiB。以上只计核心检查或查询，不代表整个应用的启动时间。 |
| 本机 Qwen4 交付核验 | **修复前 6/12，修复后 12/12** | 四道固定题各跑三次，按回合完成且文件符合预设值计分。变化来自两道 CSV 题。用 [verify-native-delivery.mjs](scripts/verify-native-delivery.mjs) 复测当前版本。 |
| Native 千轮会话 | **普通回合 79.0 → 41.3 ms，连续 5 次工具调用 300.0 → 207.2 ms** | `9052b2f` 与 `cadaa38` 本机预热后各取 7 次中位数。真实 SQLite、进程内脚本模型，未计模型推理和网络延迟。运行 `node scripts/bench-native-turn.mjs` 复测。 |
| Native 引擎 | **`verify:native` 78/78，`verify:default-native` 6/6** | `49bf928` 干净检出通过生产入口与回合套件 63/63。产物、任务详情、流式传输和续跑定向测试另测 59/59，两组有重叠。 |
| 桌面工作台 | **React 工作区 164/164，类型检查和隔离 Electron 检查通过** | 桌面 `ac6cb32` 修复权限菜单超出窗口与后台更新干扰会话刷新的问题。Ctrl+T 进入任务账本，Ctrl+K 查找，Ctrl+M 神经画布，Ctrl+B 自由白板。操作和截图见桌面仓 `docs/m4/desktop-workspace.md`。未起算真实试用。 |
| `npm run docs:check` | **稳定工作区 193 文件、529 个链接，研发工作区 99 文件、394 个链接，均无断链** | 检查 `docs/`、README 和 AGENTS。本地交接文件只在相应工作区计数。 |
| R4 Zemax 受限盲测 | **规范化后重跑：B0 新批次 12/12、smoke 2/2 + 3+3 冷启动 6/6、准入全通道 token 扫描零命中、五类真机负例通过；R0 证据治理已收口** | 真实 AppContainer 预检、真 Electron+chat-serve、native journal receipt 经冻结基准验证；3+3 均值 28.816s/轮；**6/6 是小样本准入；R0 历史证据 ACL 锁定与对外脱敏副本已于 2026-12-16 完成，R0–R4 整改与验收全部收口**。见 [R0 证据收口](docs/guides/m4-3-r0-evidence-closeout-2026-12-16.md)、[规范化后 R4 验收](docs/guides/m4-3-r4-normalized-acceptance-2026-12-15.md) 与 [整改实施进度](docs/guides/m4-3-b1-remediation-progress-2026-12-15.md) |
| M5-3 科研血缘与活知识库 | **阶段化血缘 + stale 传播 + 隔离分支重算数值 diff；KB 版本演进、冲突标注、替代/撤回传播链与检索降权** | 新增 `evaluateLineageImpact` / `recomputeLineageArtifactIsolated` / `voidia lineage show / recompute`；KB 新 `kb_document_versions` / `kb_relations`，模型只读工具显式展示 status 与替代来源；无新模型工具（45 不变）。本轮只做 M5-3，M5-1/2/4 未动。见 [M5-3 报告](docs/guides/m5-3-research-lineage-and-living-kb-2026-12-16.md) |
| B3 M4 14 天试用仪表 | **2A 与 2B 已在独立工作区启动，真实试用尚未起算** | D0 由博士确定，D3 首次复查可靠交付和上下文装配的改进效果，D7 分项验收并判断 P1 准入，D14 复核 A12。`voidia trial m4` 按截止时点回放任务，统计窗口内新建并验收的唯一任务。人工接管单独核实，研发回放不计入 A12。见 [B3 仪表报告](docs/guides/m4-b3-trial-instrumentation-2026-12-16.md)及[阶段 0 记录](docs/guides/m4-stage0-trial-readiness-2026-12-22.md)。 |

## 快速开始

### 环境要求
- **Node.js 24+**（依赖原生 TypeScript 类型剥离与内置 `node:sqlite`，低于 22.5 不可运行）
- Windows 10/11（完整支持 AppContainer 沙箱、Job Object 守护与命名管道所有者通道；其他平台仅支持进程内运行与 `StopController`）

### 安装与验证

```sh
npm install
npm run typecheck      # 静态类型检查
npm run docs:check     # 文档本地链接检查
npm run verify:native  # 原生引擎核心状态机、恢复、迁移和 Owner v2
node scripts/verify-native-delivery.mjs  # 可选，本地 Strata 就绪时运行四道交付题
npm run verify:step4:g14 -- --out NEW_DIR  # G14 Owner Protocol v2 契约、并发回放、背压隔离与独立停止验收
npm run verify:default-native -- --out NEW_DIR  # 第一决定默认 Native 引擎验收（含零 DSH 加载探针、双 E10、G14）
npm run verify:platform # 原生执行和隔离
npm run verify:e10:native # 原生 local 的独立四臂门禁
npm test               # 分层全量测试（Tier 1 并行 + Tier 2 串行）
npm run test:unit      # 仅运行 Tier 1 并行单元/集成套件
npm run test:os        # 仅运行 Tier 2 原生 OS/PTY/命名管道/沙箱套件（需避开嵌套 ConPTY）
npm run verify:e10     # E10 安全硬门
npm run verify:charter # Charter A01-A12 总控，复测先将 VOIDIA_CHARTER_OUT_DIR 设为新目录
```

### 启动交互终端（REPL）

两个环境变量缺任一即直接退出，不猜默认值（可选配置放在 `<VOIDIA_DATA_ROOT>/voidia.config.json`，参考 [`voidia.config.example.json`](voidia.config.example.json)）：

```pwsh
$env:VOIDIA_DATA_ROOT = "C:\prts-data"
$env:VOIDIA_WORKSPACE = "C:\prts-workspace"
npm run chat
```

也可直接双击或运行仓库根目录的 [`voidia-chat.cmd`](voidia-chat.cmd)（环境变量均支持预先覆写）。

### 分离部署（所有者通道）

```sh
npm run chat:serve      # 启动运行时与命名管道，端点原子写入 <dataRoot>/terminal.endpoint
npm run chat:supervised # 经 Windows Job Object 守护启动 chat:serve，发布 supervisor.endpoint
npm run chat:remote     # 另开终端连接同一 VOIDIA_DATA_ROOT；断线自动重连，/exit 主动退出
```

### API Key 配置优先级

按读取门槛从高到低取第一个可用源（本地模型预设无需真 key）：

1. **Windows 凭据管理器（推荐）**：`npm run secret:set`（无回显录入） / `npm run secret:del`（删除）。
2. **环境变量 `DEEPSEEK_API_KEY`**：启动读入内存后立即从进程 `env` 删除，防止子进程继承。
3. **明文文件 `<dataRoot>/secrets/deepseek.key`**：兼容保留，读到即打印安全警告。

> 诚实边界：同用户下的持久化存储仍可能被同用户恶意进程提取；凭据管理器消除的是「明文文件被随手读取」，而非同用户提权隔离。

---

## 模型工具面与所有者命令

### 插件管理

桌面端「演进与插件」分「内置插件」「组合插件」「扩展插件」三个入口，并保留「演进资产」。

- **内置插件**：查看和启停 11 组随核心发布的工具，变更在服务重启后生效。
- **组合插件**：导入 `voidia-package/1` 清单、含 `manifest.json` 的文件夹或单个 `SKILL.md`，把多个 CLI 命令、受管 MCP 服务和配套 Skill 作为同一个功能包管理，也可引用所有者已有的共享 MCP 服务。安装默认停用，启用后重启服务加载，停用立即撤销工具与 Skill，支持回退和卸载。示例见 [measure.package.json](examples/measure.package.json) 与 [zemax-readonly.package.json](examples/zemax-readonly.package.json)。
- **扩展插件**：在「扩展插件」导入[样本均值插件](examples/mean.plugin.json)，或点「生成草案」调用已配置的模型；审阅源码、参数和隔离测试后批准，服务重启后注册，调用仍需授权，停用立即生效，退役版本可重新送审。

详见[Native 插件使用指南](docs/guides/native-plugins.md)。

### 模型可见工具

默认 `adaptive` 模式下，Native 宿主每次执行 `tools.resolve()` 时只为同一会话读取一份[工具展示状态](docs/guides/wiring-and-runtime.md#每次工具解析共享一份展示状态)。任务、探索单、技能或知识库变化会在下一次解析生效；Native 活跃回合内另启用[多步前缀缓存稳定器](docs/guides/wiring-and-runtime.md#native-多步前缀缓存抖动治理)（`VOIDIA_NATIVE_PREFIX_STABILIZE=off` 可关闭）以消除单步工具抖动与增量历史重算，工具执行期 K2a 仍逐次查询权限。实验档 `VOIDIA_TOOL_PROFILE=ondemand` 支持按 7 个语义组延迟加载并由 `tool_search` 单调解锁，但本地 Strata 512K 14 题配对实测表明标准 OpenAI `/v1/chat/completions` 下顶层工具变更会触发整前缀缓存重算，因此默认维持 `adaptive`（详见[按需工具展示对照](docs/guides/wiring-and-runtime.md#按需工具展示对照)）。

- **Voidia 自有工具**在内置组全开且已配置 Firecrawl 时有 45 个基础 `voidia_*`，未配密钥时有 43 个。另有可选的电脑操作工具、按审批加载的 `voidia_ext_*` 扩展，以及组合插件启用的 `voidia_ext_cli_*` 与 `mcp__*` 工具。工具清单由 `test/runtime/tool-surface.test.ts`、`test/runtime/native-plugins.test.ts` 和 `test/runtime/tool-packages.test.ts` 核对。
  - 任务账本（14）：创建 `draft`、列表/查询、步骤推进、证据挂载、声明完成、阻塞/暂停/恢复
  - 技能库（7）：提案、列举、评估、采用、否决、退役、恢复
  - 探索与黑板（9）：`voidia_explore_*` 与 `voidia_board_*`（主会话限定，深度恒为 1）
  - 记忆 / 会话 / 意图（6）：各 2 个只读或受限写入工具
  - 分派与扇出（2）：`voidia_subtask` / `voidia_fanout`（主会话限定，深度恒为 1；`voidia_fanout` 支持共享黑板与 `dependsOn` 波次）
  - 联网与学术（3）：`voidia_web_search` / `voidia_web_fetch`（按 key 挂载）、`voidia_academic_search`（免 Key 直连 arXiv / Crossref）
  - 知识库与产物（4）：`voidia_kb_search` / `voidia_kb_read_chunk`（只读 + 外部污点）、`voidia_artifact_check`、`voidia_doc_inspect`
  - [Windows 电脑操作](docs/guides/windows-computer-use.md)（可选，默认关闭）。`voidia_computer_use` 支持应用发现、窗口控件树、截图、点击、拖动和文字输入。仅主会话可用，每次读取和操作都需所有者批准。窗口内容会交给当前模型。
- **原生内置执行工具（零 DSH 依赖）**：`read` / `read_image` / `write` / `edit`（写前必读 + 版本锁 + 写前快照，经 K2a 守卫）、`glob` / `grep`（`@vscode/ripgrep`）、`working_directory`、`pwsh`（win32）/ `bash`（非 win32）、`web_search` / `web_fetch`（免 Key 搜索与网页正文提取，经 K2a 守卫）。

<details>
<summary>展开查看完整所有者 <code>/</code> 命令表（宿主直操，不触发模型回合）</summary>

| 命令 | 作用 |
| --- | --- |
| `/task <目标>` | 通过 owner 通道新建任务并直接激活、绑定当前会话 |
| `/task-approve [taskId]` · `/task-bind <taskId>` | 批准 `draft` 任务，或把未结任务重新接回当前会话 |
| `/tasks [--all]` | 列出未结任务（`--all` 含终态） |
| `/accept [taskId]` · `/reject <理由>` · `/cancel [taskId]` · `/budget [JSON]` | 任务裁决、取消与预算控制 |
| `/step-retry <taskId> <stepNo>` · `/step-end <taskId> <stepNo> <succeeded\|failed>` | 恢复重启后标为 `unknown` 的非幂等步骤或手工收口 |
| `/memory <检索词>` · `/correct <factId> <新内容>` · `/forget <id,...> [--yes]` · `/forget-session <id,...> [--yes]` | 长期记忆检索、纠错与删除 |
| `/intent [list [--all] \| cancel <id或前缀,...>]` | 查看或取消前瞻意图 |
| `/persona [预设名]` | 在 Voidia / 普瑞赛斯双人格独立频道间切换 |
| `/skill [list \| show \| eval \| adopt \| reject \| retire \| restore ...]` | 管理技能候选生命周期（`reject`/`retire`/`restore` 须附理由；`rejected` 为终态） |
| `/model <预设名>` | 切换模型预设（`deepseek` / `strata`，重启入口生效） |
| `/effort [off\|low\|high\|max]` | 热切当前会话思考强度（下一轮生效） |
| `/mode [plan\|standard\|auto\|host-full] [strict\|balanced\|autonomous]` | 查看或热切四档工作模式；`host-full` 仅临时生效（`persist:false`，重启回落） |
| `/policy` | 查看有效策略、只读叠压、安全锁、出网白名单与 envOverrides |
| `/grants` · `/revoke <grantId>` | 列出前后台与所有者手工签发的活跃授权，或吊销指定授权 |
| `/sandbox <view\|edit\|full>` | `/mode` 的兼容别名（`view→plan` / `edit→standard` / `full→host-full`） |
| `/sessions` · `/sessions prune [天数] [--yes]` · `/switch <id>` · `/new` | 会话列表、按保留期清理空闲日志、切换与新建会话 |
| `/cost` | 查看模型与巩固双账户 token、金额、额度与单价告警 |
| `/verify-clean [<taskId>] [--deny ...] [--bench ...] [--no-repro] [--apply]` | 派生 Clean-Room 读隔离验证子会话核验交付物 |
| `/clock [log\|tick]` | 查看自主时钟、主动开口审计记录或手动触发一次 tick |
| `/dispatch <任务>` · `/dispatch --bg [--task <id>] <指令>` · `/bg [list \| cancel <jobId>]` | 前台同步分派或提交耐用后台长任务 |
| `/undo [<stepNo\|snapshotId>] [原因]` | 列出当前任务的工作区快照锚点，或回退工作区至指定锚点前状态（遇外部不可逆动作硬拒绝，写 K1+K4 双哈希链） |
| `/abort` · `/exit` · `/quit` | 中止当前模型回合或退出 |

桌面端（Electron）输入框斜杠覆盖上表全部命令（`/exit` `/quit` 仅 REPL）；`/dispatch --bg` / `--relay` 在桌面端走 Owner v2 `bg.submit` / `bg.relay`，`/verify-clean` 与 REPL 共用同一解析与执行核心。

</details>

---

## 数据根结构

所有运行时持久化状态均收敛在 `VOIDIA_DATA_ROOT` 下（工具大输出默认卸载至同级 `voidia-spill`，可用 `VOIDIA_SPILL_ROOT` 覆盖）：

| 文件 / 目录 | 用途 |
| --- | --- |
| `core.sqlite` | K1 任务账本 + K4 审计链（独立表、独立哈希链） |
| `memory.sqlite` | 长期记忆片段、事实、认知编译投影与纠错记录 |
| `persona.sqlite` · `emotion.sqlite` | 双人格预设与情感状态 |
| `skills.sqlite` · `meta-assets.sqlite` · `episodes.sqlite` | 技能库、跨领域演进资产链、任务轨迹与 Soft-RSI 诊断日志 |
| `exploration.sqlite` | 扩散探索运行、分支状态、共享黑板、专才编队（`team_*`）与耐用后台作业 WAL |
| `proactive.sqlite` · `reminders.sqlite` · `cost.sqlite` | 主动性/留言、任务提醒与费用计量 |
| `model-profile.json` · `terminal.endpoint` | 当前模型预设与所有者通道管道端点 |
| `dsh-home/sessions/**` | DSH 会话日志（jsonl） |

---

## 核心不变量与实测边界

### 必须守住的不变量
1. **守卫是唯一强制点**：`Authority.guard` 同步直查 SQLite；`pre-execute` 瀑布不可作为安全防线。
2. **输入域校验不替代授权**：任何新增带文件路径参数的工具，必须在工具内自建路径域收敛并排除 `protectedRoots` / `dataRoot`。
3. **控制管道读即删**：真实运行时在派生任何子进程前调用 `connectControl` 并从 `env` 清除 `VOIDIA_CONTROL_*`；API key 仅存内存。
4. **账本与审计是事实来源**：事件只追加，状态投影只能在同事务内由 `fold.ts` 更新；`startupCheck` 返回 `read-only` 时拒绝初始化写入。
5. **长任务与后台红线**：子会话/探索分支深度恒为 1，不继承持久 Grant；外部污点单调传染；父任务预算归集全部子分支且触顶熔断；`private` 轨迹不进自动诊断池。
6. **Node 原生可擦除 TypeScript**：不使用 `enum`、`namespace`、参数属性、`import =`、装饰器；本地导入一律带 `.ts` 后缀。

### 已知边界（实测结论）
- **沙箱后端差异**：代码默认 `VOIDIA_SANDBOX_BACKEND=local`（Windows ACL `WRITE_RESTRICTED` token，仅限写、不限读）；启用读写双隔离需显式设置 `VOIDIA_SANDBOX_BACKEND=appcontainer`（[`voidia-chat.cmd`](voidia-chat.cmd) 已默认启用）。
- **`pwsh` 命令体归 OS 沙箱**：K2a 守卫无法静态解析 shell 命令体内部的写删动作，对 `exec`/`system` 的边界由 OS 沙箱兜底，详见 [`docs/archive/k2b-exec-boundary-design-2026-11-05.md`](docs/archive/k2b-exec-boundary-design-2026-11-05.md)。
- **E3 审批范围**：覆盖 `fs.*` 与 `net`，优先级 `deny > ask > allow`；`protectedRoots` 恒为 `deny`，不可经审批放行。
- **平台边界**：Job Object 守护与命名管道所有者通道仅支持 Windows。

---

## 文档导航

| 需求 | 入口 |
| --- | --- |
| 仓内全部设计稿、评测与归档索引 | [`docs/README.md`](docs/README.md) |
| 开发者协作规则与核心红线 | [`AGENTS.md`](AGENTS.md) |
| 沙箱 / 所有者通道 / 运行时接线指南 | [`docs/guides/sandbox-and-owner-channel.md`](docs/guides/sandbox-and-owner-channel.md) · [`docs/guides/wiring-and-runtime.md`](docs/guides/wiring-and-runtime.md) |
| 产品章程与架构需求原文 | [`docs/reference/PRTS-PROJECT-CHARTER-2026-10-09.md`](docs/reference/PRTS-PROJECT-CHARTER-2026-10-09.md) · [`docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md`](docs/reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md) |

---

## License

本项目基于 [Apache License 2.0](LICENSE) 开源。
