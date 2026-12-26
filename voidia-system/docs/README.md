# `docs/` 文档总索引

> `docs/` 顶层仅保留当前活跃的架构/模块设计稿与总账本（26 篇）；早期已闭环的阶段性调研、V1 单项验收单、一次性审计报告与历史调优日志已统一归档至 [`archive/`](archive/)。

---

## 1. 上位规范（`docs/reference/`）

- [`reference/PRTS-PROJECT-CHARTER-2026-10-09.md`](reference/PRTS-PROJECT-CHARTER-2026-10-09.md) — 项目章程：产品目标、C01–C12 能力表、A01–A12 首版验收判据、七条产品行为原则
- [`reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md`](reference/PRTS-ARCHITECTURE-REQUIREMENTS-2026-10-29.md) — 架构需求：§4 受保护核心与插件分级、§5 四方向、§7 V1-01–V1-18 首版范围
- [原生引擎过渡附录](reference/PRTS-NATIVE-ENGINE-TRANSITION-2026-12-12.md) — Step 1 至 Step 3 隔离范围和 §4.1、§4.4 的目标设计

## 2. 工程操作指南（`docs/guides/`）

- [Native Engine v2 · Step 1 隔离验收](guides/native-engine-step1.md) — G01–G08、AB9、DSH 对照、故障恢复、记忆压缩、分支授权与预算
- [Native Engine v2 · Step 2 执行与迁移试验](guides/native-engine-step2.md) — G09、G10、原生平台和管道、双 E10、备份及删除水位
- [Native Engine v2 · Step 3 首轮对照](guides/native-engine-step3.md) — G11 科研与日常脚本配对，G12 样本索引，G13 工程证据和发布缺口
- [Native Engine v2 · Step 3 双提供方实测与 G13 演练](guides/native-engine-step3-local.md) — Strata 与 DeepSeek 官方工具流、G11 双提供方真机交付、GAIA 离线只读与计算对照、原生前缀复用与 G13 无付费切换/回退演练
- [Native Engine v2 · Step 4 Owner Protocol v2 与 G14 验收](guides/native-engine-step4-owner-v2.md) — 版本化握手、持久 `event_seq` 并发回放、权限空洞与游标过期快照、慢客户端背压隔离、独立停止与 Owner v1 兼容回归
- [第一决定 · 默认引擎切换至 Native 运行与回退指南](guides/native-engine-default-switch.md) — `VOIDIA_ENGINE` 默认 `'native'`、零 `@deepseek-ai/*` 运行时加载、原生会话隔离与 `VOIDIA_ENGINE=dsh` 一键回退
- [`guides/sandbox-and-owner-channel.md`](guides/sandbox-and-owner-channel.md) — AppContainer 沙箱（U3 / K2b）、`.git` 只读保护、`pwsh.exe` 迁移、所有者命名管道与 E10 验收边界
- [`guides/wiring-and-runtime.md`](guides/wiring-and-runtime.md) — 工具面、K1/K2a 接线、费用/探活/压缩预算、本地模型、模块耦合、K6 集成与探索引擎（Stage E0–E3）约束
- [Agent 编排协作：专才编队共享黑板与依赖波次](guides/agent-orchestration-collaboration-2026-12-19.md) — `voidia_fanout` team 持久记录、fanout 成员共享黑板/污点、`dependsOn` 拓扑波次与上游交接、失败/skipped 与盲验读隔离
- [Windows 电脑操作](guides/windows-computer-use.md) — 安装与验证 CUA rc.4、主会话逐次审批、控件树与截图、窗口输入和隐私边界
- [联网与检索](guides/web-access.md) — 免 Key 搜索、直读正文、Firecrawl 与学术检索的出站域名、授权、取消和桌面状态边界
- [Native 插件使用指南](guides/native-plugins.md) — 管理 11 组内置工具，组合 CLI / MCP / Skill 功能包，以及导入、测试、审批、停用和重新送审纯计算扩展
- [`guides/architecture-weight-profile.md`](guides/architecture-weight-profile.md) — 整体架构“重量”分布基线（双仓 LOC、SQLite 体积、Tier 0/3 上下文税、本机单卡并发上限与可复现重采样命令）
- [`guides/prts-normalization-baseline-2026-12-15.md`](guides/prts-normalization-baseline-2026-12-15.md) — Voidia 规范化基线与清理队列（当前体量、重复 helper 第一批清理、文档链接/大文件/测试夹具分批原则）
- [`guides/m5-3-research-lineage-and-living-kb-2026-12-16.md`](guides/m5-3-research-lineage-and-living-kb-2026-12-16.md) — M5-3 科研血缘阶段化/失效传播/隔离重算数值 diff 与活知识库版本演进/冲突标注/撤回传播
- [`guides/m4-b3-trial-instrumentation-2026-12-16.md`](guides/m4-b3-trial-instrumentation-2026-12-16.md) — B3 M4 14 天试用仪表：起算标记/基线快照、任务质量/工具频次/记忆漏检/接力分叉/Charter 与 A12 只读报表
- [`guides/m4-stage0-trial-readiness-2026-12-22.md`](guides/m4-stage0-trial-readiness-2026-12-22.md) — 第 0 阶段试用准备：截止时点回放与计数、证据定位、工具面/隔离验证、桌面交付演练与起算记录草案

