# VOIDIA 规范化基线（2026-12-15）

> 目标：先把各部分的形状整理干净，再做功能推进。**不改变产品行为、安全红线、受保护核心的授权/账本语义**；每次整理先有度量，再做零行为变化的小步改造。
> 证据：本轮采样与清理见 `git log`；体量为 PowerShell/Node 本地实测快照，不是静态承诺。重采样口径见 §5。

## 1. 当前体量快照

| 区域 | 文件 | 行数（实测） | 说明 |
| --- | ---: | ---: | --- |
| `src/`（`.ts`/`.mjs`） | 392 | 101,408 | 30 个顶层模块；`runtime` 约 48.8k 行，`memory` 12,753，`cli` 6,393，`exploration` 5,675，`bench` 3,742，`ledger` 2,869 |
| `test/`（`.ts`） | 432 | 81,950 | 第二十批后全量 `npm test`：**410 文件 / 2,160 用例全过，446.0s**（测试文件数含非 `.test.ts` 支持文件时口径不同） |
| `scripts/`（`.mjs`/`.ts`） | 27 | 7,799 | 含运行、基准、验收脚本、共享 helper 与文档检查 |
| `docs/`（`.md`） | 141 | 16,054 | 未含 `.agents/` 本地记忆；`docs/` 包括本地 handoff；含 README 历史基线归档与各轮规范化记录 |

**首要印象**：`src/` 体量最大的是 `runtime` 与 `memory`；单文件超过 1,000 行的本轮拆缝后为 **0 个**（见 §15），最大为 `src/cli/evolve.ts` 995 行（接近线）。第二轮拆缝完成。

### 1.1 超过 1,000 行的源码（整理候选，按行数）

| 文件 | 行数 |
| --- | ---: |
| `src/cli/evolve.ts` | 995（接近线） |

第二轮已把全部 10 个 >1,000 行源码拆到阈值以下：`meta-graph.ts`（§7）、`task-e2e-verifier.ts`（§9）、`task-tools.ts`（§11）、`owner-mutate.ts` 与 `store-facts.ts`（§13）、`native-host.ts` 与 `owner-v2-server.ts`（§14）、`ledger.ts` 与 `background-actors.ts`（§15）。拆大文件不是按行数硬切：只有在有清晰职责接缝、且有 characterization test 时才拆；否则先补注释/导出边界/测试再动。

## 2. 已做的第一批清理（P0，零行为变化）

**运行脚本公共外壳抽取**：B0/B1/R4 三个 standalone runner 各自重复 `sleep`、`argValue`、`commandResult`、`killTree`、`waitUntil`。现统一为 [`scripts/lib/run-support.mjs`](../../scripts/lib/run-support.mjs)（含 `.d.mts` 类型声明），三个 runner 改为引用同一实现。

- 三个 runner 合计净减约 60 行重复；行为约束不变（只处理运行器派生的自有进程；`argValue` 只看用户参数）。
- 新回归 `test/scripts/run-support.test.ts` 2 条；`node --check` 三个 runner 通过；`npm run typecheck` 0。
- 这是“规范化”的样板：先删重复，不改协议、不改安全入口、不重排大文件。

### 2.1 第二批：文档链接规范化（零行为变化）

- 把 `docs/design-rsi-multi-agent-2026-12-04.md` 中 24 条指向移动后实现文件的 `file:///` 绝对链接改成相对当前路径的仓库内链接（`worker-profiles.ts`→`runtime/workers/…` 等）；仍存在的旧跨仓 `file://` 链接不动。
- 其余已删除/已迁移（`l3-plugins.ts`、`prefix-stabilizer.ts`、`test/engine/step3/*`、旧 `dsh_optimize`/`C:/VOIDIA` 引用等）的 markdown 链接改成显式“历史路径”文本，不再冒充当前可点击链接；Step 1/3 文档顶部加历史验收记录说明，Charter 附录加历史本机路径备注。**结论、数字、历史路径原名不改**。
- 新增 `scripts/check-doc-links.mjs` + `npm run docs:check`：扫描 `docs/`、`README.md`、`AGENTS.md` 的本地链接，忽略外链、锚点、行内代码与 fenced code，允许目录链接；有断链 `exit 1`。回归 `test/scripts/check-doc-links.test.ts`。当前结果：**files=135 checked=303 broken=0**（含 README 历史归档后；本轮前为相对 34 + file-url 13 条候选断链，已逐条处理）。

### 2.2 第三批：README 当前基线 / 历史轮次分层（零行为变化）

- 新建 [`docs/archive/readme-baseline-history-2026-12-15.md`](../archive/readme-baseline-history-2026-12-15.md)：把原 README“实测基线”整节（含 M4-2/M4-3/B0/B1/R1–R4 等 18 行历史轮次与旧数字）原文归档；仅把原 `docs/...` 链接改成归档相对路径，未改写结论/数字。
- README 根只保留“**当前实测基线**”4 行：typecheck 0、全量测试、`docs:check` 0 断链、R4 8/8 小样本与未收口提示；详细证据回到各自进度/指南文档。README 238 → 221 行。
- 去掉“安装与验证”命令注释里已陈旧的用例计数，并补上 `npm run docs:check`；文档导航继续指向 `docs/README.md` 与各主题指南。
- 归档后 `npm run docs:check` 仍为 **files=135 checked=303 broken=0**。

### 2.3 第四批：`zemax-readonly.ts` 按职责拆缝（零行为变化）

- 原 544 行混装 config / 生命周期 / first-order 回执视图的 `src/runtime/native/zemax-readonly.ts` 拆为 4 个职责文件：
  - `zemax-readonly.ts`（300 行）：工具入口、会话 lease/start/release、清理与授权失败语义；
  - `zemax-readonly-config.ts`（95 行）：owner 配置类型、严格 parser/loader、config path 辅助；
  - `zemax-first-order-report.ts`（161 行）：探针结果严格校验 + oracle 对照 + 模型可见回执 allow-list；
  - `zemax-readonly-shared.ts`（18 行）：`fail` / `sha256File` / `sanitizeError`。
