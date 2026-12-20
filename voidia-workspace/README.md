# `voidia-workspace` — 空想 (Voidia) 默认工作区（干净占位）

本目录是空想（Voidia）执行文件读写与命令行任务的默认工作区（`VOIDIA_WORKSPACE`），**在导出包中不包含任何个人项目文件或历史产物**。

## 安全边界

- OS 沙箱与 `Authority.guard` 将模型可见的文件读写限制在本工作区内。
- 受保护数据根 `../voidia-data/` 对模型与受限子进程隔离，不会作为普通工作目录开放。
- 你可以把需要 VOIDIA 协助处理的项目放进本目录，或在启动前通过环境变量 `VOIDIA_WORKSPACE` 指向其他目录。
