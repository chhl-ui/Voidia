/**
 * PD1：桌面 `src/shared/protocol.types.ts` 必须与 voidia-system 的
 * `src/runtime/owner-protocol.ts` 词表一致（纯漂移断言，不依赖构建）。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const DEFAULT_SOURCE = ['voidia-system', 'prts-system']
  .map((dir) => path.join(ROOT, '..', dir, 'src', 'runtime', 'owner-protocol.ts'))
  .find((p) => fs.existsSync(p))
  || path.join(ROOT, '..', 'prts-system', 'src', 'runtime', 'owner-protocol.ts')
const SOURCE = process.env.VOIDIA_OWNER_PROTOCOL || process.env.PRTS_OWNER_PROTOCOL || DEFAULT_SOURCE
const TARGET = path.join(ROOT, 'src', 'shared', 'protocol.types.ts')

test('PD1 protocol.types.ts 与 voidia-system owner-protocol.ts 同步（漂移检测）', async () => {
  if (!fs.existsSync(SOURCE)) {
    assert.fail(`找不到协议源：${SOURCE}（设置 VOIDIA_OWNER_PROTOCOL 指向 owner-protocol.ts）`)
  }
  const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'extract-protocol-types.mjs')).href)
  const expected = mod.render(fs.readFileSync(SOURCE, 'utf8'))
  const actual = fs.readFileSync(TARGET, 'utf8')
  assert.equal(actual, expected, 'protocol.types.ts 已漂移：请运行 npm run protocol:sync')
  assert.match(actual, /export const QUERY_WHAT = \[/, '缺少 QUERY_WHAT 运行时常量')
  assert.match(actual, /export const OWNER_MUTATE_OP = \[/, '缺少 OWNER_MUTATE_OP 运行时常量')
  assert.match(actual, /export type QueryWhat = \(typeof QUERY_WHAT\)\[number\]/)
  assert.match(actual, /export type OwnerMutateOp = \(typeof OWNER_MUTATE_OP\)\[number\]/)
  assert.match(actual, /'m4-trial'/, 'QUERY_WHAT 缺 m4-trial 词条')
})
