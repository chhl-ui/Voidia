import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'voidia-notices-test-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

const dst = join(dir, 'notices.mts')
copyFileSync(new URL('../src/renderer/lib/notices.ts', import.meta.url), dst)
const notices = await import(pathToFileURL(dst).href)

test('inferNoticeTone classifies errors, warnings, successes, and neutral info', () => {
  assert.equal(notices.inferNoticeTone('操作失败：连接已断开'), 'error')
  assert.equal(notices.inferNoticeTone('暂时不能新建会话，请等待当前操作结束'), 'error')
  assert.equal(notices.inferNoticeTone('原会话不可用，未应用现场'), 'error')
  assert.equal(notices.inferNoticeTone('请先切换到回收站以外的会话'), 'warn')
  assert.equal(notices.inferNoticeTone('请等待项目与人格同步完成'), 'warn')
  assert.equal(notices.inferNoticeTone('已加入当前草稿，尚未发送'), 'success')
  assert.equal(notices.inferNoticeTone('已钉上画布：样片复测.md'), 'success')
  assert.equal(notices.inferNoticeTone('现场已恢复 · 核对膜厚'), 'success')
  assert.equal(notices.inferNoticeTone('系统提示信息'), 'info')
})

test('pushNotice keeps newest first, deduplicates identical messages, and caps stack at 3', () => {
  let list = []
  list = notices.pushNotice(list, '已加入当前草稿', undefined, 1000)
  list = notices.pushNotice(list, '请先核对会话归属', undefined, 2000)
  list = notices.pushNotice(list, '读取失败', 'error', 3000)
  assert.equal(list.length, 3)
  assert.deepEqual(list.map((n) => n.text), ['读取失败', '请先核对会话归属', '已加入当前草稿'])
  assert.deepEqual(list.map((n) => n.tone), ['error', 'warn', 'success'])

  // Pushing a 4th distinct notice drops the oldest (index 2)
  list = notices.pushNotice(list, '已钉上画布：test.md', undefined, 4000)
  assert.equal(list.length, 3)
  assert.deepEqual(list.map((n) => n.text), ['已钉上画布：test.md', '读取失败', '请先核对会话归属'])

  // Deduplicating an active text moves it to newest and refreshes timestamp
  list = notices.pushNotice(list, '读取失败', undefined, 5000)
  assert.equal(list.length, 3)
  assert.equal(list[0].text, '读取失败')
  assert.equal(list[0].at, 5000)
})

test('pushNotice ignores empty text and dismissNotice removes matching item cleanly', () => {
  let list = notices.pushNotice([], '   ', undefined, 100)
  assert.equal(list.length, 0)
  list = notices.pushNotice(list, '第一条', 'info', 200)
  list = notices.pushNotice(list, '第二条', 'error', 300)
  const removed = notices.dismissNotice(list, list[0].id)
  assert.equal(removed.length, 1)
  assert.equal(removed[0].text, '第一条')
})

test('noticeDurationMs gives errors longest dwell time and info/success shortest', () => {
  assert.ok(notices.noticeDurationMs('error') > notices.noticeDurationMs('warn'))
  assert.ok(notices.noticeDurationMs('warn') > notices.noticeDurationMs('info'))
  assert.equal(notices.noticeDurationMs('info'), notices.noticeDurationMs('success'))
  assert.ok(notices.noticeDurationMs('info', true) > notices.noticeDurationMs('info', false))
})

test('pushNotice preserves optional action button and extends dwell time until pruned', () => {
  const action = { key: 'restore-desk', label: '恢复刚才布局' }
  const list = notices.pushNotice([], '已退出「对照阅读」并切至记忆与提醒', 'info', 1000, action)
  assert.equal(list.length, 1)
  assert.deepEqual(list[0].action, action)
  // Still alive at 1000 + 6000 (standard info would expire at 5000ms)
  assert.equal(notices.pruneExpiredNotices(list, 7000).length, 1)
  // Expired after action dwell time (>= 7500ms)
  assert.equal(notices.pruneExpiredNotices(list, 9000).length, 0)
})
