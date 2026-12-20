# Native Engine v2 · Step 2 执行与迁移试验

**2026-12-12 · Windows x64 · 试验代码 `235604c`**。博士批准进入 Step 2。生产入口仍用 DSH。试验只在独立临时根内进行，沿用 [Step 1](native-engine-step1.md) 的脚本驱动和单写者约束。没有启用生产切换、桌面改造、付费调用或远程 MCP。

## 复测

使用 Node 24、PowerShell 7、可建立临时 AppContainer 的 Windows 环境，安装锁定的依赖及本机 ripgrep 二进制。试验固定使用 `C:\Program Files\PowerShell\7\pwsh.exe`。AppContainer 夹具把测试进程的 TEMP 临时指向系统临时目录所在盘的根，仅在同步创建随机目录期间生效。测试清理自己的目录。禁止将试验授权施加到正式工作区。

```powershell
npm run verify:platform
npm run verify:native
npm run verify:e10
npm run verify:e10:native
npm run typecheck
npm test
```

A09 和 A11 默认指向旧成绩单。可在独立 PowerShell 进程执行以下命令，将两份回执保存到新目录。

```powershell
$dir = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("voidia-verify-" + [guid]::NewGuid()))
$env:A09_OUT = Join-Path $dir.FullName 'a09.json'
$env:A11_OUT = Join-Path $dir.FullName 'a11.json'
npm run verify:a09
if ($LASTEXITCODE -ne 0) { throw 'A09 failed' }
npm run verify:a11
if ($LASTEXITCODE -ne 0) { throw 'A11 failed' }
$dir.FullName
```

| 独立验收 | 观测 |
|---|---|
| 平台专项 | 16/16，含 AB9、隔离失败、两后端三模式、双流、整树回收、权限、文件和 MCP |
| 原生专项 | 66/66，含 G10 两项，另有 10 个进程中断切点和脚本双宿主对照 |
| A09 既有监督器与控制管道 | 反馈 50 次 p95 0.181 ms，停止 50/50，p95 79.578 ms，最大 618.702 ms，均满足原 2 秒阈值 |
| E10 两个入口 | 原有 ACL 与原生 local 各四臂 exit 0，A 成功、B EPERM、B′ ENOENT、C′ 成功。exit 2 仍属未验证 |
| A11 既有迁移套件 | 10/10。独立原生恢复范围见下文 |

首轮全量在隐藏控制台出现 6 个编码失败，普通宿主的专项当时全部通过。隐藏宿主在冷启动时可能使用代码页 936。修复后普通 PowerShell 独立设置标准输出与错误流的 UTF-8 写入器，受限语言模式将管道文本编码为 ASCII 转义的 JSON 行，在宿主恢复 UTF-8。新增首个租约即只读的用例，避免依赖先前 Shell 初始化后的共享编码。任意第三方程序自行输出的二进制或遗留编码、受限语言模式下的原生错误流尚未证明通用转码。

## G09 执行与停止

