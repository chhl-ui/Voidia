// Disposable profile, temporary project directories and a scripted Owner v2 endpoint only.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {setTimeout:delay}=require('node:timers/promises')
const {app}=require('electron')
const hint={noteId:'n1',hint:'中心波长漂移，也可能与基底温度有关。'}
let focusSilent=false
exports.snapshot=(view,at)=>({
  activePersona:view,pendingHint:hint,notes:[],
  unlockedNotes:view==='priestess'?[{noteId:'other',content:'测试保密正文'}]:[],
  silenceBudget:{focusSilent,dayCount:0,dailyCap:5,nextAllowedAtMs:0},
  returnHandoff:{
    openTasks:[{id:'sample',title:'第二层膜厚复测缺少校准记录',phase:'blocked',updatedAt:at-4500000}],
    pendingPriestessHint:hint,dueIntents:[{intentId:'a',action:'保存样片测量结果',fireAtMs:at}],
    kbAlertCounts:{conflicted:1,retracted:0,superseded:0},
  }
})

exports.exercise=async({js,wait,win,calls,wc,workspace,sid})=>{
  wc.setBackgroundThrottling(false)
  const el=selector=>'document.querySelector('+JSON.stringify(selector)+')'
  const click=async selector=>{
    const text=el(selector)
    await wait('!!'+text+' && !'+text+'.disabled',3500)
    await js(text+'.click()')
  }
  const shot=async(name,view=wc)=>{
    if(!process.argv.includes('--screens'))return
    await delay(250)
    fs.mkdirSync(path.join(__dirname,'../.shots'),{recursive:true})
    fs.writeFileSync(path.join(__dirname,'../.shots/companion-'+name+'.png'),(await view.capturePage()).toPNG())
  }
  const desk=(project,view='prts')=>'JSON.stringify(["voidia.desk.v1",window.voidia.boardScope,"'+view+'","'+project+'",null])'
  const key='JSON.stringify(["voidia.agenda.v1",window.voidia.boardScope,"prts"])'
  const agenda='JSON.parse(localStorage.getItem('+key+'))'
  const open=()=>click('.companion-identity'),close=()=>click('[aria-label=关闭陪伴与提醒]')
  const reload=async()=>{
    const loaded=new Promise(resolve=>wc.once('did-finish-load',resolve))
    wc.reload();await loaded
    await wait('!!document.querySelector("[aria-label=项目全景]")')
  }
  await wait("document.querySelector('.syn-compare-trigger')?.innerText.includes('光学实验')")
  const oldDraft=await js('document.querySelector(".composer textarea").value')
  const quick=new Promise(resolve=>app.once('browser-window-created',(_,popup)=>resolve(popup)))
  await click('.companion-quick')
  const popup=await quick,other=popup.webContents,errors=[]
  other.on('console-message',e=>{if(e.level==='error')errors.push(e.message)})
  const q=code=>other.executeJavaScript(code,true)
  const check=async expr=>{
    for(let i=0;i<65;i++){
      if(await q(expr))return
      await delay(65)
    }
    throw Error('Palette timeout '+expr+' / '+await q('document.body.innerText')+' / '+errors)
  }
  const act=async selector=>{const e=el(selector);await check('!!'+e+' && !'+e+'.disabled');await q(e+'.click()')}
  const type=async(selector,value)=>q(`{
    const el=${el(selector)}
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}))
  }`)
  const text=v=>type('textarea',v)
  const submit=()=>act('[data-quick-submit]')
  await check("document.querySelector('select')?.value==='光学实验'")
  assert.ok(popup.isAlwaysOnTop() && popup.isVisible())
  assert.equal(await q('typeof window.voidia'),'undefined')
  assert.equal(await q('typeof require'),'undefined')
  assert.equal(await q('localStorage.length'),0)
  await text('在 532 nm 处增加一次空白片对照，记录基底温度。')
  await q('window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}))')
  await delay(160)
  assert.equal(popup.isVisible(),false)
  await click('.companion-quick')
  await delay(170)
  assert.equal(popup.isVisible(),true)
  assert.ok(await q("document.querySelector('textarea').value.includes('空白片')"))
  const external=path.join(path.dirname(workspace),'样片 A · 扫描记录.csv')
  fs.writeFileSync(external,'lambda,nm\n532,2')
  // Select a real disk-backed File in this test window, then deliver the same file as a drop.
  const debug=other.debugger
  debug.attach()
  try{
    const {root}=await debug.sendCommand('DOM.getDocument')
    const {nodeId}=await debug.sendCommand('DOM.querySelector',{nodeId:root.nodeId,selector:'input[type=file]'})
    await q('window.inputFile=document.querySelector("input[type=file]");inputFile.addEventListener("change",e=>e.stopPropagation(),{once:true})')
    await debug.sendCommand('DOM.setFileInputFiles',{nodeId,files:[external]})
    await q(`{
      const d=new DataTransfer()
      d.items.add(inputFile.files[0])
      document.querySelector('textarea').dispatchEvent(new DragEvent('drop',{dataTransfer:d,bubbles:true,cancelable:true}))
    }`)
  }finally{debug.detach()}
  await check("!!document.querySelector('.files button')")
  await shot('quick',other)
  await type('select','其他项目')
  await submit()
  await check("document.querySelector('.hint').textContent.includes('已放入')")
  assert.equal(fs.readFileSync(path.join(workspace,'其他项目',path.basename(external)),'utf8'),'lambda,nm\n532,2')
  assert.equal(await js('JSON.parse(localStorage.getItem('+desk('其他项目')+')).clips.length'),2)
  assert.equal(await js('localStorage.getItem('+desk('光学实验')+')'),null)
  await type('select','光学实验')
  await q(`{
    const d=new DataTransfer()
    const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='),x=>x.charCodeAt(0))
    d.items.add(new File([bytes],'截图.png',{type:'image/png'}))
    document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}))
  }`)
  await check("!!document.querySelector('.files button')")
  await submit()
  await check("document.querySelector('.hint').textContent.includes('已放入')")
  const clip=await js('JSON.parse(localStorage.getItem('+desk('光学实验')+')).clips[0]')
  assert.match(clip.path,/^光学实验\/paste-.+\.png$/)
  assert.ok(fs.existsSync(path.join(workspace,clip.path)))
  assert.equal(calls.filter(c=>c.type==='turn.submit').length,0)
  console.log('PASS • Private palette, hide and resume, drag a disk file to a different project, paste an image without a model call')
  await click('[data-node-id=thickness7]')
  await click('[data-action=freeze]')
  await click('[data-action=chat]')
  await delay(140)
  await act('button[data-mode=ask]')
  await check("document.body.innerText.includes('thickness')")
  await check("document.body.innerText.includes('已冻结')")
  await click('[data-action=thaw]')
  await text(' /new')
  await submit()
  await check("document.body.innerText.includes('工作台执行命令')")
  await text('如何验证哪一层膜厚更敏感？')
  await submit()
  await check("document.querySelector('.answer p')?.textContent.includes('灵敏度')")
  await shot('ask',other)
  const submits=calls.filter(c=>c.type==='turn.submit')
  assert.equal(submits.length,1)
  assert.equal(submits[0].branch,'thickness')
  assert.equal(submits[0].sessionId,sid)
  assert.equal(await js("document.querySelector('.composer textarea').value"),oldDraft)
  console.log('PASS • Frozen and command paths fail closed, only one explicit turn on the right branch, matched answer and unchanged chat draft')
  await act('button[data-mode=remind]')
  await text('复测前先校准分光仪')
  await shot('remind',other)
  await submit()
  await check("document.body.innerText.includes('已设本机提醒')")
  await act('[aria-label=查看提醒]')
  await wait('!!document.querySelector(".companion-dialog[open]")')
  assert.equal(await js(agenda+'.local.length'),1)
  await click('.companion-tabs button:nth-child(2)')
  await wait('document.querySelector(".companion-dialog").innerText.includes("先校准")')
  await close()
  const fixture={id:'f1',text:'第二层膜厚对中心波长的影响更大',next:'入射角固定后，再做一轮独立复测。',status:'open',time:Date.now(),revision:1,
    sources:[{kind:'turn',session:sid,branch:'thickness',node:'thickness7',seq:7,answerSeq:8,question:'比较两层的灵敏度',excerpt:'第二层影响较大。'}]}
  await js(`{
    const book={findings:[${JSON.stringify(fixture)}],tasks:[],decisions:[]}
    const k=v=>JSON.stringify(['voidia.research.v1',window.voidia.boardScope,v,'光学实验'])
    localStorage.setItem(k('prts'),JSON.stringify(book))
    book.findings[0].text='是否排除了温漂对基线的影响？'
    book.findings[0].sources[0].counter=true
    localStorage.setItem(k('priestess'),JSON.stringify(book))
  }`)
  await open()
  await wait("document.querySelector('.companion-row')?.dataset.target==='task'")
  assert.equal(await js("document.querySelector('.companion-identity small').textContent"),'任务受阻')
  await js("document.querySelector('[aria-label=关闭提示]')?.click()")
  const headerFits=()=>js(`(()=>{
    const h=document.querySelector('.companion-head')
    return h.clientHeight<=42 && h.nextElementSibling.getBoundingClientRect().top>h.getBoundingClientRect().bottom
  })()`)
  assert.ok(await headerFits(),'Companion title must fit below status')
  await shot('voidia')
  await click('[data-target=findings] .link')
  await wait("document.querySelector('.ph-detail h2')?.textContent.includes('中心波长')")
  await click('[aria-label=关闭项目全景]')
  await open()
  await click('.companion-switch')
  await wait("document.body.dataset.view==='priestess'")
  if(!await js("!!document.querySelector('.companion-dialog[open]')"))await open()
  await wait("document.querySelector('.companion-row')?.dataset.target==='proactive'")
  await wait("document.querySelector('.companion-body').innerText.includes('温漂')")
  assert.equal(await js("document.querySelector('.companion-identity small').textContent"),'有新边注')
  assert.ok(await headerFits())
  assert.ok(!await js("document.querySelector('.companion-dialog').innerText.includes('保密正文')"))
  assert.ok(!await js('document.querySelector(".companion-dialog").innerText.includes("先校准")'))
  await shot('priestess')
  await close()
  await click('[data-node-id=thickness7]')
  await click('[data-action=merge]')
  await click('.syn-operation .merge-margin summary')
  await wait("document.querySelector('.merge-margin').innerText.includes('含反证')")
  await shot('margin')
  await click('.syn-merge-answers input[value="6"]')
  await click('.syn-merge-answers input[value="8"]')
  assert.ok(!await js("!!document.querySelector('.merge-margin')"))
  await click('.syn-operation header [aria-label=关闭]')
  console.log('PASS • Different priorities, persona-local reminders, locked content excluded and selected-answer merge check')
  await click('.companion-quick')
  await check("document.querySelector('.quick')?.dataset.view==='priestess'")
  assert.equal(await q("document.querySelector('textarea').value"),'')
  assert.ok(!await q("document.body.innerText.includes('灵敏度')"))
  await text('如果基底温度升高，原来的判断还成立吗？')
  await shot('night',other)
  await act('[aria-label=打开工作台]')
  await open()
  await click('.companion-switch')
  await wait("document.body.dataset.view==='prts'")
  await delay(200)
  if(await js("!!document.querySelector('.companion-dialog[open]')"))await close()
  await open()
  await click('.companion-switch')
  await wait("document.body.dataset.view==='priestess'")
  await delay(200)
  if(await js("!!document.querySelector('.companion-dialog[open]')"))await close()
  await click('.companion-quick')
  await check("document.querySelector('.quick')?.dataset.view==='priestess'")
  assert.ok(await q("document.querySelector('textarea').value.includes('基底温度升高')"),'Keep unsent text in the original channel')
  await act('[aria-label=打开工作台]')
  await open()
  await click('.companion-switch')
  await wait("document.body.dataset.view==='prts'")
  await delay(200)
  if(await js("!!document.querySelector('.companion-dialog[open]')"))await close()
  focusSilent=true
  await js(`{
    const a=${agenda}
    a.local[0].at=Date.now()-2000
    localStorage.setItem(${key},JSON.stringify(a))
  }`)
  await reload()
  await delay(300)
  assert.equal(await js(agenda+'.seen.length'),0)
  focusSilent=false
  await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'F5'}))")
  await wait('!!document.querySelector(".companion-flash")')
  await click('.companion-flash .link')
  await wait(agenda+'.later.length===1')
  await reload()
  await open()
  await click('.companion-tabs button:nth-child(2)')
  await wait("!!document.querySelector('[data-target=local]')")
  await click('[data-target=local] .cue-actions button:nth-last-child(2)')
  await click('.companion-tabs button:first-child')
  await wait("!!document.querySelector('[data-target=local]')")
  win.setContentSize(960,600)
  await delay(230)
  assert.ok(await js("[...document.querySelectorAll('.companion-sheet,.companion-rail,.titlebar,.companion-body')].every(e=>e.scrollWidth<=e.clientWidth+1)"))
  assert.ok(await headerFits())
  await shot('small')
  await click('[data-target=local] .cue-actions button:last-child')
  await wait(agenda+'.local.length===0')
  await close()
  await js(`{
    const a=${agenda}
    a.local.push({id:'short',title:'一秒计时',at:Date.now()+1800,project:'其他项目'})
    localStorage.setItem(${key},JSON.stringify(a))
  }`)
  await reload()
  await wait("document.querySelector('.companion-flash')?.innerText.includes('一秒计时')",4000)
  await reload()
  await delay(250)
  assert.equal(await js("!!document.querySelector('.companion-flash')"),false)
  await open()
  await click('[data-target=local] .link')
  await wait("document.querySelector('.ph-top h2')?.textContent==='其他项目'")
  assert.equal(calls.filter(c=>c.type==='session.switch').length,0)
  await click('[aria-label=关闭项目全景]')
  await open()
  await click('.companion-sheet footer button')
  await wait(agenda+'.muted===true')
  await close()
  await reload()
  await wait("document.querySelector('.companion-identity')?.title.includes('静默')")
  assert.ok(!await js('!!document.querySelector(".companion-identity i")'))
  console.log('PASS • A live timer fires only once across reload and the original persona recovers its unsent note')
  assert.equal(calls.filter(c=>c.type==='turn.submit').length,1)
  assert.deepEqual(errors,[])
  console.log('PASS • Quiet hours, deferred alert after quiet, persisted snooze, dismissal, small window and no extra turns')
}
