# M4-3 / B1 R0 · 历史证据治理收口（2026-12-16）

**结论：R0 剩余的「历史证据目录 OS 级访问限制」与「对外脱敏副本」已完成。** 原始证据根 `C:\voidia-benchmark\b1-optical-20261215\` 的 ACL 已锁定为仅 SYSTEM / Administrators / 本机 Administrator 可读，180 项逐项结构化读回通过；原始树 147 文件逐字节未变（治理前后同一 SHA256）；对外脱敏副本 `C:\voidia-benchmark\b1-optical-20261215-redacted-20261216\` 共 11 个文件，2 个历史临时 daemon token 值零命中、敏感形态零命中。R0–R4 整改与验收全部收口。

- 代码/测试提交：`c9ac3f4 feat(r0): lock historical evidence and export redacted summary`
- 相关报告：[整改实施进度](m4-3-b1-remediation-progress-2026-12-15.md)、[规范化后 R4 验收](m4-3-r4-normalized-acceptance-2026-12-15.md)
- 本轮仅动历史证据根的 ACL 与外部副本目录；未写回任何历史 SQLite / 哈希链 / 原始日志。

## 1. OS 级访问限制（已实测）

对象：`C:\voidia-benchmark\b1-optical-20261215\`（147 文件、32 子目录、根目录共 180 项；6,807,594 字节）。

| 检查 | 锁定前 | 锁定后 |
| --- | --- | --- |
| 继承 ACE 的条目 | 180 项全部继承 | 根目录断继承；其余 179 项仅继承新 ACE |
| 显式 / 受保护项 | 0 / 0 | 根 3 条显式 FullControl；子项无显式 ACE |
| 出现过的 SID | SYSTEM、Administrators、Users、Authenticated Users | SYSTEM `S-1-5-18`、Administrators `S-1-5-32-544`、本机 Administrator `S-1-5-21-2208430262-861293545-3923610261-500` |
| 规则 | Users 可读、Authenticated Users 可修改等 | 仅 3 个允许 SID 的 Allow FullControl（2032127），0 Deny、0 越界 SID |

- 手段：`icacls <root> /inheritance:r /grant:r "<3 个 SID>:(OI)(CI)F" /C /Q`；随后 PowerShell `Get-Acl` 的结构化 JSON 读回逐项判定（不信本地化文本）。锁前确认子项没有任何显式或受保护 ACL，因此只改根目录 DACL，子项自动继承新规则。
- 当前会话是 UAC 过滤令牌（Administrators 组为 deny-only），所以除 SYSTEM / Administrators 外必须显式授予当前 Administrator 用户 SID；这仍把 Users 与 Authenticated Users 从证据树完全移除。
- 自检：`auditAclLock(root)` → `ok=true`、`itemCount=180`、`rootProtected=true`、`problems=[]`；当前用户可读 `baseline.json`（读回验证）。
- 报告：`C:\voidia-benchmark\b1-r0-evidence-governance-20261216\acl-lock.json`；锁前快照 `acl-before.json`；锁前源树指纹 `source-tree-before.json`。
- 重复执行 `node scripts/restrict-b1-evidence-acl.mjs` 现在是只读幂等返回（`alreadyLocked: true`）。

## 2. 对外脱敏副本（已生成）

目录：`C:\voidia-benchmark\b1-optical-20261215-redacted-20261216\`

| 文件 | 内容 |
| --- | --- |
| `README.md` | 副本边界、不含内容说明、生成方式 |
| `summary.json` | 离线重放摘要（两轮计数、失败场景、原始缺失字段与计时缺口） |
| `acl-report.json` | 原始证据根 ACL 锁定校验结果（结构化读回） |
| `secret-scan.json` | 本副本的 token 扫描结果：已知 token 命中 0、模式命中 0、`ok:true` |
| `manifest.json` | 副本逐文件 sha256 / 字节数 + 原始证据树指纹 + 源树导出后指纹 |
| `artifacts/`（6 个） | `baseline.json`、`verification.json`、`run1-success/REPORT.md`、`run1-success/verification.json`、`run1-success/workspace/out/result.json`、`run1-success/workspace/out/report.md` 的脱敏副本 |

- 生成方式：`node scripts/export-b1-evidence-redacted.mjs --out=C:/voidia-benchmark/b1-optical-20261215-redacted-20261216 --replay-summary=C:/voidia-benchmark/b1-r0-evidence-governance-20261216/replay-check.json`。
- 已核实：原始 `native-sessions/*.sqlite` 的 observation receipt 中共有 **2 个不同的 64 字符临时 token 值**（只计数，不输出值）。它们原本出现在两轮 electron 日志、`electron-output.txt`、`electron.log` 及相关 SQLite 中。导出时只在内存中用这两个值做全文替换与零命中核对；导出文件共 11 个，全文扫描已知 token 命中 **0**、`token=`/`Bearer`/`x-api-key`/`api_key` 形态命中 **0**。`secret-scan.json` 写入时统计 10 个文件，`manifest.json` 写入后对全部 11 个文件复扫仍为 0。
- **未复制**原始 SQLite、原始日志、原始 `run.json` 到对外副本；它们仍在受限原始目录中只读保留。`artifacts/` 是白名单内的小型结论/交付文件，已走同一脱敏函数。
- 源树指纹（按路径排序，`sha256("<posix-rel>\0<bytes>\0<sha256>\n")`）：`bd21f4d41a0a7959d6ef4fe279d1ca6cc7ae9655fcd9f9d89ad7131e08a57283`；导出前后一致，147 文件 / 6,807,594 字节。`manifest.json.source.digestAfterExport` 与之相同。
- 导出拒绝写入源树内、拒绝覆盖已存在目录；异常会清理半成品目录。

## 3. 锁定后只读重放（已复算）

`node scripts/replay-b1-evidence.mjs --out=C:/voidia-benchmark/b1-r0-evidence-governance-20261216/replay-check.json` 在 ACL 锁定后成功读取原始树，复现：

| 指标 | run1-success | run2-attempt-limit |
| --- | ---: | ---: |
| attempts / invocations / observations | 28 / 31 / 31 | 32 / 42 / 42 |
| outcomes ok / error | 26 / 5 | 35 / 7 |
| pipe denials | 2 | 6 |
| 业务 `ok=false`（outcome=ok 但回执业务失败） | 3 | 7 |
| blocked / completed | 0 / 1 | 1（attempt limit）/ 0 |
| Electron / runner 秒 | 66.195 / 67.788 | 131.543 / 134.576 |
| 旧端点 `legacyEndpointReachable` | false | false |

仍显式标记旧 runner 缺失字段（`gitCommit`、`externalVersions`、`warmStartMs`、`skillsOffered`、`budget`、`effort`、`model`）与计时缺口（`preWarmStartedAt`、`warmStartMs`、`cleanupMs`）；四个失败现场保留（attempt1/2 `run.json` 同哈希 `0b6408c0…`，合计 758.6s）。旧端点两轮均 TCP 不可达，临时 token 已无法再调用；未发现 OpticStudio 进程残留（系统里仍在的 `ansyslmd` 是许可服务，非本轮 OpticStudio 实例）。

## 4. 代码与测试

- `scripts/lib/b1-evidence-governance.mjs`：`digestSourceTree` / `collectKnownTokens` / `inspectAclTree` / `auditAclLock` / `lockEvidenceAcl` / `createRedactedEvidenceExport` / `scanForSecrets`；`scripts/lib/b1-evidence-governance.d.mts` 类型声明。
- `scripts/restrict-b1-evidence-acl.mjs`：固定目标的历史证据 ACL 锁定与报告输出。
- `scripts/export-b1-evidence-redacted.mjs`：先审计 ACL 已锁，再生成脱敏摘要副本。
- `scripts/lib/b1-evidence.mjs`：`redactSecrets` 增加 `x-api-key` / `api_key` 赋值形态。
- 测试：`test/scripts/b1-evidence-governance.test.ts` 新增 **R0-T8**（临时目录真实 ACL 锁定与结构化读回）与 **R0-T9**（脱敏导出：已知 token 迁移、零命中、源树未变、拒绝覆盖/写进源目录）；`test/scripts/b1-optical-evidence.test.ts` 的 R0-T5 扩展 api_key 形态。定向 9/9 通过。

## 5. 边界 / 不宣称

- 本轮只治理 R0 指定的 `b1-optical-20261215` 证据根与新建的对外副本目录；其他 benchmark 目录（如 `b1-remediation-20261215`）不在本轮范围，未改其 ACL。
- 6/6 仍只是准入小样本，不推算长期可靠率；官方 Terminal-Bench、M5 仍未做（与 R0 无关，保持原口径）。
- 锁后任何历史文件哈希变化都会被 `sourceTreeDigest` 抓到；本轮实测前后都等于上面的同一指纹。

## 最终验证

- 代码提交 `c9ac3f4` 后 `npm test`：**412 文件 / 2,167 用例全过（0 失败，0 取消，0 跳过，443.4s）**（Tier 1 398 文件 / 2,088 用例 + Tier 2 14 文件 / 79 用例）；日志 `C:\voidia-benchmark\b1-r0-evidence-governance-20261216\r0-full-test.log`。
- `npm run typecheck`：0 errors。
- `npm run docs:check`：**files=148 · checked=368 · broken=0**。
- 定向：`test/scripts/b1-evidence-governance.test.ts` + `test/scripts/b1-optical-evidence.test.ts` **9/9** 通过（含 R0-T8/T9 新增）。
