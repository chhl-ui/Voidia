# VOIDIA M4-3 / B1 · Zemax 薄 CLI 技能 + 真实桌面光学任务（2026-12-15）

> **2026-12-15 整改后修订提示（历史报告）**：本报告的 B1 单例通过结论按原口径保留，但它验证的是已被替代的模型直调 `zemax-cli` 路径；其中 local 沙箱、宿主预启动守护、旧技能 ID 与旧 prompt 都只是当时现场，**不是当前做法**。整改后模型侧唯一入口是 owner 启用的 `zemax_readonly`，旧直调技能已 retired（新 active `sk-bc20604a-bf68-4c6e-a7fa-fb6cbb11c1f3` rev3）。当前状态、R1–R3 验收与尚未开始的 R4 见 [B1 整改实施进度](C:/voidia-system/docs/guides/m4-3-b1-remediation-progress-2026-12-15.md)；本报告不再更新其后的实测数字。

**结论：B1 轨道 1 通过（带运行前提）。** VOIDIA 技能库里已有一条 active 的 `zemax-cli` 技能；真实 Electron 回合里，模型只收到一道光学任务（没有给 CLI 路径），通过技能注入自己找到并调用 `C:\voidia-workspace\zemax_control\zemax-cli.cmd`，完成单透镜 EFL 双路径复核并写盘；独立验收 22 项检查全过，原始 `.zmx` 的 SHA256 未变，模型执行 `--json stop` 后守护进程、端点、OpticStudio 进程清干净。

**运行前提（必须写明）**：本轮是在 **local 工具沙箱 + 宿主预启动常驻 Zemax 守护** 下通过。VOIDIA 默认 AppContainer 读不到 `C:\Users\Administrator\.venvs\zemax-api`（CLI 的 venv）；local 沙箱内新起 pythonnet 守护会撞 `\\.\pipe\LOCAL\dotnet_*` 被拒。所以本轮把“启动常驻守护”放在桌面回合之外的宿主侧，模型侧验证的是“发现技能 → 调用 CLI → 读镜头 → 分析 → 复核 → 停守护”这一整链。要日常直接开箱用，还需 owner 预启动守护（或后续改沙箱读/进程策略）；本轮没有把这个 P0 边界伪装成已解决。

## 任务与验收

- **镜头**：OpticStudio 样例 `2- Singlet.zmx`（系统名 `45274 PCX`）只读拷贝到临时工作区 `data\2-Singlet.zmx`；原样例与拷贝 SHA256 均为 `94c5d369b207f36dde17c64cb81d2db058ec9d3024f6f46ecf37d8b3599e96ba`。
- **用户 prompt**：只给光学任务，不出现 `zemax-control`/`zemax-cli` 路径。要求：读 LDE 的设计波长、玻璃、两面半径、玻璃厚度；用 ZOS-API 报 EFL 与近轴工作 F/#；用 N-BK7 的给定 Sellmeier 系数与近轴矩阵独立复算 EFL；写 `out\result.json` 与 `out\report.md`；Stop 守护并回复数值。
- **真实链路**：隔离 `dataRoot`（只复制 `skills.sqlite`、`model-profile.json`；deepseek profile 自动 `VOIDIA_HARNESS_TIER=thin`）+ 临时 `VOIDIA_WORKSPACE` + `VOIDIA_SANDBOX_BACKEND=local` + 真 `chat-serve` 原生引擎 + 真 Electron `--autoprompt=…`。
- **独立验收**：`verification.json` 对 10 个必需字段、数值容差、`passed`、来源 SHA256 共 22 项检查，全 `true`。

## 真机结果（run1，成功）

| 项目 | 结果 |
| --- | --- |
| electron 退出 | 0，未超时 |
| 回合墙钟 | **66.2 s** |
| 工具调用 | **31 次**（pwsh 21、write 7、read 2、apply_patch 1）；工具 `isError=true` 2 次，自行修好后完成 |
| VOIDIA 技能注入 | 本轮 `skill.offered` 对目标技能 `sk-75e7…` 计 **1** 次；日志里没有读用户目录 `~/.agents/skills/zemax-cli` 的痕迹 |
| 调用 CLI | 日志含 18 行 `zemax-cli`（status → open → inspect LDE → run → stop） |
| 默认 `thin` | 是；`model-profile.json=deepseek`，未设 env tier |

核心输出（来自 `out\result.json`，已被独立脚本验收）：

