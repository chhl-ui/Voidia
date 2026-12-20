# `plugin-packages/` — 组合插件快照目录（占位）

此目录用于保存经所有者批准安装的 `voidia-package/1` 组合插件快照，文件名格式为 `<sha256>.json`。

- **请勿手动修改或拷贝文件到此目录**：运行时会核对 `core.sqlite` 中的 `package.changed` 审计事件及 SHA-256 摘要，不符即拒绝加载。
- 正确安装入口：桌面端「演进与插件 → 组合插件 → 导入 JSON 或 SKILL.md」。
- 可参考示例：`../../voidia-system/examples/measure.package.json`。