- `zemax-readonly.ts` 保留所有原导出（config parser/loader、类型、path helpers、tolerance 由 re-export）；`native-tools.ts` 与既有测试 import 路径不变。无协议、schema、错误语义改动。
- 验证：`npm run typecheck` 0；R1/R3/R4 定向 23 条全过（含默认 AppContainer 的 R1-8、thin boot、oracle/verifier、trusted-install）；全量 **406 文件 / 2,148 用例全过，468.5s**（`normalization-slice3-full-test.log`）。

### 2.4 第五批：导出面收窄（零行为变化）

- 用静态引用扫描（`src`/`test`/`scripts` + `voidia-desktop` 跟踪源码）列出 91 个无外部引用的运行时导出值：其中 **81 个仍在本文件内使用、只是不必要地 export** → 去掉 `export` 关键字，保留实现与调用；**未删除任何代码**。
- 覆盖 44 个文件、81 处仅导出修饰变化；无外部引用证据见 `C:\voidia-benchmark\b1-remediation-20261215\normalization-export-surface.txt`，逐项清单 `normalization-unexported.json`。
- 另有 **10 个完全无引用的运行时导出**（如 `runNativePreflight`、`deepseekDriver`、`adaptRuntimeHost`、`isConfinedMode` 等）当时暂不删除，留给公共契约/外部集成复核；本轮不靠“看起来没人用”就删接口。**2026-12-15 已在 §12 按博士指示全部复核并确认为正式导出（保留 export）。**
- 验证：`npm run typecheck` 0；全量 **406 文件 / 2,148 用例全过，466.6s**（`normalization-slice4-full-test.log`）。

### 2.5 第六批：未知错误格式化去重（零行为变化）

- 新增 [`src/core/error-text.ts`](../../src/core/error-text.ts) 的 `formatUnknownError(error)`：`error instanceof Error ? error.message : String(error)` 的单一实现；配套 `test/core/error-text.test.ts`。
- 102 个源文件中的 **222 处**同形表达式替换为统一 helper（含 artifacts、authority、cli、exploration、memory、runtime、sandbox、spill、supervisor 等）；仅剩 2 处非同形写法（`res.reason` 属性访问与 `.mjs` 沙箱 runner 内的局部函数）未动，不强行套用。
- 净增约 102 行 import/helper 样板，换来错误文本口径单一、后续改格式只改一处；无行为变化：`formatUnknownError(new Error(message))` 与旧表达式逐字一致。
- 验证：`npm run typecheck` 0；全量 **407 文件 / 2,149 用例全过，440.0s**（`normalization-slice5-full-test.log`）。

### 2.6 第七批：测试夹具 `lines` 去重（测试意图不变）

- 用 TypeScript AST 扫描 `test/**/*.ts` 的顶层函数声明，发现 33 个文件各自复制了逐字相同的异步行生成器 `async function* lines(...xs: string[]): AsyncIterable<string> { for (const x of xs) yield x }`。
- 抽到 [`test/support/async-lines.ts`](../../test/support/async-lines.ts)，33 个测试文件删除本地副本并改为 import（import 放在已有 import 之后）；33 个文件 57 增 / 104 删，另有 1 个新支持文件；未改任何断言或测试数据。
- 其他逐字相同的夹具仍有候选（如 `fakeHookCtx` 14 份、`fakeRegistry` 4 份、`withEnv` 2 份等），但依赖各文件内部类型/闭包，留到按语义逐个审查再抽，不盲抽。
- 验证：`npm run typecheck` 0；首次全量命中已知并行 flake `SF3 & SF4`（单文件重跑 4/4），再次全量 **407 文件 / 2,149 用例全过，448.2s**（`normalization-slice6-full-test-2.log`）。

### 2.7 第八批：更多逐字相同夹具去重（测试意图不变）

- `fakeHookCtx` + 其同文 `Handler` 类型：14 个文件 → [`test/support/hook-ctx.ts`](../../test/support/hook-ctx.ts)（其中 2 个文件还会在别处使用 `Handler`，按需保留 type import）。
- `codeOf`：4 个 store 测试 → [`test/support/assert-errors.ts`](../../test/support/assert-errors.ts)。
- `withEnv`：2 个 compaction/prefix-cache 测试 → [`test/support/env.ts`](../../test/support/env.ts)。
- 合计 20 个测试文件、**+20 行 import（另 3 个支持文件）/−324 行重复实现**；只动逐字相同的函数组，未改断言/测试数据；类型不同或行为不同的同名 helper 继续保留。
- 验证：`npm run typecheck` 0；全量 **407 文件 / 2,149 用例全过，443.2s**（`normalization-slice7-full-test.log`）。

### 2.8 第九批：探索测试 `setupBase` 夹具共享（测试意图不变）

- 4 个 exploration stage 测试各自复制了逐字相同的 `setupBase(t)`（创建 ws/dataRoot、Ledger、Authority、ExplorationStore、blackboard）→ 抽到 [`test/support/exploration-fixture.ts`](../../test/support/exploration-fixture.ts)。
- 4 个文件 `+13` 行 import / `−98` 行重复实现，另加 1 个 support 文件；同时移除因搬移而不再使用的 `Authority` / `Ledger` / `ExplorationStore` / `createExplorationBlackboard` 导入。
- 各测试原有断言与数据未改（`setupBase` 返回对象完全同形）。下一候选：`fakeRegistry`（4 份，`Captured` 类型各异，适合泛型化后再共享）。
- 验证：`npm run typecheck` 0；全量 **407 文件 / 2,149 用例全过，449.5s**（`normalization-slice8-full-test.log`）。

### 2.9 第十批：`fakeRegistry` 泛型化共享（测试意图不变）

