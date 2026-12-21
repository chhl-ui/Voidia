# Native 插件使用指南

在桌面工作台打开「演进与插件」。**内置插件**控制随核心发布的工具组，**组合插件**把 CLI 命令、MCP 服务与配套 Skill 装进同一个功能包，**扩展插件**管理经所有者审阅的纯计算工具。「演进资产」仍可查看其他资产。升级代码后先重启服务和桌面端，确保双方都支持插件管理协议。

## 试用一个扩展

1. 下载或直接选择仓库中的 [样本均值插件](../../examples/mean.plugin.json)。在「扩展插件」点「导入并测试」，选择该 JSON 文件。导入不需要模型。
2. 点「审阅源码与测试」。核对工具名、版本、SHA-256、输入参数、入口源码、测试源码和隔离测试输出。重点检查正常输入、空数组和非数值输入的处理。随包测试由作者提供，测试通过不能代替独立验证和人工审阅。
3. 确认后点「批准此版本」，重启 **Voidia 服务**，在同一页面确认状态为「已加载」。只刷新桌面页面不会重新注册工具。
4. 在主会话中要求模型调用 `voidia_ext_sample_mean`，输入 `{"values":[1,2,3]}`。按权限提示决定是否授权。预期结果为 `{"count":3,"mean":2}`。批准某个版本和授权执行该工具是两项独立决定。
5. 用完点「停用」。服务会注销工具并取消在途调用。待审版本可直接「拒绝」。在「已退役」内对仍有完整源码、测试和清单的版本点「重新送审」，会重跑测试并创建新的待审记录。

也可以点「生成草案」，填入插件标识、名称和计算需求后点「生成并测试」。这会调用已配置的模型，可能向云端发送需求并产生费用。避免填写敏感信息。生成成功后仍需审阅、批准和重启。

## 试用一个组合插件

仓库的 [measure.package.json](../../examples/measure.package.json) 同时提供 CLI、MCP 和 Skill。它只在本机运行 Node 计算，不调用外部服务。

1. 打开「组合插件」，点「导入 JSON 或 SKILL.md」，选择该文件。也可以直接选择已有的 `SKILL.md`，或点「导入文件夹」选择含 `manifest.json` 的目录。预览会显示完整清单、包内脚本和 Skill 正文；这一步只读取清单，不运行程序。
2. 核对程序路径、固定参数、脚本和 Skill 内容后点「批准安装」。新安装的包默认停用。点「启用」后，卡片显示「重启后加载」。
3. 重启 **Voidia 服务**。加载成功后，CLI 工具为 `voidia_ext_cli_measure_double`，MCP 工具为 `mcp__measure_demo__square`，Skill 在会话文本出现 `@measure`、`arithmetic` 或配置的触发词时注入。示例触发词是「计算平方」「算两倍」「数值小助手」。
4. 在对话中用包含触发词的请求试算，例如「用数值小助手计算平方」。首次调用按权限提示确认。外部 Skill 进入上下文后会话会被标记污点，非只读操作可能需要重新确认权限。
5. 点「停用」会立即注销该包的 CLI、MCP 工具并停止注入对应 Skill。需要升级时先停用旧版，再导入新版本；确认上一版本可用后，可在停用状态下「回退」。卸载只移除该包的状态，历史快照和外部引用的共享 MCP 服务仍然保留。

「组合插件」页顶部的「共享 MCP 服务」列出所有者已登记的服务和预置。点「引用」会把 `{ "ref": "服务名" }` 加入当前清单。共享服务另由 MCP 配置管理，启停它会影响所有引用方；停用或卸载组合插件不会改写这份配置。

## 管理内置工具

按名称、标识或工具名搜索，展开查看本次运行已登记的工具。开关保存到当前配置文件的 `plugins.disabled`，重启服务后生效，重启前可撤销。默认禁用列表为空。下例只关闭知识库检索工具，知识库数据保留。

```json
{
  "plugins": {
    "disabled": ["kb"]
  }
}
```

| 分组 | 可配置标识 |
| --- | --- |
| 会话检索、意图提醒、技能管理 | `sessions`、`intents`、`skills` |
| Firecrawl 联网、学术检索、知识库检索 | `firecrawl`、`academic`、`kb` |
| 交付物自检、文档结构检查 | `artifacts`、`doc-inspect` |
| 子任务、并行专才、探索与黑板 | `subtask`、`fanout`、`exploration` |

未知或重复标识会使配置校验失败。账本、权限、审计、停止和启动完整性保持启用。开关只影响对应工具的注册。例如，缺少密钥时 Firecrawl 显示不可用，原生免密钥的 `web_search` 和 `web_fetch` 仍按[联网规则](web-access.md)运行。

