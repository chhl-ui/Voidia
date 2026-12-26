/**
 * P2-5 回归：输入框斜杠补全必须覆盖 owner-v2-client 实际支持的每条命令。
 * 此前 /task /accept /reject /cancel /correct /forget 能执行却不出现在补全里。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'voidia-suggestions-'))
let suggestions
try {
  writeFileSync(join(dir, 'workspace.mjs'), "export const sessionName = (s) => s.title || s.preview || s.sessionId\n")
  const src = readFileSync(new URL('../src/renderer/lib/suggestions.ts', import.meta.url), 'utf8')
  writeFileSync(join(dir, 'suggestions.mts'), src.replace("from './workspace'", "from './workspace.mjs'"))
  ;({ suggestions } = await import(pathToFileURL(join(dir, 'suggestions.mts')).href))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

test('斜杠补全列表与 owner-v2-client 的 handleSlash 命令集一一对应，不再漏命令', () => {
  const clientSrc = readFileSync(new URL('../src/main/owner-v2-client.ts', import.meta.url), 'utf8')
  const handled = [...clientSrc.matchAll(/case '(\/[a-z-]+)':/g)].map((m) => m[1])
  assert.ok(handled.length >= 17, `owner-v2-client 应至少支持 17 条命令，实得 ${handled.length}`)
  const listed = suggestions('/', [], '').map((item) => item.label)
  assert.deepEqual([...listed].sort(), [...handled].sort(), '补全列表与 handleSlash 命令集不一致')
})

test('/switch 仍按会话标题过滤，/model 仍提示内置预设', () => {
  const switched = suggestions('/switch ', [
    { sessionId: 's1', live: true, title: '光学系统' },
    { sessionId: 's2', live: true, title: '归档对账' },
    { sessionId: 's3', live: false, resumable: true, title: '重启前会话' },
    { sessionId: 's4', live: false, title: '已归档' },
  ], 's2')
  assert.deepEqual(switched.map((item) => item.value), ['/switch s1', '/switch s3'])
  assert.deepEqual(suggestions('/model ', [], ''), [], '空参数留给回车查询当前预设')
  assert.deepEqual(suggestions('/model d', [], '').map((item) => item.value), ['/model deepseek'])
  assert.deepEqual(suggestions('/model s', [], '').map((item) => item.value), ['/model strata'])
})