| 量 | 模型结果 | 独立基准 |
| --- | ---: | ---: |
| `lens_name` | 45274 PCX | 45274 PCX |
| `design_wavelength_um` | 0.633 | 0.633 |
| `glass` | N-BK7 | N-BK7 |
| `n_bk7` | 1.5150823520020043 | 同 |
| `surface_1_radius_mm` | 51.68 | 51.68 |
| `glass_thickness_mm` | 2.5 | 2.5 |
| `efl_zemax_mm` | 100.333470558896 | 100.33347055889594 |
| `efl_sellmeier_mm` | 100.33347055889601 | 100.333470558896 |
| `abs_diff_mm` | 1.42e-14 | 阈值 0.01 |
| `passed` | true | true |

模型还把 `GetFirstOrderData()` 的五元组读对：`[EFL=100.333470558896, paraxialWorkingF#=8.36112254657466, realWorkingF#=8.32383222219031, imageHeight=0, mag=0]`，并发现 `lde.get_first_order_data()` 包装的 dict 键名错位（`focal_length` 其实是 F/#，`entrance_pupil_diameter` 其实是 real F/#）。它没有报 `save`、没有改源文件；复核完 `--json stop`，`zemaxEndpointAfterModel=false`，无 OpticStudio 进程残留。

## 为此做了什么改动

### 1. VOIDIA 技能库（生产 `C:\voidia-data\skills.sqlite`）

- 当前 active：`sk-cfeffeec-b8d6-47d6-bb3b-3c95b08e54ae` · revision 3 · `phase=active`
  - 标题：`用 zemax-cli 常驻 ZOS-API 守护读取镜头并复核第一阶光学量`
  - 含：`--json` 必须放子命令前；start/open/inspect/run/stop；禁止写 Samples/Program Files、禁止 `taskkill /im OpticStudio.exe`；`GetFirstOrderData()` tuple 位序与 `get_first_order_data()` 错键坑；Sellmeier+近轴矩阵第二路径；**AppContainer 读不到 venv / local 下 .NET pipe 被拒，需宿主预启动守护** 的排障边界。
- B1 真机成功用的是前一个 active 版本 `sk-75e77c85-3730-4753-8ec8-b099f1757e13` **rev3**（现场 data-root 为证；内容相同，少最后补充的沙箱边界）。验证通过后，我事后追记评估到 rev4、将它 retire 时 rev5，并用同内容 + 补入边界的新版接管 active。sourceRefs 指到 `C:\voidia-benchmark\b1-optical-20261215\verification.json`。另有一次只影响 `sourceRefs` 笔误的 retired 记录 `sk-5dab…`，未使用。
- 备份：`C:\voidia-benchmark\b1-optical-20261215\skills.sqlite.before`。

### 2. thin 仍注入 active 技能（`src/runtime/boot/compaction-and-injectors.ts`）

thin 仍隐藏技能管理工具、不发 meta/emotion/intent 教学链，但 **active 技能是已采用的经验，不再是教学脚手架**；删除 `isThinTier ||` 对 `skillInjection` 的旁路。这样默认 deepseek→thin 也能“自己发现”技能库内容，而不必打开技能管理工具。B1 run1 的 `skill.offered` 就是生效证据。

### 3. 让 `zemax-cli` 客户端成为纯 HTTP 客户端（`C:\voidia-workspace\zemax_control\cli.py`）

`cli.py` 原来 `from zemax_control.daemon import …` 会触发包 `__init__ → connection → clr/pythonnet`，在受限 local 沙箱里访问 `\\.\pipe\LOCAL\dotnet_*` 被拒，连 `status` 都起不来。现在把默认端点常量直接写在 `cli.py`，不再导入包；HTTP RPC 只靠 urllib。备份 `zemax-cli.py.before-sandbox-lazy`；验证：local 沙箱里 `--json start` 返回 `reused:true`、`--json status` 返回 connected（守护须由宿主预启动）。
> 该文件在 `C:\voidia-workspace`（非本仓 git），不是 `voidia-system` 的提交；改动是本轮 B1 实测所需的最小补丁。

### 4. B1 真机驱动（`scripts/run-b1-optical-pilot.mjs`）

- 建隔离 dataRoot（复制 skills/model-profile + `voidia.config.json` local/toolchainPaths）；
- **宿主侧预启动** `zemax-cli --json start --mode standalone --idle-timeout 1800`；
- 起真 `chat-serve`，等 `owner-v2.endpoint`；
- 用真 Electron `--autoprompt=<光学任务>`，等待 turn-end，记录 log/run.json；
- owner 协议停 server，确认端点清零；若模型没停守护，runner 会 `--json stop` 并在 run.json 标 `zemaxStoppedByHarness`。
- 这是试验/验收脚本，不进产品启动路径。

### 5. 环境权限（不是产品改动）