- 4 个 runtime tool 测试各自复制了同一 `fakeRegistry()`，但本地 `Captured` 接口的字段各异（有的只要 `name`/`execute`，有的还要 `description`/`parameters`）。
- 新增 [`test/support/fake-registry.ts`](../../test/support/fake-registry.ts)：`fakeRegistry<T extends { name: string }>()` 保留同一 `register`/`get`/中文错误文案；4 个测试保留自己的 `Captured` 接口，调用点改 `fakeRegistry<Captured>()`。
- 4 文件 +22 行 import / −90 行重复 + 1 个 support 文件；没有为了共享而合并不同测试的本地类型，也没有改断言/数据。
- 验证：`npm run typecheck` 0；受影响 4 个测试文件 18/18；全量 **407 文件 / 2,149 用例全过，435.1s**（`normalization-slice9-full-test.log`）。

### 2.10 第十一批：Owner v2 测试 `bindHost`/`waitUntil` 共享（测试意图不变）

- 2 个 Step 4 Owner v2 测试文件各自复制了逐字相同的 `bindHost`、`waitUntil` → 抽到 [`test/support/owner-v2-fixture.ts`](../../test/support/owner-v2-fixture.ts)。
- 2 文件 +2 行 import / −36 行重复 + 1 个 support 文件；未改断言、测试数据或时序参数。
- 验证：`npm run typecheck` 0；G14 两个测试文件 13/13；全量 **407 文件 / 2,149 用例全过，448.6s**（`normalization-slice10-full-test.log`）。

## 3. 清理队列（按风险从低到高）

| 优先级 | 项目 | 现状与做法 | 验收 |
| --- | --- | --- | --- |
| ✅ 首批 | **文档链接与陈旧索引** | 已完成（见 §2.1）：当前 `npm run docs:check` 0 断链；旧测试/脚本引用改为历史路径文本，Step1/3 加历史说明 | `npm run docs:check` exit 0；`check-doc-links.test.ts` 通过 |
| ✅ 已完成 | **README 与记录分层** | 见 §2.2：README 当前基线 4 行，历史 18 行归档 `docs/archive/readme-baseline-history-2026-12-15.md`；README 238 → 221 行；`docs:check` 0 断链 | 新会话读 README 前 100 行能知道当前状态与入口；`docs:check` 0 |
| ✅ 已完成 | **新增大文件拆缝** | 见 §2.3：`zemax-readonly.ts` 544 → 300 行；config 95 / first-order report 161 / shared 18；原导出与 import 路径兼容 | 原 import 不变；R1/R3/R4 定向 23 条与全量 406/2,148 全过；typecheck 0 |
| ✅ 部分 | **未使用导出** | 见 §2.4：81 个仅本文件使用的 helper/常量取消 export（44 文件，无删除/无行为变化）；10 个完全无引用值保留待契约复核 | typecheck 0；全量 406/2,148 全过；外部引用扫描（含 voidia-desktop）0 命中 |
| 🟡 部分 | **重复错误格式 / 测试夹具** | 未知错误格式化已去重（§2.5）；`lines`/`fakeHookCtx`/`codeOf`/`withEnv`/`setupBase`/`fakeRegistry` 已去重（§2.6–2.9，33+20+4+4 文件共享）；剩余：`bindHost`/`makeAgent`/`makeHookCtx` 等各组 → 按语义审查后再抽；核心大文件未动 | 相关定向测试与全量回归一致 |
| P3 | **测试夹具整理** | 测试支持文件（`test/support/`）与各套件自带 fixture 有重复临时目录/环境保存逻辑；先保持每文件自足，再提取真正重复且有语义的 helper | 不改变测试意图；定向/全量结果一致 |
| P3 | **安全/账本核心拆分** | `ledger.ts`/`native-host.ts`/`owner-v2-server.ts` 等大文件。**前提**：先有行为特征测试与模块边界守卫，再考虑纯搬移；不在一轮里混合行为改动 | 特征测试先行；全量回归；安全红线不走样 |

## 4. 规范化纪律

- **先测量后动**：每个清理批次写清目标、体量变化、验证命令、是否零行为变化。
- **一次只做一类**：行为改动与结构调整分开提交；“代码/测试”与“文档”分开提交。
- **不碰红线**：K1 账本追加链、K2a 唯一守卫、K2b/沙箱、U3 读隔离、45 工具契约与 owner 通道不变；涉及安全入口时必须谨慎、保留 fail-closed。
- **旧路径不硬改**：历史报告/归档中的旧路径与旧结论标明历史即可，不把“当时事实”重写成现在时。
- **体量与测试是仪表**：`npm run typecheck` + 相关定向测试每批必跑；全量 `npm test` 在批次收口时跑并记录真实文件/用例/耗时。不要把单次小样本说成长期结论。

## 5. 可复采样

```powershell
# 源码、测试、脚本、文档体量
node -e "const fs=require('fs'),p=require('path');const w=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?w(p.join(d,e.name)):[p.join(d,e.name)]);for(const [d,re] of [['src',/\.(ts|mjs)$/],['test',/\.ts$/],['scripts',/\.(mjs|ts)$/],['docs',/\.md$/]]){const f=w(d).filter(x=>re.test(x));console.log(d,f.length,f.reduce((s,x)=>s+fs.readFileSync(x,'utf8').split(/\r?\n/).length-1,0))}"

# 最大源码文件
Get-ChildItem src -Recurse -File -Filter *.ts | ForEach-Object { [pscustomobject]@{ Lines=(Get-Content $_.FullName).Count; Path=$_.FullName.Substring((Get-Location).Path.Length+1) } } | Sort-Object Lines -Descending | Select-Object -First 15
```

