# voidia-desktop

空想（Voidia）桌面终端采用 Electron + React。主进程经 Windows 命名管道连接 `voidia-system` 的 `chat:serve` 所有者通道（Owner Protocol v2.2，兼容 v2.1）。主工作台用 `window.voidia`，随手记浮窗只用独立的 `window.quick`，均由 preload 提供。

## 启动

双击桌面 Voidia 或运行 `voidia-desktop.cmd`。启动器会探测 Owner v2 管道，必要时在新窗口启动核心 `npm run chat:supervised`，并在首次运行或构建产物缺失时执行 `npm run build`。

首次使用先运行 `npm ci`；更新源码后可用 `npm start` 重新构建并启动。默认窗口 1440 × 900，最小 960 × 600；主进程与渲染层分别位于 `src/main`、`src/renderer`，经 `src/preload` 交互。

手动启动（调试）：

```cmd
rem 终端 1：启动核心服务端
cd C:\voidia-system
set VOIDIA_DATA_ROOT=C:\voidia-data
set VOIDIA_WORKSPACE=C:\voidia-workspace
npm run chat:serve

rem 终端 2：启动桌面
cd C:\voidia-desktop
npm start
```

接入已有服务需要同一 `VOIDIA_DATA_ROOT`。在 IDE 终端里跑 Electron 前要清掉 `ELECTRON_RUN_AS_NODE`：`Remove-Item Env:\ELECTRON_RUN_AS_NODE`（bash 用 `env -u ELECTRON_RUN_AS_NODE`）。`voidia-desktop.cmd` 必须保持 ASCII + CRLF（`.gitattributes` 已固定）。

## 当前工作台

