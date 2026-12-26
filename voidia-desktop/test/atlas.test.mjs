import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
const dir=mkdtempSync(join(tmpdir(),'voidia-atlas-'))
process.on('exit',()=>rmSync(dir,{recursive:true,force:true}))
for(const name of ['projects','research','studies','experiments','measurements','projectHistory','workbench','atlas','atlasMap']){
  const src=readFileSync(new URL('../src/renderer/lib/'+name+'.ts',import.meta.url),'utf8')
  writeFileSync(join(dir,name+'.mts'),src.replaceAll(".ts'",".mts'"))
}
const load=name=>import(pathToFileURL(join(dir,name+'.mts')).href)
const {readBook,researchKey}=await load('research')
const {moveProject,moveSession,saveProject}=await load('projects')
const {atlasKey,library,commitAtlas,linkState,candidates,reviewSignals}=await load('atlas')
const {timeline,networkAt,route,atlasLayout,zoomAround}=await load('atlasMap')
const finding=(p,id,revision=1,time=10,text='温漂校准')=>({id,revision,time,text,next:'',status:'verified',
  sources:[{kind:'file',path:p+'/a.txt',size:45,mtime:1,excerpt:'依据'}]})
const from={project:'A',id:'a',rev:1},to={project:'B',id:'b',rev:1}
const cite={type:'link',from,to,kind:'support'}
function fixture(){
  const db=new Map(),reads=[]
  const store={getItem:k=>{reads.push(k);return db.get(k)??null},setItem:(k,v)=>db.set(k,v)}
  const ctx={root:'disk',scope:'vault',persona:'prts',names:['A','B','C'],sessions:[{sessionId:'s'}]}
  const key=p=>researchKey(ctx.scope,ctx.persona,p)
  const book=p=>readBook(store.getItem(key(p)),p)
  const put=(p,patch)=>store.setItem(key(p),JSON.stringify({...book(p),...patch}))
  const run=(action=cite,at=30)=>commitAtlas(store,ctx,action,at)
  const read=()=>library(store,ctx)
  const revise=(rev=2)=>put('A',{past:[...book('A').findings,...book('A').past],findings:[finding('A','a',rev,rev*20,'新版') ]})
  put('A',{findings:[finding('A','a')]})
  put('B',{findings:[finding('B','b',1,20,'温漂对基底的影响')]})
  put('C',{findings:[finding('C','c',1,25,'独立记录')]})
  reads.length=0
  return {db,store,reads,ctx,book,key,put,run,read,revise}
}
test('Atlas reads only allowed scopes, active projects and eligible sources',()=>{
  const f=fixture()
  moveProject(f.store,'disk','B','archive')
  moveProject(f.store,'disk','C','trash')
  assert.deepEqual([...f.read().books.keys()],['A'])
  assert.ok(!f.reads.includes(f.key('B')) && !f.reads.includes(f.key('C')))
  const turn={kind:'turn',session:'s',branch:'main',node:'n',seq:1,answerSeq:2,question:'q',excerpt:'hidden'}
  f.put('A',{findings:[{...finding('A','a'),sources:[turn]}]})
  assert.equal(f.read().books.get('A').findings.length,0)
  saveProject(f.store,'disk','s','A')
  assert.equal(f.read().books.get('A').findings.length,1)
  f.ctx.sessions[0].privacyTier='private'
  assert.equal(f.read().books.get('A').findings.length,0)
  delete f.ctx.sessions[0].privacyTier
  moveSession(f.store,'disk','s','archive')
  assert.equal(f.read().books.get('A').findings.length,0)
  for(const ctx of [{...f.ctx,scope:'other'},{...f.ctx,persona:'priestess'}])assert.equal(library(f.store,ctx).books.get('A').findings.length,0)
  assert.throws(()=>library(f.store,{...f.ctx,persona:''}))
})
test('Link writes only pointers, checks both exact versions and rejects duplicates, self links and stale actions',()=>{
  const f=fixture(),before=f.store.getItem(f.key('B'))
  assert.throws(()=>f.run({...cite,to:from}))
  assert.throws(()=>f.run({...cite,to:{...to,rev:2}}))
  assert.throws(()=>f.run({...cite,kind:'other'}))
  f.run()
  assert.throws(()=>f.run())
  assert.equal(f.store.getItem(f.key('B')),before)
  assert.doesNotMatch(f.store.getItem(atlasKey('vault','prts')),/温漂|a.txt|依据/)
  assert.equal(f.read().links.length,1)
  assert.equal(library(f.store,{...f.ctx,persona:'priestess'}).links.length,0)
  f.revise()
  assert.throws(()=>f.run({...cite,to:{project:'C'}}))
  moveProject(f.store,'disk','A','trash')
  assert.throws(()=>f.run({...cite,from:{...from,rev:2},to:{project:'C'}}))
  assert.equal(f.read().links.length,0)
})
test('Exclusion hides both endpoints from the link projection, signal and timeline without destroying prior work',()=>{
  const f=fixture()
  f.run(); f.revise()
  f.run({type:'exclude',project:'A',hide:true})
  f.reads.length=0
  assert.equal(f.read().links.length,0)
  assert.deepEqual(reviewSignals(f.store,f.ctx,'B'),[])
  assert.ok(!timeline(f.read()).some(r=>r.project==='A'||r.link))
  assert.ok(!f.reads.includes(f.key('A')))
  f.run({type:'exclude',project:'A',hide:false})
  assert.equal(f.read().links.length,1)
})
test('Review keeps the pinned revision, acknowledges only the observed change and never follows later changes automatically',()=>{
  const f=fixture(); f.run()
  const id=f.read().links[0].id
  const review={type:'review',id,step:1,op:'keep',latest:2}
  f.revise()
  const state=()=>{const lib=f.read();return linkState(lib,lib.links[0])}
  assert.equal(state().pin.revision,1)
  assert.equal(state().pending,true)
  f.reads.length=0
  assert.equal(reviewSignals(f.store,f.ctx,'B').length,1)
  assert.ok(!f.reads.includes(f.key('C')))
  assert.deepEqual(reviewSignals(f.store,f.ctx,'A'),[])
  assert.throws(()=>f.run({...review,latest:1}))
  f.run(review,45)
  assert.equal(state().pending,false);assert.equal(state().pin.revision,1)
  assert.throws(()=>f.run(review))
  f.revise(3)
  assert.equal(state().pending,true)
  f.run({...review,latest:3,op:'update',step:2},70)
  assert.equal(state().pin.revision,3)
  assert.equal(state().pending,false)
  assert.equal(networkAt(f.read(),65).arcs[0].rev,1)
  assert.equal(networkAt(f.read(),75).arcs[0].rev,3)
})
test('Removal preserves citation evidence, blocks update, unlink stays in history and allows another link',()=>{
  const f=fixture();f.run()
  const id=f.read().links[0].id
  f.put('A',{past:f.book('A').findings,findings:[],removed:[{id:'a',time:42,revision:1}]})
  const lib=f.read(),state=linkState(lib,lib.links[0])
  assert.ok(state.pin && state.pending && !state.latest)
  assert.throws(()=>f.run({type:'review',op:'update',id,step:1,latest:0}))
  f.run({type:'review',op:'unlink',id,step:1,latest:0},50)
  assert.equal(networkAt(f.read()).arcs.length,0)
  assert.equal(networkAt(f.read(),35).arcs.length,1)
  assert.equal(timeline(f.read(),to).filter(e=>e.link).length,2)
  assert.equal(reviewSignals(f.store,f.ctx,'B').length,0)
})
test('Malformed data and failed storage preserve originals and do not misreport success',()=>{
  const f=fixture(),key=atlasKey('vault','prts')
  f.store.setItem(f.key('C'),'broken')
  assert.equal(f.read().issues.length,1)
  assert.ok(!f.read().books.has('C'))
  f.store.setItem(key,'{}')
  assert.throws(()=>f.run())
  assert.equal(f.store.getItem(key),'{}')
  f.db.delete(key)
  assert.throws(()=>commitAtlas({...f.store,setItem(){throw Error('full')}},f.ctx,cite))
  assert.equal(f.read().links.length,0)
})
test('Search ranks overlap and evidence, excludes destination and retains counterexamples',()=>{
  const f=fixture()
  f.put('A',{findings:[{...finding('A','a'),status:'rejected'}]})
  const result=candidates(f.read(),'B','温漂对基底的影响','')
  assert.equal(result[0].f.id,'a')
  assert.ok(result[0].terms.includes('温漂'))
  assert.deepEqual(candidates(f.read(),'B','','独立').map(c=>c.f.id),['c'])
  assert.equal(candidates(f.read(),'B','','').length,2)
})
test('Replay never backdates a project link, a finding correction or a removal',()=>{
  const f=fixture(); f.run(); f.revise()
  const lib=f.read()
  assert.equal(networkAt(lib,15).groups.length,1)
  assert.equal(networkAt(lib,25).arcs.length,0)
  assert.equal(networkAt(lib,35).groups.find(g=>g.project==='A').findings[0].revision,1)
  assert.equal(networkAt(lib,45).groups.find(g=>g.project==='A').findings[0].revision,2)
  assert.equal(networkAt(lib,45).arcs[0].rev,1)
  assert.equal(networkAt(lib,45).arcs[0].pending,true)
})
test('Knowledge path follows actual links in either direction, handles cycles and cannot jump between unrelated findings',()=>{
  const f=fixture(); f.run()
  const c={project:'C',id:'c',rev:1},lib=f.read()
  assert.deepEqual(route(networkAt(lib),from,c),[])
  f.run({...cite,from:to,to:c},35)
  const path=route(networkAt(f.read()),c,from)
  assert.deepEqual(path.map(p=>p.id),['c','b','a'])
  f.run({...cite,from:c,to:from},40)
  assert.equal(route(networkAt(f.read()),from,c).length,2)
  assert.deepEqual(route(networkAt(f.read()),from,{project:'C',id:'other'}),[])
})
test('Research trail joins exact revisions, related decisions, milestones and artifacts, never unrelated same-name ids',()=>{
  const f=fixture();f.run();f.revise()
  f.put('C',{findings:[finding('C','a')]})
  const v={file:{kind:'file',path:'A/result.pdf',mtime:1,size:2,digest:'1'.repeat(64),excerpt:''},title:'实验报告',id:'v',version:1,time:52,status:'active',note:'',sources:[],links:[{id:'a',revision:1}]}
  f.put('A',{versions:[v,{...v,id:'v2',time:53,links:[],file:{...v.file,path:'A/unrelated.pdf'}}]})
  const rows=timeline(f.read(),to)
  assert.deepEqual(rows.map(r=>r.time),[10,20,30,40,52])
  assert.equal(rows.at(-1).event.id,'version:v')
  assert.equal(rows[0].event.id,'finding:a:1')
  assert.ok(rows.every(r=>r.project!=='C'))
})
test('Atlas positions do not overlap when expanding evidence, zoom preserves the point under the cursor',()=>{
  const f=fixture();f.run()
  const boxes=atlasLayout(networkAt(f.read()),{focus:from,expanded:true}).boxes
  assert.ok(boxes.some(b=>b.kind==='source'))
  for(const a of boxes)for(const b of boxes)if(a!==b)
    assert.ok(a.x+a.w<=b.x||b.x+b.w<=a.x||a.y+a.h<=b.y||b.y+b.h<=a.y)
  const v=zoomAround({x:20,y:-5,z:1},2,50,50)
  assert.deepEqual(v,{x:-10,y:-60,z:2})
})

