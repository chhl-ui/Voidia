# 插件、扩展与外部工具占位说明

**本导出包未包含任何已安装的第三方插件、共享 MCP 配置或私有扩展包。**

VOIDIA 的插件体系分为四类，详细规范见 `../../voidia-system/docs/guides/native-plugins.md`：

## 1. 内置插件（Builtin Plugins）

随核心发布、默认全部启用的 11 个可选工具组：
`sessions`、`intents`、`firecrawl`、`academic`、`skills`、`kb`、`artifacts`、`doc-inspect`、`subtask`、`fanout`、`exploration`。

如需禁用，请在 `../voidia.config.json` 中配置：

```json
{
  "plugins": {
    "disabled": ["kb"]
  }
}
```

（修改后重启服务生效；账本、权限、审计、停止与启动完整性不可禁用。）

## 2. 扩展插件（纯计算工具）

- 待审包由系统写入 `../plugins-staging/<id>/<sha256>/`。
- 经所有者审批后，由系统写入本目录 `../plugins/<id>/`。
- **手动复制文件无法完成安装或加载**。
- 可导入示例：`../../voidia-system/examples/mean.plugin.json`。

## 3. 组合插件（`voidia-package/1`：CLI + MCP + Skill）

- 批准安装后的只读快照存放于 `../plugin-packages/<sha256>.json`，配合 `core.sqlite` 中的 `package.changed` 审计事件校验摘要。
- 可导入示例：
  - `../../voidia-system/examples/measure.package.json`（本地 Node 计算 CLI + MCP + Skill）
  - `../../voidia-system/examples/zemax-readonly.package.json`（可选光学桥接 Skill 清单，不含 OpticStudio 本体）

## 4. 共享 MCP 服务（`../mcp-servers.json`）

如需接入外部 MCP Server，请通过所有者通道（`/mcp` 或桌面端「演进与插件」）管理 `<VOIDIA_DATA_ROOT>/mcp-servers.json`。

- 敏感密钥不要直接写入 `mcp-servers.json`；应放到 `../secrets/<name>.key` 并通过 `envSecretKeys` 引用。
- 默认外部服务以 `strict` 沙箱运行，未声明为 `readOnlyTools` 的工具在受污染会话中按高危变更处理。

## 关于可选域适配

核心仓 `voidia-system/tools/zemax-control/` 保留了 Zemax ZOS-API 守护进程与薄 CLI 的示例/源码（测试套件会引用它），但本导出包**不包含** `zemax-adapter/` 下的镜头文件、本机运行时数据或 OpticStudio 授权环境。