- **生活**　按 Ctrl+7，用一句话安排日程和待办，在日历里拖动改期。用照片、语音和文字留下生活片段，按空闲时间给心愿找个合适的时段。[操作与截图](./docs/m4/life/README.md)
- **实验室**　在「项目全景」登记实验，复制配置、对比参数，叠加多组数据并框选证据。报告可导出 Markdown、Word 和 PDF，来源变化时按章节提示复核。[操作与截图](./docs/m4/experiments/README.md)
- **研究资料、推演与体检**　写问题时可查看匹配的结论、报告和反证，按需加入本轮，预览后发送。在「项目全景」并排检验假设、保留证伪过程，查找旧版引用和可复用的实验。[操作与截图](./docs/m4/research-lab/README.md)
- **个人知识网络**　从「项目与会话」或神经画布打开全局图谱。可跨项目对照结论和依据，确认后按版本引用。沿连线追踪研究脉络，回放图谱，复核上游修订。[操作与截图](./docs/m4/atlas/README.md)
- **随手记、双人格与提醒**　按 Ctrl+Alt+Space 在任意应用上方呼出速记、提问或定时提醒。点侧栏下方的人格卡查看受阻任务、边注和待验证结论。原来的 Alt+Space 仍切换主工作台。[快捷键与操作截图](./docs/m4/companion/README.md)
- **时间轴、成果中心、影响追踪**　从「项目全景」标记里程碑、对比历史记录并恢复工作现场。登记报告或代码后可留存原件、比较版本、标记正式版并导出 ZIP。文件变化时沿引用关系复核结论、决策和成果。[使用说明与截图](./docs/m4/project-history/README.md)
- **项目全景**　打开已归入项目的会话，点顶栏「项目全景」查看同项目分支、文件、任务和上次的工作现场。从回答或文件记结论，按住空格速览依据。选 2 至 4 条分支对照方案，确认后记录选择理由、备选方案和待验证结论。[使用说明与截图](./docs/m4/project-hub/README.md)
- **多面板与工作现场**　点顶栏「工作台」选择科研、阅读、创造、专注或日常布局。拖动面板标题交换位置，拖分隔线调大小，文件和笔记可单独开窗。从「布局与现场」保存进度，下次可回到原会话分支、文档页和画布位置。[操作与截图](./docs/m4/workbench/README.md)
- **思考暂存区**　顶栏「暂存」收纳想法、文件、消息和节点预览。勾选后可整理分组、复制到其他项目，或追加到当前及同项目其他会话的草稿。发送前可继续修改。
- **布局**：顶栏可直接切换「工作区」「并排」「对话」，默认并排；拖动分隔线调整对话宽度，双击复位。左侧导航分「工作区」「智能」「系统」三组，宽度不超过 1020 像素时默认收成图标。待审批时对话自动显示并暂时禁用「工作区」单栏模式。
- **入口**　Ctrl+1 到 Ctrl+6 依次打开总览、项目与会话、文件、记忆与提醒、探索与后台、系统与扩展。Ctrl+7 打开生活。Ctrl+0 也可进入系统与扩展。认知画布使用 Ctrl+M，打开自由白板用 Ctrl+B。
- **总览**：当前会话与分支、归来交接/工作动态、最近会话与用量。「需关注」筛选受阻、核验、失败、中断、到期提醒、知识变更及边注；展开待办后可把标题、原因和下一步「引用到对话」。点「今日费用」展开近一年用量热力图。
- **项目与会话**：按工作区一级目录归类，当前会话所在项目排在前面；支持查看文件与 Git、切换活会话、预览历史记录、归档与回收站。
- **任务账本**　按 Ctrl+T 或从「项目与会话」进入。可新建、绑定、批准、暂停、恢复、解除阻塞和取消任务，查看交付证据后决定验收或驳回。建议配套核心 `70405d3` 或更新版本，避免提交过期的验收决定。
- **文件**：默认图标视图，可切列表；单击在对话旁预览 PDF、Word、PowerPoint、Excel，支持查找、文本编辑与另存副本、新建文件夹/文件、重命名、移动与撤销、拖入导入和拖到对话草稿。Office 与 PDF 为本地只读预览，单文件上限 50 MiB。
- **神经画布**　服务支持 `canvas-layout` 时按 Ctrl+M 打开。点项目名并排对照同一项目的会话。中景用分支栏定位，在卡片详情中分叉、冻结或把结论合并到主干。按 Ctrl+Shift+F 查找节点，查看文件后可「返回原处」。远景可沿撤回、替代和冲突关系查看知识来源。[查看操作与截图](./docs/m4/neural-view/README.md)
- **自由白板**　Ctrl+B 随时打开离线可用的自由白板，自动保存到本机 IndexedDB，可导出 `.voidia-board.json` 备份。
- **记忆与提醒**：检索长期记忆、活知识库、意图及主动与边注；普瑞赛斯未解锁边注只显示提示。
- **探索与后台**：查看分支、编队和后台作业，引导探索、处理分支与后台任务。
- **系统与扩展**：系统健康、演进与插件、设备三个子页。「演进与插件」内分「权限与工具」「内置插件」「组合插件」「扩展插件」「演进资产」。权限与工具面板可查看当前会话策略、默认权限配置、活跃授权并吊销、L0–L4 工具总目录、宿主桥接与共享 MCP。
- **对话**：点击顶部人格名经服务端切换独立频道（Ctrl+Shift+P）。支持查找（Ctrl+F）、复制、引用追问、分叉、流式回复、运行中插话纠偏、联网状态、思考强度与长程接力。输入框上方显示会话权限模式胶囊（推演 / 标准 / 自主 / 全权），只读叠压与安全锁优先于模式。
- **长程接力**：从输入框上方「长程接力」启动后台任务，设置固定约束与棒数上限（2/4/8/16，默认 8），查看检查点、结果和历史；需配套核心 `1759b41` 或更新版本。
- **快捷键与操作细节**：见[桌面工作台](./docs/m4/desktop-workspace.md)与[布局与操作](./docs/m4/desktop-focus/README.md)。

## 验证

```cmd
npm run typecheck
npm test                :: 302 项单元、协议契约、渲染层与策略测试
npm run test:desktop    :: 构建后分别运行工作台、权限、任务账本和交付演练四组隔离 Electron 检查
```

`npm run test:desktop` 使用测试管道、测试工作区和独立 Chromium 用户目录；加 `-- --screens` 可把截图保存到 `.shots/`。分项检查：