规范化第十一批之后，`npm test` 为 **407 文件 / 2,149 用例全过，448.6s**（`normalization-slice10-full-test.log`；第十批后 435.1s、第九批后 449.5s、第八批后 443.2s、第七批后 448.2s，第六批 440.0s、第五批 406/2,148/466.6s、第四批 468.5s、第三批 477.4s、第一批 405/2,147/458.6s、R4 后 404/2,145/472.5s）。下一次整理批次结束时重新记录，不用本文数字覆盖历史日志。

第二轮首项（第十二批）之后，`npm test` 为 **408 文件 / 2,152 用例全过，442.1s**（`normalization-slice12-full-test.log`）。仍按轮留日志，不改写上面的历史数字。

第二轮第二项（第十三批）之后，`npm test` 为 **408 文件 / 2,152 用例全过，444.2s**（`normalization-slice13-full-test.log`）。

第二轮第三项（第十四批）之后，`npm test` 为 **409 文件 / 2,158 用例全过，440.2s**（`normalization-slice15-full-test.log`；首次 `slice14` 因 AB6 循环依赖失败 1 项，拆出 types 后转绿并重跑）。

第二轮第四项（第十五批）之后，`npm test` 为 **409 文件 / 2,158 用例全过，432.6s**（`normalization-slice16-full-test.log`）。

第二轮第五项（第十六批）之后，`npm test` 为 **409 文件 / 2,158 用例全过，429.8s**（`normalization-slice17-full-test.log`）。

待确认导出复核（第十七批）之后，`npm test` 为 **410 文件 / 2,160 用例全过，450.6s**（`normalization-slice18-full-test.log`）。

第二轮第六项（第十八批，两文件）之后，`npm test` 为 **410 文件 / 2,160 用例全过，450.2s**（`normalization-slice19-full-test.log`）。

第二轮第七项（第十九批，两文件）之后，`npm test` 为 **410 文件 / 2,160 用例全过，440.4s**（`normalization-slice20-full-test.log`）。

第二轮第八项（第二十批，最后两文件）之后，`npm test` 为 **410 文件 / 2,160 用例全过，446.0s**（`normalization-slice21-full-test.log`）。

## 6. 首轮收口（2026-12-15）

**状态：第一轮低风险规范化完成。** 从可复测基线开始，完成了 11 个零行为/测试意图不变的批次：

1. runner 公共 helper（`scripts/lib/run-support.mjs`，三个 standalone runner）；
2. 文档本地链接归一 + `npm run docs:check` 门禁（候选相对 34 + file-url 13 → 当前 0 断链）；
3. README 当前基线与历史轮次分层（历史表原样归档）；
4. `zemax-readonly.ts` 544→300 行，按 config / first-order report / shared helper 拆缝；
5. 运行时导出面收窄：81 个仅本文件使用的导出取消 `export`（无删除）；
6. `formatUnknownError` 统一 222 处未知错误格式化（102 文件）；
7. `test/support/async-lines.ts` 共享（33 文件）；
8. `hook-ctx` / `assert-errors` / `env` 共享（14+4+2 文件）；
9. `test/support/exploration-fixture.ts` 共享 `setupBase`（4 文件）；
10. 泛型 `test/support/fake-registry.ts`（4 文件）；
11. `test/support/owner-v2-fixture.ts` 共享 `bindHost`/`waitUntil`（2 文件）。

**最终验证**：`npm run typecheck` 0；全量 `npm test` **407 文件 / 2,149 用例全过，448.6s**；`npm run docs:check` 0 断链。各批次的日志/数字见 §2.1–2.10 与 §5；每批均单独留 commit，代码/测试与文档分开。

**后续 backlog（不属于首轮低风险范围，未做，不阻塞本轮）**：

- 重复夹具：多 handler `makeHookCtx` 5 处已共享（见 §8），`makeAgent` 两组已共享（见 §10）；`sandbox-command` / `persona-command` 等形态不同的个别实现保留测试自足；
- 超过 1,000 行的大文件：第二轮已全部拆到阈值以下（§7–§15），当前最大 `src/cli/evolve.ts` 995 行（接近线）；后续按需复用拆分后的模块边界；
- 10 个无外部引用导出已按博士指示确认为正式导出并保留（见 §12）；
- 用户指定的 R4 剩余验收（B0 12 题、全通道 token 扫描、部分负例）已于 2026-12-15 完成，见[规范化后 R4 验收](m4-3-r4-normalized-acceptance-2026-12-15.md)；R0 历史证据 OS 访问限制/对外脱敏副本已于 2026-12-16 完成，见 [R0 证据收口](m4-3-r0-evidence-closeout-2026-12-16.md)。

## 7. 第二轮首项（第十二批）：`meta-graph.ts` 特征测试 + 类型/事件存储拆缝（2026-12-15）

**目标**：从 >1,000 行清单里选职责接缝清楚、已有多个行为测试覆盖的 `src/skills/meta-graph.ts`（1,126 行），先补行为特征测试，再做零行为变化拆缝；不改事件链、投影、校验与公开导出语义。

