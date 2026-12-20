# 人格设定目录（占位说明）

本目录仅保留人格文本的目录结构与占位模板，**不包含实际已审定的人格提示词正文**。

## 运行时如何读取人格

VOIDIA 运行时从数据根 `<VOIDIA_DATA_ROOT>/persona.sqlite` 读取激活的人格预设，不会自动加载本目录下的 `.txt` 文件。空库时 `PersonaStore.renderPrefix()` 返回空串——系统不会硬编码默认人设。

## 如何填入你自己的人格

1. 按需要编辑 `priestess/core.txt` 与 `priestess/style.txt`（或准备任意自定义预设名，如 `voidia`、`assistant` 等）。
2. 通过 `PersonaStore` API 写入 `<VOIDIA_DATA_ROOT>/persona.sqlite`（当前没有单独的 `voidia persona` CLI 子命令）：

```sh
node --disable-warning=ExperimentalWarning --input-type=module -e "
import { readFileSync } from 'node:fs'
import { PersonaStore } from './src/persona/store.ts'
const s = PersonaStore.open('../voidia-data/persona.sqlite')
s.define({ kind: 'owner' }, {
  preset: 'priestess',
  core: readFileSync('./docs/persona/priestess/core.txt', 'utf8'),
  style: readFileSync('./docs/persona/priestess/style.txt', 'utf8'),
})
s.switchTo({ kind: 'owner' }, 'priestess')
console.log('active:', s.activePreset())
s.close()
"
```

3. 也可在已启动的会话中使用 `/persona <预设名>` 切换已入库预设（下一回合生效）。

## 约束提醒

- 人格文本只影响表达方式与前缀上下文，**不改变** K2a 权限守卫、任务账本、审批边界或沙箱策略。
- 避免把个人隐私信息、密钥或本机敏感路径写入人格文本。
