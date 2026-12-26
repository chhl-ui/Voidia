const assert = require('node:assert/strict')
const digest = require('node:crypto').createHash('sha256').update('日程安排与记录').digest('hex')

exports.fixture = now => {
  const task = (id,phase,title,extra={})=>({id,phase,title,objective:title,updatedAt:now,revision:4,
    acceptance:{kind:'owner-confirm'},usage:{rounds:3,costUsd:.0123,ms:52000},budget:{maxRounds:12},...extra})
  const rows = [
    task('a','blocked','确认镜片偏心量的采样范围',{
      blockedReason:{message:'等待确认测量范围',missingEvidence:['标定记录'],verifiedFacts:['初步测得最大偏心量为 0.08 mm']},
      resume:{next:'补充小于 0.01 mm 的采样间隔',open:['复测边缘视场']},
    }),
    task('b','verifying','核对公差分析报告',{
      objective:'对比三组补偿方案的误差分布，汇总公差分析结果与复测建议。',
      review:{assumptions:['各组使用相同的采样间隔'],blindSpots:['缺少高温实测数据'],verification:'与独立标定表逐项对照'},
    }),
    task('c','active','导出实验记录'),task('d','done','上周汇报'),
    task('e','verifying','整理测量结果'),task('f','draft','复核标定数据'),
    task('g','paused','整理文献笔记'),
  ]
  let boundTaskId = null
  return {
    rows, snapshot:currentSessionId=>({currentSessionId,boundTaskId,tasks:rows}),
    sources:taskId=>({taskId,items:taskId==='b'?[{id:'b:0',path:'研究笔记.md',
      sha256:digest,recordedAt:now,producedBy:'voidia_write'}]:[]}),
    mutate:({op,args},sid)=>{
      if(op==='task.create') {
        assert.equal(boundTaskId,null)
        assert.equal(args.sessionId,sid)
        const created = task('new','active',args.objective)
        rows.push(created)
        boundTaskId = created.id
        return {task:created,sessionId:sid}
      }
      const row = rows.find(t=>t.id===args.taskId)
      assert.equal(row.revision,args.expectedRevision)
      if(op==='task.approve'||op==='task.bind') {
        assert.equal(args.sessionId,sid)
        assert.equal(boundTaskId,null)
        boundTaskId = row.id
      }
      if(op==='task.reject') row.lastRejection = args.reason
      row.phase = {'task.pause':'paused','task.resume':'active','task.unblock':'active',
        'task.accept':'done','task.reject':'active','task.cancel':'cancelled','task.approve':'active','task.bind':row.phase}[op]
      assert.ok(row.phase)
      if(['done','cancelled'].includes(row.phase) && row.id===boundTaskId) boundTaskId=null
      row.revision++
      return {task:row}
    },
  }
}

