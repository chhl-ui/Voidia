# M4-3 / B1 复盘：暴露的问题（2026-12-15）

> **2026-12-15 整改后修订提示（历史复盘）**：本复盘保留当时发现的问题与原始事实。原 P0-1/P0-2 中“模型在沙箱内直调 CLI”的路径已由 R1–R3 替代：模型只调用 owner 启用的宿主工具 `zemax_readonly`，不再在 pwsh 里调 `zemax-cli`、写 Python 探测或自起 OpticStudio；旧直调技能已 retired。**这不是修好了 AppContainer 读 venv**——旧通用 CLI 仍留给用户，VOIDIA 专用路径已隔离。当前状态与 R4 挂账见 [B1 整改实施进度](C:/voidia-system/docs/guides/m4-3-b1-remediation-progress-2026-12-15.md)。
>
> **2026-12-15 后续定位**：本页 P0-4 / “已核实·推断·未知”中 `Start-Process OpticStudio` 的 cleanup unknown 当时未单变量复现；后续已复现、取得 HRESULT 并定位根因，且验证 `05b8970`/`d9a7290` 修复。见 [Start-Process OpticStudio 原始故障定位](m4-3-start-process-opticstudio-rootcause-2026-12-15.md)。本页历史状态不改写。

**结论先说**：B1 是一次**有真实价值的可行性证明**——模型确实能在 thin 下通过 VOIDIA 技能发现并调用 `zemax-cli`，数值也经独立复核。但它是一次**带运行前提的条件性通过**，不是“VOIDIA 默认设置下已可日常用 Zemax”。复盘把“模型已走通的部分”和“环境/产品暴露的问题”分开，避免把 `B1 PASS` 扩大解释。

## 证据时间线（已核实）

- 成功 run1：真 Electron `--autoprompt`，66.2 s（完整 runner 计时 67.8 s），31 次工具调用，目标 skill `skill.offered ×1`，模型产物 `out\result.json` / `out\report.md`；22/22 验收 true。
- 环境排障失败 4 次（Electron 回合墙钟约 194.8 / 194.8 / 233.0 / 136.0 s，合计约 12.6 分钟；不含调试时间和人工查看时间），均到 attempt limit 或工具整体失效。
- 环境修好后复跑 run2：134.6 s，32 步 attempt limit（模型自己的 ZOS 探针 `GetSurfaceAt(i).Radius` → `NullReferenceException`）；未通过。不是因为 CLI 又被锁，也不是数值不对。
- run1 成功时使用的是技能前版 `sk-75e77c85-…` **rev3**（现场 data-root 为证）；事后追记评估才到 rev4、retire 时 rev5；之后为了补入沙箱边界，新建当前 active `sk-cfeffeec-…` rev3。**当前 active 的字节内容没有完整重跑通过过**（它比验证版多一段边界文本）。

## P0 · 影响“能不能交付使用”的问题

### P0-1 默认 AppContainer 下 `zemax-cli.cmd` 根本跑不起来

- 事实：AppContainer 里 `Test-Path C:\Users\Administrator\.venvs\zemax-api\Scripts\python.exe` 得到 Access denied；`zemax-cli.cmd` 的 `if exist "%VENV_PY%"` 因此为假，落入 `python`，而受限 PATH 没有 `python` → `'python' 不是内部或外部命令`。
- 影响：B1 这条“模型自己发现并调通”的链路在**桌面默认后端**下不可用；这不是模型没找到技能，而是模型找到后执行环境不让运行。
- 状态：**未修**。B1 采用 local 沙箱绕开；AppContainer 读 venv 仍是开放问题。

### P0-2 local 兜底不是可交付的生产方案（安全 + 起不了 daemon）

- 事实 1：`chat-serve` 自己打印 `沙箱后端 local：没有读隔离——模型 shell 可读数据根 …（含 secrets/ 下的密钥文件）`。本轮用的是隔离 dataRoot（其中无 `secrets/`，未泄露实际密钥），但这说明不能把 local 当生产默认；换到正式 dataRoot 就是实际暴露面。
- 事实 2：local 受限令牌里，新起 pythonnet 守护会被 `Access to the path '\\.\pipe\LOCAL\dotnet_…' is denied` 拒绝；`zemax-cli.cmd` 在引包时也会触发同一问题（已通过把 `cli.py` 改纯 HTTP 消除客户端侧；但 daemon 自身仍需宿主预启动）。
- 影响：成功靠的是 **local + 宿主预启动 daemon**，不是产品自身能启动的完整路径。这是本轮 `B1 PASS` 最大的限定条件。
- 状态：**部分绕开，未解决**。需要产品级决定：给 AppContainer 开放 CLI 所需读/执行路径，或把常驻守护做成 owner 侧服务 + 对沙箱暴露最小 RPC；不能长期依赖“用户手动起进程 + 关掉读隔离”。

