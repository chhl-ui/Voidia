# `secrets/` — 凭据占位说明

**本导出包不包含任何 API 密钥或令牌。**

## 如何配置密钥

1. **DeepSeek API Key**（使用云端模型时必需）：
   - 方式 A（推荐，写入 Windows 凭据管理器）：在 `voidia-system/` 下执行 `npm run secret:set`。
   - 方式 B（本地文件）：在本目录创建 `deepseek.key`，仅写入纯文本 API Key（无多余空行）。
2. **Firecrawl API Key**（仅启用 `firecrawl` 联网工具时需要）：
   - 在本目录创建 `firecrawl.key`。
3. **自定义 MCP 服务密钥**：
   - 在本目录创建 `<secret-name>.key`，并在 `mcp-servers.json` 中用 `envSecretKeys` 引用。

## 安全提醒

- 绝对不要把 `*.key` 文件提交到 Git 仓库或分享给他人。
- 使用本地模型预设（如 `strata`）时不需要云端 API Key。
