// Exercises the renderer with a separate, disposable Owner connection from synapse-checks.cjs.
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const {setTimeout:delay} = require('node:timers/promises')

const branchSessions = [
  {sessionId:'peer',title:'分光仪校准',turnCount:2,live:true},
  {sessionId:'past',title:'旧版样片',turnCount:1},
  {sessionId:'other',title:'其他项目会话',live:true},
]

const turn = (branchId,userSeq,userPreview,answerPreview) => ({
  branchId,userSeq,userPreview,answerPreview,answerSeq:userSeq+1,nodeId:branchId+userSeq,
  turnId:'t'+userSeq,status:'completed',kind:'turn',
})
const peerGraph = {
  sessionId:'peer',
  branches:[{branchId:'main',sourceBranchId:null},{branchId:'reference',sourceBranchId:'main',parentSeq:2,parentNodeId:'main1'}],
  nodes:[turn('main',1,'重测仪器基线','空白片基线稳定，建议保留原始扫描记录。'),turn('reference',3,'对照标准镜面','重复测量三次，排除光源漂移。')],
  edges:[{kind:'fork',fromNodeId:'main1',toNodeId:'reference3'}],
}
function addBranches(graph) {
  const fromNodeId = graph.nodes[0].nodeId
  for (const branchId of ['thickness','angle']) {
    graph.branches.push({branchId,sourceBranchId:'main',parentSeq:2,parentNodeId:fromNodeId,forkMode:'readonly-think'})
  }
  graph.nodes.push(turn('thickness',5,'先排查膜厚误差','固定折射率，将两层厚度分别扫描 ±2%。'),
    turn('thickness',7,'比较两层的灵敏度','第二层影响较大，建议先复测第二层。'),
    turn('angle',9,'单独检查入射角','入射角在 0° 至 3° 间变化时，中心波长偏移很小。'))
  graph.edges.push({kind:'fork',fromNodeId,toNodeId:'thickness5'},
    {kind:'fork',fromNodeId,toNodeId:'angle9'}, {kind:'trunk',fromNodeId:'thickness5',toNodeId:'thickness7'})
}
async function branchScenario({js,wait,win,calls,wc,graphData}) {
  const click = async selector => {
    const query = 'document.querySelector('+JSON.stringify(selector)+')'
    await wait('!!'+query+' && !'+query+'.disabled',3500)
    await js(query+'.click()')
  }
  const input = (selector,value)=>js(`{
    const el=document.querySelector('${selector}')
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}))
  }`)
  const shot = async name => {
    if (!process.argv.includes('--screens')) return
    await delay(320)
    const dir=path.join(__dirname,'../.shots')
    fs.mkdirSync(dir,{recursive:true})
    fs.writeFileSync(path.join(dir,name+'.png'),(await wc.capturePage()).toPNG())
  }
  await wait("document.querySelector('.syn-compare-trigger')?.innerText.includes('光学实验')",4000)
  await wait("document.querySelectorAll('.syn-card').length===5")
  assert.equal(await js("document.querySelector('[data-node-id=foreign]')"),null)
  await shot('neural-intro')
  await click('[aria-label="项目会话"]')
  await wait("document.querySelector('.syn-compare')?.innerText.includes('重测仪器基线')",4000)
  assert.equal(await js("document.querySelector('.syn-compare select').options.length"),2)
  assert.ok(!calls.some(c=>c.type==='session.bodies' && c.sessionId==='peer'))
  await shot('neural-project')
  await input('.syn-compare select','past')
  await wait("document.querySelector('.syn-compare')?.innerText.includes('旧版样片测量记录')")
  assert.ok(!calls.some(c=>c.type==='turn.submit' || c.sessionId==='other'))
  await click('.syn-compare [aria-label="关闭"]')
  console.log('PASS • Same project comparison shows a separate graph and history, excludes other projects and never switches chats')

  await click('[aria-label="紧凑布局"]')
  await click('.syn-zoom-float [aria-label="适应窗口"]')
  await wait("document.querySelectorAll('.syn-edge-fork[marker-end]').length===2")
  await click('[data-node-id="thickness7"]')
  await wait(`(()=>{
    const r=document.querySelector('[data-node-id=thickness7]').getBoundingClientRect()
    const s=document.querySelector('.syn-stage').getBoundingClientRect()
    return r.left>=s.left && r.right<=s.right && r.top>=s.top && r.bottom<=s.bottom
  })()`,2500)
  await click('[data-action=freeze]')
  await wait("document.querySelector('[data-node-id=thickness7]')?.dataset.frozen==='true'")
  assert.ok(await js("document.querySelector('[data-action=merge]').disabled"))
  await click('[aria-label="项目会话"]')
  await click('.syn-compare-title .link')
  await wait("!!document.querySelector('[data-node-id=main1]') && !document.querySelector('.syn-inspector')")
  await click('[data-node-id=main1]')
  await wait("document.querySelector('.syn-inspector-body')?.innerText.includes('重测仪器基线 · peer')",3000)
  assert.equal(await js("document.querySelector('.composer textarea').value"),'')
  assert.ok(!await js("document.querySelector('[aria-label=返回原处]')"))
  await click('[aria-label="项目会话"]')
  await click('.syn-compare-title .link')
  await wait("document.querySelector('[data-node-id=thickness7]')?.dataset.frozen==='true'")
  await click('[data-node-id=thickness7]')
  assert.deepEqual(calls.filter(c=>c.type==='session.switch').map(c=>c.sessionId),['peer','session-syn-1'])
  console.log('PASS • Switching between project peers scopes bodies, drafts, selection and frozen state by session')
  await click('[data-action=chat]')
  await wait("!!document.querySelector('.composer .send:disabled')")
  assert.equal(await js("document.querySelector('.composer textarea').value"), '把复测计划整理成表格，保留原始数据。')
  await js("document.querySelector('[aria-label=关闭提示]')?.click()")
  await shot('neural-frozen')
  await click('[data-action=thaw]')
  await click('[data-chat-branch="main"]')
  await wait("document.querySelector('[data-chat-branch=main]')?.ariaPressed==='true'")
  assert.ok(await js("document.querySelector('.syn-inspector details')?.innerText.includes('分支权限')"))
  await js("document.querySelector('[aria-label=关闭提示]')?.click()")
  console.log('PASS • Local freeze guards canvas and composer without consuming the draft')

  await click('[data-action=merge]')
  await click('.syn-operation input[value="6"]')
  await input('.syn-operation textarea','优先复测第二层膜厚，并保留入射角作为对照。')
  await shot('neural-merge')
  await click('.syn-operation [type=submit]')
  await wait("!!document.querySelector('[data-node-id=merged][data-selected=true]')")
  const merge=calls.filter(c=>c.type==='branch.synthesize')
  assert.equal(merge.length,1)
  assert.equal(merge[0].sourceBranch,'thickness')
  assert.deepEqual(merge[0].sourceSeqs,[6,8])
  assert.equal(merge[0].targetBranch,'main')
  assert.equal(await js("document.querySelectorAll('.syn-edge-synthesis[marker-end]').length"),2)
  await click('.syn-inspector [data-related=thickness5]')
  await wait("!!document.querySelector('[data-node-id=thickness5][data-selected=true]')")
  await click('.syn-inspector-head button')
  await js("document.querySelector('[aria-label=关闭提示]')?.click()")
  await click('.syn-zoom-float [aria-label="适应窗口"]')
  await wait("Number.parseFloat(document.querySelector('.syn-zoom-float span').innerText)>65")
  await shot('neural-branches')
  await click('[data-layout=closed]')
  await click('[aria-label="紧凑布局"]')
  await click('.syn-zoom-float [aria-label="适应窗口"]')
  await shot('neural-workspace')
  await click('[data-layout=split]')

  await click('[data-node-id=thickness7]')
  await click('[data-action=fork]')
  await input('.syn-operation input[name=branch]','main')
  assert.ok(await js("document.querySelector('.syn-operation [type=submit]').disabled"))
  await input('.syn-operation input[name=branch]','conflict')
  await click('.syn-operation [type=submit]')
  await wait("!!document.querySelector('.syn-operation [role=alert]')",3000)
  assert.equal(await js("document.querySelector('.syn-operation input[name=branch]').value"),'conflict')
  await input('.syn-operation input[name=branch]','replicate')
  await click('.syn-operation [type=submit]')
  await wait("!!document.querySelector('[data-node-kind=branch_start][data-selected=true]')")
  const forks=calls.filter(c=>c.type==='session.fork' && c.newBranchId!=='conflict')
  assert.equal(forks.length,1)
  assert.equal(forks[0].atSeq,8)
  assert.equal(forks[0].sourceBranch,'thickness')
  assert.equal(forks[0].mode,'readonly-think')
  assert.equal(forks[0].newBranchId,'replicate')
  assert.ok(!forks[0].initialPrompt)
  win.setContentSize(960,600)
  await js("document.querySelector('[aria-label=关闭提示]')?.click()")
  await delay(250)
  assert.ok(await js("document.querySelector('.syn-root').scrollWidth<=document.querySelector('.syn-root').clientWidth"))
  await shot('neural-branch-narrow')
  assert.ok(!await js("document.querySelector('[data-chat-branch=replicate]').parentElement.innerText.includes('提炼回主干')"))
  graphData.nodes.push(turn('replicate',16,'补充一组对照','同一批材料保持入射角不变。'))
  graphData.edges.push({fromNodeId:'thickness7',toNodeId:'replicate16',kind:'fork'})
  await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'F5'}))")
  await wait("!!document.querySelector('[data-node-id=replicate16][data-selected=true]') && !document.querySelector('[data-node-kind=branch_start]')",3500)
  win.setContentSize(1440,900)
  await click('.syn-inspector-head button')
  await click('.syn-zoom-float [aria-label="复位视图"]')
  await click('[data-layout=closed]')
  await click('.syn-zoom-float [aria-label="适应窗口"]')
  const root='.syn-card[data-node-id="turn:session-syn-1:main:1"]'
  await click(root+' button[title="折叠/展开子树"]')
  await wait("document.querySelectorAll('.syn-card[data-lane]').length===1")
  await click('[title^="定位到thickness"]')
  await wait("!!document.querySelector('[data-node-id=thickness7][data-selected=true]')")
  await click('[aria-label="返回原处"]')
  await wait("document.querySelectorAll('.syn-card[data-lane]').length===1")
  await click(root+' button[title="折叠/展开子树"]')
  await wait("!!document.querySelector('[data-node-id=thickness7]')")
  await click('[data-layout=split]')
  await click('.syn-zoom-float [aria-label="复位视图"]')
  console.log('PASS • Branch navigation reveals a hidden target and restores prior folds')
  console.log('PASS • Exact selected sources merge into main, provenance links navigate back, empty named forks are actionable')
}
module.exports={branchScenario,branchSessions,peerGraph,addBranches}
