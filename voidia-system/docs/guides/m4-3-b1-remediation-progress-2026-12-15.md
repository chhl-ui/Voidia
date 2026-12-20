# M4-3 / B1 Zemax 整改实施进度（2026-12-15）

**状态：R0–R4 已收口（R0 于 2026-12-16，Session CM 完成；R4 剩余验收于 2026-12-15，Session CJ 完成）。** R0 历史证据根目录的 OS 级访问限制与对外脱敏副本已完成：原始目录 ACL 仅 SYSTEM / Administrators / 本机 Administrator 可读，180 项逐项结构化读回通过，源树 147 文件 SHA256 前后一致；对外副本 11 文件，2 个临时 token 值扫描零命中；详见 [R0 证据收口报告](m4-3-r0-evidence-closeout-2026-12-16.md)。R4 的 B0 新批次 12/12、准入全通道 token 扫描零命中、五类真机负例、smoke 2/2 + 3+3 冷启动 6/6 见[规范化后 R4 验收报告](m4-3-r4-normalized-acceptance-2026-12-15.md)。**6/6 是小样本准入，不推算长期可靠率；官方 Terminal-Bench、M5 不在本轮范围。** 本页 R1–R4 下方保留 Session CA 的历史现场；最新基线、runId 与证据以专门报告为准。方案 `VOIDIA-B1-Zemax后续整改方案-2026-12-15.md`；按 R0→R1→R2→R3→R4。B1 唯一性成功仍是历史结论；历史原始证据未改写。

## R0 · 已完成代码/离线部分（历史结论已标修订）

提交 `10b8f39`。

- `scripts/run-b1-optical-pilot.mjs` 重写为独立 run：`--out-root=`/`--run-id=`；`prepareRunPaths` 对已存在输出目录抛 `RUN_DIR_EXISTS`；dataRoot、workspace、日志全部在本次 run 下。
- 从预热前开始计时；记录 `stageMs`、warm 状态、git commit/dirty、外部 CLI 五个文件 SHA256、skill.offered 现场 revision+内容哈希、native attempt/invocation/outcome、`businessOkFalse`、`pipeDenials`、cleanup 归属与 `assessment`。`run.json` 不再带原始 Electron stdout/stderr；raw 日志留在本次 run 目录并标注仅内部。
- `scripts/lib/b1-evidence.mjs`：`summarizeNativeSession`、`summarizeSkillOffers`、`redactSecrets`、`assessPilotReport`、`prepareRunPaths`、`warmStartFailed`。
- `scripts/replay-b1-evidence.mjs` 只读历史证据，写 `C:\voidia-benchmark\b1-optical-20261215\replay-summary.json`：run1 28/31/5 error/2 pipe/3 business-false；run2 32/42/7/6/7；两次 old skill 现场 rev3；token 只在原日志/observation 中存在（布尔标记，值不输出）；旧端点 TCP 不可达；前两次排障 run.json 同哈希；四失败 runner 合计 758.6s。
- `test/scripts/b1-optical-evidence.test.ts` R0-T1..T7（已过）：重复输出拒绝、离线计数、rev3 纠正、脱敏、缺交付/blocked/计时门禁、warm 失败门禁。
- 本轮已补修订提示：历史 B1 报告、复盘与桌面副本顶部都指向本进度，并注明其 direct-CLI 路径已被 R1–R3 替代；README/TODO 只留结论与链接，不把旧 B1 当当前做法。

