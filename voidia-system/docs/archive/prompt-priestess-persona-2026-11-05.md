# 人格文本撰写与落库说明（占位版）

> 本文件在干净导出包中已替换为占位说明，原角色设定的提示词正文已移除。

## 用途

用于指导编写可写入 `PersonaStore.define()` 的两段人格文本：

- `core`（核心设定，建议 ≤ 800 字）：定义身份、协作关系与系统边界底线。
- `style`（表达风格，建议 ≤ 300 字）：定义称呼、句式、克制规则与切换方式，写成可执行条目。

## 编写建议

- 人格文本不应承诺超出 VOIDIA 权限边界的能力（不能绕过权限守卫、不能自行批准任务或采用技能、不能读取未授权文件）。
- 不要把「提示词」「设定」「角色扮演」等元信息写进正式文本。
- 不要在文本里写入个人真实信息、API 密钥或本机私密路径。

## 落库命令（参考）

当前 CLI 没有独立的 `voidia persona` 子命令，需通过 `PersonaStore` API 写入 `<VOIDIA_DATA_ROOT>/persona.sqlite`：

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

`renderPrefix()` 的输出为 `core + "\n" + style`；空库时返回空串，不会硬编码默认人设。
