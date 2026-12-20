# Start-Process OpticStudio 原始故障定位（2026-12-15）

**结论：原始故障已复现并定位，不是 Start-Process 逃出 Job，也不是 OpticStudio 进程残留。** 旧代码在 kill 掉仍在运行的 OpticStudio Job 后立刻调用 `DeleteAppContainerProfile`，Windows 返回 **HRESULT `0x80070020`（`HRESULT_FROM_WIN32(ERROR_SHARING_VIOLATION)`）**；约 16ms 后同一调用即可成功。旧 `cleanup()` 把这一次瞬时失败当成永久 `cleanup unknown` 抛出；旧 `pwsh7.retire()` 又把 rejected stop promise 留在 `retiring` 中，导致同一 shell 句柄上的后续 `pwsh` 全部 await 同一个旧拒绝，形成“第一次之后永远 cleanup unknown”。当前仓库已经把这两层都修掉：`05b8970` 增加 profile 删除短暂重试，`d9a7290` 清除 rejected promise。

## 原始证据（不改写）

- `C:\voidia-benchmark\b1-optical-20261215\attempt1-appcontainer\electron.log`：Start-Process call（第 99 行）之后紧接 `cleanup unknown: delete profile VOIDIA.Trial.407681ba-cfaf-4c14-bb57-6c64e5665a8d`；随后同名的错误又出现在 4 次 `pwsh` 结果里（第 100–110 行），其间 `working_directory`/`read` 仍可用。
- 同一目录 `run.json`：attempt1 是 AppContainer，12:05:45 开始，12:09:00 以 Electron exit 1 / attempt limit 结束。
- 原始运行留下的 profile 目录 `C:\Users\Administrator\AppData\Local\Packages\voidia.trial.407681ba-cfaf-4c14-bb57-6c64e5665a8d\` 仍在；唯一内容为 `AC\AMD\DX9Cache\a05c2c42256e5e42...parc`（32KB，mtime 12:07:07）。这和 OpticStudio 在 AppContainer profile 内留下了图形缓存相符；但仅凭目录不能单独指认锁持有者。
- 模型原始命令见 native journal seq 138：`Start-Process -FilePath OpticStudio.exe -WorkingDirectory ... -PassThru; Start-Sleep -Seconds 25; ...`；observation seq 139 是 `cleanup unknown`。

## 隔离复现（历史提交 worktree）

所有实验使用 `src/platform/win32` + `src/execution/shell/pwsh7` 的真实代码，workspace 每次新建；实验用临时 `git worktree` 为 `782f85e`（旧代码）和 `05b8970`（含 R2 修复），实验后已移除，`782f85e` 的诊断补丁留在 `C:\voidia-benchmark\b1-rootcause-20261215\worktree-782f85e-diagnostic.patch`。探针 `probe-start-process.mjs` 记录 Job 成员、tasklist、profile 目录、清理结果。

| 代码版本 | 子进程/脚本 | 结果 |
| --- | --- | --- |
| `782f85e`（事前） | Start-Process 启动 `pwsh.exe` 长睡（通用子进程） | `state=incomplete`，profile 删除第一次即成功 `hr=0x00000000`；无 cleanup unknown |
| `782f85e`（事前） | Start-Process 启动 OpticStudio；脚本在 2s 结束，OpticStudio 仍活着 | **复现**：Job 成员先为 `[pwsh, OpticStudio]`；retire 后 `cleanup unknown: delete profile VOIDIA.Trial.c14ee501-...`，HRESULT **`0x80070020`** |
| `782f85e`（事前，诊断补丁） | 同一 OpticStudio 场景，cleanup 首次失败后每 ~1ms 重试并记录 | 首次 `0x80070020`，**第 2 次（16ms 内）`0x00000000`**，随后 profile 目录消失 |
| `782f85e`（事前） | Start-Process OpticStudio；脚本 `Start-Sleep 25` 等到它自然退出 | `state=complete`，无 cleanup unknown（时序相关；进程存活到脚本结束才会走失败路径） |
| `05b8970`（仅 R2 修复） | 同 2s OpticStudio 场景 | `state=incomplete`，`stopOk=true`，无异常，profile 已删除 |
| 当前 `9c0e9c8`（产品代码同 `c69a31c`） | 同 2s OpticStudio 场景 | 同上，通过 |

诊断日志：`optic-old-2s-diag.log` 行 `{"diag":"dropProfile",...,"firstHr":"0x80070020","attempts":2,"elapsedMs":16,"finalHr":"0x00000000"}`；`optic-old-2s-hr/probe.json` 是未加内部重试的失败现场；`optic-05b8970-2s/probe.json` 与 `optic-current-2s/probe.json` 是修复后通过现场。全部在 `C:\voidia-benchmark\b1-rootcause-20261215\`。

## 根因链（已核实）

1. `Start-Process OpticStudio` 的进程仍在本会话的 Windows Job 和 AppContainer 内（探针采样 members `[pwsh, OpticStudio]`），**没有逃逸**。通用 `pwsh` 子进程走相同路径不触发删除失败，说明触发条件是 OpticStudio 的 profile 使用/退出过程，不是 Start-Process 本身。
2. 脚本发出 sentinel 时 OpticStudio 仍存活；旧 `pwsh7.run` 等 250ms 后确认仍有 descendants，调用 `proc.stop()`：`TerminateJobObject` 杀整棵 Job，Job 查询确认 active process count 为 0。
3. 紧接着旧 `openProcessInternal.cleanup()` 调 `DeleteAppContainerProfile(name)`，第一次返回 `0x80070020`（ERROR_SHARING_VIOLATION）；profile 的系统和文件句柄还在异步释放/仍被短暂共享。约十几毫秒后重试就成功。**不是持久进程泄漏；原代码没有重试。**
4. 原始错误串 `cleanup unknown: delete profile …` 从 cleanup 抛出到 pwsh7。旧 `retire()` 把 `proc.stop()` 的 rejected promise 留在 `retiring`；catch 里再次 `await retire()` 仍等同一个拒绝，下一次同 key 的 `pwsh` 也在创建新 lease 前 await 它，所以后续全部相同错误。`working_directory`/`read` 不走 pwsh shell，因此仍正常——与原始日志完全一致。

## 已有修复与验证

- **`05b8970`**：`cleanup()` 在 `dropProfile(profile) !== 0` 时用 `Atomics.wait(..., 50)` 最多重试 8 次（最多约 400ms）。这正覆盖 0x80070020 的瞬时窗口；历史 worktree 在含此提交后通过。
- **`d9a7290`**：`pwsh7.retire()` 捕获 rejected promise 并清除 `retiring`，不再把一次 cleanup 失败传播为整 shell 永久中毒。
- **`d006314`**：进一步区分 cleanup-only failure 与 unknown process tree；只有 cleanup-only 可在下一轮重建 lease，unknown tree 仍阻止复用同一 shell handle。
- **`b4bd94a`**（ACE rollback）不是本故障首因的必要条件：已在只含 `05b8970` 的 worktree 复验通过；它解决的是另一条 AppContainer package ACE 残留问题。
- 未改 `src/`；只生成这份定位报告与证据。没有新故障注入或长期进程留场；原始历史 profile 保留不动，复现产生的临时 profile 已按 probe 清理。

## 仍未知 / 后续建议

- 0x80070020 的**具体内核对象/持有者**未进一步用 ETW/handle 工具点名；当前证据足以定位调用时序、HRESULT 和代码缺陷，但“哪个文件锁 16ms”属于操作系统内部细节。原始 profile 中只有 OpticStudio 写下的 AMD DX9Cache 缓存，这是线索，不把它当成单独证明。
- 建议以后把 `dropProfile` 的重试次数/最终 HRESULT 写入 host 日志或错误文本（本轮未改产品代码，避免把“定位”混成新修复），并保留一次真实 OpticStudio 的硬件级回归探针；常规单测仍无法替代此真实路径。
- 原始故障的**行为已由当前代码修复**并经复验；不再列为未知。它和 R4 的隔离 license 启动失败负例是两回事。

参考：[B1 复盘](m4-3-b1-postmortem-2026-12-15.md)、[整改进度](m4-3-b1-remediation-progress-2026-12-15.md)、[R4 规范化验收](m4-3-r4-normalized-acceptance-2026-12-15.md)。
