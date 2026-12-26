# M5-3 · 科研血缘图（Lineage DAG）与活知识库（2026-12-16）

**结论：M5-3 两项能力已在系统代码层落地并通过回归。本轮只做 M5-3。** 科研血缘在既有 `src/ledger/lineage.ts` 的内容寻址 DAG 上新增阶段/参数/脚本元数据、失效传播与隔离分支重算数值 diff；`src/kb/` 新增文档版本演进、冲突标注、替代/撤回关系与检索显式降权。M5-1（零 Token 事件总线）、M5-2（异构算力路由）、M5-4（记忆表示层与冷导出）未动；M5-0 裁决单 / 14 天试用未做。没有新增模型工具，`voidia_*` 表面仍为 45 个。

## 1. 架构需求与边界

目标原文（`Voidia-SYSTEM-EVOLUTION-PLAN-2026-12-14.md` §M5-3）：

- 在 `ledger` 证据与产物元数据上建立 `原始数据 → 脚本/参数/种子 → 独立校验 → 图表 → 报告` 有向血缘图；
- 上游输入或参数变更时自动标红受影响的下游产物，支持在隔离分支一键重算并输出新旧数值 diff；
- 升级 `src/kb/` 支持文献/笔记版本演进、冲突标注与撤回传播链（C02），新结论证伪旧条目时显式降权并关联替代来源。

既有代码审查结论：`buildLineageDag` 已有内容寻址的 artifact/input/code 节点与 `input-of`/`code-of` 边，但只有构图（无阶段、无变更检测、无可执行重算）；`KbStore` 只有「每个 URI 一篇当前文档 + 分块/FTS」，更新即覆盖，无版本、无关系、无状态。本次复用这两处现有数据结构，不引入新依赖，也不另起一套存储。

## 2. 科研血缘（M5-3 第一部分）

### 2.1 证据元数据扩展（向后兼容）

`ReproCapsule` 新增可选字段（`src/ledger/types.ts` / `ledger-schema.ts`；`voidia_task_add_evidence` 的 repro schema 同步）：

| 字段 | 含义 |
| --- | --- |
| `stage` | `raw` / `script` / `check` / `chart` / `report` / `other`；进入 `LineageNode.stage` |
| `codePath` | 产生该证据的脚本路径（相对 workspaceRoot 或绝对）；进入 code 节点 `paths` |
| `params` | 参数快照，仅允许 string / finite number / boolean / null；进入节点 repro 元数据 |
| `independent` | 仅对 `stage:'check'` 有意义：独立校验声明 |

旧证据的 6 字段最小复现胶囊门控保持不变（`REQUIRED_REPRO_FIELDS` 未加新字段）。旧库直接读原证据重建图。非法 stage、非空 codePath 缺失、params 非标量都会被 `validateReproCapsule` 以 `INVALID_INPUT` 拒绝且不推进 task revision。

`buildLineageDag` 仍为纯函数：artifact 节点记录声明的 `stage`，code 节点固定 `stage='script'` 并把 `codePath` 放进 `paths`。`Ledger.importDoc` 后新字段随 repro_json 原样恢复。

2026-12-22 起，构图时分开表示来源与版本。`sourceId` 取自规范化的路径，`sha256` 表示内容。
传入 `workspaceRoot` 可将相对和绝对路径放在同一工作区比较。内容只对应一个来源时沿用原哈希 ID。
多个来源的字节相同时，按来源拆分节点，使用 `sha256@sourceId` 标识版本。同一份材料的两个副本可以分别追踪，但不能据此认定做了两次独立实验。
路径更名不会自动继承旧来源。旧记录只有符号标签时，只能按现有信息关联，建议新证据登记实际路径。

同内容文件请按路径或完整节点 ID 查询。`nodeBySha` 遇到有歧义的裸哈希会返回 `undefined`，重算时应指定目标路径。
仅按裸哈希调用 `isStale` 时，只要任一同内容节点过期就返回真。CLI 和画布使用节点 ID 读取状态，画布优先匹配产物路径。

### 2.2 失效传播 `evaluateLineageImpact` / `Ledger.lineageImpact`