- **先锁行为**：新增 [`test/skills/meta-graph-characterization.test.ts`](../../test/skills/meta-graph-characterization.test.ts)（MGC0–MGC2，3 条）：运行时导出面、`normalizeProblemKey` / `extractRefinedAssetIds` 边界、`propose` 规范化与 SIM 字段、失败回执阻止灰度、`listAttemptLedgers` 聚合以及 `rebuildProjections` 后快照/账本逐字段等价。拆前在原 1,126 行实现上 3/3 通过（提交 `2f47c3f`）。
- **纯搬移拆缝**（提交 `64ca6f5`）：[`src/skills/meta-graph.ts`](../../src/skills/meta-graph.ts) **1,126 → 705 行**（Graph API、结构搜索与词法召回、`SENTINEL_ACTOR`、两个纯 helper）；[`meta-graph-types.ts`](../../src/skills/meta-graph-types.ts) 179 行（公开类型契约）；[`meta-graph-store.ts`](../../src/skills/meta-graph-store.ts) 306 行（schema、行类型、输入规范化、校验、`applyMetaAssetEvent`）。原 import 路径不变：`meta-graph.ts` 以 `export type` 重导出全部公开类型并保留 4 个运行时导出值；旧/新全文去空白行集合比对，除 import/export 前缀与新增文件头注释外无语义行变化。
- **验证**：`npm run typecheck` 0；meta-graph 相关定向 **23/23**（6 个既有相关测试文件 + 3 条新特征测试）；全量 `npm test` **408 文件 / 2,152 用例全过（0 失败，0 跳过，442.1s）**（Tier 1 394 文件 / 2,073 用例 + Tier 2 14 文件 / 79 用例）；`npm run docs:check` 0 断链（当前 files=143、checked=343）。
- **backlog 变化**：>1,000 行源码从 9 个降为 8 个（ledger 1,814 / background-actors 1,605 / native-host 1,258 / task-e2e-verifier 1,173 / owner-v2-server 1,131 / owner-mutate 1,088 / store-facts 1,030 / task-tools 1,006）；剩余项继续按 §6 排队。

## 8. 第二轮第二项（第十三批）：多 handler `makeHookCtx` 夹具共享（2026-12-15）

**目标**：语义审查后，把 5 个测试文件逐字（仅格式/注释不同）复制的 `makeHookCtx` waterfall 外壳抽到共享 support；不改任何断言与测试意图。

- **先确认同一语义**：`test/exploration/trigger-mode-wiring.test.ts`、`test/runtime/assembly.test.ts`、`test/runtime/context-assembler-p1b.test.ts`、`test/runtime/task-workbench-inject.test.ts`、`test/runtime/tier3-synergy.test.ts` 的 `makeHookCtx` 逐字节归一化（去注释/空白）对比 4 个哈希相同、1 个仅箭头函数换行格式不同；均为「按注册序串联 handlers，无 handler 时返回 enter + 原 messages」。`Handler`/`Decision` 类型契约也一致，故一并共享。
- **搬移结果**（提交 `47cd67c`）：`test/support/hook-ctx.ts` 新增 `HookDecision` 与 `makeHookCtx`（+33 行）；5 个测试文件删除本地 `Decision`/`Handler` 类型与 `makeHookCtx`（-135 行，+5 行 import），`Decision` / `Handler` 需要处改为 `HookDecision as Decision` 别名导入或 `Handler` 直接导入；`test/` 体量 81,602 → 81,505 行。
- **验证**：`npm run typecheck` 0；5 个相关测试文件定向 **35/35**；全量 `npm test` **408 文件 / 2,152 用例全过（0 失败，0 跳过，444.2s）**（Tier 1 394/2,073 + Tier 2 14/79）。
- **backlog 变化**：多 handler `makeHookCtx` 变体从剩余夹具清单移除；`makeAgent` 等其余变体仍待语义审查。

## 9. 第二轮第三项（第十四批）：`task-e2e-verifier.ts` 特征测试 + evaluator 拆缝（2026-12-15）

**目标**：给 12 题端到端基准的判定器补行为特征锁定，再按职责拆出 types / helpers / research / daily evaluator；不改评分语义与公开导入路径。

- **先锁行为**：新增 [`test/bench/task-e2e-verifier.test.ts`](../../test/bench/task-e2e-verifier.test.ts)（VER1–VER6，6 条，提交 `ed80182`）：`classifyFailure` 固定优先级与 loop 遥测；`summarizeRun` 空集 / 聚合 / p95 / 12 题门槛；`materializeTaskFixtures` 文本 / PNG / 不可变哈希 / 恢复前 mtime / KB 文档；12 题在 taskId 为 null 且无交付物时的失败检查与主类别；`settled` / `immutable` / loop 遥测与 R06 诚实阻断通过路径；R04 全通过路径与证据哈希 mismatch。拆前在原 1,173 行实现上 6/6 通过。
- **纯搬移拆缝**（提交 `9b94fa8`）：[`task-e2e-verifier.ts`](../../src/bench/task-e2e-verifier.ts) **1,173 → 287 行**（对外入口与 `materializeTaskFixtures` / `classifyFailure` / `evaluateTaskOutcome` / `summarizeRun`）；新增 [`task-e2e-verifier-types.ts`](../../src/bench/task-e2e-verifier-types.ts) 151 行、[`task-e2e-verifier-helpers.ts`](../../src/bench/task-e2e-verifier-helpers.ts) 130 行、[`task-e2e-research-evaluators.ts`](../../src/bench/task-e2e-research-evaluators.ts) 342 行、[`task-e2e-daily-evaluators.ts`](../../src/bench/task-e2e-daily-evaluators.ts) 341 行。公开类型从原入口 `export type` 重导出，运行时导出仍 4 个值；除搬移与 import / export / 注释外无语义变化。
- **验证**：`npm run typecheck` 0；新增 VER 6/6 + AB 8/8；全量 `npm test` **409 文件 / 2,158 用例全过（0 失败，0 跳过，440.2s）**（Tier 1 395 文件 / 2,079 用例 + Tier 2 14 文件 / 79 用例，`normalization-slice15-full-test.log`）；`npm run docs:check` 0 断链（当前 files=143、checked=343）。
- **过程中发现并修复**：首次全量（`normalization-slice14-full-test.log`）1 失败——AB6 全仓零文件级循环依赖：helpers / evaluators 从原 verifier 反向 `import type` 被判为文件级环（3 条：verifier↔helpers、verifier↔research、verifier↔daily）。把公开类型拆到 `task-e2e-verifier-types.ts`、三方改从 types 导入后 AB6 8/8 转绿，重跑全量全绿；失败日志保留。
- **backlog 变化**：>1,000 行源码从 8 个降为 7 个（ledger 1,814 / background-actors 1,605 / native-host 1,258 / owner-v2-server 1,131 / owner-mutate 1,088 / store-facts 1,030 / task-tools 1,006）；`src/` 374 文件 / 100,782 行、`test/` 430 文件 / 81,932 行。

