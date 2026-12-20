# 空想 (Voidia) 干净导出包

本目录是从本机仓库抽取并完成全量重命名（中文名 **空想** / 英文名 **Voidia**）的**干净、无个人数据**完整源码与运行骨架快照（核心引擎 + 桌面端 + 数据根占位 + 工作区占位）。

- 源核心仓：`prts-system` @ `3680756`（`main`）
- 源桌面仓：`prts-desktop` @ `56c2bd7`（`refactor/field-grid-react`）
- 导出日期：2026-12-20
- 重命名范围：全仓目录、文件名、环境变量（`VOIDIA_*`）、工具名（`voidia_*`）、配置名（`voidia.config.json`）、前端接口（`window.voidia`）与界面品牌均已改为 **空想 / Voidia**（仅 `package.json` 中指向原外部 GitHub 仓库的 URL 保留原字面量）。

## 目录结构

```text
Voidia/
├── README.md                 # 本说明
├── voidia-system/              # 受保护核心与运行时源码（纯 TypeScript + node:sqlite）
│   ├── src/                  # 账本、审计、权限守卫、沙箱、记忆/人格/情感/演进等核心模块
│   ├── test/                 # 单元/集成测试套件
│   ├── scripts/              # 验证与运维脚本
│   ├── examples/             # 官方示例插件与组合包清单（mean / measure / zemax-readonly）
│   ├── tools/zemax-control/  # 可选光学仿真控制源码（无镜头文件与本机运行时）
│   ├── docs/persona/         # [已占位] 人格设定模板与入库说明
│   ├── voidia.config.example.json
│   └── voidia-chat.cmd         # 终端启动器（已改为相对路径默认值）
├── voidia-desktop/             # Electron + React 桌面端源码（经命名管道对接所有者通道）
│   ├── src/                  # React 工作台源码
│   ├── renderer/             # 主题资产与旧版对照渲染层
│   ├── test/                 # 桌面端测试
│   └── voidia-desktop.cmd      # 桌面启动器（已改为相对路径默认值）
├── voidia-data/                # [干净骨架] 运行时数据根占位（无真实 SQLite / 记忆 / 人格 / 密钥 / 会话）
│   ├── README.md             # 数据根与全部 SQLite 存储说明
│   ├── voidia.config.example.json
│   ├── model-profile.example.json
│   ├── persona/README.md     # 人格数据占位说明
│   ├── memory/README.md      # 记忆、知识库与状态数据占位说明
│   ├── plugins/README.md     # 内置/扩展/组合插件与 MCP 占位说明
│   ├── plugin-packages/      # 组合插件快照目录占位
│   ├── plugins-staging/      # 扩展插件待审目录占位
│   ├── secrets/README.md     # API 密钥配置占位说明
│   ├── native-sessions/      # 原生会话目录占位
│   ├── computer-use/         # 可选 Windows 键鼠自动化占位
│   ├── zemax-adapter/        # 可选光学适配数据占位
│   └── logs/                 # 运行日志目录占位
└── voidia-workspace/           # [干净骨架] 默认工作区占位（无个人项目文件）
    └── README.md
```

## 已剔除与已占位的内容

| 类别 | 处理方式 |
| --- | --- |
| Git 历史与构建缓存 | 未包含 `.git/`、`node_modules/`、`out/`、`dist/`、`__pycache__/` |
| 本地工作痕迹 | 未包含 `.rivet/`、`.agents/`、`.scratch/`、`.screenshots/`、`.shots/`、`.rhinelab-build/`、`docs/handoffs/`、`docs/TODO.md`、`*.log` |
| 记忆、会话与业务库 | 未包含任何 `*.sqlite`、`native-sessions/`、`dsh-home/`、`core.sqlite`、`memory.sqlite`、`kb.sqlite`、`emotion.sqlite`、`episodes.sqlite`、`skills.sqlite` 等，改放占位说明 |
| 人格设定正文 | 已剔除 `persona.sqlite`，并将 `voidia-system/docs/persona/priestess/{core,style}.txt` 与 `docs/archive/prompt-priestess-persona-2026-11-05.md` 替换为占位模板 |
| 密钥与凭据 | 未包含 `secrets/*.key` 或任何真实令牌 |
| 已装插件与外部运行时 | 未包含 `plugin-packages/`、`plugins-staging/`、`mcp-servers.json`、`computer-use/` 二进制、`zemax-adapter/` 镜头与运行时 |
| 个人工作区 | 未包含任何个人项目文件 |
| 本机默认路径 | `voidia-chat.cmd` / `voidia-desktop.cmd` 已改为相对本包根目录（`%~dp0..`）；`src/runtime/native/zemax-readonly.ts` 中的默认用户名回退已清空 |

## 保留的示例（非个人数据）

- `voidia-system/examples/mean.plugin.json`：纯计算扩展插件官方示例（被测试套件引用）
- `voidia-system/examples/measure.package.json`：本地 Node CLI + MCP + Skill 组合包示例（被测试套件引用）
- `voidia-system/examples/zemax-readonly.package.json`：只读工具依赖 Skill 清单示例
- `voidia-system/tools/zemax-control/`：可选 Zemax ZOS-API 守护进程与薄 CLI 源码（不含授权环境与镜头文件，测试套件会引用）

## 首次使用步骤

环境要求：**Node.js 24+**（Windows 推荐，桌面端通过命名管道连接核心服务）。

1. **安装依赖**
   ```cmd
   cd voidia-system
   npm ci

   cd ..\voidia-desktop
   npm ci
   ```
2. **配置模型与密钥**（详见 `voidia-data/secrets/README.md`）
   - 云端 DeepSeek：在 `voidia-system/` 运行 `npm run secret:set`，或在 `voidia-data/secrets/deepseek.key` 填入 API Key。
   - 如需自定义配置：将 `voidia-data/voidia.config.example.json` 复制为 `voidia-data/voidia.config.json`；需要切换模型预设时将 `model-profile.example.json` 复制为 `model-profile.json`。
3. **（可选）写入自定义人格**
   - 详见 `voidia-data/persona/README.md` 与 `voidia-system/docs/persona/README.md`。不写入也可直接启动（空库返回空前缀，不编造默认人设）。
4. **（可选）安装插件 / 组合包 / MCP**
   - 详见 `voidia-data/plugins/README.md` 与 `voidia-system/docs/guides/native-plugins.md`。
5. **启动**
   - 仅命令行：双击 `voidia-system\voidia-chat.cmd`
   - 完整桌面端：双击 `voidia-desktop\voidia-desktop.cmd`（会自动检查并拉起后台服务，首次会执行 `npm run build`）

## 验证命令（可选）

```cmd
cd voidia-system
npm run typecheck
npm run test:unit

cd ..\voidia-desktop
npm run typecheck
npm test
```

> 说明：如本机开启了嵌套 ConPTY 或缺少 AppContainer 环境，请仅运行单元/构建检查，或按 `voidia-system/README.md` 中的分层测试说明执行。