## 编写插件包

参考[可导入的完整示例](../../examples/mean.plugin.json)。顶层 JSON 有三个字段。桌面导入文件上限为 256 KiB，清单、入口和测试各限 64 KiB。

| 字段 | 内容 |
| --- | --- |
| `manifest` | 对象，含 `apiVersion`、`id`、`name`、`version`、`description`、`entryPoint`、`toolName` 和 `capabilities` |
| `indexTs` | 字符串，使用 Node 24 可擦除 TypeScript，导出 `createPluginTool()` |
| `indexTestTs` | 字符串，用 `node:test` 和 `node:assert/strict` 从 `./index.ts` 引入工具，至少一个测试通过且测试进程成功退出 |

- 当前接口为 `apiVersion: "1.0.0"`，能力为 `["compute"]`，入口为 `index.ts`。插件版本采用三个十进制数，如 `1.2.0`。
- 标识以小写字母或数字开头，可含小写字母、数字和连字符，共 3 至 41 个字符。工具名以 `voidia_ext_` 开头，后接 2 至 48 个小写字母、数字或下划线。
- 工厂返回 `{ name, description, parameters, execute(args) }`。工具名与清单一致。输入说明为有 `properties` 的对象型 JSON Schema，数组需给出 `items`，不使用外部引用。工具应在执行时自行校验参数、范围和边界条件。
- 只用参数进行内存计算，返回一个可序列化的 JSON 值。不要向标准输出打印日志。测试限时 15 秒，参数探测和每次调用各限 5 秒。调用请求和进程输出分别限制在 256 KiB，V8 老生代限制为 96 MiB。

## 编写组合插件清单

组合插件的顶层格式为 `voidia-package/1`，一个包可只含 Skill、只含 CLI，或混合多种组件。完整示例见 [measure.package.json](../../examples/measure.package.json)；引用现有光学桥接的 [zemax-readonly.package.json](../../examples/zemax-readonly.package.json) 只提供 Skill 与工具依赖，不安装或启动 OpticStudio。

| 字段 | 内容与限制 |
| --- | --- |
| `format` | 固定为 `"voidia-package/1"`。 |
| `id`、`name`、`version`、`description` | `id` 为 3 至 30 个字符，以小写字母或数字开头，只含小写字母、数字和连字符，且不能与内置组同名。`name` 最多 100 个字符；`version` 为 `x.y.z`；`description` 可省略，最多 1024 个字符。 |
| `files` | 对象，键是包内文件名，值是 UTF-8 文本。最多 32 个文件；文件名不能含目录或反斜杠，也不能使用 Windows 保留设备名。 |
| `cli` | 数组，最多 16 项。每项含 `name`、`command`、`args` 和 `description`；`name` 为小写字母开头的标识。 |
| `mcp` | 数组，最多 8 项。每项是共享引用 `{ "ref": "服务名" }`，或随包 stdio 服务 `{ "serverName", "command", "args" }`。 |
| `skills` | 数组，最多 16 项。每项含 `name`、`markdown` 和可选 `triggers`。 |
| `requiresTools` | 可省略的工具名数组，只接受 `voidia_*` 或 `zemax_readonly`。启用前逐个检查是否已经注册，不会为满足依赖而自动开启或安装工具。 |

- 清单序列化后不能超过 256 KiB；顶层未知字段会被拒绝。桌面端文件夹导入时，`manifest.json` 的 `files` 可写文件名数组，`skills` 可用 `path` 指向包内 `SKILL.md`；桌面端读入这些文件后转成 `files` 对象和 `markdown`，核心只接收最终清单。直接导入单个 `SKILL.md` 时，名称取自文首 front matter，默认版本 `1.0.0`，触发词为空，可在安装前编辑。
- **CLI**：`command` 只能是 `node` 或工作区、数据根、受保护目录之外的本地 `.exe` 绝对路径。`args` 的元素是固定字符串，或 `{ "input": "value", "type": "number" }` / `{ "input": "word", "type": "word" }`。固定参数不能包含斜杠、冒号、换行或 `@latest`；输入只允许有限数值或单个词。工具名自动生成 `voidia_ext_cli_<包id下划线化>_<name>`。每次调用把 `files` 复制到新的临时目录，经只读 AppContainer 直接启动，不经过 shell；限时 15 秒，标准输出和标准错误合计上限 256 KiB。
- **MCP**：`ref` 必须指向所有者配置中已启用的服务，共享服务的配置和启停仍归所有者管理。随包服务只支持 stdio 和固定参数，`serverName` 为 1 至 32 个字母、数字、下划线或连字符且不能含 `__`。工具公开名为 `mcp__<serverName>__<tool>`；与所有者配置或其他已启用包同名时拒绝启用。随包服务以严格沙箱运行，任一服务握手失败时整个包不加载。
- **Skill**：`name` 为 1 至 64 个字母、数字、下划线或连字符，`markdown` 最多 65,536 个字符，`triggers` 最多 16 项。会话最新用户文本包含 `@包id`、Skill 名或任一触发词（不区分大小写）即匹配。每次上下文装配最多注入 3 段、总计不超过 8,000 个字符，每段标为外部参考并把会话标记为污点；不会写入原技能库。