```powershell
node scripts/check-workspace.cjs --desk --screens
node scripts/check-workspace.cjs --chat --screens
node scripts/check-workspace.cjs --board --screens
node scripts/check-workspace.cjs --files --screens
node scripts/check-workspace.cjs --plugins
node scripts/check-workspace.cjs --policy --screens
node scripts/check-workspace.cjs --tasks --screens
node dev/synapse-checks.cjs --screens
node dev/synapse-checks.cjs --desk --screens
node dev/synapse-checks.cjs --project --screens
node dev/synapse-checks.cjs --project --history --screens
node dev/synapse-checks.cjs --companion --screens
node dev/synapse-checks.cjs --atlas --screens
node dev/synapse-checks.cjs --lab --screens
node dev/synapse-checks.cjs --experiments --screens
node dev/synapse-checks.cjs --life --screens
node dev/stage3-checks.cjs
node dev/stage4-checks.cjs --screens
node dev/bench-canvas-u6.cjs
```

## 文档导航

**现行文档**

- [日历、时光轴与心愿清单](./docs/m4/life/README.md)　在本机记录生活、回看往年今天、管理重复提醒。点选的片段可在个人生活记忆中找回。
- [实验记录、数据分析与科研报告](./docs/m4/experiments/README.md)　从两份单透镜设计核查参数和数据行，回到实验方案，导出带来源的报告。
- [研究资料、推演与体检](./docs/m4/research-lab/README.md)　核对实际引用的片段，比较假设与结果，追溯证据变化。
- [个人知识网络](./docs/m4/atlas/README.md)　固定结论版本、追踪跨项目路径、按时间回放并返回原始资料。
- [随手记与陪伴提醒](./docs/m4/companion/README.md)　从其他应用收集材料，向当前分支提问，管理本机提醒和合并前的核对事项。
- [项目历史、成果版本与影响追踪](./docs/m4/project-history/README.md)　复核一次跨日校准，找回旧版、定位关联成果、继续原分支。
- [项目全景、结论与分支决策](./docs/m4/project-hub/README.md)　按项目看会话和任务，回到依据所在的回答或文件页，保留每次评估。
- [多面板、暂存与现场](./docs/m4/workbench/README.md)　项目工作台的使用方法、本机保存范围和多文档恢复演练。
- [桌面工作台](./docs/m4/desktop-workspace.md)：布局、页面、白板、文件桌面、对话与快捷键、权限与工具、长程接力、验证范围。
- [布局与操作](./docs/m4/desktop-focus/README.md)：三种布局与复测命令（2026-12-20 截图快照）。
- [设计系统](./DESIGN.md)：当前 React 工作台的令牌、排版、布局、组件与动效。
- [产品定义](./PRODUCT.md)：定位、用户、能力边界与产品原则。

**历史档案（不代表当前实现）**

- [M4 重构记录索引](./docs/m4/README.md)：2026-12-14 至 12-16 的 PIXEL//OPS 与 FIELD GRID 记录。
- [FIELD GRID 设计稿（旧）](./docs/m4/legacy-field-grid-DESIGN.md) · [FIELD GRID 实现与验证（旧）](./docs/m4/field-grid-implementation.md)
- [PIXEL//OPS 实现记录（旧）](./docs/m4/pixel-implementation.md)
- [旧 glass 设计稿](./docs/m4/legacy-glass-DESIGN.md) · [旧 glass README](./docs/m4/legacy-glass-README.md)
- [视觉方向卡](./docs/m4/direction-cards.md) · [第二轮方向卡](./docs/m4/direction-cards-round2.md)
- [2026-12-20 交互桌面快照](./docs/m4/desktop-20261220/README.md)
- 旧主题规格：[明日方舟主题](./docs/themes/arknights.md) · [终末地主题](./docs/themes/endfield.md) · [已停用的 UI Token 蒸馏稿](./docs/archive-prts-ui-tokens-v1v2.md)
- 旧渲染层 `renderer/pixel/`、`renderer/workbench/` 与旧主题仅作为历史对照和既有测试对象保留，不再是默认入口。
