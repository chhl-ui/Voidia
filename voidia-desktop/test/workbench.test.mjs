import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,copyFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

const dir=mkdtempSync(join(tmpdir(),'voidia-desk-test-'))
process.on('exit',()=>rmSync(dir,{recursive:true,force:true}))
const file=join(dir,'workbench.mts')
copyFileSync(new URL('../src/renderer/lib/workbench.ts',import.meta.url),file)
const {deskKey,readDesk,saveDesk,preset,arrange,togglePanel,addClips,clipText,moveClip,draftWithClips,restoreTarget,validPath} =
  await import(pathToFileURL(file).href)

test('project desks isolate roots, personas and unassigned sessions without guessing membership',()=>{
  const key=deskKey('root','prts','lab','s1')
  assert.equal(key,deskKey('root','prts','lab','s2'))
  for(const args of [['root','prts','other','s1'],['root2','prts','lab','s1'],['root','priestess','lab','s1']])
    assert.notEqual(key,deskKey(...args))
  assert.notEqual(deskKey('root','prts','','s1'),deskKey('root','prts','','s2'))
  assert.equal(deskKey('root','prts',undefined,'s1'),null)
  assert.equal(deskKey('','prts','lab','s1'),null)
})
test('workbench presets and pane changes keep a unique, reachable active panel',()=>{
  const start=preset('research')
  assert.deepEqual(start.panels,['files','canvas','notes'])
  const moved=arrange(start,'canvas','files')
  assert.equal(moved.panels[0],'canvas')
  assert.equal(start.panels[0],'files')
  let layout=togglePanel(moved,'canvas')
  assert.ok(layout.panels.includes(layout.active))
  assert.deepEqual(layout.panels,['files','notes'])
  layout=togglePanel(layout,'files')
  assert.deepEqual(togglePanel(layout,'notes').panels,['notes'])
  for(const name of ['reading','create','focus','daily']) assert.ok(preset(name).panels.includes(preset(name).active))
})
const first={kind:'text',text:'/new',title:'想法'}
const clipFile={kind:'file',title:'结果',path:'光学/结果.csv',text:''}
test('staging supports rearranging only selected items and preserves draft, quote and unrelated files',()=>{
  const clips=addClips([],[first,clipFile,{kind:'node',title:'膜厚 #5',text:'原始结论'}])
  assert.equal(new Set(clips.map(c=>c.id)).size,3)
  const moved=moveClip(clips,clips[2].id,clips[0].id)
  assert.equal(moved[0].title,'膜厚 #5')
  const draft={text:'已有草稿',files:[{path:'file'}],quote:{text:'已有引用'}}
  const next=draftWithClips(draft,[moved[0],moved[1]],[])
  assert.match(next.text,/已有草稿[\s\S]*原始结论[\s\S]*\/new/)
  assert.equal(next.quote,draft.quote)
  assert.deepEqual(next.files,draft.files)
  assert.equal(draft.text,'已有草稿')
  assert.ok(!draftWithClips(null,[clips[0]],[]).text.startsWith('/'))
  assert.match(clipText(clips[1]),/光学\/结果.csv/)
  assert.throws(()=>draftWithClips({...draft,text:'/switch s2'},clips,[]))
  assert.throws(()=>draftWithClips({...draft,forkTarget:{text:'已有分叉'}},clips,[]))
  assert.throws(()=>draftWithClips(draft,clips,Array.from({length:17},(_,i)=>({path:String(i)}))))
})
test('invalid tray paths, empty notes, overlong text and unsafe stored objects fail closed',()=>{
  for(const bad of ['../log','a/../../secret','D:/secret','/absolute','a\\..\\secret','file:stream','a//b'])
    assert.equal(validPath(bad),false)
  assert.throws(()=>addClips([],[{...clipFile,path:'../private.txt'}]))
  assert.throws(()=>addClips([],[{...first,text:'  '}]))
  assert.throws(()=>addClips([],[{...first,text:'a'.repeat(100001)}]))
  assert.throws(()=>readDesk('{'))
  const doc=readDesk(null)
  assert.throws(()=>readDesk(JSON.stringify({...doc,layout:{...preset('research'),panels:['files','files']}})))
  assert.throws(()=>readDesk(JSON.stringify({...doc,clips:[{...clipFile,id:'id',path:'../private'}]})))
})
test('desk persistence does not overwrite a corrupt record, report quota success, or lose another scoped update',()=>{
  const db=new Map()
  const storage={getItem:k=>db.get(k)??null,setItem:(k,v)=>db.set(k,v)}
  saveDesk(storage,'a',s=>({...s,notes:'未决事项'}))
  saveDesk(storage,'a',s=>({...s,clips:addClips(s.clips,[first])}))
  assert.equal(readDesk(db.get('a')).notes,'未决事项')
  assert.equal(readDesk(db.get('a')).clips.length,1)
  assert.equal(readDesk(storage.getItem('b')).clips.length,0)
  db.set('b','{bad')
  assert.throws(()=>saveDesk(storage,'b',s=>s))
  assert.equal(db.get('b'),'{bad')
  assert.throws(()=>saveDesk({...storage,setItem:()=>{throw Error('quota')}},'a',s=>s))
})
test('restoring a scene waits for the correct graph and never invents a missing branch',()=>{
  const scene={session:'s',branch:'optics'}
  assert.equal(restoreTarget(scene,'other',{sessionId:'s',branches:[]}), 'switch')
  assert.equal(restoreTarget(scene,'s',{sessionId:'other',branches:[{branchId:'optics'}]}),'wait')
  assert.equal(restoreTarget(scene,'s',{sessionId:'s',branches:[{branchId:'main'}]}),'missing')
  assert.equal(restoreTarget(scene,'s',{sessionId:'s',branches:[{branchId:'optics'}]}),'ready')
})