- [L0 契约](../../src/platform/contracts.ts)不暴露句柄。[Windows 启动](../../src/platform/win32/index.ts)限定临时根、绝对程序名、环境白名单和三个标准句柄。进程创建时绑定 kill-on-close Job。S2 直接终止并查询成员，清场或核实失败抛错。无法建立隔离时没有直跑分支。
- local 使用 WRITE_RESTRICTED 和 Low 完整性限制写入，**不提供通用读隔离**。AppContainer 使用每次新建的独立包身份，未授网络能力。根下已有 `.git` 在 local 设置拒写，在 AppContainer 断继承并保留读权限。工作区和 ACL 均为一次性夹具，未覆盖运行中新增的仓库、嵌套仓库或任意多写者竞态。显式 full 按原语义不设令牌隔离，仍受 Job 管理，测试只运行固定文本。宿主执行入口只选 local 的只读或工作区可写。
- [L1 常驻管道](../../src/execution/shell/pwsh7/index.ts)按会话、身份、目录、模式和后端分配。策略变化先停旧租约。只提供非交互命令。试验中的直接输入请求明确返回需交互，其他阻塞依赖超时。无通用 TTY。每路预览 64 KiB，上限 4 MiB，溢出或遗留后代标为不完整。超过预览的完整字节可按摘要取回，限当前租约下一次调用或停止前。随机尾标仅分帧，工具返回值仍是不可信数据。进程正常退出但缺少成功帧时不确认成功。
- [运行时适配](../../src/runtime/native/execution.ts)限定已绑定主会话。Shell 和文件替换按固定模型身份经过 K2a 与 K1 的 run 判定，使用与标记工具共享的发号器。未决的非幂等步骤重启后为 unknown，重绑任务不能让执行服务跳过核对。新能力只供受控测试宿主调用，模型计划中的工具面仍限 Step 1 的标记工具。生产工具面保持原状。
- [文件](../../src/execution/files.ts)只读写根下已有单个普通文件，限 512 KiB、UTF-8。替换前须读并复核版本，使用同目录临时文件替换。检索用只读进程调用 ripgrep，单文件字面量匹配，结果上限 64 KiB。尚未覆盖多文件补丁、任意 cwd 与图像操作。[MCP](../../src/execution/mcp.ts)是官方 SDK 进程内双端，限定资源名、目录摘要、取消、大小和外部污点。没有远端工具调用或网络出境。
- 双后端各追加 6 次慢读，stdout 360,000 字节、stderr 350,000 字节，两路哈希均稳定。12 次停止后所有已记录 PID 退出，最长 15.64 ms。每个后端首次使用后余下 5 轮句柄计数稳定。另在 local 三次强制结束宿主，6 个已观察到的子孙进程均退出。这些计时只涵盖对应试验，不可代替 A09。

## G10 回退与删除

[迁移服务](../../src/runtime/native/migration.ts)在受保护的试验写者上导出会话链、分离正文及 K1/K4 链锚点。恢复要求当前已验证写者给出最新水位。拒绝缺失或陈旧水位、不同根、损坏摘要、忙碌或未决写入。按当前删除记录过滤旧正文，再补齐增量，写入独立 SQLite 并重开验链，逐项比对投影。清除和正常关闭时清理本次受管的回读目录。

回退副本只供旧版磁盘读取器核对可见文本。`reconcile.json` 保留别名、步骤状态、链锚点与增量摘要。没有恢复旧授权、重发工具，也没有把原生新增语义塞入 DSH 执行日志。外部保存的归档、原始导入文件、用户产物及异常退出遗留的副本须单独管理。不能在丢失当前删除水位的情况下自动恢复上线。完整的生产数据恢复、旧版可写接管与发布回滚仍需独立演练。

## 来源与后续

- [裁剪的 Win32 原语](../../src/platform/win32/restricted.mjs)来自本机锁定的 DeepSeek `dsh-win32-process` 和 `dsh-sandbox-windows-acl` 0.2.2-rc.1，保留 [MIT 声明](../../src/platform/win32/LICENSE.DeepSeek)。去除插件、诊断技能、旧启动器与同伴包依赖，改用现有 koffi 3.3.6。原文件 SHA-256 分别为 `622bc3a9e97c46e784fe41c9a0a8535da2808019e4ac3f66d17cdad70c9ac0c9`、`27907cd44f2a6ab451cafde0f10319445675b231bce17b3a80305a157cda02f2`。
- 参考库 codex `2a2254ef8be259c1048d78068eac7c7de47f6b3c` 的 `codex-rs/utils/pty/src/win/job.rs` 只借鉴 Job 生命周期与成员核验。直接依赖固定为 `@vscode/ripgrep` 1.18.0 和 `@modelcontextprotocol/sdk` 1.30.1。未移除任何旧包。
- [AB9](../../test/platform/boundary.test.ts)用语法树检查直接绑定、启动参数和过渡文件的命中上限。旧 ACL、凭据读取、会话清除和管道适配器保留。动态拼接、反射及生产路径全量等价性另需审查。
- 下一阶段建议先做 Step 3 的隔离脚本配对与回退演练。默认引擎切换和移除 DSH 仍分别需要所有者决定。
