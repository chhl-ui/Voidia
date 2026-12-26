// Runs the built app and preload against a temporary Owner v2 pipe, never the user's runtime.
const { app, dialog } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const net = require('node:net')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')

const root = process.env.VOIDIA_UI_TEST_DIR
assert.ok(root && path.dirname(root)===os.tmpdir() && path.basename(root).startsWith('voidia-ui-check-'), 'Run npm run test:desktop')
const workspace = path.join(root, 'workspace')
const file = path.join(workspace, '研究笔记.md')
fs.mkdirSync(path.join(workspace, '光学实验'), { recursive: true })
const folders = process.argv.includes('--files') ? ['文献资料','仿真结果','实验日志'] : ['另一个项目','已归档项目','已删除项目']
for (const name of folders) fs.mkdirSync(path.join(workspace,name))
fs.writeFileSync(file, '日程安排与记录')
if (process.argv.includes('--drill')) {
  for (const [name, content] of Object.entries(require('./drill-checks.cjs').files)) {
    fs.writeFileSync(path.join(workspace, name), content)
  }
}
fs.writeFileSync(path.join(workspace, '样品标定与测量记录_'+ '2026-12-18_'.repeat(7)+'.txt'),'长文件名')
for (const name of ['data','profile']) fs.mkdirSync(path.join(root,name))
app.setPath('userData', path.join(root,'profile'))
Object.assign(process.env, {
  VOIDIA_WORKSPACE: workspace, VOIDIA_DATA_ROOT: path.join(root,'data'), VOIDIA_GLOBAL_HOTKEY: 'off', VOIDIA_THEME: 'pixel',
})
delete process.env.ELECTRON_RENDERER_URL
const pipe = '\\\\.\\pipe\\voidia-ui-' + process.pid
fs.writeFileSync(path.join(root, 'data','owner-v2.endpoint'), JSON.stringify({ pipe, pid: process.pid }))
let active = 'prts', sid = 'session-1', socket, seq = 0
const builtinModels = {cloud:'deepseek-flash',local:'qwen4-35b-a3b-ud-q4_k_xl'}
const models = new Map(), providers = []
const efforts = new Map(), tasks = new Map(), relays = []
let policyMode = 'standard'
let policyReadonlyLayers = []
let policyTainted = false
let policyLocalOnly = false
let policyPermissions = { defaultMode: 'standard', net: { allowHosts: ['api.firecrawl.dev', 'export.arxiv.org', 'api.crossref.org'], allowPublicReadInAuto: false, taintOnWebHit: false }, rules: [] }
let policyTools = { surface: 'auto', disabledGroups: [], computerUse: { enabled: false }, hostBridges: { zemaxReadonly: { legacyConfigFallback: true }, zemaxDesign: { legacyConfigFallback: true, allowRun: true } } }
let grantsList = [{ grantId: 'grant-existing', capability: 'net:api.firecrawl.dev', origin: 'owner-manual', sessionId: null, expiresAt: null }]
let draftTask = null
const calls = [], errors = []
const held = new Map()
function hold(key) {
  const replies = []
  held.set(key,replies)
  return {
    get count() { return replies.length },
    release(error) { held.delete(key); for (const reply of replies) reply(error) },
  }
}
const now = Date.now()
const tomorrow = new Date(now)
tomorrow.setDate(tomorrow.getDate()+1)
const checkDesk = process.argv.includes('--desk')
const drill = process.argv.includes('--drill')
const ledger = drill ? require('./drill-checks.cjs').fixture(now) : process.argv.includes('--tasks') ? require('./task-checks.cjs').fixture(now) : null
const deskHandoff = {
  isCrossDay:true, absenceLabel:'离开了 12 小时',
  openTasks:[{id:'a',title:'确认镜片偏心量的采样范围',phase:'blocked',updatedAt:now-1800000}],
  dueIntents:[{intentId:'i',action:'整理本周实验记录，准备组会',fireAtMs:tomorrow.setHours(9,30,0,0)}],
  recentBgOrRuns:[
    {kind:'exploration',id:'r',status:'deep',label:'比较三组温漂补偿方案',updatedAtMs:now-320000},
    {kind:'background',id:'j',status:'completed',label:'导出公差分析图表',updatedAtMs:now-3600000},
  ],
}
const date = i => new Date(now - i * 86400000).toISOString().slice(0,10)
const days = Array.from({length:365}, (_, i) => {
  const t = i % 7 < 2 || i > 150 || i % 4 === 1 ? 0 : (i * 14233 + 12005) % 60000
  return { day: date(i), totalTokens: t, inputTokens: t * .6, outputTokens: t * .2, cacheReadTokens: t * .2 }
})
const sessions = ['光学系统参数与公差分析', '整理十二月实验记录', '文献阅读与问题清单', '周报提纲'].map((title, i) => ({
  title, sessionId: 'session-' + (i + 1), lastModifiedMs: now - (i + 1) * 5400000, turnCount: 16 - i, live: i < 2,
}))
const kbPlugin = {id:'kb', title:'知识库检索', state:'active', enabledNextBoot:true, tools:['voidia_kb_search','voidia_kb_read_chunk']}
const managed = {pending:[], active:[], retired:[]}
const packages = []
const builtins = [kbPlugin,
  {id:'academic', title:'学术检索', state:'active', enabledNextBoot:true, tools:['voidia_academic_search']},
  {id:'firecrawl', title:'Firecrawl 联网', state:'unavailable', enabledNextBoot:true, reason:'未配置 Firecrawl 密钥', tools:[]},
  {id:'subtask', title:'子任务', state:'disabled', enabledNextBoot:false, tools:[]}]
