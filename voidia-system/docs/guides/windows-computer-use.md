# Windows 电脑操作

VOIDIA Native 在 Windows x64 上通过 `voidia_computer_use` 调用 CUA 0.3.0-rc.4。桌面工作台和命令行共用所有者审批。仓库默认关闭，本机按数据根开启。无需启动 DeepSeek Harness，也无需安装 DSH、Cordis 或 MCP 服务。

## 使用

重启 VOIDIA 服务后，在主会话里先试一条只读请求。

> 列出正在运行的应用，找到记事本并读取它的窗口列表。不要启动应用，也不要改动任何内容。

审批卡会提示目标、动作和参数。每次批准仅适用于当前会话中的这一次调用。拒绝后工具不会执行。读取的窗口标题、控件文本或截图可能包含隐私，结果会进入当前模型上下文。**使用云端模型时，先确认内容可以发往该端点。** 不要让模型输入密码或密钥。输入参数可能留在会话历史或所有者审批记录中。

- 支持使用控件树的纯文本交互。视觉模型还可使用窗口截图。截图存入数据根的 `native-attachments`，工具只返回附件引用。纯文本模型会收到图片省略提示。
- 窗口操作可能改变工作区以外的内容。它使用桌面用户权限，不能依靠工作区文件沙箱限制目标应用。工作区撤销无法撤回已经发送的输入。请核对应用身份、窗口和实际输入，尤其是可能发送消息、执行命令或改写文件的操作。
- 只允许已登记的前台主会话。子会话、离屏时钟、未登记或已释放的会话、`local-only` 会话或任务无法调用。绑定任务时仅允许 `active` 阶段。`/sandbox view` 仅开放观察。关闭工具时将 `computerUse.enabled` 设为 `false`，再重启服务。
- 不支持全局键鼠注入、持续按住按键、剪贴板粘贴、任意可执行路径、任意原生请求和运行代码。部分应用会忽略后台窗口消息。超时或断开后先由人检查现场，避免重复提交。

## 安装与核验

从受信任的 rc.4 Windows x64 安装目录取完整的 `native\bin\win-x64`。以下是本机命令，其他机器按实际路径调整。

```powershell
Set-Location C:\voidia-system
$source = 'C:\dsh.86\resources\app.asar.unpacked\dsh\node_modules\@deepseek-ai\dsh-cua-windows\native\bin\win-x64'
npm run install:computer-use -- $source C:\voidia-data
npm run verify:computer-use -- C:\voidia-data
```

安装器先校验再复制到 `<dataRoot>\computer-use\win-x64`。已有目录仅做复核，不覆盖。安装命令不会修改配置。把下列字段合并到实际生效的 `voidia.config.json`（字段位置见[配置示例](../../voidia.config.example.json)），保留已有字段。指定了 `VOIDIA_CONFIG_PATH` 时使用该文件。

```json
{
  "computerUse": { "enabled": true }
}
```

`verify:computer-use` 需要已解锁桌面和 .NET Framework 的 C# 编译器。它会在临时目录生成一个随机命名的 WinForms 程序，枚举应用后核对该程序自己写出的 HWND 和标题，只在这个窗口读控件、填值、截图、点击并检查回读。测试结束回收程序和临时附件。它直接验证适配器，不会开启真实模型会话。权限、取消、参数校验和工具注册由以下自动测试覆盖。

```powershell
node --test test/runtime/computer-use.test.ts test/runtime/computer-use-session.test.ts test/runtime/tool-surface.test.ts
```

## 工具调用顺序

| 动作 | 输入与结果 |
| --- | --- |
| `getCapabilities` | 查询桌面锁定状态和系统权限。 |
| `listApps`、`findApps` | 前者枚举正在运行的应用，后者用 `query` 搜索安装目录中的应用名称。两者返回会话内的 `app` 令牌，重新发现会替换旧令牌。 |
| `launchApp`、`activate` | 传入 `app`，分别显式启动或激活。仅查询窗口不会自动启动应用。 |
| `listWindows` | 传入 `app`，取得该应用的 `windowId`、标题和范围。之后所有窗口操作都要带 `app` 和 `windowId`。 |
| `show`、`getState`、`screenshot` | 分别恢复窗口、读取 UI Automation 控件树、取得 PNG 附件。观察范围限单个窗口。 |
| `invoke`、`setValue`、元素 `click` | 使用最近一次 `getState` 的 `snapshotId` 和 `elementId`。设置值使用 `text`。 |
| `typeText`、`pressKey` | 传入 `text` 或 `key`。组合键可传 `modifiers` 数组，支持 ctrl、alt、shift。 |
| `mouseMove`、坐标 `click`、`scroll`、`drag` | 使用最近截图的窗口内像素坐标。移动、点击、滚动用 `x,y`，滚动另传 `deltaLinesX` 或 `deltaLinesY`，拖动用 `fromX,fromY,toX,toY`。 |

一次输入会作废旧的控件快照与截图坐标。重新观察，再决定是否继续。助手返回的 `dispatched` 只表示动作是否已投递。空闲五分钟或会话关闭会释放连接，之后需要重新发现应用。

## 接线和版本

- [工具实现](../../src/runtime/tools/computer-use.ts) 对方法和参数逐项校验。原生应用句柄仅存在宿主内存中。外部观察会标记会话为 `external`。未登记为只读的桌面动作进入任务的不可撤销动作清单。
- [同步守卫](../../src/runtime/guards/authority-wiring.ts) 和 [Authority](../../src/authority/authority.ts) 通过 `system:computer-use:<method>:<参数摘要>` 消费单次批准。摘要覆盖完整参数。持久授权和模型伪造的审批应答不能代替单次批准。输入沿用凭据出站检查。
- [Windows 传输](../../src/runtime/execution/cua-windows.ts) 使用协议 1、命名管道和独立的会话连接。首次调用才启动，按原生文件清单复核 SHA-256，校验启动器、协议、实例、请求 ID 与帧大小。取消、超时和连接错误会释放当前连接，不自动重放。
- 本机桌面压缩包里的源码可读，但同名 exe 和 DLL 内容为截断的 JSON。安装使用本机相同版本的完整 Windows 文件，逐项与安装包 app.asar 清单核对过。exe 的 SHA-256 为 `fc1740af4f1d96b1c04faba891275af3de2b11e5c3ecefc4d269c2de36508b1e`。其他构建或签名版本需要重新审查协议与完整文件指纹。仓库不分发第三方二进制。