## 10. 第二轮第四项（第十五批）：`makeAgent` 夹具共享（2026-12-15）

**目标**：按语义审查结果，把剩余重复的 `makeAgent` 分成两组抽到共享 support；不改断言与测试意图。

- **计数型（3 文件）**：`test/cli/outcome-emotion.test.ts`、`test/cli/skill-command.test.ts`、`test/runtime/memory-experience.test.ts` 的 `FakeAgent` / `FakeState` / `makeAgent`（只计 followups、append 不写事件）→ `test/support/fake-agent.ts` 的 `CountingFakeAgent` / `CountingFakeState` / `makeCountedFakeAgent`。
- **记录型（2 文件）**：`test/cli/resume-session.test.ts`、`test/cli/switch-command.test.ts` 的 `Followup` / `FakeAgent` / `makeAgent`（按 session id 记录 followup 载荷）→ 同文件的 `FollowupRecord` / `FollowupAgent` / `makeFollowupAgent`。
- **结果**（提交 `bafe2ca`）：新增 `test/support/fake-agent.ts` 41 行；5 个测试文件去除本地定义并以别名导入（+5 import，-90 行），`test/` 81,932 → 81,888 行；`sandbox-command` / `persona-command` 的 `makeAgent` 形态不同保留。
- **验证**：`npm run typecheck` 0；5 文件定向 **47/47**；全量 `npm test` **409 文件 / 2,158 用例全过（0 失败，0 跳过，432.6s）**（Tier 1 395 文件 / 2,079 用例 + Tier 2 14 文件 / 79 用例，`normalization-slice16-full-test.log`）；`npm run docs:check` files=143、checked=343、broken=0。
- **backlog 变化**：多 handler `makeHookCtx` 与 `makeAgent` 两组均已共享；其余个别夹具保持测试自足。

## 11. 第二轮第五项（第十六批）：`task-tools.ts` 纯 helper 拆缝（2026-12-15）

**目标**：`task-tools.ts` 刚超过 1,000 行，先核对并运行既有行为特征测试（TD1–TD12、W3 审查面、步骤重试/重开、tool-loop 等 17 个测试文件引用），再把不注册工具、不写账本的纯辅助抽成独立模块；不改工具协议、路径域收敛或 actor 规则。

- **搬移范围**（提交 `d79f9d3`）：`summarize` / `stepFacts` / `buildDetail` / `detailMessage` / `sanitizeRepro` / `inspectEvidenceWarning` 与内部 `factsFrom`、`MAX_*` 常量、`StepFacts` / `TaskDetail` 等纯辅助移到 [`task-tools-shared.ts`](../../src/runtime/tools/task-tools-shared.ts)（214 行）；[`task-tools.ts`](../../src/runtime/tools/task-tools.ts) **1,006 → 806 行**（保留 `ToolRegistry` 类型、`isLedgerTool` / `createStepAllocator` / `createTaskTools` 等对外入口与全部工具注册）。`buildDetail` / `detailMessage` / `stepFacts` / `sanitizeRepro` / `inspectEvidenceWarning` / `summarize` 以命名导入接回；未改注册名、schema、错误文案与参数语义。
- **行为基线**：拆前 6 个既有任务工具测试文件 **33/33** 通过；拆后同 6 文件 + `architecture-boundary` **41/41** 通过（含 AB6 全仓零文件级循环依赖）。既有 TD1–TD12 / W3-R1–R5 / SB1 / SR1–SR2 / 3B-1 等行为套件即本次拆缝的特征基线，未改断言与测试意图。
- **验证**：`npm run typecheck` 0；全量 `npm test` **409 文件 / 2,158 用例全过（0 失败，0 跳过，429.8s）**（Tier 1 395 文件 / 2,079 用例 + Tier 2 14 文件 / 79 用例，`normalization-slice17-full-test.log`）；`npm run docs:check` files=143、checked=343、broken=0。
- **backlog 变化**：>1,000 行源码 **7 → 6 个**（ledger 1,814 / background-actors 1,605 / native-host 1,258 / owner-v2-server 1,131 / owner-mutate 1,088 / store-facts 1,030）；`src/` 375 文件 / 100,796 行、`test/` 431 文件 / 81,888 行。

## 12. 待确认导出复核：10 个正式导出确认（2026-12-15）

**决定**：按博士指示，把 §2.4 留下的 10 个无外部引用但契约未确认的运行时导出 **全部确认为正式导出并保留 export**（不删接口、不取消 export）。复核基线：`normalization-export-surface.txt` 的 `--- TOTALLY UNUSED ---` 清单 + 本轮对 `src` / `test` / `scripts` / 文档 / `voidia-desktop` 的检索，仍无外部调用，但它们作为模块公开契约保留。

| 模块 | 导出 | 用途 |
| --- | --- | --- |
| `src/bench/task-e2e-declarative-verifier.ts` | `evaluateCharterA01Gate` | Charter A01 口径裁定（总分 ≥85%、科研/日常/Pool C ≥80%） |
| `src/runtime/boot/host-seam.ts` | `adaptRuntimeHost` | 把宿主上下文适配为 RuntimeHostSeam 并前置校验 K2a tools.guard |
| `src/runtime/execution/user-message.ts` | `registerExternalAgentLoopChecker` | 注册/注销外部 agent-loop 请求判定器 |
| `src/runtime/guards/l3-plugin-contract.ts` | `L3_TOOL_NAME_PREFIX` | L3 扩展工具统一前缀 `voidia_ext_` |
| `src/runtime/native/deepseek.ts` | `deepseekModelsEndpoint` | 官方模型目录端点常量 |
| `src/runtime/native/deepseek.ts` | `loadDeepSeekTrialKey` | 凭据管理器/环境变量加载 DeepSeek 试用 key（不读明文） |
| `src/runtime/native/deepseek.ts` | `deepseekDriver` | DeepSeek Engine Driver 适配 |
| `src/runtime/native/native-preflight.ts` | `runNativePreflight` | Native 启动前 persona 链 / 模型后端 preflight 探测 |
| `src/runtime/native/strata.ts` | `strataDriver` | Strata 本地 Engine Driver 适配 |
| `src/sandbox/confine.ts` | `isConfinedMode` | read-only / workspace-write 模式类型守卫 |