exports.check = async ({js,wait,click,wc,win,shot,calls,emit,delay,ledger,hold,file})=>{
  const actions = op=>calls.filter(r=>r.op==='task.'+op)
  const has = selector=>wait('!!document.querySelector('+JSON.stringify(selector)+')')
  const select = async id=>{
    await click('[data-task-id="'+id+'"]')
    await has('[data-task-detail="'+id+'"]')
  }
  const confirm = async op=>{
    await has('[data-task-action="'+op+'"]:enabled')
    await click('[data-task-action="'+op+'"]')
    await has('.task-confirm[open]')
  }
  const submit = async ()=>{
    await click('.task-confirm [type=submit]')
    await wait("!document.querySelector('.task-confirm')")
  }
  const overflow = async ()=>assert.deepEqual(await js(`[...document.querySelectorAll('main,.task-layout,.task-detail,.task-toolbar,.task-list,.task-actions,.rail nav')]
    .filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.className)`),[])
  win.setContentSize(1440,900)
  await has('[data-work=task]')
  await click('[data-page=projects]')
  await has('[aria-label=打开任务账本]')
  assert.equal(calls.filter(r=>r.what==='tasks').length,0)
  await click('[aria-label=打开任务账本]')
  await has('.task-list')
  await click('[aria-label=返回项目与会话]')
  await has('[aria-label=打开任务账本]')
  await click('[data-page=overview]')
  await has('[data-work=task]')
  await click('[data-work=task]')
  await click('[aria-label=查看任务详情]')
  await has('[data-task-detail=a]')
  assert.match(await js("document.querySelector('.task-detail').innerText"), /标定记录/)
  await confirm('unblock')
  await submit()
  await has('[data-task-detail=a] [data-task-action=pause]')
  assert.equal(actions('unblock').length,1)
  await select('b')
  await wait("document.querySelector('.task-detail')?.textContent.includes('"+digest+"')")
  await overflow()
  await shot('tasks-review')
  await click('[aria-label=预览证据文件]')
  await has('[data-digest=match]')
  assert.ok(await js("document.querySelector('.evidence-look').innerText.includes('日程安排与记录')"))
  assert.equal(await js("document.querySelectorAll('.evidence-look [aria-label=编辑文件]').length"),0)
  await click('[aria-label=关闭证据预览]')
  require('node:fs').appendFileSync(file,'（更新版）')
  await click('[aria-label=预览证据文件]')
  await has('[data-digest=changed]')
  await shot('tasks-changed')
  await click('[aria-label=关闭证据预览]')
  await confirm('accept')
  assert.match(await js("document.querySelector('.task-confirm').innerText"), /摘要不一致/)
  await click('.task-confirm [type=button]')
  await confirm('reject')
  assert.ok(await js("document.querySelector('.task-confirm [type=submit]').disabled"))
  await wc.insertText('请补充高温测量')
  await submit()
  await wait("document.querySelector('.task-detail')?.textContent.includes('请补充高温测量')")
  assert.deepEqual(actions('reject')[0].args,{taskId:'b',expectedRevision:4,reason:'请补充高温测量'})
  await select('e')
  await has('[data-task-detail=e] [data-no-evidence]')
  assert.ok(!await js("document.querySelector('.task-detail').textContent.includes('"+digest+"')"))
  await confirm('accept')
  assert.match(await js("document.querySelector('.task-confirm').innerText"), /没有.*证据/)
  ledger.rows.find(t=>t.id==='e').revision++
  emit('state.patch',{domain:'tasks',op:'task.update',patch:{}})
  await wait("document.querySelector('.task-confirm [type=submit]')?.disabled")
  assert.equal(actions('accept').length,0)
  await click('.task-confirm [type=button]')
  await confirm('accept')
  await submit()
  assert.equal(actions('accept')[0].args.expectedRevision,5)
  await click('[data-task-filter=closed]')
  await select('d')
  assert.equal(await js("document.querySelectorAll('.task-detail [data-task-action]').length"),0)
  await click('[data-task-filter=open]')
  await confirm('create')
  await wc.insertText('新一轮标定')
  await submit()
  await has('[data-task-id=new]')
  await select('new')
  await confirm('pause')
  const held = hold('task.pause')
  await click('.task-confirm [type=submit]')
  await wait("document.querySelector('.task-confirm [type=submit]')?.disabled")
  await delay(70)
  held.release('版本冲突，请刷新')
  await wait("document.querySelector('.task-confirm')?.innerText.includes('版本冲突')")
  await click('.task-confirm [type=button]')
  await confirm('pause')
  await submit()
  await has('[data-task-action=resume]')
  await confirm('resume')
  await submit()
  await has('[data-task-action=pause]')
  await confirm('cancel')
  await submit()
  await wait("!document.querySelector('[data-task-id=new]')")
  await select('f')
  await confirm('approve')
  await submit()
  await has('[data-task-detail=f] [data-task-action=pause]')
  assert.equal(actions('approve').length,1)
  win.setContentSize(960,600)
  await delay(150)
  await overflow()
  await shot('tasks-narrow')
  await click('[aria-label=返回任务列表]')
  const sourceCount = ()=>calls.filter(c=>c.what==='provenance').length
  const before = sourceCount()
  await js("document.querySelector('[aria-label=搜索任务]').focus()")
  await wc.insertText('实验记录')
  await wait("document.querySelectorAll('[data-task-id]').length===1")
  await overflow()
  await shot('tasks-list')
  assert.equal(sourceCount(),before,'窄窗搜索不应自动读取证据')
  await click('[data-page=overview]')
  await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'t',ctrlKey:true,bubbles:true}))")
  await has('.task-list')
  assert.equal(calls.filter(r=>r.type==='turn.submit').length,0)
  console.log('PASS • 任务定位、证据、旧版本拦截、驳回、验收、新建与变更、错误提示、窄窗和快捷键')
}