## 3. 账本、挂账与归档

- [`PENDING-2026-11-05.md`](PENDING-2026-11-05.md) — 首版待验收项详细判据与恢复命令
- [`external-reference-research.md`](external-reference-research.md) — 外部参考库规范与归档项目清单
- [`archive/todo-closed-2026-11.md`](archive/todo-closed-2026-11.md) — 2026-11 月度已闭环历史项、G2 缺口闭环、DSH 升级记录与 env 守卫审计详录
- [`archive/strata-tuning-log-2026-12.md`](archive/strata-tuning-log-2026-12.md) — 2026-12-05 Strata 512K (Qwen4-35B-A3B) 全量 A/B 调优与淘汰记录
- `docs/handoffs/`（本地 `.gitignore` 排除，不进仓库）— 近期会话交接记录 `HANDOFF-YYYYMMDD-session-<字母>.md`

## 4. 活跃架构与模块设计（`docs/` 顶层）

- [`design-rsi-multi-agent-2026-12-04.md`](design-rsi-multi-agent-2026-12-04.md) — RSI 与多 Agent 能力增强（异构路由、`voidia_fanout`、零泄漏轨迹采集与玻璃盒 UI）
- [`design-long-task-exploration-2026-11-26.md`](design-long-task-exploration-2026-11-26.md) — 长任务扩散探索与协作架构（Stage E0–E3：共享黑板、worktree 隔离、Clean-Room 盲验、活体引导）
- [`design-rsi-closed-loop-2026-11-26.md`](design-rsi-closed-loop-2026-11-26.md) — Non-Parametric RSI（Stage 0–3）闭环设计：EpisodeStore、MetaAssetGraph、PolicyBundle 与双池 Pareto 门禁
- [`design-t2bc-deliverables-and-research-2026-11-24.md`](design-t2bc-deliverables-and-research-2026-11-24.md) — T2-b 科研双场景盲验（A04）与 T2-c 日常文档结构校验（A05）
- [`design-kb-citation-2026-11-23.md`](design-kb-citation-2026-11-23.md) — T2-a 外部静态知识库（页段级引用、外部污点、A02）
- [`design-t1a-write-path-cards-2026-11-24.md`](design-t1a-write-path-cards-2026-11-24.md) — T1-a 写入侧会话心智卡蒸馏（复用 `mem_facts` 槽位与配额门禁）
- [`design-unbounded-context-2026-11-14.md`](design-unbounded-context-2026-11-14.md) — 无限上下文设计稿与 P1/P2 检索/摘要/向量负正结果实录
- [`design-memory-v1.md`](design-memory-v1.md) — 长期记忆 V1 模块总设计（DDL、巩固、检索与生命周期）
- [`design-memory-forget.md`](design-memory-forget.md) — 记忆所有者删除与纠正（P0-2a 级联规则）
- [`design-intent-memory-v1-14.md`](design-intent-memory-v1-14.md) — V1-14 前瞻记忆与意图队列设计
- [`design-superagent-fusion.md`](design-superagent-fusion.md) — 超级代理融合设计（子任务、分派器、任务提醒）
- [`design-session-identity.md`](design-session-identity.md) — 会话身份注册、释放与权限作用域隔离
- [`design-switch-session.md`](design-switch-session.md) — `/switch` 会话切换设计
- [`design-tool-output-spill.md`](design-tool-output-spill.md) — 工具输出卸载（spill）与多尺度回读设计
- [`design-net-policy.md`](design-net-policy.md) — 出境网络（`net:`）授权与防火墙策略
- [`design-archive-v1-12.md`](design-archive-v1-12.md) — V1-12 数据导出与归档校验设计
- [`task-entry-design.md`](task-entry-design.md) — 任务入口与账本工具层设计
- [`cross-module-contract.md`](cross-module-contract.md) — 跨模块隔离与调用契约
- [`context-assembly-status.md`](context-assembly-status.md) — 上下文装配状态与注入链清点
- [`u3-key-read-isolation.md`](u3-key-read-isolation.md) — U3 密钥读隔离四路径证伪与 AppContainer 方案
- [`harness-sandbox-comparison.md`](harness-sandbox-comparison.md) — 六家 Agent 沙箱方案横向对比
- [`strata-crash-rootcause-2026-11-14.md`](strata-crash-rootcause-2026-11-14.md) — `0x116` 蓝屏七轮归因与 PCIe Gen4 Riser 物理链路定案
- [`persona/priestess/`](persona/priestess/core.txt) — 人格与情感核心设定材料

