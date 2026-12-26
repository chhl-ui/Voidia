import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(),'voidia-tasks-'))
const path = join(dir,'tasks.mts')
let taskList, taskActions, taskRequest, taskEvidence
try {
  copyFileSync(new URL('../src/renderer/lib/tasks.ts',import.meta.url),path)
  ;({taskList,taskActions,taskRequest,taskEvidence} = await import(pathToFileURL(path).href))
} finally { rmSync(dir,{recursive:true,force:true}) }

const rows = ['active','blocked','done','draft','cancelled','verifying','paused','stopped-by-owner']
  .map((phase,i)=>({id:'T-'+i,phase,title:'任务 '+i,revision:i+1,updatedAt:i,objective:i===3?'MTF 图表':'总结'}))

test('优先显示本会话与待处理任务，历史记录可单独搜索，保持原始顺序不变',()=>{
  const list = (filter,query='')=>taskList(rows,'T-0',filter,query).map(t=>t.id)
  assert.deepEqual(list('open'),['T-0','T-5','T-3','T-1','T-7','T-6'])
  assert.deepEqual(list('attention'),['T-5','T-3','T-1'])
  assert.deepEqual(list('closed'),['T-4','T-2'])
  assert.deepEqual(list('all',' mtF '),['T-3'])
  assert.deepEqual(list('open','t-2'),[])
  assert.deepEqual(list('all','任务 2'),['T-2'])
  assert.equal(rows[1].id,'T-1')
})

test('只允许当前阶段支持的操作，绑定不覆盖已有任务，终态和未知状态只读',()=>{
  assert.deepEqual(taskActions(rows[0],'T-0'),['pause','cancel'])
  assert.deepEqual(taskActions(rows[1],null),['unblock','bind','cancel'])
  assert.deepEqual(taskActions(rows[3],null),['approve','cancel'])
  assert.deepEqual(taskActions(rows[3],'other'),['cancel'])
  assert.deepEqual(taskActions(rows[5],null),['accept','reject','cancel'])
  assert.deepEqual(taskActions(rows[6],'other'),['resume','cancel'])
  for(const t of [rows[2],rows[4],rows[7],{phase:'unknown'}]) assert.deepEqual(taskActions(t,null),[])
})

test('命令必须保留任务与修订号，空白驳回、错误会话、变更后的任务不能提交',()=>{
  const scope = {currentSessionId:'s',boundTaskId:null,tasks:rows}
  const request = (action,task,text='',snapshot=scope)=>taskRequest(action,task,text,snapshot,'s')
  assert.deepEqual(request('reject',rows[5],' 补交记录 '),{op:'task.reject',args:{taskId:'T-5',expectedRevision:6,reason:'补交记录'}})
  assert.deepEqual(request('bind',rows[0]),{op:'task.bind',args:{taskId:'T-0',expectedRevision:1,sessionId:'s'}})
  assert.deepEqual(request('create',null,' 新工作 '),{op:'task.create',args:{sessionId:'s',objective:'新工作'}})
  assert.equal(request('reject',rows[5],'  '),null)
  assert.equal(request('accept',{...rows[5],revision:5}),null)
  assert.equal(request('accept',rows[5],'',{...scope,currentSessionId:'other'}),null)
  assert.equal(request('cancel',rows[4]),null)
  assert.equal(request('create',null,'新工作',{...scope,boundTaskId:'other'}),null)
  assert.equal(request('approve',rows[3],'',{...scope,boundTaskId:'other'}),null)
  assert.deepEqual(request('approve',rows[3]),{op:'task.approve',args:{taskId:'T-3',expectedRevision:4,sessionId:'s'}})
  assert.equal(request('bind',rows[0],'',{...scope,boundTaskId:undefined}),null)
})

test('证据只接受匹配的任务，区分读取失败与零证据',()=>{
  const push = {ok:true,data:{taskId:'T-2',items:[]}}
  assert.deepEqual(taskEvidence(push,'T-2'),{items:[]})
  assert.ok(taskEvidence(push,'T-1').error)
  assert.ok(taskEvidence({ok:true,data:{taskId:'T-2'}},'T-2').error)
  assert.ok(taskEvidence({ok:true,data:{taskId:'T-2',items:[null]}},'T-2').error)
  assert.equal(taskEvidence({ok:false,error:{message:'连接中断'}},'T-2').error,'连接中断')
})
