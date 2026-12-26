// Isolated Electron E2E check for Stage 2 dual-mode Synapse Canvas + Wire-as-Context Halo.
if (!process.argv.includes('--inner')) {
  const { spawnSync } = require('node:child_process')
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-synapse-check-'))
  try {
    const env = { ...process.env, VOIDIA_UI_TEST_DIR: root }
    delete env.ELECTRON_RUN_AS_NODE
    const res = spawnSync(require('electron'), [__filename, '--inner', ...process.argv.slice(2)], {
      stdio: 'inherit',
      env,
      windowsHide: true,
      timeout: 45000,
    })
    if (res.error) throw res.error
    process.exitCode = res.status ?? 1
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  return
}

const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const net = require('node:net')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')

const root = process.env.VOIDIA_UI_TEST_DIR
const workspace = path.join(root, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
for (const name of ['光学实验','其他项目']) fs.mkdirSync(path.join(workspace,name))
if(process.argv.includes('--atlas'))for(const name of ['光谱仪校准','镜头设计'])fs.mkdirSync(path.join(workspace,name))
if(process.argv.includes('--desk')) fs.writeFileSync(path.join(workspace,'光学实验','样片复测.md'),
  '# 样片复测记录\n\n保持入射角不变，优先复测第二层膜厚。\n\n## 实验条件\n\n'+
  Array.from({length:55},(_,i)=>'第 '+(i+1)+' 组　波长 532 nm　入射角 0°　基底熔融石英').join('\n\n'))
if(process.argv.includes('--desk')) fs.writeFileSync(path.join(workspace,'光学实验','仪器校准.txt'),'空白片基线稳定。')
if(process.argv.includes('--project')) {
  fs.writeFileSync(path.join(workspace,'光学实验','膜厚复测.md'),'# 第二层复测\n\n三次测量的中心波长偏差为 3 nm。')
  fs.writeFileSync(path.join(workspace,'其他项目','其他文件.md'),'其他项目资料')
}
for (const name of ['data', 'profile']) fs.mkdirSync(path.join(root, name), { recursive: true })
app.setPath('userData', path.join(root, 'profile'))
Object.assign(process.env, {
  VOIDIA_WORKSPACE: workspace,
  VOIDIA_DATA_ROOT: path.join(root, 'data'),
  VOIDIA_GLOBAL_HOTKEY: 'off',
  VOIDIA_THEME: 'pixel',
})
delete process.env.ELECTRON_RENDERER_URL

const pipe = '\\\\.\\pipe\\voidia-synapse-' + process.pid
fs.writeFileSync(path.join(root, 'data', 'owner-v2.endpoint'), JSON.stringify({ pipe, pid: process.pid }))

const sid = 'session-syn-1'
const companion=process.argv.includes('--companion')?require('./companion-checks.cjs'):null
let persona='prts'
const appointment=Date.now()+3600000
let currentSid = sid
let seq = 0
let updatedAtMs = 1
const layoutNodes = [{nodeId:'foreign',sessionId:'other',nodeKind:'note',title:'其他会话便签',x:20,y:20,w:250,h:165,locked:true}]
const layoutWires = []
const calls = []
const errors = []

const graphData = {
  sessionId: sid,
  cursorSeq: 4,
  branches: [{ branchId: 'main', sourceBranchId: null, parentSeq: null, forkMode: 'readonly-think', latestTurnSeq: 3 }],
  nodes: [
    { nodeId: 'turn:session-syn-1:main:1', branchId: 'main', turnId: 't1', turnIndex: 1, userSeq: 1, answerSeq: 2, kind: 'turn', status: 'completed', userPreview: '确定双层增透膜的设计目标', answerPreview: '波长 532 nm，法向入射，目标反射率低于 0.2%。', toolCount: 2, toolFailedCount: 0 },
    { nodeId: 'turn:session-syn-1:main:3', branchId: 'main', turnId: 't2', turnIndex: 2, userSeq: 3, answerSeq: 4, kind: 'turn', status: 'completed', userPreview: '核对第一组样片', answerPreview: '中心波长偏移 3 nm，需要复核镀膜厚度。', toolCount: 0, toolFailedCount: 0 },
  ],
  edges: [
    { fromNodeId: 'turn:session-syn-1:main:1', toNodeId: 'turn:session-syn-1:main:3', kind: 'trunk' },
  ],
}

const { branchScenario, branchSessions, peerGraph, addBranches } = require('./synapse-branches.cjs')
addBranches(graphData)

let lifeOwner
const server = net.createServer((s) => {
  if(process.argv.includes('--life'))lifeOwner=s
  s.setEncoding('utf8')
  let buf = ''
  s.on('data', (chunk) => {
    buf += chunk
    const lines = buf.split('\n')
    buf = lines.pop()
    for (const line of lines) {
      if (!line.trim()) continue
      const r = JSON.parse(line)
      calls.push(r)
      const send = (m) => s.write(JSON.stringify(m) + '\n')
      const ok = (data) => send({ type: 'rpc.ok', rpcId: r.rpcId, data })
      if (r.type === 'hello') {
        ok({
          major: 2,
          minor: 2,
          capabilities: [...(r.capabilities || []), 'dag-fork', 'bounded-bodies', 'branch-synthesize', 'canvas-layout'],
          epoch: 1,
          visibleSessions: [sid,'peer'],
        })
      } else if (r.type === 'snapshot') {
        ok({ epoch: 1, cursorSeq: seq, sessions: [] })
      } else if (r.type === 'subscribe') {
        ok({})
        send({ type: 'synced', scannedSeq: seq })
      } else if (r.type === 'session.switch') {
        currentSid=r.sessionId
        ok({sessionId:currentSid,switched:true})
      } else if (r.type === 'session.graph') {
        ok(r.sessionId === sid ? graphData : peerGraph)
      } else if (r.type === 'session.fork') {
        if (r.newBranchId === 'conflict') {
          send({type:'rpc.error',rpcId:r.rpcId,code:'conflict',message:'分支同名冲突'})
          continue
        }
        const branch = {branchId:r.newBranchId,sourceBranchId:r.sourceBranch,parentSeq:r.atSeq,parentNodeId:r.anchorNodeId,forkMode:r.mode}
        graphData.branches.push(branch)
        ok({sessionId:sid,...branch})
      } else if (r.type === 'branch.synthesize') {
        const nodeId = 'merged'
        graphData.nodes.push({nodeId,kind:'synthesis',status:'synthesis',userSeq:14,userPreview:r.summary,branchId:'main',synthesisMeta:r})
        graphData.edges.push({kind:'trunk',fromNodeId:'turn:session-syn-1:main:3',toNodeId:nodeId})
        for (const seq of r.sourceSeqs) graphData.edges.push({kind:'synthesis',fromNodeId:graphData.nodes.find(n=>n.answerSeq===seq).nodeId,toNodeId:nodeId})
        ok({sessionId:sid,nodeId,seq:14})
      } else if (r.type === 'session.bodies') {
        const data=r.sessionId===sid?graphData:peerGraph
        ok({ sessionId:data.sessionId,messages:Object.fromEntries(data.nodes.map(n=>[n.branchId+':'+n.userSeq,{
          nodeId:n.nodeId,branchId:n.branchId,userSeq:n.userSeq,answerSeq:n.answerSeq,
          userText:n.userPreview+(r.sessionId==='peer'?' · peer':''),answerText:n.answerPreview,
        }])), cursor: 0, nextCursor: null, total:data.nodes.length })
      } else if (r.type === 'canvas.layout.get') {
        ok({ workspaceKey: r.workspaceKey, updatedAtMs, view: null, nodes: layoutNodes, wires: layoutWires, branchMeta: [] })
      } else if (r.type === 'canvas.layout.patch') {
        for (const op of r.ops) {
          if (op.op === 'node.upsert') {
            const idx = layoutNodes.findIndex((n) => n.nodeId === op.node.nodeId)
            const row = { ...op.node, workspaceKey: r.workspaceKey, locked: !!op.node.locked, collapsed: !!op.node.collapsed, color: op.node.color ?? 0, sensitivity: op.node.sensitivity ?? 'normal', updatedAtMs: ++updatedAtMs }
            if (idx >= 0) layoutNodes[idx] = { ...layoutNodes[idx], ...row }
            else layoutNodes.push(row)
          } else if (op.op === 'wire.upsert') {
            const idx = layoutWires.findIndex((w) => w.wireId === op.wire.wireId)
            const row = { ...op.wire, workspaceKey: r.workspaceKey, enabled: op.wire.enabled !== false, sensitivity: op.wire.sensitivity ?? 'normal', createdAtMs: ++updatedAtMs }
            if (idx >= 0) layoutWires[idx] = row
            else layoutWires.push(row)
          }
        }
        ok({ updatedAtMs, applied: r.ops.length })
      } else if((companion||process.argv.includes('--life')) && r.type==='domain.mutate' && r.op==='persona.switch'){
        persona=r.args.preset
        ok({data:{active:persona,sessionId:currentSid}})
      } else if((companion || process.argv.includes('--lab')) && r.type==='turn.submit'){
        const turnId='test-quick-'+seq
        const event=(kind,payload)=>send({type:'event',event:{
          eventSeq:++seq,kind,sessionId:currentSid,turnId,branchId:r.branch||'main',payload,
        }})
        ok({sessionId:currentSid,turnId,status:'accepted',duplicate:false})
        event('input.accepted',{text:r.text})
        event('turn.started',{})
        event('turn.completed',{text:'固定折射率和入射角，分别扫描两层膜厚。记录中心波长的变化量，再比较灵敏度。'})
      } else if (r.type === 'domain.query') {
        const d = {
          ...(process.argv.includes('--project')?{tasks:{currentSessionId:currentSid,boundTaskId:'lab',tasks:[
            {id:'lab',title:'复测第二层膜厚',phase:'active',revision:1},
            {id:'unrelated',title:'核对采购记录',phase:'paused',revision:1},
          ]}}:{}),
          sessions: { sessions: [{ title:'双层增透膜公差分析', sessionId:sid,lastModifiedMs:Date.now(),turnCount:5,live:true }, ...branchSessions], currentSessionId:currentSid },
          transcript: {sessionId:r.args?.sessionId, turns:[{role:'user',text:'旧版样片测量记录'}]},
          model: { sessionId: currentSid, model: 'deepseek-flash', routing: { activeTarget: 'cloud' }, efforts: ['off', 'high'], reasoningEffort: 'high' },
          health: { status: 'healthy', alerts: [] },
          cost: { todayUsd: 0, activity: { days: [], todayKey: '2026-12-20', windowDays: 7 } },
          persona: { active: persona, currentSessionId: currentSid },
          'context.xray': {
            attention: {
              tierTokens: { tier0: 200, tier1: 100, tier2: 300, tier3: 50 },
              entries: [
                { id: 'wire:dropped-demo', chain: 'canvas-wires', tier: 3, tokens: 900, kept: false, dropReason: 'wire-budget' },
                { id: 'mem-1', chain: 'memory', tier: 3, tokens: 40, kept: true },
              ],
            },
          },
          plugins: { builtins: [], managed: { pending: [], active: [], retired: [] }, packages: [] },
          mcp: { servers: [], presets: [] },
          devices: { devices: [] },
          proactive: companion?companion.snapshot(persona,appointment):{ notes: [] },
          assets: { assets: [] },
          runs: { runs: [] },
          memory: { hits: [] },
          kb: { docs: [], hits: [] },
        }[r.what]
        ok({ data: d })
      } else {
        ok({ data: {} })
      }
    }
  })
})

function finish(code) {
  try { server.close() } catch { /* ignore */ }
  app.exit(code)
}

server.listen(pipe, () => {
  app.once('browser-window-created', (_e, win) => {
    const wc = win.webContents
    wc.on('console-message', event => { if (event.level==='error') errors.push(event.message) })
    const js = (code) => wc.executeJavaScript(code, true)
    const wait = async (expr, ms = 12000) => {
      const start = Date.now()
      while (Date.now() - start < ms) {
        if (await js(expr)) return
        await delay(50)
      }
      throw new Error('wait timeout: ' + expr)
    }

    wc.once('did-finish-load', async () => {
      try {
        win.setContentSize(1440,900)
        await js(`for (const id of ${JSON.stringify([sid,...branchSessions.map(s=>s.sessionId)])}) {
          localStorage.setItem(JSON.stringify(['prts.projects.v1', ${JSON.stringify(fs.realpathSync.native(workspace))}, id]),id==='other'?'其他项目':'光学实验')
        }`)
        await wait("!!document.querySelector('button[aria-label=\"神经画布\"]')")
        await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'F5'}))")
        // Type unsent draft in linear composer, switch via button / Ctrl+M to Synapse Canvas, verify draft preserved
        await wait("!!document.querySelector('.composer textarea')")
        await js(`{
          const ta = document.querySelector('.composer textarea');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(ta, '把复测计划整理成表格，保留原始数据。');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }`)
        await js("document.querySelector('button[aria-label=\"神经画布\"]').click()")
        await wait("document.querySelectorAll('.syn-card').length >= 2")
        assert.equal(await js("document.querySelector('.composer textarea').value"), '把复测计划整理成表格，保留原始数据。')
        console.log('PASS • Dual-mode switch to Synapse Canvas preserves unsent draft')

        // Verify dropped wire ID from context.xray shows in token bar
        await wait("document.querySelector('[data-testid=\"syn-token-bar\"]')?.textContent.includes('dropped-demo')")
        console.log('PASS • Token bar surfaces dropped wire ID from context.xray')

        if(process.argv.includes('--life')){
          await require('./life-checks.cjs')({js,wait,win,calls,wc,disconnect:()=>{server.close();lifeOwner.destroy()}})
          assert.deepEqual(errors,[])
          console.log('PASS • Life workspace complete')
          return finish(0)
        }
        if(process.argv.includes('--experiments')){
          await require('./experiment-checks.cjs')({js,wait,win,calls,wc,workspace,sid})
          assert.deepEqual(errors,[])
          console.log('PASS • Experiment workbench and reports complete')
          return finish(0)
        }
        if(process.argv.includes('--lab')){
          await require('./research-lab-checks.cjs')({js,wait,win,calls,wc,workspace,sid})
          assert.deepEqual(errors,[])
          console.log('PASS • Research workbench, health and composer complete')
          return finish(0)
        }
        if(process.argv.includes('--atlas')){
          await require('./atlas-checks.cjs')({js,wait,win,calls,wc,workspace,sid})
          assert.deepEqual(errors,[])
          console.log('PASS • Knowledge network complete')
          return finish(0)
        }
        if(companion){
          await companion.exercise({js,wait,win,calls,wc,workspace,sid})
          assert.deepEqual(errors,[])
          console.log('PASS • Companion checks complete')
          return finish(0)
        }
        if(process.argv.includes('--project')) {
          await require('./project-checks.cjs')({js,wait,win,calls,wc,workspace,peerGraph})
          assert.deepEqual(errors,[])
          console.log('PASS • Project checks complete')
          return finish(0)
        }
        if(process.argv.includes('--desk')) {
          await require('./workbench-checks.cjs')({js,wait,win,calls,wc})
          assert.deepEqual(errors, [])
          console.log('PASS • Workbench checks complete')
          return finish(0)
        }
        await branchScenario({js,wait,win,calls,wc,graphData})

        // Create a note and wire it via context-ref
        await js("[...document.querySelectorAll('.syn-bar button')].find(b=>b.textContent==='新建便签').click()")
        await wait("document.querySelectorAll('.syn-card[data-node-kind=\"note\"]').length === 1")
        assert.ok(calls.some((c) => c.type === 'canvas.layout.patch'))
        await js("[...document.querySelectorAll('.syn-bar button')].find(b=>b.textContent==='连入上下文').click()")
        await js("document.querySelector('.syn-card[data-node-id=\"turn:session-syn-1:main:3\"]').click()")
        await wait("document.querySelectorAll('[data-wire-id]').length === 1")
        assert.equal(await js("document.querySelector('.syn-root').getAttribute('data-halo-active')"), 'true')
        console.log('PASS • Creating note and context-ref wire updates layout RPC and Active Context Halo')

        // Switch away to overview -> Synapse DOM must release to 0
        await js("document.querySelector('nav [data-page=overview]').click()")
        await wait("document.querySelectorAll('.syn-card').length === 0")
        console.log('PASS • Hiding Synapse Canvas releases all mounted card DOM nodes')

        assert.deepEqual(errors, [])
        console.log('PASS • Synapse E2E checks complete')
        finish(0)
      } catch (err) {
        console.error('SYNAPSE CHECK FAILED:', err, errors)
        finish(1)
      }
    })
  })
  require('../out/main/index.js')
})