安装把内容快照存于数据根 `plugin-packages/<sha256>.json`，以只追加的 `package.changed` 审计事件记录版本与摘要，安装、启用、停用、回退、卸载都要求所有者通道和递增的 `expectedRevision`。导入和安装不执行程序；启用后要重启服务才会启动随包 MCP、注册 CLI 工具和注入 Skill。停用会立即撤销这些入口并阻断在途调用。重启时若清单依赖缺失、服务未连接、摘要或版本不符，该包显示「未加载」及原因，不注册部分工具。

## 加载、升级与故障排查

测试、参数探测和执行各用独立临时目录及 Windows AppContainer 子进程，结合 Job Object 和 Node 权限控制。宿主不向扩展提供工作区、网络、凭证或所有者接口。调用限已登记的主会话，每次均经过权限守卫并复核源码和清单，结果按外部内容处理。需要文件、联网或外部服务时，使用已有受守卫工具，或单独配置和授权 MCP 服务。

候选包按内容保存在数据根的 `plugins-staging/<id>/<sha256>/`。清单记录探测出的参数和测试源码摘要。批准时复核版本、内容和冲突，仅把清单与入口写入 `plugins/<id>/`。启动注册还要核对资产状态、测试记录及所有者审批回执。手动复制文件无法完成安装。

| 观察到的现象 | 处理方式 |
| --- | --- |
| 同名插件或工具冲突 | 可以先测试新版本。批准前停用旧版本，再批准新版并重启服务。恢复旧版本也需重新送审。 |
| 校验失败或未加载 | 查看卡片上的具体原因。文件与审批内容不符时停止使用，保留原件排查，从可信的原包重新导入。服务不会覆盖现存目录。 |
| 旧版插件没有 `apiVersion` | 历史资产保留在原有分类中，Native 不执行旧版同进程入口。按当前格式移植计算逻辑，重新送审。 |
| 组合插件提示依赖未注册或 MCP 未连接 | 确认所需内置工具已启用，引用的 MCP 服务已启用、已连接且名称一致；随包服务则核对 Node 或 exe 路径、包内文件名和固定参数。修正后重新启用并重启服务。 |
| 组合插件提示摘要不符、版本不符或版本已变化 | 数据根快照被改动或页面操作基于旧版本。不要手改 `plugin-packages/`；刷新后从可信原件重新导入，必要时先停用旧版。 |

## 开发与复测

所有者查询 `plugins` 返回内置组 `builtins`、扩展版本 `managed` 和组合插件 `packages`。变更接口为 `plugins.toggle`、`plugins.package`、`plugins.stage`、`l3.draft`、`l3.approve` 和 `l3.disable`。`plugins.package` 的 `action` 为 `install` / `enable` / `disable` / `rollback` / `uninstall`，必须携带 `pluginId` 与当前的 `expectedRevision`；只有 `install` 需要 `manifest`。组合包变更写入 `package.changed` 审计事件，版本冲突或非所有者写入会被拒绝。桌面端审批和停用时提交 `assetId` 与 `expectedRevision`，避免在过期页面上操作其他版本。

在核心仓运行 `node --test test/runtime/native-plugins.test.ts test/runtime/tool-packages.test.ts test/runtime/tool-surface.test.ts`。`tool-packages.test.ts` 覆盖清单拒绝、所有者通道安装/启停/回退/卸载、真实 CLI 与 MCP 工具调用、共享服务引用和脚本模型的原生回合 Skill 装配。在桌面仓运行 `npm run test:desktop -- --plugins`，用模拟所有者服务验证内置、扩展和组合插件界面操作。核心测试使用隔离数据根和真实 AppContainer。

工厂登记与名称冲突检查参考本地参考库 `badlogic/pi-mono`（MIT，提交 `31e801b2da2f006fd438de2623228bd31f34134d`）的 `packages/coding-agent/src/core/extensions/loader.ts`。实现复用 Voidia 的工具注册表、销毁顺序和进程隔离，外部插件源码始终在隔离进程运行。