function data(what, args) {
  if (ledger && what==='tasks') return ledger.snapshot(sid)
  if (ledger && what==='provenance') return ledger.sources(args?.taskId)
  return ({
    'policy.effective': {
      sessionId: sid, mode: policyMode,
      executionScope: policyMode === 'plan' ? 'readonly' : policyMode === 'host-full' ? 'full-host' : 'workspace',
      approvalPolicy: policyMode === 'auto' ? 'autonomous' : policyMode === 'host-full' ? 'strict' : 'balanced',
      surfaceProfile: policyTools.surface, readonlyLayers: policyReadonlyLayers, context: 'primary',
      sandboxActive: policyMode !== 'host-full',
      securityLocks: { localOnly: policyLocalOnly, tainted: policyTainted, localOnlyRoots: ['C:\\voidia-data\\secrets'] },
      defaultMode: policyPermissions.defaultMode, permissions: policyPermissions, tools: policyTools, envOverrides: [],
    },
    grants: { grants: grantsList },
    'tools.catalog': {
      sessionId: sid, mode: policyMode, total: 5,
      grouped: {
        'L0-core': [
          { name: 'read', origin: 'L0-core', group: 'fs', lifecycle: 'core', riskTier: 'R0', taintBehavior: 'none', visible: true },
          { name: 'pwsh', origin: 'L0-core', group: 'shell', lifecycle: 'core', riskTier: 'R2', taintBehavior: 'none', visible: true },
        ],
        'L1-builtin': [{ name: 'voidia_web_search', origin: 'L1-builtin', group: 'web', lifecycle: 'boot', riskTier: 'R2', taintBehavior: 'none', visible: true }],
        'L2-bridge': [{ name: 'zemax_design', origin: 'L2-bridge', group: 'host', lifecycle: 'boot', riskTier: 'R3', taintBehavior: 'none', visible: true }],
        'L3-extension': [],
        'L4-mcp': [{ name: 'mcp__existing__run', origin: 'L4-mcp', group: 'mcp', lifecycle: 'hot', riskTier: 'R3', taintBehavior: 'none', visible: true }],
      },
    },
    tasks: { currentSessionId: sid, boundTaskId: null, ...(draftTask ? { draftTaskId: draftTask.id, draftTask } : {}), tasks: draftTask ? [draftTask] : [] },
    sessions: { sessions, currentSessionId: sid },
    model: { sessionId:sid, builtinModels, providers, efforts:['off','low','high','max'], reasoningEffort:efforts.get(sid)||'high',
      ...(models.get(sid) || {model:builtinModels.cloud,routing:{activeTarget:'cloud'}}) },
    health: { status: 'healthy', alerts: [], metrics: { cacheHitRate: .83 } },
    cost: { todayUsd: .0432, activity: { days, todayKey: date(0), windowDays: 365 } },
    persona: { active, currentSessionId: sid },
    transcript: { sessionId: args?.sessionId, turns: args?.sessionId !== 'session-2' ? [] : [{role:'user',text:'另一频道记录'}] },
    memory: {hits:[{id: 'm1',kind: 'fact',text:args?.query}]}, kb:{docs:[],hits:[]}, intents:{intents:[]},
    plugins:{builtins, managed, packages, hostBridges:[
      {id:'zemax-readonly', title:'Zemax 只读桥接', toolName:'zemax_readonly', state:'active', configFile:'zemax-readonly.config.json'},
      {id:'zemax-design', title:'Zemax 光学设计', toolName:'zemax_design', state:'active', configFile:'zemax-design.config.json', allowRun: policyTools.hostBridges.zemaxDesign?.allowRun !== false},
    ]},
    mcp:{servers:[{serverName:'existing',enabled:true,tools:['mcp__existing__run'],state:'connected',transport:'stdio'}],presets:[]},
    devices:{devices:[]},
    proactive:{silenceBudget:{dayCount:0,dailyCap:8,unanswered:0,focusSilent:false},pendingHint:null,notes:[],activePersona:active,unlockedNotes:[],returnHandoff:null},
    continuity:drill ? {currentSessionId:sid, returnHandoff:{isCrossDay:true, absenceLabel:'离开了 12 小时', openTasks:ledger.openTasks(), dueIntents:[], recentBgOrRuns:[]}}
      : checkDesk || ledger ? {currentSessionId:sid, returnHandoff:deskHandoff,
      openTasks:[{id:'a',resume:{next:'补充小于 0.01 mm 的采样间隔'},blockedReason:{message:'等待确认测量范围'}}]} : {returnHandoff:null},
    assets:{assets:[]}, runs:{runs:[]},
    background:args?.sessionId ? {sessionId:sid,boundTask:tasks.get(sid)||null,jobs:relays.filter(j=>j.parentSessionId===sid)} : {jobs:relays},
  })[what]
}
function emit(kind, payload, sessionId = sid) {
  socket.write(JSON.stringify({ type:'event', event:{kind, payload, eventSeq:++seq, sessionId, turnId:'t1'} })+'\n')
}
const server = net.createServer(s => {
  socket = s
  s.setEncoding('utf8')
  let buf = ''
  s.on('data',chunk => {
    buf += chunk
    const lines = buf.split('\n')
    buf = lines.pop()
    for(const line of lines) {
      const r = JSON.parse(line)
      calls.push(r)
      const send = msg => s.write(JSON.stringify(msg)+'\n')
      const ok = data => send({type:'rpc.ok',rpcId:r.rpcId,data})
      const respond = () => {
      if (r.type === 'hello') ok({major:2,minor:1,capabilities:r.capabilities,epoch:1,visibleSessions:[sid]})
      else if (r.type === 'snapshot') ok({epoch:1,cursorSeq:seq,sessions:[]})
      else if (r.type === 'subscribe') { ok({}); send({type:'synced',scannedSeq:seq}) }
      else if (r.type === 'domain.query') ok({data:data(r.what,r.args)})
      else if (ledger && r.op?.startsWith('task.')) ok({data:ledger.mutate(r,sid)})
      else if (r.op === 'plugins.toggle') {
        assert.equal(r.args.pluginId,'kb')
        kbPlugin.enabledNextBoot = r.args.enabled
        ok({data:{plugin:kbPlugin}})
      }
      else if (r.op === 'plugins.package') {
        const {action,pluginId,expectedRevision,manifest} = r.args
        assert.equal(pluginId,'demo')
        assert.equal(expectedRevision,packages[0]?.revision ?? 0)
        if (action==='install') {
          assert.ok(manifest.skills[0].markdown.includes('测试内容'))
          packages.push({...manifest,revision:1,digest:'f3a8'.repeat(16),state:'disabled',enabled:false,cli:[],mcp:[]})
        } else if (action==='uninstall') packages.pop()
        else {
          const enabled = action==='enable'
          Object.assign(packages[0],{enabled,revision:expectedRevision+1,state:enabled?'restart':'disabled'})
        }
        ok({data:{pluginId}})
      }
      else if (r.op === 'plugins.stage') {
        assert.equal(r.args.manifest.id,'demo')
        managed.pending.push({assetId:'asset-demo',revision:2,pluginId:'demo',title:'样本均值',state:'pending',
          toolName:'voidia_ext_mean',apiVersion:'1.0.0',version:'1.0.0',codeSha256:'12ab'.repeat(16),description:'计算一组数的均值',
          manifest:r.args.manifest,testSource:r.args.indexTestTs,
          parameters:{type:'object',properties:{}},capabilities:['compute'],testOutput:'2 tests passed',sourcePreview:r.args.indexTs})
        ok({data:{assetId:'asset-demo'}})
      }
      else if (r.op === 'l3.approve') {
        assert.deepEqual(r.args,{assetId:'asset-demo',expectedRevision:2})
        managed.active.push({...managed.pending.pop(),state:'restart',revision:3})
        ok({data:{needsRestart:true}})
      }
      else if (r.op === 'l3.disable') {
        assert.deepEqual(r.args,{assetId:'asset-demo',expectedRevision:3})
        managed.retired.push({...managed.active.pop(),state:'retired',revision:4})
        ok({data:{needsRestart:false}})
      }
      else if (r.op === 'model.effort') {
        assert.equal(r.args.sessionId,sid)
        efforts.set(sid,r.args.effort)
        ok({data:data('model')})
      }
      else if (r.op === 'bg.relay') {
        assert.equal(r.args.sessionId,sid)
        if (r.args.createTask) {
          assert.ok(!tasks.has(sid))
          tasks.set(sid,{id:'task-1',phase:'active',objective:r.args.prompt})
        } else assert.equal(r.args.taskId,tasks.get(sid).id)
        const job = {jobId:'relay-'+relays.length,taskId:'task-1',parentSessionId:sid,prompt:r.args.prompt,status:'running',createdAtMs:Date.now(),
          relay:{currentEpoch:2,maxEpochs:r.args.maxEpochs,hardConstraints:[tasks.get(sid).objective,...r.args.hardConstraints],
            completedMilestones:['已汇总三组实测值'],artifactCount:1,tombstoneCount:0,stagnantEpochs:0,maxStagnantEpochs:2,
            nextAction:'比对公差并整理异常项',lastTrigger:'subgoal-verified',lastCheckpointId:'cp-001'}}
        relays.push(job)
        ok({data:{job}})
      }
      else if (r.op === 'bg.resume' || r.op === 'bg.cancel') {
        const job = relays.find(j=>j.jobId===r.args.jobId)
        assert.equal(job.parentSessionId,r.args.sessionId)
        job.status = r.op==='bg.resume' ? 'running' : 'cancelled'
        delete job.actionCard
        ok({data:{job}})
      }
      else if (r.op === 'model.route' || r.op === 'model.connect') {
        const {mode,name,baseUrl,model,contextWindow} = r.args
        assert.equal(r.args.sessionId,sid)
        if (baseUrl==='http://example.test/v1') {
          send({type:'rpc.error',rpcId:r.rpcId,code:'bad-request',message:'请使用 HTTPS 地址'})
          return
        }
        if (model) providers.push({id:'test-provider',name,model,baseUrl,contextWindow})
        models.set(sid,mode ? {model:builtinModels[mode],routing:{activeTarget:mode}} :
          {model:providers[0].model,routing:{provider:providers[0].id,activeTarget:'local'}})
        ok({data:models.get(sid)})
      }
      else if (r.op === 'persona.switch') { active = r.args.preset; sid = active === 'prts' ? 'session-1' : 'session-2'; ok({data:{active,sessionId:sid}}) }
      else if (r.type === 'session.new') { sid = 'session-3'; ok({sessionId:sid}) }
      else if (r.type === 'session.switch') { sid = r.sessionId; ok({sessionId:sid,switched:true}) }
      else if (r.type === 'turn.submit') { ok({}); emit('input.accepted',{text:r.text}); emit('turn.completed',{text:'收到研究笔记'}) }
      else if (r.op === 'policy.mode') {
        assert.ok(['plan', 'standard', 'auto', 'host-full'].includes(r.args?.mode))
        policyMode = r.args.mode
        if (policyMode !== 'plan') policyReadonlyLayers = []
        ok({ data: { sessionId: sid, mode: policyMode }, receipt: `会话 ${sid} 权限模式已切到 ${policyMode}` })
        emit('state.patch', { domain: 'security', op: 'policy.mode', patch: { mode: policyMode }, receipt: '', ts: Date.now() })
      }
      else if (r.op === 'taint.clear') { policyTainted = false; ok({ data: { sessionId: sid, cleared: 1, remaining: 0, tainted: false }, receipt: '已清除外部污点' }) }
      else if (r.op === 'grant.revoke') {
        grantsList = grantsList.filter(g => g.grantId !== r.args?.grantId)
        ok({ data: { grantId: r.args?.grantId, reason: 'owner-revoked' }, receipt: `已吊销授权 ${r.args?.grantId}` })
      }
      else if (r.op === 'permissions.update') {
        if (r.args?.permissions) {
          if (r.args.permissions.defaultMode) policyPermissions.defaultMode = r.args.permissions.defaultMode
          if (r.args.permissions.net) policyPermissions.net = { ...policyPermissions.net, ...r.args.permissions.net }
        }
        if (r.args?.tools) {
          if (r.args.tools.surface) policyTools.surface = r.args.tools.surface
          if (r.args.tools.computerUse) policyTools.computerUse = { ...policyTools.computerUse, ...r.args.tools.computerUse }
          if (r.args.tools.hostBridges) {
            for (const [k, v] of Object.entries(r.args.tools.hostBridges)) {
              policyTools.hostBridges[k] = { ...(policyTools.hostBridges[k] || {}), ...v }
            }
          }
        }
        ok({ data: { needsRestart: true }, receipt: '权限配置已更新（重启后生效）' })
      }
      else if (r.op === 'task.approve') {
        const approved = { ...(draftTask || { id: 'task-draft', title: '草案任务', revision: 1 }), phase: 'active', revision: (draftTask?.revision ?? 1) + 1 }
        draftTask = null
        ok({ data: { task: approved, sessionId: sid }, receipt: `已批准任务 ${approved.id}` })
        emit('state.patch', { domain: 'tasks', op: 'task.approve', patch: { task: approved, sessionId: sid }, receipt: '', ts: Date.now() })
      }
      else ok({})
      }
      const queue = held.get(r.op || r.type)
      if (queue) queue.push(error=>error ? send({type:'rpc.error',rpcId:r.rpcId,code:'bad-request',message:error}) : respond())
      else respond()
    }
  })
})
server.listen(pipe)
dialog.showOpenDialog = async () => ({canceled:false,filePaths:[file]})
const finish = code => { socket?.destroy(); server.close(); app.exit(code) }
const timer = setTimeout(() => { console.error('UI check timed out'); finish(1) }, 35000)
app.once('browser-window-created', (_, win) => {
  const wc = win.webContents
  wc.on('console-message', (_, d) => { if (d.level === 'error') errors.push(d.message) })
  wc.once('did-finish-load', async () => {
    try {
      // A covered test window can suspend thumbnail intersection callbacks
      // and resize updates. Keep this disposable renderer drawing offscreen.
      wc.setBackgroundThrottling(false)
      const js = code => wc.executeJavaScript(code)
      const wait = async code => {
        for (let i=0; i<100; i++) { if (await js(code)) return; await delay(40) }
        throw Error('Timed out: '+code)
      }
      const click = selector => js('document.querySelector('+JSON.stringify(selector)+').click()')
      const shot = async name => {
        if (!process.argv.includes('--screens')) return
        await delay(280)
        const dir = path.join(__dirname,'../.shots')
        fs.mkdirSync(dir,{recursive:true})
        fs.writeFileSync(path.join(dir,name+'.png'),(await wc.capturePage()).toPNG())
      }
      await wait("!!document.querySelector('main h1')")
      const reload = async () => {
        const loaded = new Promise(resolve => wc.once('did-finish-load', resolve))
        wc.reload()
        await loaded
        await wait("!!document.querySelector('main h1') && !!document.querySelector('nav [data-page=overview]')")
      }
      if (ledger) {
        if (drill) await require('./drill-checks.cjs').check({js,wait,click,wc,win,shot,calls,emit,delay,ledger,hold,file,workspace,reload})
        else await require('./task-checks.cjs').check({js,wait,click,wc,win,shot,calls,emit,delay,ledger,hold,file})
        assert.deepEqual(errors,[])
        return finish(0)
      }
      if (checkDesk) {
        await require('./desk-checks.cjs')({js,wait,click,wc,win,shot,calls,emit,delay})
        assert.deepEqual(errors,[])
        console.log('PASS • Overview, handoff, keyboard navigation, composer and approval')
        return finish(0)
      }
      if (process.argv.includes('--plugins')) {
        win.setContentSize(1160,800)
        await click('nav [data-page=sentinel]')
        await wait("!!document.querySelector('main [data-subtab=evolution]')")
        await click('main [data-subtab=evolution]')
        await wait("!!document.querySelector('[aria-label=停用知识库检索]')")
        await click('[aria-label=停用知识库检索]')
        await wait("document.querySelector('main').innerText.includes('重启后停用')")
        await shot('df-plugins')
        await click('[aria-label=撤销知识库检索变更]')
        await wait("!!document.querySelector('[aria-label=停用知识库检索]')")
        await click('[data-panel=packages]')
        await wait("!!document.querySelector('[aria-label=导入组合插件]')")
        await wait("!!document.querySelector('[aria-label=引用existing]')")
        await click('main details[data-services] summary')
        await click('[aria-label=引用existing]')
        assert.ok(await js("document.querySelector('[aria-label=插件清单]').value.includes('existing')"))
        await js("Array.from(document.querySelectorAll('main button')).find(b=>b.textContent==='取消').click()")
        await click('main details[data-services] summary')
        await js(`{
          const dt = new DataTransfer()
          const manifest = {format:'voidia-package/1',id:'folder',name:'组合示例',version:'1.0.0',
            files:['demo.cjs'],cli:[{name:'demo',command:'node',args:['demo.cjs'],description:'示例'}],
            mcp:[{ref:'existing'}],skills:[{name:'read',path:'skills/guide/SKILL.md'}]}
          for (const [name,source] of Object.entries({'manifest.json':JSON.stringify(manifest),
            'demo.cjs':'console.log(42)','skills/guide/SKILL.md':'# 目录技能','private.txt':'不可导入的无关文件'})) {
            const f = new File([source],name.split('/').pop())
            Object.defineProperty(f,'webkitRelativePath',{value:'example/'+name})
            dt.items.add(f)
          }
          const picker = document.querySelector('[aria-label=导入插件文件夹]')
          picker.files = dt.files
          picker.dispatchEvent(new Event('change',{bubbles:true}))
        }`)
        await wait("document.querySelector('main').innerText.includes('目录技能')")
        assert.ok(await js("document.querySelector('main').innerText.includes('console.log(42)')"))
        assert.ok(!await js("document.querySelector('main').innerText.includes('不可导入的无关文件')"))
        await js("Array.from(document.querySelectorAll('main button')).find(b=>b.textContent==='取消').click()")
        await js(`{
          const dt = new DataTransfer()
          dt.items.add(new File(['---\\nname: demo\\ndescription: 计算平方\\n---\\n# 测试内容'], 'SKILL.md'))
          const picker = document.querySelector('[aria-label=导入组合插件]')
          picker.files = dt.files
          picker.dispatchEvent(new Event('change',{bubbles:true}))
        }`)
        await wait("document.querySelector('main').innerText.includes('测试内容')")
        assert.ok(!calls.some(r=>r.op==='plugins.package'))
        await click('[aria-label=批准安装组合插件]')
        await wait("!!document.querySelector('[aria-label=启用demo]')")
        await click('[aria-label=启用demo]')
        await wait("document.querySelector('main').innerText.includes('重启后加载')")
        await shot('dg-packages')
        await click('[aria-label=停用demo]')
        await wait("!!document.querySelector('[aria-label=启用demo]')")
        await click('[aria-label=卸载demo]')
        await click('[aria-label=确认卸载demo]')
        await wait("!document.querySelector('[aria-label=卸载demo]')")
        assert.deepEqual(calls.filter(r=>r.op==='plugins.package').map(r=>r.args.action),['install','enable','disable','uninstall'])
        await click('[data-panel=extensions]')
        await click('main button[aria-expanded=false]')
        await wait("!!document.querySelector('input[name=pluginId]')")
        assert.deepEqual(await js(`['sample-mean','a','A bad id','ab/c'].map(value => {
          const field = document.querySelector('input[name=pluginId]')
          field.value = value
          return field.checkValidity()
        })`),[true,false,false,false])
        await click('main form button[type=button]')
        assert.ok(!calls.some(r=>r.op==='l3.draft'))
        await js(`{
          const dt = new DataTransfer()
          const bundle = {manifest:{id:'demo'},indexTs:'export function createPluginTool() { /* demo */ }',indexTestTs:'test()'}
          dt.items.add(new File([JSON.stringify(bundle)], 'demo.plugin.json'))
          const picker = document.querySelector('main input[type=file]')
          picker.files = dt.files
          picker.dispatchEvent(new Event('change',{bubbles:true}))
        }`)
        await wait("!!document.querySelector('[aria-label=审阅样本均值]')")
        await click('[aria-label=审阅样本均值]')
        await wait("document.querySelector('main').innerText.includes('createPluginTool')")
        assert.ok(!calls.some(r=>r.op==='l3.approve'))
        await shot('df-review')
        await click('[aria-label=批准样本均值]')
        await wait("document.querySelector('main').innerText.includes('重启后加载')")
        await click('[aria-label=停用样本均值]')
        await wait("document.querySelector('main').innerText.includes('已退役')")
        await click('[aria-label=重新送审样本均值]')
        await wait("document.querySelector('main').innerText.includes('待审阅')")
        assert.equal(calls.filter(r=>r.op==='plugins.stage').length,2)
        assert.equal(calls.filter(r=>r.op==='l3.approve').length,1)
        assert.ok(await js("document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth + 1"))
        assert.deepEqual(errors,[])
        console.log('Plugin management UI passed')
        return finish(0)
      }
      if (process.argv.includes('--chat')) {
        const delta = text => socket.write(JSON.stringify({type:'ephemeral',kind:'delta',text,sessionId:sid,turnId:'t1'})+'\n')
        const ui = (payload,sessionId=sid) => socket.write(JSON.stringify({type:'ephemeral',kind:'ui',payload,sessionId,turnId:'t1'})+'\n')
        await require('./chat-checks.cjs')({js,wait,click,shot,win,calls,hold,emit,delta,ui,delay})
        assert.deepEqual(errors,[])
        return finish(0)
      }
      if (process.argv.includes('--policy')) {
        const ui = (payload,sessionId=sid) => socket.write(JSON.stringify({type:'ephemeral',kind:'ui',payload,sessionId,turnId:'t1'})+'\n')
        await require('./policy-checks.cjs')({
          js, wait, click, shot, win, calls, hold, emit, ui, delay,
          setPolicy: (patch) => {
            if (patch.mode !== undefined) policyMode = patch.mode
            if (patch.readonlyLayers !== undefined) policyReadonlyLayers = patch.readonlyLayers
            if (patch.tainted !== undefined) policyTainted = patch.tainted
            if (patch.localOnly !== undefined) policyLocalOnly = patch.localOnly
          },
          setDraft: (task) => { draftTask = task },
          dropLink: () => { socket?.destroy() },
          disconnectPermanently: () => { server.close(); socket?.destroy() },
        })
        assert.deepEqual(errors,[])
        return finish(0)
      }
      if (process.argv.includes('--board')) {
        await require('./whiteboard-checks.cjs')({js,wait,click,shot,win,calls,reload:true})
        assert.deepEqual(errors,[])
        return finish(0)
      }
      if (process.argv.includes('--files')) {
        await require('./file-desktop-checks.cjs')({js,wait,click,shot,win,workspace})
        assert.deepEqual(errors,[])
        return finish(0)
      }
      assert.deepEqual(await js("Array.from(document.querySelectorAll('nav [data-page]'),el=>el.dataset.page)"),
        ['overview','projects','files','whiteboard','life','memory','explore','sentinel'])
      await wait("document.querySelector('.focus-copy h2')?.textContent==='光学系统参数与公差分析'")
      assert.doesNotMatch(await js("document.querySelector('main').innerText"),/任务|待验收/)
      await wait("document.querySelectorAll('.recent').length === 3")
      await js(`window.voidia.projects().then(({root})=>{
        for(const [name,shelf] of [['已归档项目','archive'],['已删除项目','trash']]){
          localStorage.setItem(JSON.stringify(['voidia.projectShelf.v1',root,name]),shelf)
        }
      })`)
      await shot('overview')
      win.setContentSize(960,600)
      await delay(180)
      assert.ok(await js("document.querySelector('.persona').offsetHeight < 40"),'Persona name wraps at minimum size')
      const clipped = await js("Array.from(document.querySelectorAll('nav button')).filter(b=>b.getBoundingClientRect().right>b.parentElement.getBoundingClientRect().right+1).map(b=>b.innerText)")
      assert.deepEqual(clipped, [], 'Navigation clipped at minimum size')
      await wait("!!document.querySelector('[aria-label=选择模型]')")
      await click('[aria-label="选择模型"]')
      await require('./relay-checks.cjs')({js,wait,click,calls,hold,shot,relays})
      await shot('composer-models')
      await click('[data-mode=local]')
      await wait("document.querySelector('[aria-label=选择模型]').textContent.includes('qwen4')")
      await click('[aria-label="选择模型"]')
      await wait("document.querySelector('.effort-picker')?.textContent.includes('本地模型')")
      await click('[aria-label="添加模型服务商"]')
      await wait("!!document.querySelector('dialog[open] input[name=baseUrl]')")
      await shot('composer-provider')
      await js(`for(const [name,value] of Object.entries({name:'测试服务',baseUrl:'http://example.test/v1',model:'research-model',apiKey:'test-key-only'})){
        const el=document.querySelector('dialog input[name='+name+']')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value)
        el.dispatchEvent(new Event('input',{bubbles:true}))
      }`)
      await click('dialog button[type=submit]')
      await wait("document.querySelector('dialog [role=alert]')?.textContent.includes('HTTPS')")
      assert.ok(await js("document.querySelector('[aria-label=选择模型]').textContent.includes('qwen4')"))
      await js("document.querySelector('dialog input[name=baseUrl]').value='http://127.0.0.1:9999/v1'")
      await click('dialog button[type=submit]')
      await wait("!document.querySelector('dialog[open]') && document.querySelector('[aria-label=选择模型]').textContent.includes('research-model')")
      assert.equal(calls.find(c=>c.op==='model.connect').args.apiKey,'test-key-only')
      assert.ok(!await js("JSON.stringify(localStorage).includes('test-key-only')"))
      assert.ok(await js("document.querySelector('.composer-actions').scrollWidth <= document.querySelector('.composer-actions').clientWidth + 1"))
      await click('[aria-label="选择模型"]')
      await wait("!!document.querySelector('.provider-row')")
      await click('[data-mode=cloud]')
      await wait("document.querySelector('[aria-label=选择模型]').textContent.includes('deepseek-flash')")
      await click('[aria-label="选择模型"]')
      await click('.provider-row [aria-pressed=false]')
      await wait("document.querySelector('[aria-label=选择模型]').textContent.includes('research-model')")
      assert.equal(calls.find(c=>c.args?.id==='test-provider').args.apiKey,undefined)
      assert.ok(!calls.some(c=>c.type==='turn.submit'))
      assert.ok(!calls.some(c=>c.what==='memory'&&!c.args?.query), 'Sent invalid empty memory lookup')
      const pages = await js("Array.from(document.querySelectorAll('nav [data-page]'),el=>el.dataset.page)")
      await require('./session-navigation-checks.cjs')({js,wait,click,calls,pages})
      for (const page of pages) {
        await click('nav [data-page="'+page+'"]')
        await delay(100)
        assert.ok(await js("document.querySelector('main').scrollWidth <= document.querySelector('main').clientWidth + 1"), page)
        if (page==='files') {
          await require('./file-desktop-checks.cjs')({js,wait,click,shot,win,workspace})
        }
        if (page==='whiteboard') await require('./whiteboard-checks.cjs')({js,wait,click,shot,win,calls})
        await shot('small-'+page)
      }
      win.setContentSize(1440,900)
      await click('nav [data-page="projects"]')
      await wait("document.body.innerText.includes('光学实验')")
      await shot('projects')
      await js("Array.from(document.querySelectorAll('.project-heading')).find(b=>b.textContent.includes('光学实验')).click()")
      await wait("document.body.innerText.includes('初始化 Git')")
      await js("Array.from(document.querySelectorAll('.project-tools button')).find(b=>b.textContent.includes('初始化 Git')).click()")
      await wait("document.querySelector('dialog.confirm-dialog[open]')?.innerText.includes('初始化本地 Git 仓库')")
      await click('dialog.confirm-dialog [aria-label="关闭"]')
      await wait("!document.querySelector('dialog.confirm-dialog[open]')")
      await js("Array.from(document.querySelectorAll('.project-tools button')).find(b=>b.textContent==='删除项目').click()")
      await wait("document.querySelector('dialog.confirm-dialog[open]')?.innerText.includes('移入本机回收站') && document.activeElement?.textContent==='取消'")
      await click('dialog.confirm-dialog [aria-label="关闭"]')
      await wait("!document.querySelector('dialog.confirm-dialog[open]')")
      await click('.row-title')
      await wait("!!document.querySelector('dialog[open]')")
      await click('dialog [aria-label="关闭"]')
      await js("const cat = document.querySelector('select[aria-label=会话归类]'); cat.value='光学实验';cat.dispatchEvent(new Event('change',{bubbles:true}))")
      await wait("document.querySelector('.project .row-title')?.innerText.includes('光学系统')")
      await wait("document.querySelector('[aria-label=选择项目]').textContent.includes('光学实验')")
      await click('nav [data-page="overview"]')
      await wait("document.querySelector('.focus-copy .eyebrow-link')?.textContent.includes('光学实验') && !!document.querySelector('.focus-copy [aria-label=打开项目全景]') && !!document.querySelector('.focus-copy [aria-label=打开项目文件]')")
      await click('.focus-copy [aria-label="打开项目文件"]')
      await wait("document.querySelector('nav [data-page=files]')?.getAttribute('aria-current')==='page'")
      await click('nav [data-page="projects"]')
      await wait("document.querySelector('.project .row-title')?.innerText.includes('光学系统')")
      await click('[aria-label="添加附件"]')
      await wait("document.querySelector('aside').innerText.includes('研究笔记.md')")
      await js("const el = document.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,'请帮我阅读这份笔记');el.dispatchEvent(new Event('input',{bubbles:true}));")
      await click('[aria-label="选择项目"]')
      assert.deepEqual(await js("Array.from(document.querySelectorAll('[data-project]'),el=>el.dataset.project).sort()"),['','光学实验','另一个项目','待复核'])
      await shot('composer-projects')
      await click('[data-project=""]')
      await wait("document.querySelector('[aria-label=选择项目]').textContent.includes('未归类')")
      await click('[aria-label="选择项目"]')
      await js(`const filter = document.querySelector('[aria-label="搜索项目"]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(filter,'光学')
        filter.dispatchEvent(new Event('input',{bubbles:true}))`)
      await wait("document.querySelectorAll('[data-project]').length===1")
      await js("document.querySelector('[aria-label=搜索项目]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))")
      await wait("document.querySelector('[aria-label=选择项目]').textContent.includes('光学实验')")
      await wait("document.querySelector('.project .row-title')?.innerText.includes('光学系统')")
      assert.equal(await js("document.querySelector('textarea').value"), '请帮我阅读这份笔记')
      await click('[aria-label="发送"]')
      await wait("document.body.innerText.includes('收到研究笔记')")
      assert.equal(calls.find(c=>c.type==='turn.submit').attachments[0].name,'研究笔记.md')
      await wait('!document.querySelector(\'[aria-label="切换人格"]\').disabled')
      await click('[aria-label="切换人格"]')
      await wait("document.body.innerText.includes('另一频道记录')")
      await wait("document.querySelector('[aria-label=选择项目]').textContent.includes('未归类') && document.querySelector('[aria-label=选择模型]').textContent.includes('deepseek-flash')")
      assert.equal(active,'priestess')
      await wait("document.querySelector('.model-trigger')?.dataset.effort==='high' && !document.querySelector('.relay-trigger')?.dataset.status")
      emit('input.accepted',{text:'跨会话消息'}, 'session-1')
      await delay(100)
      assert.doesNotMatch(await js("document.querySelector('aside').innerText"), /收到研究笔记|跨会话消息/)
      await click('[aria-label="展开对话"]')
      await click('nav [data-page="overview"]')
      await wait("!!document.querySelector('main')?.offsetWidth")
      await wait("document.querySelector('.focus-copy h2')?.textContent==='整理十二月实验记录'")
      await click('[aria-label="收起对话"]')
      await click('nav [data-page="memory"]')
      await shot('memory')
      await js("const mem=document.querySelector('main form.search input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(mem,'关键词测试');mem.dispatchEvent(new Event('input',{bubbles:true}))")
      await click('main form button')
      await wait("document.querySelector('main').innerText.includes('关键词测试')")
      await click('[aria-label="显示对话"]')
      await click('aside [aria-label="新建会话"]')
      await wait("!document.querySelector('aside').innerText.includes('另一频道记录')")
      assert.ok(calls.some(c=>c.type==='session.new'))
      await click('[aria-label="收起对话"]')
      emit('approval.pending',{approvalId:'check-approval',callId:'check-call',tool:'read',effectId:'effect',argsDigest:'hash'})
      await wait("!!document.querySelector('aside [role=alertdialog]') && !!document.querySelector('aside').offsetWidth")
      assert.ok(await js("document.querySelector('[aria-label=选择项目]').disabled && document.querySelector('[aria-label=选择模型]').disabled"))
      await js("document.querySelector('main form.search input').dispatchEvent(new KeyboardEvent('keydown',{key:'y',bubbles:true}))")
      await delay(70)
      assert.ok(!calls.some(c=>c.type==='approval.answer'),'Typing triggered an approval')
      await js("document.querySelector('[role=alertdialog] button').click()")
      await wait("!document.querySelector('aside [role=alertdialog]')")
      assert.equal(calls.find(c=>c.type==='approval.answer').allow,false)
      emit('turn.completed',{text:'操作已拒绝'})
      await click('nav [data-page="overview"]')
      await wait("document.querySelector('main h1')?.innerText==='总览'")
      await require('./workspace-flow-checks.cjs')({js,wait,click,calls,hold,emit,delay})
      await click('nav [data-page="overview"]')
      await wait("document.querySelector('main h1')?.innerText==='总览'")
      await delay(300)
      await wait("!!document.querySelector('[aria-label=选择模型]') && !document.querySelector('[aria-label=选择模型]').textContent.includes('选择模型')")
      await wait("document.querySelectorAll('.recent').length===3")
      // A real serve restart gets a new serve-session id. Reconnection must refill the whole workspace.
      sid = 'session-reconnected'
      socket.destroy()
      await wait("document.querySelector('.chat-head .truncate')?.title==='session-reconnected'")
      await wait("document.querySelector('[aria-label=选择模型]')?.textContent.includes('deepseek-flash')")
      await wait("document.querySelector('.focus-copy h2')?.textContent==='新会话'")
      await wait("document.querySelectorAll('.recent').length===3")
      console.log('PASS • Reconnect with a new session restores the current conversation and model')
      // A session changed elsewhere is only observable through query results; it must refetch too.
      sid = 'session-external'
      await click('button[aria-label="刷新页面"]')
      await wait("document.querySelector('.chat-head .truncate')?.title==='session-external'")
      await wait("document.querySelector('[aria-label=选择模型]')?.textContent.includes('deepseek-flash')")
      await wait("document.querySelectorAll('.recent').length===3")
      console.log('PASS • Query-observed session switch refreshes all domains')
      sid = ''
      socket.destroy()
      await wait("document.querySelector('.focus-copy h2')?.textContent==='尚未打开会话'")
      await click('main .focus-copy [aria-label=新建会话]')
      await wait("document.querySelector('.chat-head .truncate')?.title==='session-3' && document.activeElement===document.querySelector('.composer textarea')")
      console.log('PASS • A connected workspace without a current session can start a conversation')
      server.close()
      socket.destroy()
      await delay(160)
      await shot('offline')
      assert.ok(await js("document.querySelector('[aria-label=选择模型]').disabled"))
      assert.doesNotMatch(await js('document.body.innerText'),/正在读取任务|100%|模型状态查询待接入/)
      await click('nav [data-page=whiteboard]')
      await wait("document.querySelectorAll('.wb-note').length===2")
      await click('.wb [aria-label=添加便签]')
      await wait("document.activeElement?.matches('.wb-note textarea')")
      await wc.insertText('离线笔记')
      await wait("document.querySelector('.wb [role=status]')?.textContent.includes('已保存')")
      await click('nav [data-page=overview]')
      await click('nav [data-page=whiteboard]')
      await wait("document.querySelector('.wb').innerText.includes('离线笔记')")
      console.log('PASS • Offline editing and navigation preserve the whiteboard')
      await click('[aria-label=工作台布局与现场]')
      await wait("!!document.querySelector('.desk-manager [data-preset=create]')")
      await click('[data-preset=create]')
      await wait("!!document.querySelector('[aria-label=项目笔记]')")
      await click('[aria-label=思考暂存区]')
      await wait("!!document.querySelector('.clip-compose textarea')")
      await js(`{
        const t=document.querySelector('.clip-compose textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'离线临时想法')
        t.dispatchEvent(new Event('input',{bubbles:true}))
      }`)
      await click('[aria-label=收下想法]')
      await wait("document.querySelector('.clip-card')?.innerText.includes('离线临时想法')")
      await click('[aria-label=选择全部暂存项]')
      assert.ok(await js("document.querySelector('[aria-label=加入当前草稿]').disabled"))
      await click('[aria-label=收起暂存区]')
      await click('[aria-label=工作台布局与现场]')
      await click('[aria-label=保存工作现场]')
      await click('[data-scene-save]')
      await wait("!!document.querySelector('[data-scene-restore]')")
      await click('.desk-manager [aria-label=关闭]')
      await click('.wb [aria-label=新建白板]')
      await wait("!!document.querySelector('.wb-empty')")
      await click('[aria-label=工作台布局与现场]')
      await click('[data-scene-restore]')
      await wait("document.querySelector('.wb')?.innerText.includes('离线笔记')")
      console.log('PASS • Offline workstation, local tray and saved board identity without a chat session')
      assert.ok(!calls.some(r=>r.what==='tasks'), 'Page changes and reconnects must not query the task ledger')
      assert.deepEqual(errors,[])
      console.log('PASS • Desktop workspace')
      clearTimeout(timer)
      finish(0)
    } catch (e) { console.error(e,errors); finish(1) }
  })
})
require('../out/main/index.js')
