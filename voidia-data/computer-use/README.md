# `computer-use/` — 可选 Windows Computer Use 组件（占位）

本导出包未包含任何第三方预编译二进制文件（如 `win-x64` 可执行文件）。

如确需启用桌面键鼠自动化，请先查阅 `../../voidia-system/docs/guides/windows-computer-use.md`，再按需执行：

```sh
cd ../../voidia-system
npm run install:computer-use
```

并在 `../voidia.config.json` 中显式设置 `"computerUse": { "enabled": true }`（默认 `false`）。
