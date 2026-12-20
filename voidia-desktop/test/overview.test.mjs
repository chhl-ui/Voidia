import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(),'voidia-overview-'))
const path = join(dir,'workFeed.mts')
let workFeed, workSummary, nextReminder
try {
  copyFileSync(new URL('../src/renderer/lib/workFeed.ts',import.meta.url),path)
  ;({workFeed,workSummary,nextReminder} = await import(pathToFileURL(path).href))
} finally { rmSync(dir,{recursive:true,force:true}) }

test('attention first, distinguish upcoming reminders and keep run outcomes separate from open work', () => {
  const handoff = {
    openTasks: [
      {id:'a', phase:'active', title:'参数扫描'},
      {id:'b', phase:'blocked', title:'缺少基准'},
    ],
    dueIntents: [
      {intentId:'later', action:'周会', fireAtMs:200},
      {intentId:'now', action:'取样', fireAtMs:100},
    ],
    recentBgOrRuns: [
      {kind:'exploration', id:'e', status:'done', label:'旧探索'},
      {kind:'background', id:'j', status:'interrupted', label:'导出报告'},
      {kind:'exploration', id:'s', status:'scout', label:'查找候选'},
    ],
  }
  const feed = workFeed(handoff, 100)
  assert.deepEqual(feed.filter(r=>r.attention).map(r=>r.title), ['缺少基准','取样','导出报告'])
  assert.equal(feed.find(r=>r.title==='周会').status, '待提醒')
  assert.equal(feed.find(r=>r.title==='旧探索').status, '已完成')
  assert.equal(feed.at(-1).title, '旧探索')
  assert.equal(feed[0].target, 'task')
  assert.equal(feed[1].target, 'intents')
  assert.equal(feed[2].target, 'explore')
  assert.equal(workFeed(handoff,201).find(r=>r.title==='周会').attention, true)
})

test('limit handoff to owner metadata and route alerts to the correct subview', () => {
  assert.deepEqual(workFeed(undefined,0), [])
  const rows = workFeed({
    kbAlertCounts:{retracted:2,conflicted:1,superseded:0},
    pendingPriestessHint:{noteId:'n',hint:'有一条边注',body:'私密正文'},
  },0)
  assert.deepEqual(rows.map(r=>r.target), ['kb','proactive'])
  assert.match(rows[0].title, /撤回 2/)
  assert.doesNotMatch(JSON.stringify(rows),/私密正文/)
})

test('overview exposes every item needing attention before trimming routine updates', () => {
  const rows = workFeed({
    openTasks:['active','blocked','verifying','blocked','draft'].map((phase,i)=>({id:String(i),phase})),
    dueIntents:[{intentId:'due',action:'确认参数',fireAtMs:60}],
    recentBgOrRuns:[{kind:'background',id:'j',status:'failed',label:'导出'}],
  },100)
  const summary = workSummary(rows,'preview')
  assert.deepEqual(summary.visible.map(r=>r.id),['1','2','3','due','j'])
  assert.equal(summary.attention,5)
  assert.equal(summary.hidden,2)
  assert.deepEqual(workSummary(rows,'all').visible,rows)
  const few = rows.slice(4)
  assert.equal(workSummary(few,'preview').visible.length,3)
  assert.deepEqual(workSummary(few,'attention').visible.map(r=>r.id),['j'])
  assert.equal(workSummary(rows.slice(5),'attention').visible.length,2)
})

test('the first future deadline wakes the overview regardless of server order', () => {
  const reminders = {dueIntents:[1000,300,100,NaN].map(fireAtMs=>({fireAtMs}))}
  assert.equal(nextReminder(reminders,150),300)
  assert.equal(nextReminder(reminders,300),1000)
  assert.equal(nextReminder(reminders,1000),undefined)
  assert.equal(nextReminder(undefined,150),undefined)
})
