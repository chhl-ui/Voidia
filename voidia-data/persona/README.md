# 人格数据占位说明（`persona.sqlite`）

**本导出包未包含任何真实人格库（`persona.sqlite`）或已审定的人格设定正文。**

## 默认空库行为

VOIDIA 启动时会在 `<VOIDIA_DATA_ROOT>/persona.sqlite` 打开人格库：
- 若文件不存在或表为空，`PersonaStore.renderPrefix()` 返回空字符串；
- 系统**不会**硬编码或伪造默认人设。

## 写入你的人格预设

1. 在 `../voidia-system/docs/persona/` 或任意你选择的 UTF-8 文本文件中编写：
   - `core`：核心身份、协作方式、边界声明；
   - `style`：可执行表达规则（称呼、句式、禁用习惯等）。
2. 在 `voidia-system/` 目录下执行以下脚本写入 `<VOIDIA_DATA_ROOT>/persona.sqlite`：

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

3. 也可按同样方式写入 `voidia` 等其他预设名。运行期间可在终端或桌面端用 `/persona <预设名>`（桌面端支持 `Ctrl+Shift+P`）切换。

## 迁移与备份

- 完整备份/导入可使用 `src/cli/archive.ts`（同时校验 `core.sqlite`、`memory.sqlite`、`persona.sqlite` 等哈希链）。
- 请勿在导出或公开分享前保留包含个人隐私的 `persona.sqlite`。
