# 空想 (Voidia)

本地优先的个人综合智能工作系统。核心引擎与桌面端分离，自有数据根与工作区，模型提供方可替换，不绑定特定云服务。

- **中文名**：空想
- **英文名**：Voidia
- **协议**：Apache License 2.0（见 `voidia-system/LICENSE`、`voidia-desktop/LICENSE`）
- **状态说明**：本仓库是干净的代码与目录骨架，不包含任何个人记忆、历史会话、人格设定正文、API 密钥或已安装插件。

---

## 仓库结构

```text
Voidia/
├── voidia-system/        # 核心与运行时（TypeScript + Node 24 原生类型剥离 + node:sqlite）
├── voidia-desktop/       # 桌面端（Electron + React，经 Windows 命名管道连所有者通道）
├── voidia-data/          # 运行时数据根骨架与配置模板（仅占位说明，不存真实数据）
├── voidia-workspace/     # 默认工作区骨架（与数据根隔离，供任务读写）
└── README.md
```

```mermaid
flowchart LR
  UI["voidia-desktop<br/>Electron + React"] <-->|"Windows 命名管道<br/>Owner Protocol v2"| CORE["voidia-system<br/>Native Engine v2"]
  CLI["voidia-chat.cmd<br/>命令行入口"] --> CORE
  CORE --> DATA[("voidia-data<br/>*.sqlite · 哈希链")]
  CORE --> WS["voidia-workspace<br/>沙箱工作目录"]
```

---

## 核心组成

### 1. 护栏层（`voidia-system/src/`）

- **任务账本（K1）与审计链（K4）**：`ledger/`、`audit/`、`chain/`。事件表只追加且各自维护哈希链，状态投影与事件写入在同一事务内完成。
- **同步权限守卫（K2a）**：`authority/`。`Authority.guard(call)` 同步直查 SQLite，覆盖 `fs.read` / `fs.write` / `fs.delete` / `net`。模型侧与所有者通道严格隔离，模型只能创建 `draft` 任务，不能自行批准或绑定会话。
- **分级停止与进程外守护（K3）**：`stop/`、`supervisor/`。支持进程内停止控制器与 Windows Job Object 守护进程，控制管道每次启动换新 token。
- **启动完整性（K5）与运行沙箱（U3）**：`integrity/`、`sandbox/`。启动时校验受保护链与回放状态，异常处理为拒绝读写启动（`read-only`）；沙箱支持 Windows `AppContainer` 与 `local` ACL。

### 2. 认知与工作机制层（`voidia-system/src/`）

- **长期记忆与检索**：`memory/`、`kb/`。写入、巩固、检索、纠错与遗忘；知识库支持页段引用并标记外部来源污点。
- **双人格与情感状态**：`persona/`、`emotion/`、`proactive/`、`reminders/`。独立会话频道共享同一套记忆库；空库不内置默认人设，由使用者自行审定写入。
- **技能与演进**：`skills/`、`evolve/`。技能库与元资产图支持隔离测试、人工审批、启停与回退；情景记录默认标记 `private`。
- **长任务探索、接力与撤销**：`exploration/`、`execution/`。主会话限定深度为 1 的分支探索、检查点接力与工作区快照撤销；并支持专才编队与共享黑板协作。
- **工具、插件与交付自检**：`artifacts/`、`spill/`、`cost/`、`archive/`。内置 11 组可选工具开关、纯计算扩展插件与 `voidia-package/1` 组合插件（CLI / MCP / Skill），详见 [`voidia-system/docs/guides/native-plugins.md`](voidia-system/docs/guides/native-plugins.md)。

### 3. 桌面端（`voidia-desktop/`）

- 基于 Electron 与 React 构建，渲染层只通过 preload 暴露的 `window.voidia` 通信（随手记浮窗使用独立 `window.quick`），不直接引入核心模块。
- 支持「工作区 / 并排 / 对话」三布局、多面板与工作现场（退出多面板支持一键恢复布局与标签）、思考暂存区、项目全景（结论与证据、分支决策、时间轴/成果/影响、研究推演与体检、实验室与可追溯报告）、跨项目知识网络、生活（日历/时光轴/心愿，支持离线）与随手记双人格浮窗（`Ctrl+Alt+Space`）。
- 支持权限模式胶囊（推演 / 标准 / 自主 / 全权）、本地文件预览与右键菜单（`Ctrl+3`）、神经画布与远景星图（`Ctrl+M`）、离线无限白板（`Ctrl+B`）、分组全局跳转（`Ctrl+K`）与快捷键速查（`Ctrl+/`）。
- 详细说明见 [`voidia-desktop/README.md`](voidia-desktop/README.md)。

---

## 快速开始

### 一键安装（推荐，Windows）

直接双击根目录的 [`install.cmd`](install.cmd)，向导会自动完成：

1. 检查 **Node.js 24+**（缺失时可选择通过 `winget` 安装）
2. 在 `voidia-system/` 与 `voidia-desktop/` 执行 `npm ci` 并构建桌面端
3. 初始化 `voidia-data/voidia.config.json` 与 `model-profile.json`（不覆盖已有文件）
4. 可选配置 DeepSeek API Key（可直接跳过）
5. 创建带重绘图标的桌面快捷方式 `Voidia.lnk` 并可选立即启动

### 手动安装步骤

#### 环境要求

- **Node.js 24+**（依赖原生 TypeScript 类型剥离与内置 `node:sqlite`）
- **Windows 10/11**（完整支持命名管道、Job Object 守护与 AppContainer 沙箱；其他平台仅适用于无桌面外壳的进程内运行）

### 1. 安装依赖

```cmd
cd voidia-system
npm ci

cd ..\voidia-desktop
npm ci
```

### 2. 配置模型与密钥

