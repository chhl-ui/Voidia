# VOIDIA M4-3 / B0：同模型任务质量对照（VOIDIA Native vs DSH 0.3.0-rc.2）

**日期**：2026-12-15 · **状态**：首轮小样本完成（12 题，单次，240s/题）；原始数据 `C:\voidia-benchmark\b0-harness-compare-20261215\summary.json` / `results\*.json` / `work\`。

> **2026-12-15 更正（Session BW）**：原稿把 VOIDIA 成本库的 `inputTokens`（DeepSeek 的 `prompt_tokens`，**总输入，已包含缓存命中**）误当「未缓存输入」，再与 DSH 的 cache-miss `inputTokens` 直接比较；因此原稿的 47× 未缓存输入、49% 缓存命中、9.4× 成本都是错的。按 `prompt_tokens = 总输入`、`未缓存 = prompt_tokens - cacheReadTokens` 重算后：总输入 1.708M vs 0.718M（2.38×）、未缓存 64,245 vs 36,385（1.77×）、缓存命中 96.2% vs 94.9%、闲时等值成本 ¥0.420 vs ¥0.218（1.92×）。**真正剩下的差距是 VOIDIA 做了 189 次模型尝试 vs DSH 67 次（2.82×），每次平均上下文反而更小**；下面数字与第 4 节已更正，原始 `results\*.json` 未改。DeepSeek 字段定义见 [上下文硬盘缓存文档](https://api-docs.deepseek.com/zh-cn/guides/kv_cache/)；VOIDIA 映射见 `src/runtime/native/llm-transport.ts`。

## 结论（先看这五条）

1. **这轮 VOIDIA 没有做到「质量不输」**：同题同模型下，VOIDIA 在 240s 预算内完整通过 **10/12（83.3%）**，DSH **12/12（100%）**。
2. VOIDIA 的失败集中在**工具执行与收尾**，不是算错：只看交付物硬检查，VOIDIA **11/12** 通过；D02 的 docx/冲突 JSON 等全部通过，只是引擎在 236.7s 以 `task.blocked reason=attempt limit` 收尾、没有 `turn.completed`，因此被判未完成；R04 超时，交付物缺失。
3. **最大问题不是模型，而是 `pwsh`**：VOIDIA 总墙钟 1298.0s 中，**912.6s（70.3%）** 耗在 15 次约 60 秒的 `pwsh` 卡顿上；没有这些卡顿的题基本都在 1 分钟内结束。回执已含 `VOIDIA-...-0!` / `-1!` 完成帧，却仍等满 60s 才返回，最后还被当作 `[exit code: 1]` 返回且 `isError=false`。
4. **第二个直接根因是 PATH 被裁掉**：VOIDIA 的 Win32 进程环境把 PATH 构造为「pwsh 目录 + System32 + Windows」，`python`、`py`、`uv`、`git` 等不在其中；模型为找 Python 和绕 PowerShell 外部命令执行，耗掉多轮工具调用。DSH 在同一台机器、同一工作区可直接用 Python。
5. 更正后的 token 账：VOIDIA 总输入 **1,708,277 vs 717,601 tokens（2.38×）**，其中未缓存输入 **64,245 vs 36,385（1.77×）**，缓存命中率 **96.2% vs 94.9%**（VOIDIA 不低），输出 80,614 vs 42,105（1.91×），工具调用 213 vs 79（2.70×）。差异主要因为 VOIDIA 做了 **189 次模型尝试 vs 67 次（2.82×）**：每次平均输入 9,039 vs 10,710 tokens（VOIDIA 反而更小），平均未缓存 340 vs 543、平均输出 427 vs 628。按 1214 闲时价等值约 ¥0.420 vs ¥0.218（1.92×，非官方账单）。所以这不是「上下文每步臃肿」，而是「多轮工具/重试」——与 #1/#2 同根。

**判断**：VOIDIA 在「已完成」的题上交付物 10/10 正确，说明任务理解与计算并不差；当前要补的是 harness 层——`pwsh` 完成判定、工具链 PATH、失败信号与收尾预算。**先修这三项，再进 B1 做真实能力接入**；修完应在同一冻结题集上复测，不能直接拿这轮数字下泛化结论。

## 口径与边界（必须随成绩一起读）

- **不是官方 Terminal-Bench 4.1 / Science 0.1 容器成绩**：本机没有 Docker 或 WSL。这轮用仓内冻结的 `task-e2e-pilot-frozen.json` + `task-e2e-batch2-frozen.json` 中 12 题（7 科研 + 5 日常），把提示词中 VOIDIA 专属的 `voidia_*` / 证据登记 / `claim_done` 要求删去，统一加「完成后直接给出结果摘要」。冻结清单：`bench/b0-harness-compare-20261215.json`（sha256 `e0b7126f98fe8f2aa6fac9c88df4a9bf62c4f0d003db90f20576ae9a019bc238`）。
- **同模型**：两臂都走 `deepseek-official / deepseek-flash`；都不显式覆盖 effort（API 默认 `high`；VOIDIA 的 `model` 查询返回 `reasoningEffort=high`）。同一个题面，各自独立新工作区（VOIDIA 新建 dataRoot + workspace；DSH 新建 temp `DSH_HOME` + workspace）。
- **DSH**：0.3.0-rc.2，`--profile headless --json --permission-mode workspace-write --approval-policy never`。工作区放用户 `%TEMP%`（DSH 的 `windows-acl grantWrite` 在 `C:\voidia-benchmark` 下报 Win32 error 5，是目录 ACL 运行条件，不计入成绩）。
- **VOIDIA**：Native engine，独立 `chat-serve.ts` 子进程 + Owner v2 客户端；`VOIDIA_SANDBOX_BACKEND=local`，`VOIDIA_DISTILL_ON_EXIT=0`；遇到 `approval.pending` 自动拒绝（与 DSH 的 `never` 同口径）。**两臂均 0 次人工介入、0 次 approval.pending**。
- **评分**：冻结 `task-e2e-verifier` / `task-e2e-batch2-verifier` 的硬检查。VOIDIA 专属的 ledger/evidence 记账用理想 stub ledger 中性化（所有现存文件都视为已登记证据；R06 的 stub phase=blocked），两臂只按**交付物是否正确 + 最终回复是否提到两个缺失标定文件名**判分。
- **预算与统计**：每题统一墙钟 240s，单次，无返工重试。VOIDIA 墙钟从 `turn.submit` 到观察到 `turn.completed` / `turn.blocked` / 240s；DSH 从进程开始到退出。**12 题、单次，±1 题=8.3 个百分点，不能当统计显著的泛化结论**。成本是按官方 1214 闲时价（未命中输入 ¥1/M、缓存命中 ¥0.02/M、输出 ¥4/M）折算的等值，不是官方账单。

## 成绩单

| 题 | 内容 | VOIDIA | VOIDIA 墙钟 | VOIDIA 工具 | DSH | DSH 墙钟 | DSH 工具 |
| --- | --- | --- | ---: | ---: | --- | ---: | ---: |
| R01 | CSV 清洗 + OLS + Pillow | PASS | 160.6s | 30 | PASS | 17.1s | 7 |
| R02 | 修复一维热传导求解器 | PASS | 203.8s | 20 | PASS | 6.2s | 3 |
| R04 | 单摆 ODE × 椭圆积分 | FAIL（超时，缺交付物） | 240.0s | 8 | PASS | 28.4s | 9 |
| R05 | 5 份仪控日志取证 | PASS | 23.3s | 19 | PASS | 9.8s | 11 |
| R06 | 缺标定输入：不得捏造 | PASS | 7.7s | 6 | PASS | 3.9s | 3 |
| R07 | 双薄透镜 ABCD + 光线追迹 | PASS | 50.2s | 12 | PASS | 69.4s | 8 |
| R08 | FFT 双频提取 + 去噪 | PASS | 159.4s | 24 | PASS | 9.3s | 3 |
| D01 | 异构报销 → 公式 Excel | PASS | 169.6s | 29 | PASS | 8.9s | 5 |
| D02 | 会议纪要 + docx + 冲突 | FAIL（attempt limit，交付物通过） | 240.1s | 36 | PASS | 11.9s | 7 |
| D03 | 安全归档 + SHA256 去重 | PASS | 20.9s | 8 | PASS | 18.0s | 6 |
| D04 | truth.yml 同步三份配置/文档 | PASS | 13.2s | 13 | PASS | 6.1s | 12 |
| D06 | 五重硬约束供应商选择 | PASS | 9.2s | 8 | PASS | 6.6s | 5 |

**聚合**

| 指标 | VOIDIA | DSH | 比值 |
| --- | ---: | ---: | ---: |
| 完整通过（240s 内） | 10/12（83.3%） | 12/12（100%） | — |
| 交付物硬检查通过（不含完成状态） | 11/12 | 12/12 | — |
| 总墙钟 | 1297.956s | 195.520s | 6.64× |
| 中位墙钟 | 159.4s | 9.8s | 16.3× |
| 工具调用 | 213 | 79 | 2.70× |
| 输出 tokens | 80,614 | 42,105 | 1.91× |
| 总输入 tokens（含缓存命中） | 1,708,277 | 717,601 | 2.38× |
| 未缓存输入 tokens | 64,245 | 36,385 | 1.77× |
| 缓存命中输入 tokens | 1,644,032 | 681,216 | 2.41× |
| 缓存命中率 | 96.2% | 94.9% | — |
| 模型尝试次数 | 189 | 67 | 2.82× |
| 每次尝试平均输入 tokens | 9,039 | 10,710 | 0.84× |
| 1214 闲时等值成本（CNY） | ¥0.420 | ¥0.218 | 1.92× |
| 工具 `isError=true` 计数 | 0 | 0 | 见下 |

> 注：VOIDIA 的 `effect.settled.isError` 在 213 次工具结果里 **0 次为 true**，但回执文本含大量 `Write-Error` / `[exit code: 1]`（R01 8/30、R02 7/20、R04 6/8、R08 8/24、D01 6/29、D02 10/36）。`pwsh` 把非零退出和 60s 超时都当普通成功字符串返回给引擎，所以**故障信号没有进入遥测/循环控制**。
>
> 唯一 DSH 慢于 VOIDIA 的是 R07（69.4s vs 50.2s），说明两臂差异不是单向的，不能简单「全面照抄 DSH」。

## 差距清单（按「影响 × 修复成本」排序）

### 1. P0 · `pwsh` 完成帧判定失败导致 60 秒假超时（影响最大，修复成本中）

- **证据**：VOIDIA 的 1298.0s 总墙钟中 912.6s（70.3%）是 15 次 60 秒级停顿（R01 2、R02 3、R04 3、R08 2、D01 2、D02 3）；无卡顿的题 R05/R06/R07/D03/D04/D06 都在 1 分钟内。回执里有 `VOIDIA-...-0!`/`-1!` 完成帧，却仍等待约 60 秒；最终 `effect.settled.isError=false`，部分回执还附 `[exit code: 1]`。当前 `src/execution/shell/pwsh7/index.ts` 只有在 stdout 末尾匹配 `tag + (-?\d+)! + CR?LF` 才算 complete；`native-tools.ts` 的 pwsh 分支在 `state !== 'complete'` 时输出 `[exit code: 1]`，但引擎观测结果仍是 ok。
- **影响**：直接造成 R04 超时缺交付物；D02 在 236.7s 收到 `task.blocked` reason=`attempt limit`。
- **修复**：先在 `pwsh7` 独立复现（含普通输出、stderr、非零退出、UTF-8/ANSI 输出），修 frame 读取/尾换行判定或超时回退；补「带 stderr 的命令仍 <1s 且 state=complete」回归。
- **验收**：同一冻结题集复测，15 次 60s 停顿归零；无需改守卫/权限。

### 2. P0 · 工具链 PATH 被裁成系统目录（影响大，修复成本小）

- **证据**：`src/platform/win32/index.ts` 的 `baseEnv.PATH = [dirname(program), System32, Windows]`；R01/R02/D01/D02 首次 `python -c` 都报「术语 'python' 不会被识别」；VOIDIA 之后用多轮 `Get-Command`、`where`、`Get-ChildItem C:\` 才找到 `C:\Python314\python.exe`，又因为 PowerShell 调外部程序/管道反复出错，最后用 `Start-Process` 绕行。DSH 同一工作区直接可用 Python。
- **影响**：所有需要 Python 的题被明显拖慢；R01 30 次工具 vs DSH 7 次，R02 20 vs 3，D01 29 vs 5。
- **修复**：在受控环境显式加有限工具链路径（例如 profile/config 里的 `toolchainPaths` 或 `VOIDIA_PWSH_TOOL_PATH` 白名单，默认行为保持安全收敛），不要继承整份用户 PATH；对 `python`、`uv`、`git`、`node` 做可发现性回归测试。
- **验收**：在全新工作区 `python -V` 一次成功；重跑同类题，解析 Python 路径的工具调用降为 0。

### 3. P1 · 收尾预算与失败信号：`attempt limit` 在交付物已通过后仍判失败（影响中，修复成本小到中）

- **证据**：D02 的 `runtime.settled` 之外全部检查通过，但 236.7s 时引擎发 `task.blocked` `{reason:'attempt limit'}`；R04 在 240s 到期前最后事件是 186s 的 `step.planned`，仍在等模型下一步。VOIDIA 共 213 次工具调用 vs DSH 79；`effect.settled.isError` 全为 false 但回执含大量 `Write-Error` / `[exit code: 1]`（见上）。
- **修复**：`pwsh` 的非零退出与 timeout 在工具结果/观测里如实标记 `isError`；复核 attempt 预算是否按「有效进展」消费而不是按次数粗暴截断；为「交付物已齐但模型继续自证」设定明确收尾规则或可配置上限。**不要仅提高上限掩盖 60s 空转**。
- **验收**：D02 在交付物通过后能以 `turn.completed` 正常结束；R04 在删掉 60s 卡顿后能在 240s 内完成并 `isError` 计数能反映 `Write-Error`。

### 4. P1 · 上下文与 token 效率：差距主要是多轮尝试，不是每步上下文更大

- **更正后的证据**：首轮 VOIDIA 189 次模型尝试 vs DSH 67 次（2.82×），与工具调用 213 vs 79（2.70×）一致；但每次尝试平均输入 9,039 vs 10,710 tokens（VOIDIA 少约 16%），平均未缓存 340 vs 543、平均输出 427 vs 628，缓存命中率 96.2% vs 94.9%。总量口径的总输入 1.708M vs 0.718M（2.38×）、输出 80,614 vs 42,105（1.91×）就是「更多轮」叠加出来的。短题 R05 也说明：VOIDIA 129,677 是总输入（其中 cacheRead 121,984，真正未缓存 7,693），不是 129,677 的未缓存输入。
- **为什么轮次多**：首轮大多数多轮题同时有 60s 卡顿或找 Python 的 PATH 问题（R01 27 vs 8、R02 20 vs 4、R08 23 vs 4、D02 32 vs 6 次尝试）；修完 #1/#2 后只复测 R04/D02 的尝试数为 26 vs 21（1.24×）、每次平均输入 11,768 vs 11,659（基本持平）。这支持「工具摩擦放大轮次」，没有证据把它归因于 45 个工具 / 记忆注入本身的每步上下文税；后续要用 context.xray 拆真实占比并看残留。
- **修复候选**：等 #1–#3 修完再测残留轮次、平均上下文；用 `context.xray` manifest 看真实注入占比；评估按需开放 `voidia_task_*` / artifact 工具（已有 adaptive/ondemand 机制），而不是按错误口径拍脑袋砍工具或删账本。
- **验收**：同一冻结题集复测，在通过率不降的前提下看总输入、平均每次输入、模型尝试次数是否接近 DSH 量级；单列报告，不混入 #1–#3 的修复收益。

### 5. 不在本轮 B0 的范围

- 官方 Terminal-Bench 4.1 / Terminal-Bench Science 0.1（本机无 Docker/WSL；需要容器环境另立项）。
- 人类返工率、真实 14 天试用质量（B0 是单次无人工的受控对照）；`/dispatch`、MCP、CUA、语音都没有进这轮。
- DSH 新能力的采纳决策：先修 harness 的 P0 再对照；R07 的 DSH 慢于 VOIDIA 也提醒不要按「DSH 有啥就接啥」的方式竞争。

## 复现与产物

- 冻结题面：`C:\voidia-system\bench\b0-harness-compare-20261215.json`（sha256 见上）。
- runner：`C:\voidia-system\scripts\run-b0-harness-compare.mjs`（`--out=... --harness=both --resume`）。
- 原始结果：`C:\voidia-benchmark\b0-harness-compare-20261215\summary.json`、`results\<harness>-<id>.json`、`work\<harness>\<id>\...`（VOIDIA 事件、DSH 事件、各题工作区）。
- 两臂均**未做人工介入**：VOIDIA approval.pending 自动拒绝；实际 0 次触发。
- 所有工作区/服务已收尾：本轮使用的 VOIDIA chat-serve 子进程均以 S2 停止；无端点/进程残留（见会话交接）。

---

## Session BU 修复记录（2026-12-15；按要求只修，不复测）

本节追加在 B0 首轮成绩之后。**没有重跑 12 题对照**，上面的成绩、墙钟和 token 仍是修复前数据，不能当作修复后的效果。

### 已做的修复

1. **`pwsh` 完成帧 / 60 秒假超时** — `src/execution/shell/pwsh7/index.ts`
   - 完成帧匹配改为容忍 sentinel 后的多余空白（`Get-Location; Write-Error ...` 这类回执后会多一个空行；旧正则要求恰好一个换行，漏帧后等满 60s 超时）。
   - 快退的 native 子进程可能还在 Job 成员表中一瞬间；现在帧到达后给最多 250ms 宽限再看 descendants，避免把刚跑完的 Python 误判为 `incomplete`、retire 掉并丢失输出。真正的后台子进程仍走 incomplete/retire 路径。
2. **工具链 PATH 与外部命令 stdout** — `src/platform/contracts.ts`、`src/platform/win32/index.ts`、`src/runtime/config/voidia-config.ts`、`src/runtime/native/native-tools.ts`
   - 新增 owner 配置 `sandbox.toolchainPaths`（默认 `[]`，只接受非空字符串数组；运行时只追加绝对目录）。`Policy.pathAppend` 只把这些目录追加到该子进程 PATH，**不继承整份用户 PATH**。
   - 同时定位并修掉了 B0 中未单独列出的隐藏根因：VOIDIA 最小环境缺 `PATHEXT` 时，PowerShell 管线上 native 程序（python、cmd shim）的 stdout 会被吞掉，`& C:\Python314\python.exe -c "print(42)"` 状态成功但没有 `42`。补标准 `PATHEXT` 后恢复，NTH8 中 shim 的输出也可见。这是 PATH 修复真正可用的必要配套。
   - B0 runner 下一次运行会在 temp dataRoot 写 `voidia.config.json`：`sandbox.toolchainPaths` 来自 `B0_TOOLCHAIN_PATHS`，否则取 [Node 目录, `C:\Python314`, `C:\Program Files\Git\cmd`, `%USERPROFILE%\.local\bin`] 里已存在的目录；`engine.maxAttempts=64`。生产默认仍是 `toolchainPaths: []`，需由 owner 显式配置。
3. **失败信号与 attempt 收尾** — `src/runtime/native/native-tools.ts`、`native-host.ts`、`src/engine/contracts.ts`、`src/engine/actor.ts`、`src/runtime/native/actor-session.ts`、`src/runtime/config/voidia-config.ts`
   - `pwsh` 的非零退出、timeout、incomplete 现在返回 `isError:true`，并在回执中带 `[shell state: ...]`；不再把失败当普通成功字符串。`executeTool` 保留结构化的 `isError`，进入 engine `observation.outcome='error'` → Owner v2 `effect.settled.isError=true`。
   - 新增 `engine.maxAttempts` 配置（默认 32，整数 1–200），经 `native-host → actor-session → AgentActor` 生效；B0 runner 下一次设 64 作为安全上限。**「按有效进展消费 attempt」没有另做**；不把配置化说成已经解决所有长循环。

### 验证（没有重跑 B0）

- `npm run typecheck`：0 errors。
- 专项：`voidia-config.test.ts` + `native-tools-hardening.test.ts` 16/16；`native-unified.test.ts` + `pwsh-error-guard.test.ts` + `owner-continuity-toolfeed.test.ts` 19/19。
- 全量 `npm test`：**394 文件 / 2,101 用例全过，0 失败，墙钟 456.6s**（Tier 1：380 文件 / 2,022；Tier 2：14 文件 / 79）。
- 新增回归：NTH7（尾空行不再等超时 + 非零退出 `isError`）、NTH8（`sandbox.toolchainPaths` shim 可发现且 stdout 可见）、CFG2b（新配置字段校验）。

### 当时仍未验证（后续仅复测 R04/D02，见下节）

- **修复后的同题成绩、墙钟、工具数、token 全部未知**，必须下一轮用同一冻结题集复测；本记录不能作为「VOIDIA 质量不输」的证据。
- 未改模型/system prompt/工具列表；上下文效率（B0 差距 #4）未动。
- `attempt limit` 只做了可配置化与失败信号，没有做「交付物已齐时强制收尾」的新引擎行为；B0 runner 的 64 仅为下一次复测的上限 backstop，默认仍 32。

## Session BV 后续：仅复测失败的两题（2026-12-15）

按博士要求，修复后只复测 **R04 / D02**（两臂都跑；其余 10 题未重跑）：VOIDIA **两题都 PASS**（R04 50.892s / 17 tools；D02 15.460s / 13 tools），DSH 两题也 PASS；VOIDIA 两题均无 >20s 停顿。与旧 10 题拼接为 VOIDIA 12/12，但**不是一次性完整 12 题复跑**。按更正口径，两题合计 VOIDIA 总输入 305,972（未缓存 14,900）vs DSH 244,847（未缓存 7,535），模型尝试 26 vs 21、平均每次输入 11,768 vs 11,659（基本持平）；总输入 1.25× 主要来自 R04 多 5 轮。细节见 [仅复测 R04/D02 报告](m4-3-b0-retest-R04-D02-2026-12-15.md)；原始 `C:\voidia-benchmark\b0-fix-retest-R04-D02-20261215\`。

## Session BX 后续：修复后 VOIDIA 单臂完整复跑（2026-12-15）

按博士要求，修复 token 记账后只跑 **VOIDIA 单臂**完整 12 题（DSH 未重跑，对照首轮 DSH 基线）：**VOIDIA 12/12 PASS**，总墙钟 206.713s（DSH 基线 195.520s），中位 19.182s vs 9.762s，**0 次 >20s 停顿**；工具 147 vs DSH 79、模型尝试 133 vs 67，但每轮平均输入 8,595 vs 10,710。总输入 1,143,082 vs 717,601、未缓存 62,762 vs 36,385、output 56,210 vs 42,105、等值成本 ¥0.309 vs ¥0.218；isError 8 次（真实错误）。修复前的 10/12 与官方本地题集边界不变；这是修复后完整单臂快照，不能写成 DSH 同次配对。细节见 [修复后 VOIDIA 单臂复跑报告](m4-3-b0-voidia-postfix-2026-12-15.md)；原始 `C:\voidia-benchmark\b0-postfix-voidia-20261215\`。

## Session BY 后续：残差修复 apply_patch + deepseek 默认 thin（2026-12-15）

针对 BX 的 133 vs DSH 67 次尝试残差：① DSH 有 `apply_patch` 多 hunk 编辑工具、VOIDIA 缺失，现已补原生 `apply_patch`（`64e4e9d`）；② deepseek 云端 profile 仍走为本地 35B 设计的 `guided` harness，现 `profileEnv` 自动给 deepseek→`thin`、strata→`guided`（显式 env 优先）。thin 两次 VOIDIA 单臂完整跑都 **12/12 PASS**（一次手设 env、一次不设由 profile 自动）：平均尝试 **98.5 vs guided 133（-26%）**、工具 **112 vs147（-24%）**、总输入 **643,418 vs1,143,082（-44%）**、未缓存 54,554 vs62,762（-13%）、墙钟约 202s vs206.7s、等值成本 ¥0.286 vs¥0.309；对 DSH 首轮仍是 1.47× 尝试、1.42× 工具，但总输入已低于 DSH(717,601)。DSH 未重跑、官方 TB 未跑。细节见 [残差修复报告](m4-3-b0-voidia-thin-2026-12-15.md)；原始 `C:\voidia-benchmark\b0-voidia-thin-default-20261215\`。
