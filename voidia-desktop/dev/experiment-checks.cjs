// Real BrowserWindow, project files, chart events, report writers and viewers.
// Owner RPC is simulated. Optionally import two unmodified frozen optical
// design files from a local fixture directory. Never invoke an instrument.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {createHash}=require('node:crypto')
const {setTimeout:delay}=require('node:timers/promises')
module.exports=async({js,wait,win,calls,wc,workspace})=>{
  wc.setBackgroundThrottling(false)
  const el=s=>'document.querySelector('+JSON.stringify(s)+')'
  const exists=s=>wait('!!'+el(s),6000)
  const click=async s=>{
    await wait('!!'+el(s)+' && !'+el(s)+'.disabled && !'+el(s)+'.closest("[inert]")',6000)
    await js(el(s)+'.click()')
    await delay(40)
  }
  const type=async(s,value)=>{
    await exists(s)
    await js('(()=>{const t='+el(s)+'; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(t),"value").set.call(t,'+
      JSON.stringify(value)+');t.dispatchEvent(new Event(t.tagName==="SELECT"?"change":"input",{bubbles:true}))})()')
    await delay(32)
  }
  const shot=async name=>{
    if(!process.argv.includes('--screens'))return
    await delay(225)
    fs.mkdirSync(path.join(__dirname,'../.shots'),{recursive:true})
    fs.writeFileSync(path.join(__dirname,'../.shots/exp-'+name+'.png'),(await wc.capturePage()).toPNG())
  }
  const fit=async()=>{
    const overflow=await js("[...document.querySelectorAll('.project-hub,.ph-body,.ph-card,.ph-top,.ex-lab,.ex-input,.ex-columns,.ex-plot')].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.scrollWidth,e.clientWidth])")
    assert.deepEqual(overflow,[])
  }
  const home='光学实验',other='其他项目'
  const key=p=>'JSON.stringify(["voidia.research.v1",window.voidia.boardScope,"prts","'+p+'"])'
  const book='JSON.parse(localStorage.getItem('+key(home)+'))'
  const atlas='JSON.parse(localStorage.getItem(JSON.stringify(["voidia.atlas.v1",window.voidia.boardScope,"prts"])))'
  const file=(name,body,p=home)=>{
    const target=path.join(workspace,p,name)
    fs.writeFileSync(target,body)
    const info=fs.statSync(target)
    return {kind:'file',path:p+'/'+name,size:info.size,mtime:info.mtimeMs,digest:createHash('sha256').update(body).digest('hex'),excerpt:''}
  }
  const dir=process.env.VOIDIA_OPTICS_FIXTURES
  const designs=['b1-2-singlet','r3-thick-biconvex'].map((id,i)=>{
    const name=id+'.baseline.json'
    const raw=dir?fs.readFileSync(path.join(dir,name)):JSON.stringify({schema:'zemax-frozen-baseline-v1',units:{length:'mm'},id,
      thicknessMm:i?6:2.5,designWavelengthUm:i ? .5876 : .633,radii:{frontMm:i?40:51.68,backMm:i?-80:null},independentExpectation:{efl_mm:i?52:100},
      surfaceOrder:[null,5,i?6:2.5,i?50:99,null].map((thicknessMm,index)=>({index,role:'test',radiusMm:index===2?40:null,isPlane:false,thicknessMm}))})
    const data=JSON.parse(raw)
    assert.equal(data.id,id)
    return {data,raw,ref:file(name,raw)}
  })
  const ref=file('参考镜头.json',designs[0].raw,other)
  const cross={id:'lens',revision:1,status:'verified',time:Date.now()-1000,sources:[ref],next:'',
    text:'单透镜设计的中心厚度为 '+designs[0].data.thicknessMm+' mm，面序号为 2。'}
  await js('localStorage.setItem('+key(other)+','+JSON.stringify(JSON.stringify({tasks:[],decisions:[],findings:[cross]}))+')')
  require('./document-checks.cjs').fixtures((name,data)=>{if(name.endsWith('.xlsx'))file(name,data)})
  // A second workbook uses a shared string table, hidden first sheet,
  // sparse physical row numbers and a precomputed numeric formula.
  const ns='http://schemas.openxmlformats.org/',main=ns+'spreadsheetml/2006/main',rel=ns+'officeDocument/2006/relationships'
  const relationships=(types)=>'<Relationships xmlns="'+ns+'package/2006/relationships">'+types.map(([k,v],i)=>
    '<Relationship Id="rId'+(i+1)+'" Type="'+rel+'/'+k+'" Target="'+v+'"/>').join('')+'</Relationships>'
  const sheet=rows=>'<worksheet xmlns="'+main+'"><sheetData>'+rows+'</sheetData></worksheet>'
  file('标定表.xlsx',require('./stored-zip.cjs')({
    '[Content_Types].xml':'<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>',
    '_rels/.rels':relationships([['officeDocument','xl/workbook.xml']]),
    'xl/workbook.xml':'<workbook xmlns="'+main+'" xmlns:r="'+rel+'"><sheets><sheet name="隐藏项" state="hidden" sheetId="1" r:id="rId1"/><sheet name="测量" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':relationships([['worksheet','worksheets/sheet1.xml'],['worksheet','worksheets/sheet2.xml'],['sharedStrings','sharedStrings.xml']]),
    'xl/styles.xml':'<styleSheet xmlns="'+main+'"><fonts count="1"><font><sz val="10"/><name val="Calibri"/></font></fonts><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellXfs></styleSheet>',
    'xl/sharedStrings.xml':'<sst xmlns="'+main+'" count="2" uniqueCount="2"><si><t>波长 (nm)</t></si><si><t>能量 (mJ)</t></si></sst>',
    'xl/worksheets/sheet1.xml':sheet(''),
    'xl/worksheets/sheet2.xml':sheet('<row r="3"><c r="A3" t="s"><v>0</v></c><c r="B3" t="s"><v>1</v></c></row>'+
      '<row r="7"><c r="A7"><v>589</v></c><c r="B7"><f>100+1</f><v>99</v></c></row>')
  }))
  file('扫描脚本.py','# Simulated scan input\n')
  const scan=(offset)=>['波长 (nm),透过率 (%)',...Array.from({length:81},(_,i)=>(460+i*2)+','+
    (92+5*Math.exp(-(((i-44-offset)/21)**2))+Math.sin(i/7+offset/4)*.32).toFixed(3))].join('\n')
  file('模拟扫描 A.csv',scan(0));file('模拟扫描 B.csv',scan(6))
  const open=()=>click('[aria-label=项目全景]'),tab=id=>click('[data-ph-tab='+id+']')
  const lab=id=>click('[data-ex-tab='+id+']')
  const field=(k,v)=>type('[data-ex-'+k+']',v)
  const choose=name=>click('[data-ex-data] [data-evidence-path="'+home+'/'+name+'"]')
  const ready=()=>wait('!'+el('.ph-body[inert]')+' && !'+el('.project-hub>.ph-warning'),5000)
  const saveRun=async n=>{await click('[data-ex-save]');await exists('[data-ex-run="'+n+'"]');await ready()}
  const pickY=(n,y)=>type('[data-ex-input="'+n+'"] [data-ex-axis=y]',String(y))
  const id=n=>js(book+'.experiments.find(v=>v.no==='+n+').id')
  const brush=async(from,to)=>{
    const r=await js('(()=>{const r='+el('.ex-plot canvas')+'.getBoundingClientRect();return [r.left,r.top,r.width,r.height]})()')
    const pos=(type,p)=>wc.sendInputEvent({type,x:Math.round(r[0]+r[2]*p[0]),y:Math.round(r[1]+r[3]*p[1]),button:'left',clickCount:1,modifiers:type==='mouseUp'?[]:['leftButtonDown']})
    pos('mouseDown',from);await delay(40);pos('mouseMove',to);await delay(70);pos('mouseUp',to);await delay(100)
    await exists('[data-ex-clear]')
  }
  const composer='.composer textarea',draft=await js(el(composer)+'.value')
  try{
    await click('[aria-label=工作台布局与现场]');await click('[aria-label=保存工作现场]')
    await type('[aria-label=现场名称]','光学设计对照');await click('[data-scene-save]');await click('.desk-manager [aria-label=关闭]')
    await open();await tab('studies')
    const step=async(text,first=false)=>{
      await type('[aria-label=推演内容]',text)
      if(first){
        await click('[data-add=file]');await click('[data-evidence-path="'+designs[0].ref.path+'"]')
        await click('.ph-file-fields .btn')
      }else await click('[data-study-inherit]')
      await click('[data-study-save]');await wait('!'+el('[aria-label=推演内容]'),3200)
    }
    await click('[data-study-new]')
    await step('两份单透镜设计的面间距在哪些位置不同？',true)
    await click('[data-study-add]');await step('双凸样本的中心厚度大于参考样本。')
    await click('[data-study-action=plan]');await step('按面序号对齐两份设计，比较第 2 面的厚度。')
    await click('[data-study-lab]')
    for(const [i,{data:d,ref}] of designs.entries()){
      await click(i?'[data-ex-copy]':'[data-ex-new]')
      if(i){
        assert.equal(await js(el('[data-ex-result]')+'.value'),'')
        assert.match(await js(el('[data-ex-params]')+'.value'),/2\.5 mm/)
      }
      assert.equal(await js(el('[data-ex-step]')+'.value'),await js(book+'.steps.at(-1).id'))
      await field('title',i?'双凸透镜 · 长度对照':'平凸单透镜 · 参考设计')
      if(!i){
        await field('purpose','比较两份单透镜设计的面间距，核对中心厚度与后方空气间隔。')
        await field('env','N-BK7 · 冻结设计记录 · 长度单位 mm')
      }
      await field('params','中心厚度 = '+d.thicknessMm+' mm\n设计波长 = '+d.designWavelengthUm+' µm\n前表面半径 = '+d.radii.frontMm+' mm\n后表面半径 = '+(d.radii.backMm?d.radii.backMm+' mm':'平面'))
      await field('result','中心厚度 '+d.thicknessMm+' mm，设计记录中的独立预期有效焦距 '+d.independentExpectation.efl_mm.toFixed(4)+' mm。')
      await field('next','固定曲率、波长与材料后，单独改变中心厚度。')
      await choose(ref.path.split('/').pop())
      await saveRun(i+1)
      assert.equal(await js(book+'.experiments[0].data.digest'),ref.digest)
    }
    assert.equal(await js("document.querySelectorAll('.ex-params [data-changed=true]').length"),4)
    await shot('runs');await fit()
    await click('[data-ex-run="1"]');await click('[data-ex-analyse]')
    await pickY(0,4);await field('add',await id(2));await pickY(1,4)
    await click('[data-ex-mode=bar]');await click('[data-ex-delta]')
    await wait(el('.ex-stats')+'?.innerText.includes("3.5")')
    await brush([.44,.07],[.61,.84])
    await wait(el('.ex-stats')+'?.innerText.includes("1 点")',3000)
    await click('[data-ex-evidence]')
    await field('caption','第 2 面 · 中心厚度差值')
    await field('note','两份设计的中心厚度相差 3.5 mm。曲率和波长也不同，不能据此单独归因焦距变化。')
    await click('[data-ex-store]');await exists('[data-ex-chart]')
    const evidence=await js(book+'.analyses[0]')
    assert.deepEqual(evidence.series[0].points,[{x:2,y:3.5,row:3,baseRow:3}])
    assert.equal(await js(book+'.steps.at(-1).kind'),'support')
    assert.equal(evidence.step,await js(book+'.steps.at(-1).id'))
    console.log('PASS • '+(dir?'Frozen optical baselines':'Synthetic optical fixtures')+', parameter diff, brush and exact surface rows',designs.map(v=>v.ref.digest))
    await click('[data-ex-study]');await exists('[data-study-node=support]')
    await click('[data-study-lab]');await click('[data-ex-finding]');await click('[data-at-relate]')
    await click('[data-at-result=lens]');await click('[data-at-compare]');await click('[data-at-kind=compare]')
    await click('[data-at-cite]');await click('[data-at-confirm]');await wait(atlas+'?.links.length===1')
    const link=await js(atlas+'.links[0]')
    assert.deepEqual(new Set([link.from.id,link.to.id]),new Set(['lens',evidence.finding]))
    await click('[data-at-tab=map]');await exists('[data-at-wire]');await shot('network')
    await click('[data-at-close]')
    if(!await js('!!'+el('.project-hub')))await open()
    await tab('findings');await click('[data-analysis-link]');await click('[data-ex-report]')
    await click('[data-ex-build]');await field('report-title','单透镜设计 · 面间距对照报告')
    await type('[aria-label="结论与局限 正文"]','两份冻结设计的中心厚度分别为 2.5 mm 和 6 mm。设计波长、前后曲率均有变化，焦距差异不能单独归因于厚度。这里只核对设计记录，未重新仿真或测量。')
    await click('[data-ex-report-save]');await exists('[data-ex-saved-report]');await fit()
    assert.equal(await js(book+'.reports[0].sections[3].charts[0]'),evidence.id)
    console.log('PASS • P3 knowledge graph citation, P4 experimental plan and P5 evidence / report round trip')
    for(const format of ['md','docx','pdf']){
      await click('[data-ex-export='+format+']')
      await wait(book+'.versions.some(v=>v.file.path.endsWith(".'+format+'"))',8500)
      const v=await js(book+'.versions[0]')
      assert.equal(v.links[0].id,evidence.finding)
      const bytes=fs.readFileSync(path.join(workspace,v.file.path))
      assert.equal(createHash('sha256').update(bytes).digest('hex'),v.file.digest)
      if(format==='md'){
        assert.match(bytes.toString(),/单透镜设计/);assert.match(bytes.toString(),/data:image\/png;base64,/)
        assert.ok(bytes.toString().includes(designs[0].ref.digest))
      }else if(format==='docx'){
        assert.ok(bytes.includes(Buffer.from('word/media/')));assert.ok(bytes.includes(Buffer.from('单透镜设计')))
      }else{
        assert.equal(bytes.subarray(0,5).toString(),'%PDF-')
        assert.ok(bytes.includes(Buffer.from('%%EOF')))
      }
      if(dir && process.argv.includes('--screens'))fs.writeFileSync(path.join(__dirname,'../.shots/exp-optical-report.'+format),bytes)
      console.log('PASS • Export',format,bytes.length,'bytes, SHA-256 and asset citation')
    }
    await shot('report')
    await click('[data-ex-jump="3"]')
    await wait(el('[data-ex-section="3"]')+'.getBoundingClientRect().top < 180')
    await shot('section')
    await click('[data-ex-asset]')
    for(const format of ['docx','pdf']){
      await click('[data-asset$=".'+format+'"]');await click('[data-preview-version]')
      await exists(format==='pdf'?'.ph-preview .pdf-reader canvas':'.ph-preview .office-view[data-ready=true]')
      await shot(format)
      await click('.ph-preview [aria-label=下一页]');await delay(300);await shot(format+'-chart')
      await click('[aria-label=关闭依据]')
    }
    console.log('PASS • Exported Word and PDF reopened through local viewers')
    await tab('experiments')
    const add=async(n,title,file,fail=false)=>{
      await click('[data-ex-new]');await field('title',title);await field('purpose','核对本地数据读取')
      if(fail){await field('status','failed');await field('issue','模拟输入缺少标定条件');await field('next','补齐标定记录')}
      else await field('result','读取测试数据')
      if(n===4){
        const select='[aria-label=工作现场]'
        await type(select,await js(el(select)+'.options[1].value'))
        await click('[data-turn=reference3]');await click('[data-add=file]')
        await click('.ph-card:not([data-ex-data]) [data-evidence-path="光学实验/扫描脚本.py"]')
        await click('.ph-file-fields .btn')
      }
      await choose(file);await saveRun(n)
      if(n===4){
        const r=await js(book+'.experiments[0]')
        assert.ok(r.scene);assert.equal(r.sources[0].session,'peer')
        assert.equal(r.sources[1].path,'光学实验/扫描脚本.py');assert.ok(r.sources[1].digest)
      }
    }
    await add(3,'工作簿导入测试','测量.xlsx',true)
    await click('[data-ex-analyse]')
    await wait(el('.ex-stats')+'?.innerText.includes("0.962")',6500)
    await type('[aria-label=数据工作表]','1')
    await wait(el('.ex-stats')+'?.innerText.includes("0.947")',4000)
    await click('[data-ex-evidence]');await click('[data-ex-store]');await exists('[data-ex-chart]')
    const sheet=await js(book+'.analyses[0].series[0]')
    assert.equal(sheet.sheet,2);assert.equal(sheet.tab,'标定结果')
    assert.deepEqual(sheet.points,[{row:2,x:2,y:.947}])
    console.log('PASS • Excel worksheet, row, value and retained failed setup')
    await lab('runs')
    await add(4,'模拟光谱 · 参考','模拟扫描 A.csv')
    await add(5,'模拟光谱 · 复测','模拟扫描 B.csv')
    await click('[data-ex-run="4"]');await click('[data-ex-analyse]');await field('add',await id(5))
    await wait(el('.ex-stats')+'?.innerText.includes("81 点")')
    await exists('[data-ex-input="1"] [data-ex-axis=y]')
    await shot('curves');await fit()
    for(const mode of ['scatter','heat','line']){await click('[data-ex-mode='+mode+']');await exists('.ex-plot canvas')}
    await brush([.46,.10],[.72,.82]);await shot('selection')
    win.setContentSize(960,600);await delay(210);await fit();await shot('compact')
    win.setContentSize(1440,900);await delay(150);await click('[data-ex-ask]')
    await wait('!'+el('.project-hub'),3000)
    const question=await js(el(composer)+'.value')
    assert.ok(question.startsWith(draft));assert.match(question,/透过率/);assert.match(question,/EXP-004/);assert.match(question,/EXP-005/)
    assert.equal(calls.filter(v=>v.type==='turn.submit').length,0)
    await open();await tab('experiments')
    await add(6,'共享表头与公式缓存','标定表.xlsx')
    await click('[data-ex-analyse]');await wait(el('.ex-stats')+'?.innerText.includes("99")',4000)
    assert.equal(await js(el('[aria-label=数据工作表]')+'.options.length'),1)
    assert.match(await js(el('[data-ex-axis=y]')+'.selectedOptions[0].text'),/能量.*mJ/)
    assert.match(await js(el('.ex-input')+'.innerText'),/缓存/)
    await click('[data-ex-evidence]');await click('[data-ex-store]');await exists('[data-ex-chart]')
    assert.deepEqual(await js(book+'.analyses[0].series[0].points'),[{row:7,x:589,y:99}])
    console.log('PASS • Linked scene, sibling session, code, shared strings, hidden sheet, sparse rows and cached formula')
    await lab('reports')
    await wait('!'+el('[data-ex-export=md]')+'?.disabled')
    fs.appendFileSync(path.join(workspace,designs[0].ref.path),'\n')
    await click('[data-ex-export=md]')
    await exists('[data-ex-stale]');assert.equal(await js(el('[data-ex-export=md]')+'.disabled'),true)
    assert.equal(fs.readdirSync(path.join(workspace,home)).filter(n=>n.startsWith('实验报告-')).length,3)
    await wait("document.querySelectorAll('[data-invalid=true]').length>=5")
    assert.equal(await js("document.querySelectorAll('[data-ex-jump][data-warn=true]').length"),6)
    await shot('stale')
    await tab('health');await click('[data-health-group=stale]');await click('[data-health-row=experiments]');await click('[data-health-open]')
    await exists('[data-ex-stale]')
    fs.writeFileSync(path.join(workspace,designs[0].ref.path),designs[0].raw)
    await click('[aria-label=刷新项目]')
    await wait('!'+el('[data-ex-export=md]')+'?.disabled')
    fs.appendFileSync(path.join(workspace,designs[1].ref.path),'\n')
    await wait('!!'+el('[data-ex-stale]'),8500)
    assert.equal(await js(el('[data-ex-export=pdf]')+'.disabled'),true)
    console.log('PASS • An open report notices a separate external change without a click or focus event')
    console.log('PASS • CSV, four plots, brush to existing draft without sending, live export refusal and section-level source warnings')
  }catch(e){
    console.error((await js("document.querySelector('dialog[open]')?.innerText || document.body.innerText")).slice(-1400))
    await shot('failure')
    throw e
  }
}