密钥与配置模板均在 `voidia-data/` 下，详见 [`voidia-data/secrets/README.md`](voidia-data/secrets/README.md)：

- **云端 DeepSeek**：在 `voidia-system/` 运行 `npm run secret:set`（写入 Windows 凭据管理器），或在 `voidia-data/secrets/deepseek.key` 填入纯文本 API Key。
- **本地模型预设**：如需切换后端（如 `strata`），将 [`voidia-data/model-profile.example.json`](voidia-data/model-profile.example.json) 复制为 `voidia-data/model-profile.json`。
- **运行时配置**：如需覆写默认参数或禁用内置工具组，将 [`voidia-data/voidia.config.example.json`](voidia-data/voidia.config.example.json) 复制为 `voidia-data/voidia.config.json`。

### 3. 启动

- **命令行模式**：双击或运行 [`voidia-system/voidia-chat.cmd`](voidia-system/voidia-chat.cmd)
- **桌面端模式**：双击或运行 [`voidia-desktop/voidia-desktop.cmd`](voidia-desktop/voidia-desktop.cmd)（会自动探测并拉起后台服务，首次运行会执行 `npm run build`）

两个启动器默认使用相对本仓库根目录的 `voidia-system/`、`voidia-data/`、`voidia-workspace/`，也可在启动前通过环境变量 `VOIDIA_SYSTEM_DIR`、`VOIDIA_DATA_ROOT`、`VOIDIA_WORKSPACE` 覆盖。

---

## 占位目录说明

仓库不预置个人数据，首次启动会在 `voidia-data/` 下自动创建空的 SQLite 库。填入自有数据前请先查阅对应说明：

| 目录 | 说明 |
| --- | --- |
| [`voidia-data/README.md`](voidia-data/README.md) | 全部 SQLite 存储清单与哈希链校验规则 |
| [`voidia-data/persona/README.md`](voidia-data/persona/README.md) | 人格库占位说明与 `PersonaStore.define()` 写入方法 |
| [`voidia-data/memory/README.md`](voidia-data/memory/README.md) | 记忆、知识库、情感、情景与探索库说明 |
| [`voidia-data/plugins/README.md`](voidia-data/plugins/README.md) | 内置工具开关、扩展插件、组合包与共享 MCP 配置 |
| [`voidia-data/plugin-packages/README.md`](voidia-data/plugin-packages/README.md) | 已批准组合包快照目录（勿手改） |
| [`voidia-data/plugins-staging/README.md`](voidia-data/plugins-staging/README.md) | 扩展插件待审暂存目录 |
| [`voidia-data/secrets/README.md`](voidia-data/secrets/README.md) | API 密钥配置与安全说明 |
| [`voidia-data/native-sessions/README.md`](voidia-data/native-sessions/README.md) | 原生会话落盘目录 |
| [`voidia-data/computer-use/README.md`](voidia-data/computer-use/README.md) | 可选 Windows 键鼠自动化组件安装入口 |
| [`voidia-data/zemax-adapter/README.md`](voidia-data/zemax-adapter/README.md) | 可选外部光学仿真适配说明 |
| [`voidia-workspace/README.md`](voidia-workspace/README.md) | 默认工作区与沙箱边界 |

人格文本占位模板位于 [`voidia-system/docs/persona/README.md`](voidia-system/docs/persona/README.md)。

仓库保留了 3 份非个人示例清单（被核心测试套件引用）与可选光学桥接源码：

- `voidia-system/examples/mean.plugin.json`：纯计算扩展插件示例
- `voidia-system/examples/measure.package.json`：本地 Node CLI + MCP + Skill 组合包示例
- `voidia-system/examples/zemax-readonly.package.json`：只读工具依赖 Skill 清单示例
- `voidia-system/tools/zemax-control/`：可选 Zemax ZOS-API 守护进程与薄 CLI 源码（不含授权环境与镜头文件）

---

## 验证

安装依赖后可在各自目录执行：

```cmd
cd voidia-system
npm run typecheck
npm run test:unit

cd ..\voidia-desktop
npm run typecheck
npm test
```

> **验证边界声明**：本仓库已同步工作仓已验证基线（`voidia-system @ a7f04ac` 零 AB10 存量超限、`voidia-desktop @ 55a5ca6` 含多面板/项目全景/生活/交互打磨与 302 项单测），并保留启动器与主进程对同级相对目录 `voidia-system/`、`voidia-data/`、`voidia-workspace/` 的优先探测及占位人格模板。完整 `npm ci`、`typecheck`、构建与测试套件可在安装依赖后于本仓库内独立复现；嵌套 ConPTY 或缺少 AppContainer 的环境请仅跑单元测试与构建检查。

---

## 延伸阅读

- 核心说明：[`voidia-system/README.md`](voidia-system/README.md)
- 桌面说明：[`voidia-desktop/README.md`](voidia-desktop/README.md)
- 插件指南：[`voidia-system/docs/guides/native-plugins.md`](voidia-system/docs/guides/native-plugins.md)
- 联网与检索：[`voidia-system/docs/guides/web-access.md`](voidia-system/docs/guides/web-access.md)
- 沙箱与所有者通道：[`voidia-system/docs/guides/sandbox-and-owner-channel.md`](voidia-system/docs/guides/sandbox-and-owner-channel.md)
- Native 引擎架构：[`voidia-system/docs/guides/native-engine-default-switch.md`](voidia-system/docs/guides/native-engine-default-switch.md)
- 编队协作：[`voidia-system/docs/guides/agent-orchestration-collaboration-2026-12-19.md`](voidia-system/docs/guides/agent-orchestration-collaboration-2026-12-19.md)

## 许可

Apache License 2.0。统一仓库地址：`https://github.com/chhl-ui/Voidia`。