- **文件变更**：对每个节点的 `paths`（绝对路径直接用；相对路径用 `workspaceRoot` 解析）读文件重算 sha256，与节点登记的 sha256 比对；不一致 → `file-content-changed`。`inputSha256s` 的标签（如 `raw.csv`）与 `codePath` 都用同一机制，所以输入文件、脚本都能标红。
- **参数/种子变更**。调用方传 `currentParams`，键按节点 ID → 路径 → 内容哈希 → taskId 查找。与 `repro.params` / `repro.seed` 精确比较，变化时返回 `param-changed` / `seed-changed`。同内容的不同来源可分别传入参数。
- **传播**：直接变更节点 + 沿 `input-of`/`code-of` 可达的全部下游标 `stale`；每个 stale 节点带 `rootCauses`（导致它的直接变更源）。无关分支不受影响。
- **不误报**：读不到或没有可观察路径（例如只登记了合成哈希）标 `unverified`，不标 stale；DAG 有环也因 visited 集安全终止。
- 返回 `LineageImpact`：`states`（逐节点 freshness/direct/rootCauses/observedPaths）、`directChanges`、`stale`、`isStale(shaOrPath)`、`toJSON()`。`Ledger.lineageImpact({ taskId?, workspaceRoot?, currentParams?, readFileSha256? })` 是便利入口；底层 `evaluateLineageImpact(dag, options)` 可对任意 DAG 使用。

```ts
evaluateLineageImpact(dag, {
  workspaceRoot: '/path/to/ws',
  currentParams: { [artifactSha]: { params: { alpha: 0.6 }, seed: 7 } },
})
```

### 2.3 隔离分支重算与数值 diff

- `diffNumericJson(before, after)`：递归比较 JSON 数值（`$` 根 + `.key` / `[i]` 路径，按路径排序）；输出 `changed` / `added` / `removed`、`oldValue` / `newValue`、`delta`、`relativeDelta`（old=0 时 null）；非数值变化不进数值 diff。
- `recomputeLineageArtifactIsolated({ workspaceRoot, dag, target, command, ... })`：定位工作区内目标 artifact → 先把 workspace 复制到工作区外的 staging（跳过 `.voidia-lineage` / `.voidia-subtask` / `.git`）→ 移入 `<workspaceRoot>/.voidia-lineage/<branchId>/` → 在副本 cwd 执行 **owner 显式给出的** `command`（命令中的 workspaceRoot 绝对路径会被改写到副本）→ 读取副本内同一相对路径的结果 → 与主工作区旧值做数值 diff。
- 返回 `oldSha256` / `newSha256` / `changed` / `numericDiffs` / `exitCode` / `timedOut` / `isolatedDir` / `kept` / `mainWorkspaceUnchanged` / `error`。非零退出、超时、新产物缺失或主工作区目标被改写都 `ok=false`；默认保留隔离分支供查看，`keepIsolated:false` 清理。
- **异步与可注入执行器（2026-12-20 P0-1）**：`recomputeLineageArtifactIsolated` 为异步实现（`fs/promises.cp` + 异步 `spawn`，超时杀进程树），不再用 `cpSync` + `spawnSync` 阻塞调用方事件循环。命令执行走 `runCommand` 端口（`IsolatedCommandRunner`）：CLI/测试用默认异步子进程；owner-v2 生产接线注入 `createSandboxedLineageRunner`（`src/runtime/native/lineage-command-runner.ts`），经 `shell(openRuntimeProcess)` 在 OS 沙箱内以 `workspace-write` 只写隔离副本执行，PATH 追加运行时 node 目录，每次跑完 `stop()` 释放沙箱进程。下传给命令的环境剔除 `DEEPSEEK_API_KEY` / `VOIDIA_BACKUP_PASSPHRASE` / `VOIDIA_CONTROL_*`。
- **Owner v2 服务端收口**：`lineage.recompute` 处理器 `await` 异步重算，同一时刻只允许一次（并发请求回 `conflict`）；每次调用（含失败）向 K4 审计链追加 `lineage.recomputed`（只记命令 sha256，不落原文；目标、分支、退出码、耗时入链）；成功后发 `state.patch`（domain `lineage`）。协议结果新增可选 `exitCode` / `timedOut` / `durationMs`。
- **隔离分支保留上限**：每个分支写入 `.voidia-lineage-branch.json` 标记；保留总数默认 5（`keepBranches`），超出按 mtime 清理最旧分支，只删带标记目录，不误删自定义 `branchRoot` 下其它目录。
- **安全边界**：命令由 owner CLI 参数或桌面 owner 显式输入给出，绝不自动采用模型写入证据的 `repro.command`；只新增 owner CLI `voidia lineage show|recompute`（`src/cli/lineage.ts`），不注册模型工具，45 工具契约不变。