test('Project-only references do not turn unrelated studies into a shared topic',()=>{
  const f=fixture()
  const c={project:'C',id:'c',rev:1}
  f.run({...cite,to:{project:'B'}})
  f.run({...cite,from:c,to:{project:'B'}})
  assert.ok(timeline(f.read(),from).every(e=>e.project!=='C' && e.link?.from.project!=='C'))
  assert.equal(timeline(f.read(),{project:'B'}).filter(e=>e.link).length,2)
  assert.equal(route(networkAt(f.read()),from,c).length,0)
  assert.equal(route(networkAt(f.read()),from,{project:'B'}).length,2)
})
test('Revision changes do not reorder the canvas. A collapsed group joins related links, keeping the individual paths accessible',()=>{
  const f=fixture()
  const first=f.book('A').findings[0],second=finding('A','z',1,16)
  f.put('A',{findings:[first,second]})
  f.run()
  f.run({...cite,from:{project:'A',id:'z',rev:1}})
  f.put('A',{findings:[{...first,revision:2,time:42},second],past:[first]})
  const net=networkAt(f.read())
  assert.deepEqual(net.groups[0].findings.map(v=>v.id),['a','z'])
  const shape=atlasLayout(net,{collapsed:new Set(['A','B','C'])})
  assert.equal(shape.boxes.length,3)
  assert.equal(shape.wires.length,1)
  assert.equal(shape.wires[0].members.length,2)
  assert.equal(route(net,{project:'A'},{project:'B'}).length,2)
})
test('A scoped trail joins a milestone and a scene to an exact turn, and does not join another node in the same session',()=>{
  const f=fixture()
  saveProject(f.store,'disk','s','A')
  const t={kind:'turn',session:'s',branch:'main',node:'n',seq:1,answerSeq:2,question:'温度',excerpt:'数字'}
  f.put('A',{findings:[{...finding('A','a'),sources:[t]}],milestones:[
    {id:'ok',time:20,title:'实验',note:'',turn:t,sceneId:'scene'},
    {id:'bad',time:21,title:'无关',note:'',turn:{...t,node:'other'}}]})
  const lib=f.read()
  lib.scenes.set('A',[{id:'scene',title:'实验台',session:'s',branch:'main',time:25},{id:'unused',title:'旁观',session:'s',branch:'main',time:27}])
  assert.deepEqual(timeline(lib,from).map(e=>e.event.id),['finding:a:1','milestone:ok','scene:scene'])
})
test('A thousand findings remain distinct and a wide graph has no duplicate box keys',()=>{
  const f=fixture()
  f.put('A',{findings:Array.from({length:1000},(_,i)=>finding('A','z'+i,1,i+1))})
  const layout=atlasLayout(networkAt(f.read()))
  assert.equal(layout.byKey.size,1005)
  assert.equal(layout.boxes.length,layout.byKey.size)
})

test('Reopening a saved origin rechecks project admission, exact finding revision and the recorded event id',async()=>{
  const {canOpen}=await load('atlasMap')
  const f=fixture(),p={project:'A',tab:'timeline',id:'finding:a:1'}
  assert.ok(canOpen(f.read(),p))
  f.revise()
  assert.ok(canOpen(f.read(),p))
  assert.ok(!canOpen(f.read(),{...p,id:'finding:a:3'}))
  assert.ok(!canOpen(f.read(),{...p,project:'B'}))
  f.run({type:'exclude',project:'A',hide:true})
  assert.ok(!canOpen(f.read(),p))
})
