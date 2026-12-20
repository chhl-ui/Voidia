# `plugins-staging/` — 扩展插件待审目录（占位）

此目录由 VOIDIA 运行时自动维护，按内容摘要保存待审扩展插件草案：`<id>/<sha256>/`。

- 导入或生成草案时不会执行业务代码，只在隔离 AppContainer/权限约束下运行测试与参数探测。
- 审阅并批准后，系统才会把受审版本写入 `../plugins/<id>/`。
- 可参考示例：`../../voidia-system/examples/mean.plugin.json`。