```sh
node src/cli/voidia.ts lineage show --db <dataRoot>/core.sqlite --workspace <ws> [--task <id>] [--json]
node src/cli/voidia.ts lineage recompute --db <dataRoot>/core.sqlite --workspace <ws> \
  --target <artifactSha|path> --command "<owner command>" [--timeout-ms 120000] [--json]
```

### 2.4 未做 / 边界（不掩盖）

- 「参数变更自动标红」的当前参数快照必须由调用方提供（`lineageImpact.currentParams` 或 CLI `show --params <json-file>`）；没有后台 watcher 自动感知配置文件改动。文件变更则在每次 `lineageImpact`/`show` 时即时重算，不需要手工 mark。
- 隔离重算复制整个 workspace（受 workspace 大小影响）；只保证主工作区目标 artifact 未被改写（`mainWorkspaceUnchanged`），不是对主工作区全部文件的哈希栅栏。owner 应对 `command` 负责。保留分支上限默认 5，单份副本仍与工作区等大，大工作区应调小 `keepBranches`。
- 没有做自动数值容差判定（`tolerance` 仍只是复现胶囊字段）或跨语言 diff；本轮的「新旧数值 diff」是 JSON 数值路径 diff，非 JSON 产物只报哈希是否变化。

## 3. 活知识库（M5-3 第二部分）

### 3.1 schema 与迁移（`src/kb/store.ts`）

- `kb_documents` 增 `version INTEGER NOT NULL DEFAULT 1`。
- 新 `kb_document_versions`：每个 `inserted`/`updated` 写一行不可变版本（doc_id、version、uri、title、content_sha256、source_trust、tags_json、chunk_count、byte_length、**content_text**、created_at_ms）；`unchanged` 不写、不推进 version。元数据变化也产生新版本（即使 content hash 相同）。
- 新 `kb_relations`：`relation_id`、`from_uri`、`to_uri`、`kind`（`supersedes` / `retracts` / `conflicts`）、`note`、`created_at_ms`，稳定 id 由 kind+from+to 的 sha256 截取，重复调用幂等；唯一约束 `(from_uri,to_uri,kind)`。
- `KbStore.open` 旧库自动 `ALTER TABLE` 加 `version`，并为已有文档回填版本存根（`content_text=NULL` → `contentAvailable=false`）；不会伪造旧原文。后续更新从 v1 存根继续产生 v2（有原文）。
- 删除文档仍删除 chunks/FTS 与关系，保留版本历史（可审计 `listVersions`）。

### 3.2 API 与状态派生

| API | 行为 |
| --- | --- |
| `listVersions(uri)` / `getVersion(uri, version)` | 历史版本元数据升序；`isCurrent`、`contentAvailable`、原文 `content`（旧库存根为 null） |
| `supersede(oldUri, newUri, note?)` | 新结论替代旧条目：存 `from=newUri, to=oldUri, kind=supersedes` |
| `retract(targetUri, byUri, note?)` | 新结论证伪/撤回目标：存 `from=byUri, to=targetUri, kind=retracts` |
| `annotateConflict(uriA, uriB, note?)` | 双向冲突标注（字典序定向存储） |
| `listRelations()` | 全部关系行（关系 ID/方向/注记/时间） |
| `getStatus(uri)` / `listStatuses()` | 派生 `{version,status,weight,replacementUri,statusChain,conflictsWith}` |

状态派生（只读、无缓存表）：

- 从每条文档沿既有 `supersedes`/`retracts` 的 `to → from` 链向上走；链上出现 `retracts` → 最终 `status='retracted'`；否则链长 >1 → `superseded`；否则有冲突 → `conflicted`；否则 `active`。
- `replacementUri` 是链最终来源；`statusChain` 是 `[当前, 直接替代者, ..., 最终来源]`。**撤回沿替代链传播**：A 被 B 替代、B 被 C 撤回时，A 的 status 也是 `retracted`，replacementUri=C，statusChain `[A,B,C]`。
- 权重常量 `KB_STATUS_WEIGHT`：`active=1`、`conflicted=0.6`、`superseded=0.25`、`retracted=0.1`。检索分数 = 原分数 × 权重（active 分数口径与旧版逐位一致）。
- 一个旧条目只允许一个直接替代/撤回来源，且插入时沿链做环检测（`kb: relation would create a cycle`）；自指、缺文档明确拒绝。
- `KbDocument` / `KbSearchHit` 新增 `version`、`status`、`weight`、`replacementUri`、`statusChain`、`conflictsWith`；`formatKbCitationsBlock` 对非 active 命中追加 `[status=… → 替代来源]`。
- 模型只读工具 `voidia_kb_search` / `voidia_kb_read_chunk` 在命中行展示状态、冲突/替代来源；search 额外给出「降权文献不得当现行结论」提示；read_chunk 返回 `status` 并在非 active 时追加 `[文献状态]` 警告。工具名仍只有这两个只读入口。

