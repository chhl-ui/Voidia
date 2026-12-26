import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
const root=fs.mkdtempSync(join(tmpdir(),'voidia-experiment-'))
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}))
const load=file=>import(pathToFileURL(join(root,file+'.mts')))
for(const [folder,files] of Object.entries({
  'renderer/lib':['workbench','studies','research','experiments','measurements','labReports','atlas','projectHistory','projects','researchHealth'],
  main:['workspace-fs','report-format','project-file']
})){
  for(const file of files)fs.writeFileSync(join(root,file+'.mts'),fs.readFileSync(new URL('../src/'+folder+'/'+file+'.ts',import.meta.url),'utf8').replaceAll(".ts'",".mts'"))
}
const {readBook,saveFinding,recordStep,writeBook}=await load('research')
const {addExperiment,copySetup,parameters,parameterDiff,addAnalysis,expName,seriesSummary}=await load('experiments')
const {parseData,makeTable,seriesFor,compareSeries,describe,questionFor,selectPoints}=await load('measurements')
const {buildReport,reportWarnings,storeReport,reportSources,exportReport,references}=await load('labReports')
const {visibleBook}=await load('atlas')
const {projectReferences}=await load('projectHistory')
const {researchHealth}=await load('researchHealth')
const {projectFile}=await load('project-file')
const empty=()=>readBook(null,'测量')
const turn={kind:'turn',session:'S',branch:'main',node:'n',seq:1,answerSeq:2,question:'问题',excerpt:'结果'}
const data={kind:'file',path:'测量/光谱.csv',digest:'a'.repeat(64),excerpt:'',mtime:1,size:55}
const draft={title:'首轮扫描',purpose:'比较波长变化',environment:'仪器 A',params:[],result:'出现偏移',next:'降低温度',status:'done',sources:[turn],data}
const setup=(changes={})=>addExperiment(empty(),{...draft,...changes})
const csv='波长 (nm),透过率 [%]\n500,88\n520,\n540,93\n560,err\n580,91'
const base=(id='a')=>seriesFor(parseData(csv,'test.csv'),id,0,1)
function fixture(){
  let b=setup()
  const r=b.experiments[0]
  const idea={title:'波段统计',mode:'line',difference:false,series:[base(r.id)],note:'三个有效值'}
  b=addAnalysis(b,idea)
  const report=buildReport(b,[r.id],[b.analyses[0].id],[b.findings[0].id])
  return {b,r,idea,report}
}
test('legacy books gain empty experiment data without losing existing findings',()=>{
  const b=readBook('{"decisions":[],"tasks":[],"findings":[]}','测量')
  assert.deepEqual([b.experiments,b.analyses,b.reports],[[],[],[]])
  assert.equal(expName(setup().experiments[0]),'EXP-001')
})
test('parameters compare by key and preserve units, additions, removals and zeros',()=>{
  const a=parameters('膜厚 = 120 nm\n角度=0°\n旧项=x')
  const b=parameters('角度 = 0°\n膜厚=118 nm\n新增 = 2')
  assert.deepEqual(parameterDiff(a,b).map(d=>[d.name,d.before,d.after]),[['膜厚','120 nm','118 nm'],['旧项','x',undefined],['新增',undefined,'2']])
  assert.throws(()=>parameters('A=1\nA=2'))
  assert.throws(()=>parameters('bad line'))
  assert.throws(()=>parameters('A='))
})
test('copy inherits setup only and a failed experiment retains its reason and plan',()=>{
  let b=setup({status:'failed',issue:'探测器饱和',params:parameters('温度=21℃')})
  const before=b.experiments[0]
  const d=copySetup(before)
  assert.ok(!d.result && !d.issue && !d.data && !d.sources.length && d.copyOf===before.id)
  b=addExperiment(b,{...d,title:'复测',status:'done',result:'正常',data})
  assert.equal(expName(b.experiments[0]),'EXP-002')
  assert.equal(b.experiments[1].issue,'探测器饱和')
  assert.deepEqual(b.experiments[0].params,before.params)
  assert.throws(()=>setup({status:'failed',issue:''}))
  assert.throws(()=>setup({copyOf:'不存在'}))
  assert.throws(()=>setup({step:'不存在'}))
  assert.throws(()=>setup({data:undefined,sources:[]}))
})
test('records reject foreign files, forged links and malformed analysis before replacing storage',()=>{
  const {b}=fixture()
  const raw=JSON.stringify(b)
  assert.equal(readBook(raw,'测量').experiments.length,1)
  for(const bad of [raw.replaceAll('测量/光谱','别处/光谱'),raw.replace('"row":2','"row":-2'),raw.replace('"mode":"line"','"mode":"bogus"')]){
    assert.notEqual(raw,bad)
    assert.throws(()=>writeBook({getItem:()=>bad,setItem:()=>assert.fail('must not write')},'test','测量',v=>v))
  }
  assert.ok(projectReferences(b).some(s=>s.path===data.path))
})
test('CSV respects quotes, escaped delimiters, BOM, CRLF and spreadsheet rows',()=>{
  const t=parseData('\ufeff"X, axis",Y（mm）,Note\r\n1,2,"a,b"\r\n3,4,"two\nlines"','a.csv')
  assert.equal(t.columns[0].name,'X, axis')
  assert.equal(t.columns[1].unit,'mm')
  assert.deepEqual(seriesFor(t,'a',0,1).points.map(p=>[p.x,p.y,p.row]),[[1,2,2],[3,4,3]])
  assert.throws(()=>parseData('A,B\n1,"two','a.csv'))
  assert.throws(()=>parseData('A,B\n1,2,3','a.csv'))
})
test('numeric detection distinguishes missing from invalid and never casts blank to zero',()=>{
  const t=parseData(csv,'test.csv')
  assert.equal(t.columns[1].unit,'%')
  const s=seriesFor(t,'a',0,1)
  assert.equal(s.missing,1)
  assert.equal(s.invalid,1)
  assert.deepEqual(s.points.map(p=>p.y),[88,93,91])
  assert.deepEqual(s.points.map(p=>p.row),[2,4,6])
  assert.deepEqual(describe(s.points),{min:88,max:93,mean:272/3,count:3})
})
test('tabular simulation files, JSON arrays, scientific notation and headerless values are supported',()=>{
  for(const [file,raw] of [['a.tsv','X\tY\n0\t-2.5e-1'],['a.dat','0   -2.5e-1'],['a.txt','X;Y\n0;-0.25'],['a.json','[{"X":0,"Y":-0.25}]']]){
    const t=parseData(raw,file)
    assert.equal(seriesFor(t,'a',0,1).points[0].y,-.25)
  }
  assert.throws(()=>parseData('{"x":42}','x.json'))
  assert.throws(()=>parseData('x,y\nabc,no','a.csv'))
  assert.throws(()=>makeTable([Array(500).fill('x')]))
})
test('frozen optical designs expose the ordered surface array with native length units',()=>{
  const t=parseData(JSON.stringify({schema:'zemax-frozen-baseline-v1',units:{length:'mm'},surfaceOrder:[{index:2,thicknessMm:2.5}]}),'a.json')
  assert.equal(t.tab,'surfaceOrder')
  assert.equal(t.columns[1].unit,'mm')
  assert.deepEqual(seriesFor(t,'a',0,1).points,[{x:2,y:2.5,row:1}])
})
test('differences join by numeric x, not by row index, and keep both source rows',()=>{
  const y=seriesFor(parseData('波长(nm),透过率(%)\n540,96\n501,100\n500,86','b.csv'),'b',0,1)
  const [delta]=compareSeries([base(),y],true)
  assert.deepEqual(delta.points.map(p=>[p.x,p.y,p.row,p.baseRow]),[[540,3,2,4],[500,-2,4,2]])
  assert.equal(delta.unmatched,1)
  assert.throws(()=>compareSeries([base()],true))
  assert.throws(()=>compareSeries([base(),{...y,yUnit:'mm'}],false))
  assert.throws(()=>compareSeries([{...base(),points:[...base().points,...base().points]},y],true))
  assert.throws(()=>compareSeries([base(),{...y,points:[{x:22,y:3,row:2}]}],true))
})
test('brush uses both axes and questions only contain selected measurements',()=>{
  const s=base()
  const subset=selectPoints([s],p=>p.x>=530 && p.y>=92)
  assert.equal(subset[0].points.length,1)
  assert.equal(seriesSummary(subset[0]),'1 点，波长 540 nm，数值 93 %')
  const prompt=questionFor(subset,()=> 'EXP-001','line',false)
  assert.match(prompt,/540/)
  assert.match(prompt,/93/)
  assert.match(prompt,/EXP-001/)
  assert.doesNotMatch(prompt,/580|500/)
  assert.throws(()=>questionFor([],()=>'', 'line',false))
})
test('an analysis saves as a traceable finding and can add counterevidence to a real open plan',()=>{
  let b=setup()
  const add=(kind,parent)=>{b=recordStep(b,{kind,parent,text:kind,sources:[turn]},b.steps.at(-1)?.id);return b.steps.at(-1).id}
  const plan=add('plan',add('hypothesis',add('question')))
  const exp=b.experiments[0]
  const input={title:'峰值',mode:'scatter',difference:false,note:'需要复测',series:[base(exp.id)],plan,counter:true,expected:plan}
  const doc=addAnalysis(b,input)
  assert.equal(doc.steps.at(-1).kind,'counter')
  assert.ok(doc.findings[0].sources[0].counter)
  assert.equal(doc.findings[0].id,doc.analyses[0].finding)
  assert.equal(doc.findings[0].status,'open')
  assert.throws(()=>addAnalysis(doc,input))
  assert.throws(()=>addAnalysis(b,{...input,series:[base('unknown')]}))
})
test('report sections cite runs and pinned findings and flag only sections with changed dependencies',()=>{
  const {b,report}=fixture()
  const stored=storeReport(b,report)
  assert.equal(stored.reports.length,1)
  assert.match(JSON.stringify(report.sections),/三个有效值/)
  assert.equal(reportWarnings(b,report,()=> 'ok').length,0)
  const revised=saveFinding(stored,{...stored.findings[0],text:'修订'})
  const warnings=reportWarnings(revised,report,()=> 'ok')
  assert.ok(warnings.length>0 && warnings.length<report.sections.length)
  assert.ok(reportWarnings(stored,report,s=>s.path===data.path?'changed':'ok').length>0)
  assert.ok(reportSources(stored,report).some(s=>s.path===data.path))
  assert.throws(()=>storeReport(revised,report))
  assert.throws(()=>buildReport(b,[],[],[]))
  assert.ok(researchHealth(revised,()=> 'ok',[]).stale.some(s=>s.tab==='experiments'))
})
test('exports reference a single evidence index and exact non-adjacent rows on both sides of the delta',()=>{
  let b=setup()
  const first=b.experiments[0]
  b=addExperiment(b,{...draft,data:{...data,path:'测量/复测.csv',digest:'b'.repeat(64)}})
  const second=b.experiments[0]
  const baseline={...base(first.id),tab:'基准表',sheet:3}
  const right={...base(second.id),tab:'测量表',sheet:2}
  right.points=right.points.map(p=>({...p,row:8-p.row}))
  const {points,...basis}=baseline
  b=addAnalysis(b,{title:'差值',mode:'bar',difference:true,baseline:first.id,basis,series:compareSeries([baseline,right],true),note:''})
  const doc=buildReport(b,[],[b.analyses[0].id],[b.analyses[0].finding])
  const trace=references(b,doc.sections[3]).join(' ')
  assert.match(trace,/测量表.*6、4、2/)
  assert.match(trace,/基准表.*2、4、6/)
  const exported=exportReport(b,doc,()=> 'plot')
  assert.equal(exported.sections.at(-1).title,'依据索引')
  assert.equal(exported.sections[3].image,'plot')
  assert.equal(JSON.stringify(exported).split(data.digest).length,2)
  assert.match(exported.sections[1].refs[0],/\[1\]/)
})
test('a report pins even a revised file-only finding outside the selected experiments',()=>{
  const old={...data,path:'测量/第三方报告.md'}
  const b=saveFinding(setup(),{text:'原结论',status:'verified',next:'',sources:[old]})
  const r=storeReport(b,buildReport(b,[b.experiments[0].id],[],[b.findings[0].id]))
  const revised=saveFinding(r,{...r.findings[0],text:'修订结论',sources:[turn]})
  assert.ok(projectReferences(revised).some(s=>s.path===old.path))
  assert.equal(researchHealth(r,()=> 'unknown',[]).unchecked.filter(s=>s.tab==='experiments').length,1)
  assert.equal(researchHealth(r,s=>s===turn?'unknown':'missing',[]).stale.filter(s=>s.tab==='experiments').length,1)
})
test('a damaged chart cannot silently shed its parent experiment or switch plans',()=>{
  const {b,report}=fixture()
  const raw=storeReport(b,report)
  const bad=structuredClone(raw)
  bad.reports[0].sections[3].runs=[]
  assert.throws(()=>readBook(JSON.stringify(bad),'测量'))
  const a=raw.analyses[0]
  for(const change of [{plan:'missing'},{counter:'yes'},{step:'missing'},{baseline:'missing'},{basis:{run:'missing'}}]){
    assert.throws(()=>readBook(JSON.stringify({...raw,analyses:[{...a,...change}]}),'测量'))
  }
})
test('units are explicit for percentage cells and malformed nested records never turn into scalar observations',()=>{
  const table=parseData('x,y\n1,92%\n2,93.5%\n3,94','test.csv')
  assert.equal(table.columns[1].unit,'%')
  assert.deepEqual(seriesFor(table,'a',0,1).points.map(p=>p.y),[92,93.5])
  assert.equal(table.columns[1].invalid,1)
  const nested=parseData('[{"A":1,"B":[6]},{"A":2,"B":4}]','test.json')
  assert.equal(nested.columns[1].numeric,1)
  assert.throws(()=>compareSeries([base(),{...base(),xName:'时间'}],true))
})
test('hidden experiment origins hide the related chart, conclusion and report',()=>{
  const {b,report}=fixture()
  const visible=visibleBook(storeReport(b,report),s=>s.kind!=='turn')
  assert.deepEqual([visible.experiments,visible.analyses,visible.reports,visible.findings],[[],[],[],[]])
})
const ws=join(root,'ws'),profile=join(root,'profile'),dir=join(ws,'测量')
for(const folder of [dir,profile,join(dir,'protected'),join(ws,'其他')])fs.mkdirSync(folder,{recursive:true})
const env={workspace:ws,profile,protectedRoots:[profile,join(dir,'protected')],scope:'vault'}
const request=(op,params={})=>projectFile(env,{persona:'prts',project:'测量',op,...params})
test('analysis reads the immutable saved data only, with bounds, file type and persona checks',async()=>{
  const path='测量/data.csv',f=join(ws,path)
  fs.writeFileSync(f,csv)
  const ref=await request('probe',{path})
  await request('capture',{...ref,path})
  fs.writeFileSync(f,'new data')
  const v=await request('dataset',{...ref,path})
  assert.equal(Buffer.from(v.bytes).toString(),csv)
  for(const bad of [{persona:'priestess'},{path:'其他/data.csv'},{path:'测量/../data.csv'},{digest:'b'.repeat(64)}])
    assert.equal((await request('dataset',{...ref,path,...bad})).ok,false)
})
test('Markdown, real Word package, PDF printer and escaping all use a unique in-project destination',async()=>{
  const template={title:'扫描 <结果>',sections:[{title:'结论',body:'A & B <script>bad()</script>',refs:['EXP-001']}]}
  const run=(format,report=template)=>request('report',{format,report})
  const md=await run('md'),again=await run('md')
  assert.ok(md.ok && md.relPath.startsWith('测量/') && md.relPath.endsWith('.md') && md.relPath!==again.relPath)
  assert.ok(!fs.readFileSync(join(ws,md.relPath),'utf8').includes('<script>'))
  const word=await run('docx')
  const bytes=fs.readFileSync(join(ws,word.relPath))
  assert.equal(bytes.readUInt32LE(0),0x04034b50)
  assert.ok(bytes.includes(Buffer.from('word/document.xml')) && bytes.includes(Buffer.from('A &amp; B')))
  assert.equal((await run('pdf')).ok,false)
  const pdf=await projectFile({...env,print:async html=>{
    assert.ok(!html.includes('<script>') && html.includes('&lt;script&gt;'))
    return Buffer.from('%PDF-1.7\n')
  }},{project:'测量',op:'report',persona:'prts',format:'pdf',report:template})
  assert.equal(pdf.ok,true)
  for(const req of [{project:'../'},{project:'其他/测量'},{format:'exe'},{report:{...template,sections:[]}},{report:{...template,title:'x'.repeat(800)}}])
    assert.equal((await request('report',{format:'md',report:template,...req})).ok,false)
})
