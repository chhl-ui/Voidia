# 记忆与状态数据占位说明

**本导出包未包含任何真实记忆数据、知识库索引、对话记录或个人画像。**

## 运行时实际存储位置

以下数据库文件均位于上一级目录 `../`（即 `<VOIDIA_DATA_ROOT>/`），首次启动时自动创建空库：

- `memory.sqlite`：长期记忆（事实、观察、意图、钉住条目、会话摘要卡片），带只追加哈希链。
- `kb.sqlite`：本地知识库文档分块与检索索引。
- `emotion.sqlite`：情感状态事件与当前状态投影，带只追加哈希链。
- `episodes.sqlite`：重要情景记录（隐私等级默认为 `private`，不进入离线自动诊断池）。
- `proactive.sqlite`：主动提醒与留言记录。
- `reminders.sqlite`：定时提醒条目。
- `exploration.sqlite`：长任务探索分支、协作队黑板与后台检查点。

> 本子目录 `memory/` 仅作为占位说明目录，运行时**不会**从这里读取 SQLite 文件。

## 如何初始化 / 导入 / 清理

- **全新开始**：直接启动 VOIDIA 即可，运行时会在 `voidia-data/` 下新建空库，所有记忆从零累积。
- **迁移已有记忆**：请使用 `voidia-system` 中的归档命令（`src/cli/archive.ts`）进行带哈希链校验的导出与导入，不要只拷贝单个 WAL 文件。
- **查看/管理 CLI**：可在 `voidia-system/` 下使用 `src/cli/memory.ts`、`src/cli/kb.ts`、`src/cli/emotion.ts` 相关子命令。
- **注意**：`core.sqlite`（任务账本与审计链）和 `native-sessions/*.sqlite`（对话原记录）同样属于个人运行数据，本导出包已全部剔除。
