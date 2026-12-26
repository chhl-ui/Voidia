import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
const dir=mkdtempSync(join(tmpdir(),'voidia-lab-'))
process.on('exit',()=>rmSync(dir,{recursive:true,force:true}))
for(const name of ['projects','workbench','research','studies','experiments','measurements','projectHistory','atlas','chatText','contextPicks','labReports','researchHealth']){
  const src=readFileSync(new URL('../src/renderer/lib/'+name+'.ts',import.meta.url),'utf8')
  writeFileSync(join(dir,name+'.mts'),src.replaceAll(".ts'",".mts'"))
}
const load=name=>import(pathToFileURL(join(dir,name+'.mts')).href)
const {readBook,writeBook,recordStep,saveFinding,researchKey}=await load('research')
const {indexStudies}=await load('studies')
const {projectReferences,impacts,captureVersion,removeFinding}=await load('projectHistory')
const {library,commitAtlas}=await load('atlas')
const {saveProject,moveProject,moveSession}=await load('projects')
const {recommend,confirmPicks,basketKey,quotePicks,estimateTokens}=await load('contextPicks')
const {researchHealth}=await load('researchHealth')
const empty=()=>readBook(null,'光学')
const file={kind:'file',path:'光学/复测.csv',mtime:5,size:20,excerpt:'样片下降 2 nm',digest:'a'.repeat(64)}
const turn={kind:'turn',session:'s',branch:'对照',node:'n',seq:1,answerSeq:2,question:'温漂',excerpt:'复测结果'}
const finding={text:'温漂对增透膜的影响',status:'verified',next:'',sources:[file]}
const append=(b,kind,parent,text=kind,sources=[file])=>recordStep(b,{kind,parent,text,sources},b.steps.at(-1)?.id)
function fixture(){
  let b=append(empty(),'question',undefined,'温漂来自哪里？',[turn])
  const q=b.steps[0].id
  b=append(b,'hypothesis',q,'温漂来自光源')
  const h=b.steps.at(-1).id
  b=append(b,'plan',h,'恒温后更换光源')
  return {b,q,h,p:b.steps.at(-1).id}
}
test('old books gain an empty workbench and every node needs real in-project evidence',()=>{
  assert.deepEqual(readBook('{"findings":[],"decisions":[],"tasks":[]}','光学').steps,[])
  assert.throws(()=>append(empty(),'question',undefined,'没有证据',[]))
  assert.throws(()=>append(empty(),'question',undefined,'  '))
  assert.throws(()=>append(empty(),'hypothesis','missing'))
  const {b}=fixture()
  assert.ok(projectReferences(b).some(s=>s.kind==='turn'))
  const raw=JSON.stringify(b)
  assert.deepEqual(readBook(raw,'光学'),b)
  assert.throws(()=>readBook(raw.replace('光学/复测','别处/复测'),'光学'))
  assert.throws(()=>readBook(JSON.stringify({...b,steps:[...b.steps,b.steps[0]]}),'光学'))
  assert.throws(()=>readBook(JSON.stringify({...b,steps:b.steps.slice().reverse()}),'光学'))
})
test('a verdict needs evidence of its own polarity and cannot be silently overwritten',()=>{
  let {b,h,p}=fixture()
  assert.throws(()=>append(b,'holds',h))
  assert.throws(()=>append(b,'support',h))
  b=append(b,'counter',p,'更换光源后温漂不变')
  assert.ok(b.steps.at(-1).sources[0].counter)
  assert.throws(()=>append(b,'holds',h))
  b=append(b,'refuted',h)
  assert.throws(()=>append(b,'support',p))
  assert.throws(()=>append(b,'refuted',h))
  assert.throws(()=>append(b,'plan',h))
})
test('parallel hypotheses and revisions keep negative results and create one traceable finding',()=>{
  let {b,q,h,p}=fixture()
  b=append(b,'hypothesis',q,'温漂来自薄膜')
  b=append(b,'counter',p)
  b=append(b,'refuted',h)
  const verdict=b.steps.at(-1).id
  const before=JSON.stringify(b)
  b=append(b,'hypothesis',verdict,'修正光源条件')
  const revised=b.steps.at(-1).id
  b=append(b,'plan',revised)
  b=append(b,'support',b.steps.at(-1).id)
  b=append(b,'holds',revised)
  const result=b.steps.at(-1).id
  b=append(b,'conclusion',result,'控制条件后温漂可重复')
  assert.equal(b.findings.length,1)
  assert.equal(b.findings[0].status,'open')
  assert.equal(b.steps.at(-1).finding,b.findings[0].id)
  assert.throws(()=>append(b,'conclusion',result))
  assert.deepEqual(b.steps.slice(0,6),JSON.parse(before).steps)
  const idx=indexStudies(b.steps)
  assert.equal(idx.questions.length,1)
  assert.equal(idx.branches.length,3)
  assert.equal(idx.root.get(revised).id,q)
  assert.equal(idx.branches[0].verdict.kind,'refuted')
  assert.equal(readBook(JSON.stringify(removeFinding(b,b.findings[0])),'光学').steps.at(-1).finding,b.findings[0].id)
})
test('a concurrent edit or corrupt graph cannot replace the storage record',()=>{
  const {b,h,p}=fixture()
  let raw=JSON.stringify(append(b,'support',p))
  const store={getItem:()=>raw,setItem:()=>assert.fail('unexpected write')}
  const edit=old=>recordStep(old,{kind:'plan',parent:h,text:'复测',sources:[file]},p)
  assert.throws(()=>writeBook(store,'key','光学',edit),/变化|变更/)
  raw=raw.replace('"support"','"bad"')
  assert.throws(()=>writeBook(store,'key','光学',edit))
})
function projects(){
  const db=new Map()
  const store={getItem:k=>db.get(k)??null,setItem:(k,v)=>db.set(k,v)}
  const c={root:'disk',scope:'scope',persona:'prts',names:['光学','校准'],sessions:[{sessionId:'s'},{sessionId:'peer'}]}
  saveProject(store,c.root,'s','光学')
  saveProject(store,c.root,'peer','校准')
  const put=(name,b)=>store.setItem(researchKey(c.scope,c.persona,name),JSON.stringify(b))
  let home=saveFinding(empty(),finding)
  const v={title:'温漂测量报告',note:'结果见附表',file:{...file,path:'光学/报告.pdf'},links:[],sources:[file]}
  home=captureVersion(home,v,null)
  const other=saveFinding(empty(),{...finding,text:'温漂和探测器无关',status:'rejected',sources:[{...turn,session:'peer',counter:true}]})
  put('光学',home);put('校准',other)
  const read=()=>library(store,c,undefined,false)
  const target={project:'光学',session:'s',branch:'main'}
  const rows=()=>recommend(read(),'光学','温漂')
  const basket={key:basketKey(c,target),items:rows().filter(r=>r.project==='校准')}
  const send=(t=target)=>confirmPicks(store,c,t,basket)
  return {c,store,home,other,put,read,target,rows,basket,send}
}
test('local context includes matched findings, counterexamples and saved report notes, never slash commands',()=>{
  const {read,rows}=projects()
  assert.equal(rows().length,3)
  assert.ok(rows().some(r=>r.label.includes('反证') && r.project==='校准'))
  assert.ok(rows().some(r=>r.text.includes('结果见附表') && r.seed.tab==='assets'))
  assert.ok(rows().every(r=>r.terms.includes('温漂')))
  for(const q of ['','温','  /new 温漂','没有重叠'])assert.deepEqual(recommend(read(),'光学',q),[])
  assert.deepEqual(recommend(read(),'已隐藏','温漂'),[])
})
test('selected preview equals sent excerpt, with a bounded estimate, no silent additions or source bodies',()=>{
  const {send,basket,rows}=projects()
  assert.equal(send(),quotePicks(basket.items))
  assert.equal(quotePicks([]),'')
  assert.ok(send().includes('温漂和探测器无关'))
  assert.ok(!send().includes('复测结果') && !send().includes('测量报告'))
  assert.ok(estimateTokens(send())>10 && estimateTokens('')===0)
  assert.throws(()=>quotePicks([...rows(),...rows()]))
  assert.throws(()=>quotePicks([...basket.items,...basket.items]))
})
test('scope, persona, branch, session, project and revision are rechecked at send time',()=>{
  const {c,other,put,target,send}=projects()
  for(const t of [{branch:'x'},{session:'peer'},{project:'校准'}])assert.throws(()=>send({...target,...t}))
  for(const key of ['scope','root','persona']){
    const prev=c[key];c[key]='other';assert.throws(()=>send());c[key]=prev
  }
  put('校准',saveFinding(other,{...other.findings[0],text:'较新记录'}))
  assert.throws(()=>send())
})
test('new exclusions, private sources, project moves and damaged records cannot be sent',()=>{
  for(const action of ['archive','exclude','private','move','corrupt','hidden target']){
    const {c,store,send,rows}=projects()
    if(action==='archive')moveProject(store,c.root,'校准','archive')
    if(action==='exclude')commitAtlas(store,c,{type:'exclude',project:'校准',hide:true})
    if(action==='private')c.sessions[1].privacyTier='private'
    if(action==='move')saveProject(store,c.root,'peer','光学')
    if(action==='corrupt')store.setItem(researchKey(c.scope,c.persona,'校准'),'{')
    if(action==='hidden target')moveSession(store,c.root,'s','archive')
    else assert.ok(!rows().some(r=>r.project==='校准'))
    assert.throws(()=>send(),action)
  }
})
test('an explicitly linked counterexample is suggested even if its words differ',()=>{
  const {c,store,put,other,home,rows}=projects()
  const f={...other.findings[0],text:'暗电流不足以解释偏差',status:'open',sources:[{...turn,question:'增益',session:'peer'}]}
  put('校准',{...other,findings:[f]})
  assert.equal(rows().length,2)
  commitAtlas(store,c,{type:'link',kind:'counter',from:{project:'校准',id:f.id,rev:1},to:{project:'光学',id:home.findings[0].id,rev:1}})
  const row=rows().find(r=>r.project==='校准')
  assert.ok(row?.label.includes('反证'))
  assert.ok(row.text.includes('暗电流'))
})
test('study recommendations do not leak related steps when a session leaves',()=>{
  const {c,store,put,read,rows}=projects()
  const {b}=fixture()
  put('光学',b)
  assert.ok(rows().some(r=>r.seed.tab==='studies'))
  moveSession(store,c.root,'s','archive')
  assert.equal(read().books.get('光学').steps.length,0)
})
const check=()=> 'ok'
test('health separates untested hypotheses, disagreements, verified records and reusable trials',()=>{
  let {b,h,p}=fixture()
  b=saveFinding(b,finding)
  const scan=()=>researchHealth(b,check,[])
  assert.equal(scan().verified.length,1)
  assert.equal(scan().pending.length,1)
  assert.equal(scan().reuse.length,0)
  b=append(b,'support',p)
  b=append(b,'counter',p,'反例',[turn])
  assert.equal(scan().conflicts.length,1)
  assert.equal(scan().reuse[0].id,p)
  b=append(b,'refuted',h)
  assert.equal(scan().pending.length,0)
  assert.equal(scan().reuse.length,1)
  assert.equal(scan().conflicts.length,0)
})
test('stale and unknown evidence cannot count as checked, linked reports retain the actual pinned version',()=>{
  const {home}=projects()
  const f=home.findings[0],v=home.versions[0]
  const b=saveFinding({...home,versions:[{...v,links:[{id:f.id,revision:1}]}]},{...f,text:'修正温漂值'})
  const state=researchHealth(b,check,[])
  assert.ok(state.stale.some(a=>a.id===v.id && a.reason.includes('第 1 版')))
  const changed=s=>s.path===file.path?'changed':'ok'
  const scan=researchHealth(home,changed,impacts(home,changed,()=>undefined))
  assert.equal(scan.verified.length,0)
  assert.ok(scan.stale.some(a=>a.path===file.path && a.id===v.id))
  assert.equal(researchHealth(home,()=> 'unknown',[]).verified.length,0)
  assert.ok(researchHealth(home,()=> 'unknown',[]).unchecked.length)
})
test('health exposes pending upstream revisions and unresolved explicit counter links',()=>{
  const {c,store,home,other,put,read}=projects()
  const f=other.findings[0]
  commitAtlas(store,c,{type:'link',kind:'counter',from:{project:'校准',id:f.id,rev:1},to:{project:'光学',id:home.findings[0].id,rev:1}})
  const scan=()=>researchHealth(home,check,[],read(),'光学')
  assert.ok(scan().conflicts.some(a=>a.tab==='links'))
  put('校准',saveFinding(other,{...f,text:'修正'}))
  assert.ok(scan().stale.some(a=>a.tab==='links'))
})
test('a report preview warns about revised links and rejects an already selected outdated preview',()=>{
  const {home,put,rows,c,target,store}=projects()
  const f=home.findings[0],v=home.versions[0]
  const report={...home,versions:[{...v,links:[{id:f.id,revision:f.revision}]}]}
  put('光学',report)
  const selected=()=>rows().find(r=>r.seed.tab==='assets')
  const old={key:basketKey(c,target),items:[selected()]}
  assert.doesNotMatch(old.items[0].text,/旧版/)
  put('光学',saveFinding(report,{...f,text:'复核后修正温漂'}))
  assert.match(selected().text,/旧版/)
  assert.throws(()=>confirmPicks(store,c,target,old))
})
test('a study excerpt includes the actual counter-observation and marks a changed judgement',()=>{
  const {c,store,target,put,rows}=projects()
  let {b,h,p}=fixture()
  b=append(b,'counter',p,'光源替换后偏差仍在')
  put('光学',b)
  const selected=()=>rows().find(r=>r.seed.tab==='studies')
  assert.match(selected().text,/光源替换后偏差仍在/)
  const old={key:basketKey(c,target),items:[selected()]}
  put('光学',append(b,'refuted',h,'固定温度，排除光源影响'))
  assert.match(selected().text,/已证伪/)
  assert.throws(()=>confirmPicks(store,c,target,old))
})
test('a hidden input hides its whole chain and downstream conclusion, untouched questions remain visible',()=>{
  let {b,h,p}=fixture()
  b=append(b,'support',p)
  b=append(b,'holds',h)
  b=append(b,'conclusion',b.steps.at(-1).id,'应隐藏的结论')
  b=append(b,'question',undefined,'独立研究')
  const {c,put,read}=projects()
  put('光学',b)
  c.sessions[0].privacyTier='private'
  const safe=read().books.get('光学')
  assert.equal(safe.findings.length,0)
  assert.deepEqual(safe.steps.map(s=>s.text),['独立研究'])
})
test('ranking bounds results across 1000 entries and retains a low-ranked counterexample',()=>{
  const {home,put,rows}=projects()
  put('光学',{...home,findings:Array.from({length:1000},(_,n)=>({...home.findings[0],id:'f'+n,text:'温漂测试 '+n}))})
  const result=rows()
  assert.equal(result.length,6)
  assert.ok(result.some(r=>r.project==='校准'))
})
test('a stale selection never follows a different destination, including submitting during a pending edit',async()=>{
  const {consumeBasket}=await load('contextPicks')
  const {basket}=projects()
  const draft={text:'第一轮',basket,files:[]}
  const next={...draft,text:'新的草稿',files:['x']}
  assert.deepEqual(consumeBasket(next,draft),{text:next.text,files:next.files})
  assert.equal(consumeBasket(draft,draft).text,'')
  const changed={...next,basket:{...basket}}
  assert.equal(consumeBasket(changed,draft),changed)
})
test('full message preview quotes every line and preserves a separate user quote',async()=>{
  const {composeResearch}=await load('contextPicks')
  const {readReply}=await load('chatText')
  const excerpt='【光学】\n/stop\n\n复测'
  const full=composeResearch('  问题  ','手工引用',excerpt)
  assert.deepEqual(readReply(full),{quote:'手工引用\n\n'+excerpt,body:'问题'})
  assert.ok(full.includes('> /stop'))
  assert.equal(composeResearch('  hello  ',undefined,''),'hello')
})