### 3.3 所有者 CLI

```sh
node src/cli/voidia.ts kb history <uri> --db <kb.sqlite>
node src/cli/voidia.ts kb supersede <old-uri> <new-uri> --note "..." --db <kb.sqlite>
node src/cli/voidia.ts kb retract <target-uri> --by <by-uri> --note "..." --db <kb.sqlite>
node src/cli/voidia.ts kb conflict <uri-a> <uri-b> --note "..." --db <kb.sqlite>
```

`ingest` / `list` / `search` 保持原入口；`list` 显示 `vN [status]`，`search` 对非 active 行显示状态与替代来源。

### 3.4 未做 / 边界

- 冲突/替代/撤回关系是 **owner 显式标注**（API/CLI），没有做自动语义冲突检测或自动判别「新结论是否证伪旧条目」。
- 版本历史没有清理/压缩策略（文本库量级；后续可按需归档）。
- 未改桌面 UI / owner-v2 新增 op；本轮入口是库 API、既有只读工具和 owner CLI。

## 4. 测试与验收

新增测试：

- `test/ledger/lineage-m5-3.test.ts`：**M53-L1..L4** — 阶段化 DAG 与元数据往返/校验；文件/参数/种子/脚本变更的 stale 传播与无关分支/ unverified；JSON 数值 diff；隔离副本重算（含非零退出 fail）。
- `test/kb/kb-lifecycle.test.ts`：**M53-K1, K1b, K2..K5** — 版本演进、旧库迁移存根、冲突降权、替代+撤回传播链+环检测、模型工具状态提示、CLI 关系命令。
- `test/cli/lineage-command.test.ts`：**M53-CLI1** — `voidia lineage show/recompute` 接线与隔离 diff。

运行方式：

```sh
node --disable-warning=ExperimentalWarning --test test/ledger/lineage-m5-3.test.ts test/kb/kb-lifecycle.test.ts test/cli/lineage-command.test.ts
node --disable-warning=ExperimentalWarning --test test/ledger/lineage-p2b.test.ts test/ledger/evidence-repro.test.ts test/kb/kb-p2c.test.ts test/kb/kb-page.test.ts test/kb/kb-tools.test.ts test/cli/kb-command.test.ts test/archive/kb-archive.test.ts test/runtime/owner-mutate-kb.test.ts
npm run typecheck
```

**实测结果（最终验证）**：

- 新 M5-3 用例 **11/11 通过**（3 个新测试文件）；相关既有 KB/血缘/owner-kb 用例定向回归 38 条全过（见上方定向命令）。
- 全量 `npm test`：**415 文件 / 2,178 用例全过（0 失败，0 取消，0 跳过，457.1s）**，日志 `C:\prts-benchmark\m5-3-20261216\full-test-final.log`；`npm run typecheck`：0 errors；`npm run docs:check`：**files=151 · checked=371 · broken=0**。
- **全量首两轮各出现 1 次既有 SF3 & SF4（`test/exploration/serial-fork-tombstone.test.ts`）等待竞态**：该用例把 `waitForRun({ timeoutMs })` 的 EC15 提前醒快照误当全分支终态（b-winner 仍 running 时断言 completed）；隔离重跑 4 次中 3 次通过、1 次复现同一断言，确认为测试等待竞态。已在测试内按 EC15 契约补「未终结则继续等」，**不改产品行为**；最终全量全过。前两轮失败日志保留在 `full-test.log`、`full-test-rerun.log`。
- 未做（明确）：M5-1、M5-2、M5-4、M5-0 裁决、14 天试用；官方 TB。本轮没有动真实生产 `C:\prts-data` / 历史证据目录。

## 5. 提交

- 代码与测试：`7306e9d feat(m5-3): add research lineage impact and living knowledge base`
- 既有 SF3 & SF4 测试等待竞态稳定化（仅测试，不改产品）：`60782ba test(exploration): wait for all serial-fork branches to settle`
- 文档：本轮文档提交（见 `git log` 最新）。
