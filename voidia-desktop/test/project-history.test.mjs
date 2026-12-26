import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
const temp=fs.mkdtempSync(join(tmpdir(),'voidia-project-history-'))
process.on('exit',()=>fs.rmSync(temp,{recursive:true,force:true}))
async function load(dir,files){
  for(const file of files){
    let src=fs.readFileSync(new URL('../src/'+dir+'/'+file+'.ts',import.meta.url),'utf8')
    for(const f of files)src=src.replaceAll("'./"+f+".ts'","'./"+f+".mts'")
    fs.writeFileSync(join(temp,file+'.mts'),src)
  }
  return import(pathToFileURL(join(temp,files.at(-1)+'.mts')))
}
const project='实验',path=project+'/基线.txt',persona='prts'
const workspace=join(temp,'ws'),profile=join(temp,'profile'),sensitive=join(workspace,project,'data')
for(const dir of [profile,sensitive,join(workspace,'乙')])fs.mkdirSync(dir,{recursive:true})
const disk=join(workspace,path)
const setup={workspace,profile,protectedRoots:[profile,sensitive],scope:'local-A'}
test('captures immutable project bytes, checks version and exports the archived selection after removal',async()=>{
  const {projectFile}=await load('main',['workspace-fs','report-format','project-file'])
  const request=(op,extra={})=>projectFile(setup,{project,persona,path,op,...extra})
  fs.writeFileSync(disk,'旧记录')
  const a=await request('probe')
  assert.ok(a.ok && a.digest.length===64)
  const first=await request('capture',{mtime:a.mtime,size:a.size})
  assert.equal(first.digest,a.digest)
  fs.writeFileSync(disk,'第二次记录')
  assert.equal((await request('capture',{mtime:a.mtime,size:a.size})).ok,false)
  const b=await request('probe')
  assert.notEqual(b.digest,a.digest)
  fs.unlinkSync(disk)
  assert.equal((await request('probe')).missing,true)
  assert.equal((await request('preview',{digest:a.digest})).text,'旧记录')
  assert.equal((await request('preview',{digest:a.digest,persona:'priestess'})).ok,false)
  const exp=await request('export',{versions:[{path,digest:a.digest,version:1,title:'测试',note:'第一版'}]})
  assert.ok(exp.ok && exp.relPath.startsWith(project+'/'))
  const zip=fs.readFileSync(join(workspace,exp.relPath))
  assert.equal(zip.readUInt32LE(),0x04034b50)
  assert.ok(zip.includes(Buffer.from('旧记录')) && zip.includes(Buffer.from('manifest.json')))
  assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50)
  assert.equal(zip.readUInt16LE(zip.length-12),2)
  assert.ok(!zip.includes(Buffer.from('第二次记录')))
  const archive=fs.readdirSync(profile,{recursive:true}).find(p=>fs.statSync(join(profile,p)).isFile())
  fs.writeFileSync(join(profile,archive),'已篡改')
  assert.equal((await request('preview',{digest:a.digest})).ok,false)
  assert.equal((await request('export',{versions:[{path,digest:a.digest,version:1,title:'测试'}]})).ok,false)
})
test('project files reject foreign roots, junctions, path traversal, protected data and malformed export specs',async()=>{
  const {projectFile}=await load('main',['workspace-fs','report-format','project-file'])
  const link=join(workspace,project,'linked')
  fs.symlinkSync(join(workspace,'乙'),link,'junction')
  fs.writeFileSync(join(workspace,'乙','x'),'abc')
  fs.writeFileSync(join(sensitive,'x'),'abc')
  for(const bad of ['乙/x','实验/../乙/x','实验/linked/x','实验/data/x','实验/.git/config',disk,'实验/x:y']){
    const result=await projectFile(setup,{op:'probe',project,persona,path:bad})
    assert.ok(!result.ok && !result.missing,bad)
  }
  assert.equal((await projectFile(setup,{op:'export',project,persona,versions:[]})).ok,false)
  assert.equal((await projectFile(setup,{op:'preview',project,persona,path,digest:'../abc'})).ok,false)
})
const source={kind:'file',path,mtime:10,size:3,excerpt:'旧记录',digest:'a'.repeat(64)}
const finding={text:'判断一',next:'复测',status:'open',sources:[source]}
const get=()=>load('renderer/lib',['workbench','studies','experiments','measurements','research','projectHistory'])
const research=()=>import(pathToFileURL(join(temp,'research.mts')))
test('legacy records append revisions and removal, reconstruct two points and preserve old evidence',async()=>{
  const {projectEvents,compareMoments,removeFinding}=await get()
  const {saveFinding,readBook}=await research()
  const raw={findings:[{...finding,id:'first',revision:4,time:100}],decisions:[],tasks:[]}
  const a=readBook(JSON.stringify(raw),project)
  const b=saveFinding(a,{...a.findings[0],text:'判断二',status:'verified'})
  const rev=b.findings[0].time
  assert.throws(()=>removeFinding(b,a.findings[0]))
  const c=removeFinding(b,b.findings[0],rev+1)
  const events=projectEvents(readBook(JSON.stringify(c),project),[],[])
  assert.deepEqual(events.map(e=>e.kind),['removed','finding','finding'])
  assert.equal(events[2].finding.revision,4)
  assert.equal(events[2].finding.text,'判断一')
  assert.equal(events[1].finding.status,'verified')
  assert.deepEqual(compareMoments(events,events[2],events[1]).map(d=>d.change),['修订'])
  assert.deepEqual(compareMoments(events,events[1],events[0]).map(d=>d.change),['移除'])
  assert.equal(c.findings.length,0)
  assert.throws(()=>readBook(JSON.stringify({...c,past:[{...raw.findings[0],sources:[{...source,path:'乙/a'}]}]}),project))
})
const ver={file:source,title:'数据表',note:'第一版',sources:[],links:[],status:'active'}
test('assets keep immutable versions, prevent stale writes and deduplicate identical versions',async()=>{
  const {captureVersion,markVersion,latestVersions}=await get()
  const {readBook}=await research()
  const b=captureVersion(readBook(null,project),ver,null)
  const v=b.versions[0]
  assert.throws(()=>captureVersion(b,ver,v.id))
  assert.throws(()=>captureVersion(b,{...ver,file:{...source,digest:'f'.repeat(64)}},null))
  const marked=markVersion(b,v.id,'official')
  const c=captureVersion(marked,{...ver,file:{...source,digest:'b'.repeat(64)}},v.id)
  assert.equal(latestVersions(c)[0].version,2)
  assert.equal(c.versions[1].status,'official')
  assert.equal(b.versions[0].status,'active')
  assert.equal(readBook(JSON.stringify(c),project).versions.length,2)
  assert.throws(()=>readBook(JSON.stringify({...c,versions:[{...v,file:{...source,path:'乙/file'}}]}),project))
})
test('impact traces direct and indirect dependencies and scopes acknowledgement to the exact content',async()=>{
  const {captureVersion,impacts,recordReview}=await get()
  const {readBook,saveFinding,sourceState}=await research()
  const base=saveFinding(readBook(null,project),{...finding},'d')
  const current=base.findings[0]
  const b=captureVersion({...base,decisions:[{id:'d',title:'判断',options:[]}]},
    {...ver,file:{...source,path:'实验/报告.pdf'},links:[{id:current.id,revision:1}]},null)
  const changed={...source,digest:'b'.repeat(64)}
  const check=s=>s.path===path?'changed':'ok'
  const run=(doc,now)=>impacts(doc,check,()=>now)
  const hit=run(b,changed)[0]
  assert.deepEqual(hit.targets.map(t=>t.kind).sort(),['decision','finding','version'])
  assert.equal(hit.targets.find(t=>t.kind==='version').direct,false)
  const reviewed=recordReview(b,hit,'保留判断，数据在允许误差内')
  assert.ok(run(reviewed,changed)[0].review)
  assert.ok(!run(reviewed,{...changed,digest:'c'.repeat(64)})[0].review)
  assert.equal(sourceState(source,{files:[{relPath:path,size:3,mtimeMs:10,digest:changed.digest}],sessions:[],turns:[]}), 'changed')
  assert.equal(run(b,changed)[0].review,undefined)
})
test('line comparison keeps unchanged anchors and handles large inputs within a fixed work bound',async()=>{
  const {lineChanges}=await get()
  assert.deepEqual(lineChanges('a\nb\nc','a\nx\nc').filter(r=>r.op!=='same').map(r=>[r.op,r.text]),[['old','b'],['new','x']])
  assert.ok(lineChanges('a\n'.repeat(12000),'b\n'.repeat(12000)).length<1000)
})
test('impact follows the precise finding revision cited by an output, including a superseded source',async()=>{
  const {captureVersion,impacts,projectReferences}=await get()
  const {readBook,saveFinding}=await research()
  const base=saveFinding(readBook(null,project),finding)
  const original=base.findings[0]
  const b=captureVersion(base,{...ver,file:{...source,path:'实验/报告.pdf'},links:[{id:original.id,revision:1}]},null)
  const revised=saveFinding(b,{...original,text:'更换校准依据',sources:[{...source,path:'实验/新资料.txt'}]})
  assert.ok(projectReferences(revised).some(s=>s.path===path))
  const hits=impacts(revised,()=> 'changed',p=>({...source,path:p,digest:'b'.repeat(64)}))
  const old=hits.find(h=>h.path===path)
  assert.ok(old.targets.find(t=>t.kind==='version')?.parent)
  assert.equal(old.targets.find(t=>t.kind==='finding').revision,1)
  assert.deepEqual(hits.find(h=>h.path==='实验/新资料.txt').targets.map(t=>t.kind),['finding'])
})
test('saved source lookup requires the same project path and content fingerprint',async()=>{
  const {matchingVersion}=await get()
  const file={...source,digest:'c'.repeat(64)}
  const versions=[{file},{file:{...source,path:'实验/同名/基线.txt'}},{file:source}]
  assert.equal(matchingVersion(versions,{...source,page:3}),versions[2])
  assert.equal(matchingVersion(versions,{...source,digest:'b'.repeat(64)}),undefined)
  assert.equal(matchingVersion(versions,{...source,digest:undefined}),undefined)
})