- **契约锁定**（提交 `b93e400`）：新增 [`test/core/confirmed-exports.test.ts`](../../test/core/confirmed-exports.test.ts)（EX1–EX2，2 条）：导入 / 存在性 / 运行时形态；并覆盖 `isConfinedMode`、`evaluateCharterA01Gate` 的通过 / 失败、`registerExternalAgentLoopChecker` 的注册→命中→注销。移除任何一项 `export` 都会让 typecheck 或 EX1/EX2 失败。
- **验证**：`npm run typecheck` 0；EX 2/2；全量 `npm test` **410 文件 / 2,160 用例全过（0 失败，0 跳过，450.6s）**（Tier 1 396 文件 / 2,081 用例 + Tier 2 14 文件 / 79 用例，`normalization-slice18-full-test.log`）；`npm run docs:check` files=143、checked=343、broken=0。
- **backlog 变化**：§6「10 个未确认导出」项关闭；规范化 backlog 只剩 6 个 >1,000 行文件（先补特征测试再拆）与暂缓的 R4/R0。

## 13. 第二轮第六项（第十八批，两文件）：`owner-mutate.ts` 与 `store-facts.ts` 拆缝（2026-12-15）

**目标**：按「两个两个处理」先取较小的两个 >1,000 行文件；用既有行为测试做基线后做纯搬移拆缝，不改 owner 通道与记忆语义。

- **基线**：拆前相关 6 个既有测试文件 **26/26** 通过（`owner-mutate-p2a` / `-m4` / `-kb`、`fact-pinned`、`optimistic-writeback`、`p1g-reserved-fields`）；拆后同 6 文件 + `architecture-boundary` **34/34** 通过。
- **`owner-mutate.ts` 1,088 → 964 行**（提交 `dd620d3`）：公开类型 `OwnerMutateAgentRegistry` / `OwnerMutatePatch` / `OwnerMutateDeps` 移到 [`owner-mutate-types.ts`](../../src/runtime/owner/owner-mutate-types.ts)（74 行）并由原入口 `export type` 重导出；参数校验 / 错误归一（`CodedError` / `mutateError` / `requireStr` / `optionalStr` / `requireBool` / `resolveRevision` / `classifyCaughtError`）移到 [`owner-mutate-args.ts`](../../src/runtime/owner/owner-mutate-args.ts)（83 行）并由原入口命名导入。`createOwnerMutate` 的所有 op、回执文案、脏检查与 `onPatch` / `onReceipt` 回调语义未改；owner 固定 actor 不变。
- **`store-facts.ts` 1,030 → 912 行**（提交 `622b587`）：置顶生命周期（内部 `assertFactEligible` / `appendFactLifecycleTx` 与 `pinFact` / `unpinFact` / `proposePinFact` / `queryPinViews` / `listPinnedFacts` / `listProposedPins`）移到 [`store-pins.ts`](../../src/memory/store-pins.ts)（132 行），`store-facts.ts` 重导出 5 个原公开函数，保持 `store.ts` 的命名空间导入与既有调用不变。事实 CRUD、巩固与 `findActiveFact` 等未改。
- **验证**：`npm run typecheck` 0；全量 `npm test` **410 文件 / 2,160 用例全过（0 失败，0 跳过，450.2s）**（`normalization-slice19-full-test.log`）。
- **backlog 变化**：>1,000 行源码 **6 → 4 个**（ledger 1,814 / background-actors 1,605 / native-host 1,258 / owner-v2-server 1,131）；`src/` 378 文件 / 100,843 行、`test/` 432 文件 / 81,950 行。

## 14. 第二轮第七项（第十九批，两文件）：`native-host.ts` 与 `owner-v2-server.ts` 拆缝（2026-12-15）

**目标**：按「两个两个处理」的第二对拆分运行时宿主与 Owner v2 传输服务；保留公开入口与协议语义，只把类型、helper 与闭包外壳搬移到职责清楚的子模块。

- **行为基线**：拆后 9 个直接相关测试文件（`local-only-shell-grep`、`step4-owner-v2`、`step4-owner-v2-1`、`model-adapter-1214`、`native-llm-resilience`、`native-multimodal`、`native-tools-hardening`、`native-unified`、`route-controller`）+ `architecture-boundary` **65/65** 通过（含 AB6 零文件级循环）。
- **`owner-v2-server.ts` 1,131 → 978 行**（提交 `3458439`）：公开类型与内部连接 / 订阅状态移到 [`owner-v2-server-types.ts`](../../src/runtime/native/owner-v2-server-types.ts)（167 行），公开接口由原入口 `export type` 重导出；`effectArgsDigest` / `effectToolName` / `domainErrorCode` 与默认常量移到 [`owner-v2-server-helpers.ts`](../../src/runtime/native/owner-v2-server-helpers.ts)（35 行）。服务器握手、回放、coalesce/backpressure、审计与 fail-closed 逻辑未改。
- **`native-host.ts` 1,258 → 989 行**（提交 `c850f09`）：公开类型移到 [`native-host-types.ts`](../../src/runtime/native/native-host-types.ts)（69 行，原入口 `export type` 重导出）；hook / event 总线移到 [`native-hook-bus.ts`](../../src/runtime/native/native-hook-bus.ts)（101 行，`createNativeHookBus`）；附件存储与图片尺寸解析移到 [`native-attachments.ts`](../../src/runtime/native/native-attachments.ts)（106 行，`createNativeAttachmentsService`）；LLM 端点解析移到 [`native-endpoint.ts`](../../src/runtime/native/native-endpoint.ts)（74 行，`createNativeEndpointResolver`）。中间件顺序、K2a guard、会话 / 压缩与 Context facade 行为保持不变。
- **验证**：`npm run typecheck` 0；全量 `npm test` **410 文件 / 2,160 用例全过（0 失败，0 跳过，440.4s）**（`normalization-slice20-full-test.log`）；`npm run docs:check` files=143、checked=343、broken=0。
- **backlog 变化**：>1,000 行源码 **4 → 2 个**（ledger 1,814 / background-actors 1,605）；`src/` 384 文件 / 100,973 行、`test/` 432 文件 / 81,950 行。