## 5. 历史归档（`docs/archive/`）

- **README 实测基线历史**：[`archive/readme-baseline-history-2026-12-15.md`](archive/readme-baseline-history-2026-12-15.md) — 规范化前 README 的整节实测基线（含各轮 Session 历史数字）；当前基线只在仓库根 README。
- **记忆、检索与生态调研（19 篇）**：[`memory-eval-inventory-2026-11-14.md`](archive/memory-eval-inventory-2026-11-14.md) · [`memory-recall-criteria-retest-2026-11-03.md`](archive/memory-recall-criteria-retest-2026-11-03.md) · [`memory-landscape.md`](archive/memory-landscape.md) · [`memory-landscape-graphiti-hipporag-2026-11-02.md`](archive/memory-landscape-graphiti-hipporag-2026-11-02.md) · [`memory-roadmap-2026-11-02.md`](archive/memory-roadmap-2026-11-02.md) · [`memory-hybrid-productization-plan-2026-11-02.md`](archive/memory-hybrid-productization-plan-2026-11-02.md) · [`memory-call-site-2026-11-02.md`](archive/memory-call-site-2026-11-02.md) · [`memory-lifecycle-2026-11-02.md`](archive/memory-lifecycle-2026-11-02.md) · [`memory-consolidation-wave2-2026-11-02.md`](archive/memory-consolidation-wave2-2026-11-02.md) · [`memory-injection-e2e-2026-11-02.md`](archive/memory-injection-e2e-2026-11-02.md) · [`memory-profile-wave3-30q-2026-11-02.md`](archive/memory-profile-wave3-30q-2026-11-02.md) · [`memory-recall-2026-11-02.md`](archive/memory-recall-2026-11-02.md) · [`memory-recall-weighted-gated-2026-11-02.md`](archive/memory-recall-weighted-gated-2026-11-02.md) · [`memory-rerank-2026-11-02.md`](archive/memory-rerank-2026-11-02.md) · [`memory-spread-activation-2026-11-02.md`](archive/memory-spread-activation-2026-11-02.md) · [`memory-vector-retrieval-2026-11-02.md`](archive/memory-vector-retrieval-2026-11-02.md) · [`vector-rerank-negative-result-2026-11-05.md`](archive/vector-rerank-negative-result-2026-11-05.md) · [`a5-embedding-backend-2026-11-05.md`](archive/a5-embedding-backend-2026-11-05.md) · [`context-and-persona-landscape.md`](archive/context-and-persona-landscape.md)
- **首版 V1 单项验收与场景实录（11 篇）**：[`v1-01-plugin-acceptance-2026-11-05.md`](archive/v1-01-plugin-acceptance-2026-11-05.md) · [`v1-02-independence-acceptance-2026-11-05.md`](archive/v1-02-independence-acceptance-2026-11-05.md) · [`v1-02-second-provider-strata-2026-11-05.md`](archive/v1-02-second-provider-strata-2026-11-05.md) · [`v1-04-05-persona-emotion-sources-2026-11-05.md`](archive/v1-04-05-persona-emotion-sources-2026-11-05.md) · [`v1-05-scenario-run-2026-11-05.md`](archive/v1-05-scenario-run-2026-11-05.md) · [`prompt-priestess-persona-2026-11-05.md`](archive/prompt-priestess-persona-2026-11-05.md) · [`v1-10-real-tasks-2026-11-09.md`](archive/v1-10-real-tasks-2026-11-09.md) · [`real-tasks-2026-11-14.md`](archive/real-tasks-2026-11-14.md) · [`v1-12-archive-verify-2026-11-05.md`](archive/v1-12-archive-verify-2026-11-05.md) · [`v1-18-host-vs-self-2026-11-05.md`](archive/v1-18-host-vs-self-2026-11-05.md) · [`u5-uncertain-assessment.md`](archive/u5-uncertain-assessment.md)
- **后端集成与一次性交叉审计（6 篇）**：[`strata-local-integration-2026-11-14.md`](archive/strata-local-integration-2026-11-14.md) · [`context-compaction-audit-2026-11-14.md`](archive/context-compaction-audit-2026-11-14.md) · [`k2b-exec-boundary-design-2026-11-05.md`](archive/k2b-exec-boundary-design-2026-11-05.md) · [`dead-exports-2026-11-14.md`](archive/dead-exports-2026-11-14.md) · [`orphan-commit-2026-11-14.md`](archive/orphan-commit-2026-11-14.md) · [`stale-crossrefs-2026-11-14.md`](archive/stale-crossrefs-2026-11-14.md)