**R0 收口（2026-12-16，Session CM，提交 `c9ac3f4`）**：历史证据根目录已做 OS 级 ACL 锁定（根目录断继承；仅 SYSTEM `S-1-5-18` / Administrators `S-1-5-32-544` / 本机 Administrator 的显式 Allow FullControl ACE；180 项结构化读回，0 越界 SID、0 Deny、0 子项显式 ACE；源树 147 文件 SHA256 前后一致）。对外脱敏副本 `C:\voidia-benchmark\b1-optical-20261215-redacted-20261216\` 共 11 文件（`summary.json` + `acl-report.json` + `secret-scan.json` + `manifest.json` + `README.md` + 6 个脱敏产物副本）：2 个历史临时 daemon token 值已清除，已知 token 命中 0、敏感模式命中 0；原始 SQLite/日志/run.json 未复制。新 runner 的真机试跑已在 R4 完成。详见 [R0 证据收口报告](m4-3-r0-evidence-closeout-2026-12-16.md)。

## R1 · 代码/离线与隔离真机收口

提交 `be90255`（主体）；`d006314`（清理语义、配置哈希与 R3 结构化收口）。

- 新 `src/runtime/native/zemax-readonly.ts`，模型可见工具名 `zemax_readonly`（不是 `voidia_*`，不污染 45 契约）；只有 owner 在 `<dataRoot>/zemax-readonly.config.json` 写有效配置且 `enabled:true` 才注册。
- 模型唯一可传 `{ op: 'status'|'first_order'|'release' }`；额外 `script/path/endpoint/write` 等直接拒绝且不触达宿主 CLI。owner 配置新增必填 `cliSha256` / `probeSha256`，创建工具时核对可信 CLI 与探针内容（路径替换即 fail closed）。`bench/zemax/trusted-install.json` + `scripts/zemax/check-trusted-install.mjs` 额外核对安装副本文件、`python.exe` 哈希、解释器版本（实测 3.14.7）和依赖清单哈希。
- `sourceLens` 的路径/哈希、私有快照、每会话私有 endpoint、最小环境 allow-list、脱敏回执、只 `release` 本会话均保持。daemon `--readonly` 只暴露 `/health`、`/first-order`、`/shutdown`，其他路由 403。
- 本轮补齐取消/超时/异常清理：`release()` 仅在 stop、端点消失与本次 OpticStudio 子进程退出确认后才移除归属；`first_order` 失败、取消、超时都会清理本会话；启动失败先保留首错再清理。清理确认失败时入口置为 `closed:true`，后续 `first_order` 直接拒绝且不新建实例/不切换 local；`clearSession` 失败保留归属，`release` 可重试。`cli.py` 等就绪超时会终止自己拉起的 daemon；`--json` 子命令前后位置均可。
- thin 下 `attachSkillInjection` 只注入 active；candidate 提醒在 thin 关闭。新增 `test/runtime/zemax-readonly-skill.test.ts` 读实际模型请求，确认相关 active 正文、`zemax_readonly` 工具可见，candidate/retired/无关技能不进入。
- R1-8 用脚本化模型在默认 AppContainer 启动 `startRuntime`，模型真实调用 `zemax_readonly.first_order` 得到 EFL。仍待：真实 Electron/真实模型回合（R4）、准入时的一次全通道 token 扫描、在 `C:\voidia-data` 放 owner 配置启用。

## R2 · 进行中（回归通过；预检与真机覆盖边界仍挂账）

提交 `d9a7290`、`05b8970`、`b4bd94a`、`d006314`。

- `pwsh7`：retire 清理失败不再留下被重复等待的 rejected promise；确认 job 为空后的 cleanup-only 失败可新建 lease；**进程树回收不明（含任何非 `cleanup unknown` 错误）会在同一 shell handle 上阻止复用**。首次错误保留，retire 失败以追加信息呈现。`win32` 的 `stop()` 区分 tree error 与 cleanup error，先保留 tree/termination 首错，不再被 cleanup 失败掩盖。
- `restricted.mjs` 的 `containerAccess` 返回 rollback 闭包；`openProcessInternal.cleanup()` 只撤销本次新增、归属本 SID 的 ACE（不批量删 package SID）。`dropProfile` 短暂重试仅作兜底。
- 测试：`pwsh-retire-failure.test.ts` R2-T1..T3（cleanup-only 可重建 / tree unknown 阻止复用 / 首错保留）通过；G09 `pipe.test.ts` 的真实超时与 `isolation.test.ts` 的真实中断回收在本轮全量中通过；AppContainer ACE rollback 既有测试通过的 20+5 结果保留。
- **补充（2026-12-15 后续，Session CK）**：`Start-Process OpticStudio` 原故障已单变量复现并定位：旧代码在 Job 已清空后立刻 `DeleteAppContainerProfile` 偶发 `0x80070020`（ERROR_SHARING_VIOLATION），约 16ms 后重试即成功；旧 cleanup 无重试、旧 `pwsh7.retire` 缓存 rejected promise 造成后续全部 `cleanup unknown`。已有修复 `05b8970`（profile 删除短暂重试）与 `d9a7290`（清除 rejected promise 污染）均已复验；详见 [Start-Process OpticStudio 原始故障定位](m4-3-start-process-opticstudio-rootcause-2026-12-15.md)。真实受控上下文预检已由 R4 runner 实现；新增故障注入不重复堆次数。

## R3 · 结构化读数、oracle 与技能已冻结

- `scripts/zemax/read_first_order.py` 重写为 `zemax-first-order-v2`：统一 0 基 LDE 行号、对象面/像面/平面/dummy 角色；只接受单一玻璃元件；返回单位、波长、材料、逐面半径/厚度/玻璃/半口径、front/back 索引、入瞳、ZOS 原始 EFL / 近轴工作 F/# / 真实工作 F/# / 像高 / 放大率；缺字段、单位不符、面序不符、非有限值或双路径超差都明确失败。旧平铺字段保留以兼容旧调用方。
- 新 `src/runtime/native/zemax-first-order-oracle.ts`：只接收冻结处方（波长/玻璃/两面半径/厚度/入瞳），Sellmeier 求 n，厚透镜公式 `Φ=Φ1+Φ2−(t/n)Φ1Φ2` 给 EFL、BFL 和近轴工作 F/#。桥接层把 oracle 与 ZOS 第一阶元组分列，`first_order_check` 固定 0.01 容差；`bfl_mm` 来自 oracle，不是 ZOS 原值。
- 新 `scripts/zemax/verify-first-order.mjs` 与 `bench/zemax/*.baseline.json`：验收器只读冻结基准并自算误差，逐项检查 units/material/surface order/radii/thickness/EPD/EFL/BFL/F#/SHA256/自报一致性；故意错置字段、错面序、错误单位、缺内容、`ok:false`、伪造 oracle、伪造自报通过、写回源文件均使验收失败（`test/scripts/zemax-first-order-acceptance.test.ts`）。
- 新增 `test/scripts/zemax-trusted-install.test.ts`：仓库源码、`MANIFEST.sha256`、安装副本清单、owner 配置示例一致；本机 `check-trusted-install` 通过（3.14.7，12 个依赖的清单哈希）。
- **隔离真机样例（原 2-Singlet）**：`C:\voidia-benchmark\b1-remediation-20261215\r3-live\receipt.json`：EFL `100.33347055889594`，BFL `98.68339523678786`，近轴工作 F/# `8.361122546574661`，`first_order_check.passed=true`；`verification.json` **24/24** 项通过；源 SHA256 前后一致，`endpoint.json` 已删，无 OpticStudio 残留。
- **生产技能库**：旧 `zemax-cli` 直调技能 `sk-cfeffeec-b8d6-47d6-bb3b-3c95b08e54ae` rev3 已 retire（rev4，理由入链）；新 active `sk-bc20604a-bf68-4c6e-a7fa-fb6cbb11c1f3` rev3 只描述 `zemax_readonly` 的 status/first_order/release、字段与失败停止条件；`summarizeSkillOffers` 口径内容哈希 `9b3c247d8d842db1ee68ebdfd65f9085cbcecd014ea67a4fd7f3cc7e5b6ceb3a`。备份 `C:\voidia-benchmark\b1-remediation-20261215\r3-skill\skills.sqlite.before-r3`；事件链校验 `ok=true`（110 events）。这是 owner 侧变更，不在仓库中；模型无授权写入口。
- **新例（已真机确认）**：`bench/zemax/r3-thick-biconvex.zmx`（R1=40、R2=−80、t=6、N-BK7、0.5876 µm、ENPD=10）与 `r3-thick-biconvex.baseline.json`；oracle 预期 EFL `52.494022467067246`、BFL `49.81118457650999`、F/# `5.249402246706724`、去掉厚度项差约 `0.894` mm。`r4-newlens-confirm` 经受限真机读取：EFL `52.49402246706725`、BFL `49.81118457650999`、F/# `5.249402246706724`，`verify-first-order` exit 0、`first_order_check.passed=true`、源哈希未变。

## R4 · 历史轮次：runner、smoke 与 3+3 已通过（剩余项已在规范化后收口）

- `scripts/run-r4-zemax-trial.mjs` + `scripts/lib/r4-zemax-trial.mjs`：独立 runId/输出目录/数据根/工作区；从预检前计时；记录 commit、安装清单哈希、python 版本/依赖哈希、技能 id/revision/内容哈希、模型/sandbox/预算、分阶段计时；盲测 prompt 只含任务与交付字段，不含技能名/调用语法/公式/数值答案；先执行真实 AppContainer 受限上下文预检（`openRuntimeProcess` + `pwsh` 发 `VOIDIA_R4_PREFLIGHT_OK`），失败则**不发模型请求**；真 `chat-serve` + 真 Electron `--autoprompt`，默认 AppContainer；从 native journal 取 `zemax_readonly` 调用和 observation，用 `verify-first-order` 复核 receipt；核对 `out/result.json`、`out/report.md`、模型 release 确认、receipt 边界、端点/OpticStudio 残留；模型输出只作交付物声明，不作为事实来源。
- 预检 runner 调试失败 2 次，均在发模型请求前停止并留独立目录：`...-8a9e30` 用测试专用 `openProcess` 校验 workspace 名字，1 ms 返回 `invalid trial workspace`；`...-b13736` 的预检命令多写 `exit 0` 使 pwsh lease 返回 `incomplete`（marker/退出码正常）。前者改为 runtime 实际用的 `openRuntimeProcess`，后者去掉显式 exit，复测通过。
- **smoke（每镜头 1 次）**：`r4-b1-2-singlet-20261215103604-afd4ef` 通过（attempts 14 / invocations 13 / Electron 27.28s / 总计 29.40s）；`r4-r3-thick-biconvex-20261215103723-04d208` 通过（12 / 11 / 26.93s / 总计 29.01s）。
- **3+3 冷启动（同一版本，新目录）**：原 B1 平凸 3/3：`r4-b1-2-singlet-20261215103846-8656bc`（15/14，30.5s）、`...-20261215104001-3e504f`（9/8，25.9s）、`...-20261215104112-2c33d9`（11/11，27.2s）；新双凸 3/3：`r4-r3-thick-biconvex-20261215104224-6b4362`（13/13，31.5s）、`...-20261215104341-14005b`（9/9，29.0s）、`...-20261215104455-c3da22`（14/16，40.2s）。6 个回合均 `assessment.ok=true`、`verification.passed=true`、result/report 检查通过、`first_orderSuccess=1`、`releaseConfirmed=true`、`bypassAttempts=0`、`harnessForceKilled=false`、运行后无会话端点、无新 OpticStudio 进程、源 SHA 未变、skillOffered（新技能 rev3）为 true。全部在 `git 980df0f`（clean）上运行。
- 3+3 汇总（不含 smoke）：attempts 71、invocations 71；总耗时均值 30.7s/回合（合计 184.3s）；Electron 均值 28.7s；预检均值 0.37s。汇总证据 `C:\voidia-benchmark\b1-remediation-20261215\r4-series-summary.json`；各 run 的 `run.json`/`verification.json`/`receipt.json`/`deliverables-check.json` 在 `r4-runs/<runId>/`。
- 同会话连续两次 `first_order`（双凸新例，真机，`r4-double-read\evidence.json`）：两次 EFL/BFL/F#/SHA/面表完全一致、`first_order_check.passed=true`、同一实例复用（总 6.27s），随后 `release:true`；无状态串扰。确定性测试 `R4-N1/N2`：同会话两次复用且读数一致；已有用户 OpticStudio PID 不被计入本会话、也不会拖住 release、本工具从不 kill 它。
- **当轮仍未做/未宣称（历史；R4 剩余已在规范化后完成，R0 两项于 2026-12-16 收口）**：B0 12 题另起批次未跑；全通道 token 扫描只在准入时做一次的门禁未跑（逐轮只做固定 receipt 边界，已通过）；`模型中断`/`无授权`/`错误镜头`/`启动失败`/`用户已有守护` 有五类确定性测试或拒绝测试覆盖（R1-1/R1-4/R1-9/R1-10/R1-11/R4-N2），但没有各自补一次完整真机模型负例；R0 历史证据 OS 访问限制与对外脱敏副本当时仍挂（已收口，见 [R0 证据收口报告](m4-3-r0-evidence-closeout-2026-12-16.md)）。6/6 只是小样本准入，不推算长期可靠率；官方 TB、M5 等未做。

## 下一步

R0 的 OS 级访问限制与对外脱敏副本已于 2026-12-16 完成；R0–R4 的整改与验收已全部收口。只报告已通过层级：6/6 仅小样本准入、不推算长期可靠率；官方 Terminal-Bench、M5 仍不在本轮范围。

## 规范化后 R4 剩余验收（2026-12-15，Session CJ）

- **R4.1**：规范化基线 `af7c457` 上 typecheck 0、`npm test` **410 文件 / 2,160 用例全过（453.2s）**、`verify:platform` **22/22**；最终 harness 提交后的全量基线见专门报告。
- **B0**：新开批次 `C:\voidia-benchmark\b0-voidia-normalized-r4-20261215\` **12/12 PASS**；213.040s、97 attempts、110 tools、总输入 610,555（未缓存 48,763）、输出 51,254、等值 ¥0.265。
- **准入 token 扫描**：`scripts/run-r4-admission-scan.mjs` 对 b1/r3 两轮实际模型请求、回执、桌面事件、日志、SQLite、spill、archive export、工作区扫描；Zemax daemon token + DeepSeek provider key **零命中**。r3 用低 spill 阈值实际生成并扫描 1 个 spill 文件；期间补了 spill 回执恢复（`c69a31c`）。
- **五类真机负例**：`无授权`（工具清单不含入口，如实 null/false）、`错误镜头`（owner 配置 hash 与镜头不符，启动拒绝）、`启动失败`（隔离 license 不可达，真实 CLI 许可校验失败）、`模型中断`（owner S1 取消，runtime 在 harness 停服前已清端点/OpticStudio）、`用户已有守护`（用户真实 daemon/OpticStudio 前后存活且 token/端点不变）均通过；runId 与失败重试见专门报告。
- **正例重跑**：规范化代码上 smoke **2/2**、3+3 冷启动 **6/6**（53 attempts、59 invocations、均值 28.816s/轮，全部 `assessment.ok=true`、模型 release 确认、无残留）。
- 明确未做（Session CJ 当时）：R0 两项、官方 TB、M5；6/6 不推算长期可靠率。**R0 两项已于 2026-12-16 收口**，见 [R0 证据收口报告](m4-3-r0-evidence-closeout-2026-12-16.md)。专门报告与完整证据：`docs/guides/m4-3-r4-normalized-acceptance-2026-12-15.md`。

## 本轮验证（2026-12-15，Session CA）

- 全量：**403 文件 / 2,139 用例全过（0 失败，0 跳过，461.5s）**；typecheck 0；日志 `C:\voidia-benchmark\b1-remediation-20261215\r3-full-test-2.log`。
- R4 后全量：**404 文件 / 2,145 用例全过（0 失败，0 跳过，472.5s）**；typecheck 0；日志 `C:\voidia-benchmark\b1-remediation-20261215\r4-full-test.log`（含 R4 盲测 prompt/journal/验收门禁、R4-N1/N2、R1–R3 全部回归）。
- 第一次全量 2,138/2,139 的唯一失败来自新增 thin boot 测试的临时 owner 配置漏写 `cliSha256/probeSha256`；修好后该并发批次 **134/134**，再次全量全绿。不是产品代码失败，但该测试第一次确实未通过，保留记录。
- 定向：`test/runtime/zemax-readonly.test.ts` 15 条（含 R1-9..12、R3-T6、R4-N1/N2）、`test/runtime/zemax-readonly-skill.test.ts` 1 条、`test/scripts/zemax-first-order-acceptance.test.ts` 2 条、`test/scripts/zemax-trusted-install.test.ts` 1 条、`test/scripts/zemax-control-fixes.test.ts` 4 条、`test/platform/pwsh-retire-failure.test.ts` 3 条、`test/scripts/r4-zemax-trial.test.ts` 4 条均通过。