### P0-3 AppContainer 留下的 package ACE 会污染后续 local 工作区（跨后端状态不干净）

- 事实：attempt1 用 AppContainer 跑过 `C:\voidia-workspace` 后，该目录多出 4 个 `S-1-15-2-*` package allow ACE；随后同样的 local 调用报 `ACL readback failed: C:\voidia-workspace`；用 `diagnose-windows-sandbox-acl.ps1` 在备份后移除 4 个 package ACE，重新验证 local 沙箱能读 CLI，随后 B1 run1 成功。
- 影响：不只是 Zemax 问题——用户在 appcontainer↔local 之间切换、或 appcontainer 运行中断后，可能再次撞到同类 ACL readback 空白/权限报错；排查成本高（我们为此花了 2 次失败尝试）。
- 状态：**环境已修**（备份与回滚脚本在 `b1-optical-20261215\acl-repair\`，未手工动 deny/其他 ACE）。VOIDIA 是否应该在 appcontainer 结束后主动清理自己加的 ACE，是待定的产品修复。

### P0-4 模型在“工具不可用”时会自行升级为手写 ZOS-API / 启动 OpticStudio

- 事实：attempt1 中 CLI 失败后，模型写 PowerShell 读 ZOSAPI.dll、用 `Start-Process OpticStudio.exe` 启动 GUI；下一次 `pwsh` 的 shell retire 报 `cleanup unknown: delete profile VOIDIA.Trial.407…`，随后同 profile 的所有工具调用都失败。之后模型继续猜路径/枚举进程，直到 attempt limit。
- 影响：一次环境错误会滚成一整回合工具污染（同一 shell 的 rejected retire promise 被重复 await），并可能留下受控子进程/占用 profile；这比“工具返回一条 isError 后停止”更糟。
- 状态：skill 已加“先让宿主预启动，不要自己起 OpticStudio”的边界；**harness 层面的失败隔离/首个错误提示没有改**。严格说 cleanup unknown 的精确根因只有日志时间相关性，未做单变量复现；但“Start-Process 后在同一个 profile 下清理失败”的证据链很强。

## P1 · 影响测量有效性与回归保障的问题

### P1-1 B0 thin 数据是在“没有 active skill 注入”的 thin 下测的

- 事实：Session BY 两次 thin 跑时 `compaction-and-injectors.ts` 里是 `isThinTier || skills === undefined ? undefined : attachContextInject…`，即 thin **关闭**了技能注入；B1 为了“能发现技能”改成 thin 仍注入 active 技能。
- 影响：BY 的 thin 结论（尝试 98.5 vs guided133、工具112 vs147、总输入643k vs1.143M）测的是“纯收窄工具面、无技能提示”的版本；当前代码多了 active 技能注入，严格来说不是同一个被测量。B0 题集未必命中旧技能，但不能用未复测来断言影响可忽略。
- 状态：**不打算假装没变**。要么补一次 B0 thin 复测确认数字/通过率不变，要么在 README/B0 报告里把 BY 的 thin 数字标注成“技能注入恢复前”。本轮没有复跑 B0。

### P1-2 新改动没有单元/集成回归

- 事实：`compaction-and-injectors.ts` 的 thin 技能注入开关只靠 B1 真机 run1 的 `skill.offered` 事件验证；全量 395/2105 全过并没有一条测试会在“thin + active skill”组合下失败。
- 影响：以后有人再把 `isThinTier` 加回该分支，测试不会报警；这类注入开关是纯接线，容易被重构误改。
- 状态：缺口，未加测试。

### P1-3 技能变更时序和版本可追溯性差

- 事实：成功 run1 用 `sk-75e7…` **rev3**（事后评估升 rev4，随后 retire 时 rev5）；随后 retire 旧版，新建当前 active `sk-cfeffeec…` rev3，新增沙箱边界内容。当前 active 没完整重跑；run2 又因模型 NRE 没通过。
- 影响：说“当前技能已验收”不严谨；严格只能说“其前版 rev3 已验证；当前版只增加了边界说明，未取得独立通过样本”。技能库同时还留下 2 条 retired（另有 sourceRefs 笔误的一次）与多条 evaluation，后续看榜会混淆。
- 状态：已如实写入 B1 报告；但若要声称 active 版本稳定，还需再跑或恢复验证版。

### P1-4 B1 只有 1 次成功 / 1 次失败，不能宣称稳定

- 事实：环境修复后 2 次尝试，run1 PASS，run2 attempt limit；run2 的失败是模型写探针调用原始 `GetSurfaceAt(i).Radius` 得到 `NullReferenceException`，不是 CLI RPC 故障。B1 runner 没有像 B0 runner 那样设 `engine.maxAttempts=64`（默认32），run2 恰在32步耗尽。
- 影响：目前只能证明“可走通”，不能证明“可重复”。如果要在 14 天试用中把 Zemax 作为主力薄 CLI，得复测到底层 API 用法是否稳、默认尝试预算是否该对齐 B0 的64。

### P1-5 原生工具的既有缺陷没有被修，只做了文档规避

- `system.lde.get_first_order_data()` 的 dict 键名错位：实际 `focal_length` 装的是 paraxial working F/#、`entrance_pupil_diameter` 装的是 real working F/#；正确顺序由原始 `GetFirstOrderData()` tuple 给出 `[EFL, paraxialWorkF#, realWorkF#, imageHeight, magnification]`。B1 靠技能里的提醒绕过，其他不用该技能的脚本仍会误读。
- 用户级 `C:\Users\Administrator\.agents\skills\zemax-cli\SKILL.md` 的示例把 `--json` 放子命令后面（argparse 实际只接受全局 `--json` 在前）；本轮 VOIDIA 新技能写对了，但旧 agent skill 文件未改。
- `zemax-cli.cmd` 找不到 venv 时静默 fallback 到 `python`，给出的是“找不到 python”而不是“venv 被沙箱拒绝”，把根因掩盖了。
- 状态：均未改代码，只在 VOIDIA 技能中记述。外部 `cli.py` 的纯 HTTP 补丁不在 git（只在 `C:\voidia-workspace` + 备份）。

### P1-6 前置预检缺失，排障全花在真实模型回合上

- 事实：我们没有先在同一受限沙箱里做 `zemax-cli.cmd --json status` 的一次 smoke；而是让模型连跑 4 次完整 Electron 回合才逐步发现 venv→ACL→.NET pipe。四个失败回合合计约 12.6 分钟，还未算人工诊断时间。
- 影响：这类“环境不满足”本可在 10 秒预检发现；以后应先跑 confined smoke，再开模型回合。B1 runner 现已包含预启动，但没包含“preflight callback 证明沙箱内 CLI 可读/可请求”的断言。

## 已核实 / 推断 / 未知

- **已核实**：Access denied 文本；AppContainer 下 cli 落 `python` 失败；local 无读隔离日志；ACL 4 个 package ACE 与修复后读成功；local 下 pythonnet `.NET pipe` 拒绝；改纯 HTTP + 预启动后 run1 的 22/22 验收；B0 runner 用 local；run2 的 NRE+attempt limit 日志。
- **推断（因果链强但未单变量复现）**：`Start-Process OpticStudio` 使 AppContainer profile 无法删除并 poison 该 shell；ACL package ACE 使 localToken `verifyEntry` 失败（修复后恢复，但未做隔离 A/B）。
- **未知**：恢复 active skill 注入对 B0 thin 具体指标影响多大；默认 AppContainer 读完 venv 后是否还会被 .NET pipe 挡；当前 active 技能版在独立样本上的通过率；把 attempt 提到 64 后 run2 是否可完成。

## 建议的修复顺序（本轮只复盘，不改代码）

1. **先把“运行形态”定死**：优先把常驻 Zemax 守护做成 owner 侧服务（明确谁启动、只起一个、默认停止、最小回环 RPC），再让 AppContainer 的 CLI 只做网络 RPC；或明确给 AppContainer 最小只读/可执行白名单。**不能靠 local 的无读隔离当默认。**
2. **补 harness 失败隔离**：某个受限进程失败后，不应让同一 shell 的 rejected retire 污染后续所有调用；至少清理 lease/retiring，并在 cleanup unknown 时返回可诊断的独立错误。
3. **清掉 / 治理 AppContainer 留下的 package ACE**：让 VOIDIA 的离开路径负责清理，或至少在后续 local provisioning 报错时给出唯一可执行修复；不要再让模型盲试。
4. **把 thin 的 active 技能注入加回归测试**；补 B0 thin 在恢复注入后的重测，或正式标注旧数字为“注入前”。
5. **修 `zemax_control` 的 API 包装/键名/`--json` 文档错误**；将 `cli.py` 纯 HTTP 补丁纳入版本管理，并给 `zemax-cli.cmd` 显式 fail-closed 错误。
6. 之后才考虑 B1 复测/B2/B3；当前不建议把 B1 称为“稳定可用”，也不建议直接进入 14 天试用。

## 参考

- B1 报告：`docs/guides/m4-3-b1-zemax-thin-cli-2026-12-15.md`
- B0 报告与 thin 报告：`docs/guides/m4-3-b0-harness-compare-2026-12-15.md`、`docs/guides/m4-3-b0-voidia-thin-2026-12-15.md`
- 原始现场：`C:\voidia-benchmark\b1-optical-20261215\attempt1-appcontainer\`、`attempt2-local-root-acl-fail\`、`attempt3-local-acl-fail\`、`attempt4-local-dotnet-pipe-fail\`、`run1-success\`、`run2-attempt-limit\`、`acl-repair\`