首次用 AppContainer 试 B1 时，VOIDIA 给 `C:\voidia-workspace` 写入了 package allow ACE；后续 localToken 的 ACL readback 失败。按 `diagnose-windows-sandbox-acl` 脚本（`-Path C:\voidia-workspace\zemax_control\zemax-cli.cmd -AllowRoot C:\voidia-workspace`）做了带备份的 ACL 修复：只移除了 4 个 AppContainer package allow ACE，验证 3 个对象通过，未动 deny/其他人 ACE。报告在 `acl-repair\acl-report-*.jsonl`，备份与回滚脚本在 `acl-repair\acl-backup-4b90fb7f77f04376b309221d54cfa55f.json(.ps1)`。当前 `C:\voidia-workspace` 的 ACL 中已无 package SID，正常用户读仍在。该修复是**因本轮首次 AppContainer 试验产生的现场**；不是 B1 目标本身的改动。

## 失败与边界证据（没有算作通过）

| 尝试 | 结果 | 原因 |
| --- | --- | --- |
| attempt1 · AppContainer | 未过，attempt limit | AppContainer 读不到 `C:\Users\Administrator\.venvs\zemax-api\Scripts\python.exe`，`zemax-cli.cmd` 的 VENV_PY 变为不存在后落 `python`（PATH 中无）；模型随后手写 ZOS-API 并 Start-Process OpticStudio；`pwsh` retire 时 profile 删除失败污染后续工具。已按 PID 精准清掉其拉起的实例，未用 `/im`。 |
| attempt2 · local + `C:\voidia-workspace` | 未过 | `ACL readback failed: C:\voidia-workspace`（attempt1 留下的 package ACE）；随后做 ACL 修复。 |
| attempt3 · local + TEMP 工作区 | 未过 | 模型仍读不到 `C:\voidia-workspace\zemax_control\zemax-cli.cmd`（同一 ACL 问题，修复前）。 |
| attempt4 · ACL 修复后 | 未过 | `cli.py` 导包触发 pythonnet/.NET pipe 拒绝；后续改为纯 HTTP。 |
| **attempt5 / run1 · 最终成功** | **PASS** | 宿主预启动守护；模型用纯 HTTP CLI；22/22 验收 true。 |
| run2 · 复跑（用补边界的最终 active 技能） | 未过，attempt limit（step 32） | 模型写 `probe_firstorder.py` 直接 `GetSurfaceAt(i).Radius` 撞 `NullReferenceException`，在 32 次尝试内没改成 wrapper 调用；不是 CLI/守护不可用，非本轮通过证据。**B1 只声称 1 次成功真实回合，不是稳定复现率。** |

**未做**：没有把 AppContainer 的 venv 读取问题修成可自动启动（需要产品沙箱/读取白名单决策）；没有提高 B1 runner 的 attempt 上限后重试；没有 B2/B3；没有 DSH 重跑；没有把 B1 说成官方 Terminal-Bench。

## 验证与提交

- `npm run typecheck` 0。
- 全量 `npm test`：**395 文件 / 2,105 用例全过（0 失败），448.8s**（Session BZ 复跑，含 thin 保留 active 技能注入回归）。
- B1 独立验收：`verification.json` 22/22；`run1-success\workspace\out\result.json` 与 report 为模型产物；`run1-success\run.json` 为成功回合；`run2-attempt-limit\` 为失败复跑现场；`attempt1..4` 为排障现场。
- 代码（`voidia-system`）：见本轮 fix commit；docs 单独 commit。`cli.py` 外部补丁与 skills.sqlite 数据变更不在 git 中，已留备份/报告。

## 产物

- 成功回合：`C:\voidia-benchmark\b1-optical-20261215\run1-success\`（workspace/out/result.json、report.md、run.json、electron.log、data-root）
- 根目录 `run.json`/`electron.log`/`verification.json` 是同一次 run1 成功证据；`run2-attempt-limit\` 为失败复跑。
- `baseline.json`：独立基准（λ=0.633、n=1.515082352002、EFL=100.333470558896mm、SHA256）
- `acl-repair\`、`attempt1-appcontainer\`、`attempt2-local-root-acl-fail\`、`attempt3-local-acl-fail\`、`attempt4-local-dotnet-pipe-fail\`
- 技能：生产库当前 active `sk-cfeffeec-b8d6-47d6-bb3b-3c95b08e54ae` rev3；成功回合使用 `sk-75e77c85-3730-4753-8ec8-b099f1757e13` rev3（现场；事后评估升 rev4，现已 retired）。

## 后续复盘

暴露问题的优先级、证据链与修复顺序见 [B1 复盘](m4-3-b1-postmortem-2026-12-15.md)。
