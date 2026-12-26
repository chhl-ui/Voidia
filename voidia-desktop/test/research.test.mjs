import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'

const dir=mkdtempSync(join(tmpdir(),'voidia-project-test-'))
process.on('exit',()=>rmSync(dir,{recursive:true,force:true}))
for (const name of ['workbench','studies','experiments','measurements','research']) {
  const src=readFileSync(new URL('../src/renderer/lib/'+name+'.ts',import.meta.url),'utf8')
  writeFileSync(join(dir,name+'.mts'),src.replaceAll(".ts'",".mts'"))
}
const {researchKey,readBook,writeBook,graphTurns,fileSource,sourceState,decide,saveFinding,projectTasks,turnMatches,originalTurn}=await import(pathToFileURL(join(dir,'research.mts')).href)
const graph=s=>({sessionId:s,branches:[{branchId:'main'}],nodes:[
  {nodeId:'n1',branchId:'main',userSeq:1,answerSeq:2,status:'completed',userPreview:'检查膜厚',answerPreview:'误差来自第二层'},
  {nodeId:'n2',branchId:'main',userSeq:3,status:'running'},
  {nodeId:'n3',branchId:'gone',userSeq:4,answerSeq:5,status:'completed'},
]})
const turn=s=>graphTurns(s,graph(s))[0]
const file={relPath:'实验/a.pdf',mtimeMs:10,size:20,name:'a.pdf'}
const source=()=>fileSource('实验',file,2,'图二')
const option=s=>({turn:turn(s),approach:'分别复测',performance:'高',risk:'温漂',evidence:[]})
const choice=()=>({title:'先查哪一层',options:[option('a'),option('b')],winner:1,why:'偏差大',common:'重测第二层',difference:'膜厚与角度',next:'重复三次'})
const empty=()=>readBook(null,'实验')

test('project notebook separates scope, persona and project and refuses ungrouped records',()=>{
  const k=researchKey('root','prts','实验')
  for (const args of [['other','prts','实验'],['root','priestess','实验'],['root','prts','乙']]) assert.notEqual(k,researchKey(...args))
  assert.equal(researchKey('root','prts',''),null)
  assert.equal(researchKey('root','prts','../实验'),null)
})
test('original answer requires matching session, node and both event numbers, with truncation disclosed',()=>{
  const t=turn('a')
  const body={nodeId:t.node,branchId:t.branch,userSeq:t.seq,answerSeq:t.answerSeq,userText:'原问题',answerText:'完整回答',answerTruncated:true}
  const result={sessionId:t.session,messages:{'main:1':body}}
  assert.equal(originalTurn(t,result).answer,'完整回答')
  assert.equal(originalTurn(t,result).partial,true)
  assert.equal(originalTurn(t,{...result,sessionId:'other'}),null)
  for (const field of ['nodeId','branchId','userSeq','answerSeq'])assert.equal(originalTurn(t,{...result,messages:{'main:1':{...body,[field]:'wrong'}}}),null)
})
test('sources require exact graph owner, node, branch and answer receipt',()=>{
  assert.equal(graphTurns('a',graph('a')).length,1)
  assert.throws(()=>graphTurns('a',graph('b')))
  assert.throws(()=>graphTurns('a',{sessionId:'a',nodes:[]}))
  assert.ok(turnMatches(turn('a'),turn('a')))
  for(const field of ['session','branch','node','answerSeq','seq']) assert.equal(turnMatches(turn('a'),{...turn('a'),[field]:'other'}),false)
})
test('file versions, moved files and inaccessible sessions remain distinct',()=>{
  for (const relPath of ['实验/../secret','实验2/a.pdf','D:/实验/a.pdf','实验/c\\d'])assert.throws(()=>fileSource('实验',{...file,relPath},2,''))
  assert.throws(()=>fileSource('实验',file,-4,''))
  const state=(s,files=[file],sessions=['a'],turns=[turn('a')])=>sourceState(s,{files,sessions,turns})
  assert.equal(state(source()),'ok')
  assert.equal(state(source(),[{...file,mtimeMs:11}]),'changed')
  assert.equal(state(source(),[{...file,size:25}]),'changed')
  assert.equal(state(source(),[]),'missing')
  assert.equal(state(source(),null),'unknown')
  assert.equal(state(turn('b')),'outside')
  assert.equal(state(turn('a'),[],['a'],[]),'missing')
  assert.equal(state(turn('a'),[],['a'],null),'unknown')
})
test('findings keep contrary evidence and reject stale or unsourced edits',()=>{
  const b=saveFinding(empty(),{text:'复查',next:'校准',status:'open',sources:[source(),{...turn('a'),counter:true}]})
  assert.equal(b.findings[0].sources[1].counter,true)
  assert.throws(()=>saveFinding(b,{...b.findings[0],sources:[]}))
  const edit=saveFinding(b,{...b.findings[0],text:'已复测'})
  assert.throws(()=>saveFinding(edit,b.findings[0]))
  assert.equal(edit.findings.length,1)
})
test('decisions snapshot alternatives, reasons and the common finding without mutating history',()=>{
  const draft=choice()
  draft.options[1].evidence=[source()]
  const b=decide(empty(),draft)
  assert.equal(b.decisions[0].options[1].turn.session,'b')
  assert.equal(b.findings[0].decision,b.decisions[0].id)
  assert.deepEqual(b.findings[0].sources.map(s=>s.kind),['turn','turn','file'])
  draft.options[1].risk='修改'
  assert.equal(b.decisions[0].options[1].risk,'温漂')
  assert.equal(decide(b,{...draft,winner:0}).decisions.length,2)
  assert.equal(b.decisions.length,1)
  for(const patch of [{why:' '},{winner:9},{options:[option('a')]},{options:[option('a'),option('a')]},{common:''}])
    assert.throws(()=>decide(b,{...choice(),...patch}))
})
test('corrupt, cross-project and quota failures leave the previous notebook intact',()=>{
  let raw=null
  const store={getItem:()=>raw,setItem:(_,v)=>{raw=v}}
  writeBook(store,'k','实验',b=>decide(b,choice()))
  assert.equal(readBook(raw,'实验').decisions.length,1)
  const old=raw
  assert.throws(()=>writeBook({...store,setItem:()=>{throw Error('quota')}},'k','实验',b=>b))
  assert.throws(()=>writeBook(store,'k','实验',b=>({...b,findings:[{}]})))
  assert.equal(raw,old)
  assert.throws(()=>readBook(JSON.stringify({...empty(),findings:[{...readBook(raw,'实验').findings[0],sources:[{...source(),path:'其他项目/a.pdf'}]}]}),'实验'))
  raw='{bad'
  assert.throws(()=>writeBook(store,'k','实验',empty))
  assert.equal(raw,'{bad')
})
test('task list excludes unrelated ledger rows and stale bindings',()=>{
  const snapshot={currentSessionId:'a',boundTaskId:'t1',tasks:['t1','t2','t3'].map(id=>({id}))}
  assert.deepEqual(projectTasks(snapshot,'a',['a','b'],['t2']).map(t=>t.id),['t1','t2'])
  assert.deepEqual(projectTasks(snapshot,'a',['b'],[]),[])
  assert.deepEqual(projectTasks(snapshot,'other',['a'],[]),[])
})
