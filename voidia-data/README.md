# `voidia-data` — 空想 (Voidia) 运行时数据根（干净占位骨架）

本目录是空想（Voidia）的受保护数据根（`VOIDIA_DATA_ROOT`），**在导出包中不包含任何真实 SQLite 数据库、记忆、人格、会话、插件包、日志或密钥**。

> 注意：VOIDIA 首次启动时会直接在本目录根下按需自动创建空的 SQLite 数据库文件（如 `core.sqlite`、`memory.sqlite`、`persona.sqlite` 等）。下方子目录中的 `README.md` 是占位说明，方便你在迁移、备份或填入自有数据时对照。

## 自动生成的 SQLite 存储清单

| 文件名 | 作用 | 是否含只追加哈希链 |
| --- | --- | --- |
| `core.sqlite` | 任务账本（K1）、审计日志（K4）、权限授权（K2a） | 是 |
| `memory.sqlite` | 长期记忆、事实、观察、意图、钉住、会话卡片 | 是 |
| `persona.sqlite` | 人格预设（`core` / `style`）与当前激活状态 | 是 |
| `emotion.sqlite` | 情感状态记录与演化 | 是 |
| `skills.sqlite` | 技能库与受管策略 | 是 |
| `meta-assets.sqlite` | 演进元资产图与策略包 | 是 |
| `kb.sqlite` | 本地知识库分块与检索索引 | 否（可重建索引） |
| `cost.sqlite` | 模型调用成本与预算闸门记录 | 否 |
| `episodes.sqlite` | 情景记录（默认 `private`） | 否 |
| `exploration.sqlite` | 长任务探索分支、队黑板与后台检查点 | 否 |
| `proactive.sqlite` | 主动提醒与留言状态 | 否 |
| `reminders.sqlite` | 定时提醒存储 | 否 |
| `canvas-layout.sqlite` | 桌面端神经画布布局 | 否 |
| `owner-v2.sqlite` | Owner Protocol v2 事件与回放状态 | 否 |

> 若任意带哈希链的库校验失败（`verifyChain()` 为 `false`），运行时会拒绝启动或自动禁用对应存储，不会静默吞错。

## 配置文件占位

- `voidia.config.example.json`：强类型运行时配置模板。需要覆写默认值时复制为 `voidia.config.json`（未知字段会报错）。
- `model-profile.example.json`：模型后端预设模板（`deepseek` / `strata`）。复制为 `model-profile.json` 后生效；不存在时不覆盖环境变量。
- `mcp-servers.json`（按需手动或经所有者通道创建）：共享 MCP 服务注册表，见 `plugins/README.md`。

## 子目录占位说明

- [`persona/`](./persona/README.md)：人格设定数据占位说明
- [`memory/`](./memory/README.md)：记忆、知识库与状态数据占位说明
- [`plugins/`](./plugins/README.md)：内置插件、组合插件、扩展插件与 MCP 服务占位说明
- [`plugin-packages/`](./plugin-packages/README.md)：已安装的组合插件快照目录
- [`plugins-staging/`](./plugins-staging/README.md)：待审扩展插件暂存目录
- [`secrets/`](./secrets/README.md)：API 密钥目录占位说明
- [`native-sessions/`](./native-sessions/README.md)：原生会话落盘目录
- [`computer-use/`](./computer-use/README.md)：可选 Windows 键鼠自动化组件目录
- [`zemax-adapter/`](./zemax-adapter/README.md)：可选外部光学仿真适配目录
- [`logs/`](./logs/README.md)：运行日志目录