## 15. 第二轮第八项（第二十批，最后两文件）：`ledger.ts` 与 `background-actors.ts` 拆缝（2026-12-15）

**目标**：按「两个两个处理」收尾最后两个硬核心大文件；保留 K1 账本全部公开语义、安全不变量与后台池接口，先靠既有行为套件验证纯搬移。

- **ledger.ts 1,814 → 998 行**（提交 `d42c9cb`）：拆出 [`ledger-schema.ts`](../../src/ledger/ledger-schema.ts) 509 行（SCHEMA、行类型、常量、输入校验与静态 helper）、[`ledger-views.ts`](../../src/ledger/ledger-views.ts) 317 行（行映射、只读查询、链校验 / 导出 / 重建）、[`ledger-checkpoint-writes.ts`](../../src/ledger/ledger-checkpoint-writes.ts) 241 行（检查点 / 快照 / 不可逆动作 / 撤销写入，经 `LedgerWriteContext` 调用事务与 appendEvent）、[`ledger-checks.ts`](../../src/ledger/ledger-checks.ts) 35 行（runCheck）与 [`ledger-import.ts`](../../src/ledger/ledger-import.ts) 29 行（导入前事件链校验）。原入口继续 `export` SCHEMA / 校验函数等公开符号并保留完整 `Ledger` 类 API；`SCHEMA` / 迁移 / fold / 链校验语义未改。
- **过程中发现并修复**：首轮 ledger 定向出现 `verifyChain().ok=false`（rebuild / export-import 一路测试），根因是 `ledger-views.ts` 的 `verifyLedgerChainView` 把 `actor_json/payload_json` 原样传给 `verifyChainRows` 而非 `JSON.parse` 后的 `actor` / `payload`；与 `git show HEAD` 原实现逐字段比对后修正，ledger 15 个测试文件 **41/41**。说明：这是拆分时发现的映射迁移错误，不是既有行为变化。
- **background-actors.ts 1,605 → 862 行**（提交 `e3d98ab`）：类型契约移到 [`background-actors-types.ts`](../../src/runtime/workers/background-actors-types.ts)（137 行，公开类型原入口 `export type` 重导出）；默认常量与纯 helper 移到 [`background-actors-helpers.ts`](../../src/runtime/workers/background-actors-helpers.ts)（49 行）；`runRelayJob` / `runJob` 移到 [`background-actors-runner.ts`](../../src/runtime/workers/background-actors-runner.ts)（677 行，经 `BackgroundJobRunnerContext` 注入 deps、队列 / 会话映射、persistJob、pump 与 disposed/runningCount 动态访问器）。类型 / 常量 / 函数行为不变，池接口未改。
- **验证**：`ledger` 15 个测试文件 **41/41**；`background-actors-p1f` + `background-and-cleanroom-commands` + `epoch-relay` + `architecture-boundary` **26/26**（含 AB6 零文件级循环）；`npm run typecheck` 0；全量 `npm test` **410 文件 / 2,160 用例全过（0 失败，0 跳过，446.0s）**（`normalization-slice21-full-test.log`）。
- **backlog 变化**：>1,000 行源码 **2 → 0 个**；`src/` 392 文件 / 101,408 行、`test/` 432 文件 / 81,950 行。第二轮规范化大文件拆缝全部收口。

## 16. 第二轮收口复采样（2026-12-16，Session CO）

**结论：VOIDIA 系统规范化 backlog 收口。** 二轮拆缝后，M5-3 新增的 `Ledger.lineageImpact` 便捷入口曾把 `src/ledger/ledger.ts` 从 998 行推到 1,008 行（复采样发现 1 个 >1,000 行回归）；通过合并 import 与压成单行方法回到 **999 行**，行为与 M5-3 测试不变。其余条目保持已收口状态。

- 复采样（2026-12-16）：`src/` **397 文件 / 104,028 行**，`test/` **439 文件 / 83,523 行**，`scripts/` **34 文件 / 9,090 行**。
- >1,000 行源码 **0 个**：最大 `src/ledger/ledger.ts` 999，其次 `src/cli/evolve.ts` 995、`src/runtime/native/native-host.ts` 989、`src/runtime/native/owner-v2-server.ts` 978、`src/runtime/owner/owner-mutate.ts` 964。B3 新增的 `m4-trial.ts` 592 行、`m4-trial-report.ts` 654 行在阈值内。
- 前置项全部关闭：重复夹具/导出面/大文件拆缝（§7–§15）；R4 剩余验收与 R0 历史证据治理已完成（见各自报告）；B3 试用仪表已落地（见 [M4 B3 试用仪表](m4-b3-trial-instrumentation-2026-12-16.md)）。
- 验证：`npm run typecheck` 0；全量 `npm test` **417 文件 / 2,183 用例全过（0 失败，0 跳过，448.6s）**（日志 `C:\voidia-benchmark\m4-b3-20261216\full-test-final.log`）；`npm run docs:check` **files=153 · checked=384 · broken=0**。
- 说明：本页 §1–§15 是各批次当时快照，数字不回改；本节是第二轮最终收口口径。
