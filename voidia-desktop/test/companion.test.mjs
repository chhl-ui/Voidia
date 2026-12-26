import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
const root=fs.mkdtempSync(path.join(tmpdir(),'voidia-companion-'))
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}))
async function load(src){
  const name=path.basename(src)+'.mts'
  const body=fs.readFileSync(new URL('../src/'+src+'.ts',import.meta.url),'utf8').replaceAll(".ts'",".mts'")
  fs.writeFileSync(path.join(root,name),'const __dirname=import.meta.dirname;\n'+body)
  return import(pathToFileURL(path.join(root,name)).href)
}
await load('renderer/lib/workFeed')
const now=1767200000000
const task={id:'task',title:'复测样片',phase:'blocked',updatedAt:now}
const hint={noteId:'n',hint:'重读先前的假设',content:'不公开'}
const finding={id:'f',revision:1,status:'open',text:'第二层膜厚',next:'固定入射角',sources:[
  {kind:'turn',session:'s',branch:'b',answerSeq:4,node:'a',counter:true},
]}
const facts={project:'光学',next:'核对温度',findings:[finding],
  handoff:{openTasks:[task],pendingPriestessHint:hint,dueIntents:[{intentId:'a',fireAtMs:now+5000,action:'开会'}]}}
const model=()=>load('renderer/lib/companion')
test('桌面建议按人格排序，锁定边注只取提示，真实时间优先',async()=>{
  const {readAgenda,collect}=await model(), agenda=readAgenda(null)
  const a=collect('prts',facts,agenda,now), b=collect('priestess',facts,agenda,now)
  assert.equal(a.current[0].target,'task')
  assert.equal(b.current[0].target,'proactive')
  assert.equal(a.upcoming[0].title,'开会')
  assert.ok(!JSON.stringify(b).includes('不公开'))
  assert.equal(collect('priestess',facts,agenda,now+5000).current[0].target,'intents')
  assert.ok(b.current.find(v=>v.target==='findings').detail.includes('反证'))
})
test('合并边注只关联当前会话、分支和所选回答，已核实且无反证的结论不提示',async()=>{
  const {mergeChecks}=await model()
  for(const [session,branch,seq] of [['s','b',1],['t','b',4],['s','c',4]])
    assert.equal(mergeChecks([finding],session,branch,new Set([seq])).length,0)
  assert.equal(mergeChecks([finding],'s','b',new Set([4]))[0].text,finding.text)
  assert.equal(mergeChecks([{...finding,status:'verified',sources:[{...finding.sources[0],counter:false}]}],'s','b').length,0)
})
test('记录按工作区和人格隔离，损坏的数据不会被覆盖，无效时间不能落盘',async()=>{
  const {agendaKey,readAgenda,saveAgenda,plan}=await model()
  const key=agendaKey('one','prts')
  assert.notEqual(key,agendaKey('other','prts'))
  assert.notEqual(key,agendaKey('one','priestess'))
  let raw='{'
  const store={getItem:()=>raw,setItem:(_,s)=>{raw=s}}
  assert.throws(()=>saveAgenda(store,key,a=>a))
  assert.equal(raw,'{')
  raw=null
  for(const t of [now-1,NaN,Infinity]) assert.throws(()=>plan(readAgenda(null),'日程',t,'',now))
  assert.throws(()=>plan(readAgenda(null),' ',now+1,'',now))
  saveAgenda(store,key,a=>plan(a,'复测',now+5000,'光学',now))
  assert.equal(readAgenda(raw).local[0].title,'复测')
})
test('到点合并提醒，重载不重复，静默和审批期间保留，稍后到点可以再提醒',async()=>{
  const {collect,readAgenda,plan,stampDue,changeCue,dueAlerts}=await model()
  let a=plan(readAgenda(null),'复测',now+5000,'光学',now)
  const alerts=(t,opts={})=>dueAlerts(collect('prts',facts,a,t).current,a,{...opts},t)
  assert.equal(alerts(now).length,0)
  const t=now+5000
  assert.equal(alerts(t,{focus:true}).length,0)
  assert.equal(alerts(t,{blocked:true}).length,0)
  assert.equal(alerts(t,{budget:{focusSilent:true}}).length,0)
  assert.equal(alerts(t,{budget:{nextAllowedAtMs:null}}).filter(r=>r.target==='intents').length,0)
  const due=alerts(t)
  assert.equal(due.length,2)
  a=readAgenda(JSON.stringify(stampDue(a,due)))
  assert.equal(alerts(t).length,0)
  const item=due.find(r=>r.target==='local')
  a=changeCue(a,item,'later',t)
  assert.equal(collect('prts',facts,a,t).upcoming[0].at,t+600000)
  assert.equal(alerts(t+600000).length,1)
  a=changeCue(a,item,'dismiss',t)
  assert.equal(a.local.length,0)
  assert.equal(alerts(t+600001).length,0)
})
test('忽略只针对当前版本，变化后再次呈现，稍后提醒不复活已撤回事项',async()=>{
  const {readAgenda,collect,changeCue}=await model()
  const a=readAgenda(null), row=collect('prts',facts,a,now).current.find(r=>r.target==='findings')
  const hidden=changeCue(a,row,'dismiss',now)
  assert.ok(!collect('prts',facts,hidden,now).current.some(r=>r.target==='findings'))
  assert.ok(collect('prts',{...facts,findings:[{...finding,revision:2}]},hidden,now).current.some(r=>r.target==='findings'))
  assert.equal(collect('prts',{},changeCue(a,row,'later',now),now+600001).current.length,0)
})
test('主动建议不打断工作，专注期间暂缓全部提示，取消意图后旧快照不得触发',async()=>{
  const {readAgenda,collect,dueAlerts,plan}=await model()
  const a=plan(readAgenda(null),'复测',now+5,'实验',now)
  const cards=collect('prts',facts,a,now+6000).current
  const sources=gates=>dueAlerts(cards,a,gates,now+6000).map(v=>v.target)
  assert.deepEqual(sources({budget:{dayCount:1,dailyCap:1}}),['local'])
  assert.deepEqual(sources({budget:{nextAllowedAtMs:now+10000}}),['local'])
  assert.deepEqual(sources({confirmedAt:now}),['local'])
  assert.deepEqual(sources({confirmedAt:now+6000}),['local','intents'])
  assert.deepEqual(sources({budget:{focusSilent:true}}),[])
  assert.deepEqual(dueAlerts(cards,{...a,muted:true},{},now+6000),[])
})
test('浮窗校验目标和操作，拒绝旧上下文、命令、冻结、越界项目和任意参数',async()=>{
  const {validateQuick}=await load('shared/quick')
  const state={token:'x',project:'光学',projects:['光学','另一个'],canAsk:true,canSave:true}
  const req={token:'x',mode:'ask',project:'光学',text:'如何验证？',paths:[]}
  assert.equal(validateQuick(state,req).text,req.text)
  for(const patch of [{token:'stale'},{project:'另一个'},{mode:'approve'},{text:' /switch other'},{text:''},
    {mode:'clip',project:'../out'},{paths:Array(17).fill('a')},{paths:['']},{mode:'remind',at:now-1}]){
    assert.throws(()=>validateQuick(state,{...req,...patch},now))
  }
  assert.throws(()=>validateQuick({...state,canAsk:false},req))
  assert.equal(validateQuick(state,{...req,mode:'clip',project:'另一个',text:'/switch other'}).project,'另一个')
  assert.equal(validateQuick(state,{...req,mode:'clip',approval:true}).approval,undefined)
})
test('全局速记键与旧热键独立，冲突时托盘仍可呼出，自动模式无注册',async()=>{
  const {createDesktopShell}=await load('main/desktop-shell')
  const calls=[],keys=new Map()
  let menu
  const win={isDestroyed:()=>false,isVisible:()=>true,isFocused:()=>true,hide:()=>calls.push('main')}
  const deps={getWindow:()=>win,onQuick:()=>calls.push('quick'),electron:{
    Tray:class {setToolTip(){} on(){} setContextMenu(m){menu=m} destroy(){}},
    nativeImage:{createFromBuffer(){}},Menu:{buildFromTemplate:m=>m},
    globalShortcut:{register(k,cb){if(keys.has(k))return false;keys.set(k,cb);return true},unregisterAll(){keys.clear()}},
  }}
  createDesktopShell({...deps,automated:true}).init()
  assert.equal(keys.size,0)
  const shell=createDesktopShell(deps)
  assert.equal(shell.init().quickRegistered,true)
  keys.get('Alt+Space')();keys.get('Ctrl+Alt+Space')()
  assert.deepEqual(calls,['main','quick'])
  shell.dispose()
  assert.equal(keys.size,0)
  const conflict=createDesktopShell({...deps,quickHotkey:'Alt+Space'})
  assert.equal(conflict.init().quickRegistered,false)
  menu.find(m=>m.id==='quick').click()
  assert.equal(calls.at(-1),'quick')
  conflict.dispose()
})
test('桌面提醒在后台只发无正文静音通知，点按返回，托盘关闭后不再推送',async()=>{
  const {createDesktopShell}=await load('main/desktop-shell')
  let focus=true,click,menu,action
  const seen=[]
  const shell=createDesktopShell({getWindow:()=>({isDestroyed:()=>false,isFocused:()=>focus,isVisible:()=>true,focus(){}}),
    onAction:v=>{action=v},electron:{
      Tray:class{setToolTip(){} on(){} setContextMenu(m){menu=m} destroy(){}},Menu:{buildFromTemplate:m=>m},nativeImage:{createFromBuffer(){}},
      Notification:class{constructor(v){seen.push(v)} on(e,f){if(e==='click')click=f} show(){} close(){}},
    }})
  shell.init()
  assert.equal(shell.alertDue(3),false)
  focus=false
  assert.equal(shell.alertDue(3),true)
  assert.equal(seen[0].silent,true)
  assert.ok(seen[0].body.includes('3'))
  click()
  assert.equal(action.type,'open-companion')
  menu.find(m=>m.id==='toggle-notifications').click({checked:false})
  assert.equal(shell.alertDue(1),false)
  assert.equal(seen.length,1)
  shell.dispose()
})
test('粘贴图片按显式项目归档，拒绝受保护根和链接，重名不覆盖',async()=>{
  const {saveClipboardImage}=await load('main/workspace-fs')
  const dir=fs.mkdtempSync(path.join(root,'images-'))
  const project=path.join(dir,'研究')
  fs.mkdirSync(project)
  fs.symlinkSync(project,path.join(dir,'链接'),'junction')
  const payload={base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',name:'clip.png',targetRelDir:'研究'}
  assert.equal(saveClipboardImage(dir,payload,[project]).ok,false)
  assert.equal(saveClipboardImage(dir,{...payload,targetRelDir:'链接'},[]).ok,false)
  assert.equal(saveClipboardImage(dir,payload,[]).file.relPath,'研究/clip.png')
  assert.notEqual(saveClipboardImage(dir,payload,[]).file.relPath,'研究/clip.png')
})
