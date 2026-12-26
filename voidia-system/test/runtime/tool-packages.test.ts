import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cap } from '../../src/authority/index.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { parseToolPackage } from '../../src/runtime/packages/manifest.ts'
import { makeTmp } from '../support/tmp.ts'

function example() {
  return JSON.parse(readFileSync(new URL('../../examples/measure.package.json', import.meta.url), 'utf8'))
}
function fixture() {
  const t = makeTmp('voidia-package-')
  const workspace = join(t.dir, 'workspace')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(workspace)
  mkdirSync(dataRoot)
  const boot = () => startRuntime({
    workspace, dataRoot, mode: 'normal',
    aclOps: { ensureWO: async () => 'skipped', prematerializeLocal: () => 'skipped', protectLocal: async () => 'skipped' },
  })
  return { ...t, dataRoot, workspace, boot }
}

test('组合包支持单独 Skill、CLI、受管 MCP，拒绝路径、权限、工具名及可执行参数越界', () => {
  const pkg = example()
  const empty = {format:'voidia-package/1', id:'sample', name:'sample', version:'1.0.0'}
  assert.ok(parseToolPackage({...empty, skills:[{name:'docs', markdown:'# 使用说明'}]}))
  assert.ok(parseToolPackage({...empty, mcp:[{ref:'local'}]}))
  assert.ok(parseToolPackage({...empty, cli:[{name:'version',description:'version',command:'node',args:['--version']}]}))
  for (const bad of [empty, {...pkg,id:'../bad'}, {...pkg,format:'voidia-package/2'}, {...pkg, files:{'../foo':'x'}},
    {...pkg, files:{'..\\x':'x'}}, {...pkg, files:{'con.txt':'x'}}, {...pkg, skills:[{name:'bad',markdown:' '}]},
    {...pkg, cli:[pkg.cli[0],pkg.cli[0]]}, {...pkg, cli:[{...pkg.cli[0],shell:true}]},
    {...pkg, mcp:[{...pkg.mcp[0],sandbox:'host-bridge'}]}, {...pkg,mcp:[{...pkg.mcp[0],args:['C:/secret.txt']}]},
    {...pkg, mcp:[{...pkg.mcp[0],envSecretKeys:{TOKEN:'owner'}}]}, {...pkg, cli:[{...pkg.cli[0],command:'cmd.exe'}]},
    {...pkg, skills:[{name:'docs',markdown:'x'.repeat(65_537)}]}]) assert.throws(() => parseToolPackage(bad))
})

test('真实组合包通过所有者通道安装、激活、注入、执行、停用、升级、回退及卸载', async () => {
  const t = fixture()
  let app = await t.boot()
  const pkg = example()
  const query = async () => {
    const q = await createOwnerQuery({plugins:app.plugins,sessionsRoot:t.dir,currentSessionId:()=>''})({type:'query',what:'plugins',id:'p'})
    assert.ok(q.ok)
    return (q.data as { packages: ReturnType<typeof app.plugins.packages.list> }).packages
  }
  const mutate = (action:string, expectedRevision:number, manifest?:unknown) => createOwnerMutate({plugins:app.plugins,currentSessionId:()=>''})({
    type:'owner/mutate',id:'test',op:'plugins.package',args:{action,pluginId:pkg.id,expectedRevision,manifest},
  })
  try {
    assert.deepEqual(await query(), [])
    const first = await mutate('install',0,pkg)
    assert.ok(first.ok, JSON.stringify(first))
    assert.equal((await query())[0]!.state,'disabled')
    assert.equal((await mutate('enable',0)).ok,false)
    assert.ok((await mutate('enable',1)).ok)
    assert.equal((await query())[0]!.state,'restart')
    assert.equal(app.pluginToolNames.length,0)
    assert.ok(!existsSync(join(t.dataRoot,'mcp-servers.json')))
    await app.dispose()
    app = await t.boot()
    const item = (await query())[0]!
    assert.equal(item.state, 'active', JSON.stringify(item))
    const name = 'voidia_ext_cli_measure_double'
    const mcp = 'mcp__measure_demo__square'
    assert.ok(app.toolNames.includes(name))
    assert.ok(app.mcpToolNames.includes(mcp))
    const id = 'package-primary'
    app.authority.registerPrimarySession(id)
    const session = {id,cwd:t.workspace,header:{cwd:t.workspace}}
    const agent = {session}
    const tools = app.ctx.get('tools') as {
      checkGuards(x:unknown):string|undefined
      executeTool(session:unknown, agent:unknown, call:unknown):Promise<{content:string;isError:boolean}>
    }
    const cliCall = {callId:'cli',name,arguments:{value:21}}
    const mcpCall = {callId:'mcp',name:mcp,arguments:{value:7}}
    // Phase 1：已批准组合插件 CLI 在 standard 档按 R2 放行；非只读外部 MCP 仍按 R3 逐次授权。
    assert.equal(tools.checkGuards({...cliCall,agent}), undefined)
    for (const call of [cliCall,mcpCall]) {
      if (call === mcpCall) assert.match(tools.checkGuards({...call,agent}) ?? '',/no active grant/)
      app.authority.issueGrant({subject:'model',capability:cap.tool(call.name),expiresAt:null,sessionId:id})
    }
    assert.equal(app.plugins.packages.skillText(id,'无关任务'),'')
    assert.equal(app.plugins.packages.skillText('worker','@measure'),'')
    const provider = app.nativeProviders.list().find(p => p.id === 'package-skills')!
    const readSkill = () => provider.read({agent,session,user:{role:'user',content:'请帮我计算平方'},turn:1,step:0,history:[]},new AbortController().signal)
    assert.match(JSON.stringify(await readSkill()),/measure_demo__square/)
    const result = await tools.executeTool(session,agent,cliCall)
    assert.equal(result.content.trim(),'42')
    assert.equal((await tools.executeTool(session,agent,{...cliCall,arguments:{value:'--version'}})).isError,true)
    // A tainted session must ask again for a non-read-only MCP operation, despite its earlier grant.
    assert.match((await tools.executeTool(session,agent,mcpCall)).content,/approval denied/)
    const off = app.ctx.on('approval/request', (req: {callId:string}) => {
      const pending = app.approvalBridge.take(req.callId)
      if (!pending || pending.tool !== mcp) return 'denied'
      app.authority.recordOwnerDecision({sessionId:pending.sessionId,callId:pending.callId,tool:pending.tool,
        capabilities:pending.capabilities,outcome:'allowed-once'})
      return 'allowed-once'
    },{prepend:true})
    const square = await tools.executeTool(session,agent,{...mcpCall,callId:'mcp-allowed'})
    off()
    assert.match(square.content,/49/)
    assert.ok(app.authority.isSessionTainted(id))
    assert.ok(!(await mutate('install',2,{...pkg,version:'2.0.0'})).ok)
    assert.ok((await mutate('disable',2)).ok)
    assert.ok(!app.toolNames.includes(name))
    assert.ok(!app.mcpToolNames.includes(mcp))
    assert.equal(app.plugins.packages.skillText(id,'@measure'),'')
    assert.deepEqual(await readSkill(),[])
    assert.ok((await mutate('install',3,{...pkg,version:'2.0.0'})).ok)
    assert.equal((await query())[0]!.previousVersion,'1.0.0')
    assert.ok((await mutate('rollback',4)).ok)
    assert.equal((await query())[0]!.version,'1.0.0')
    assert.ok((await mutate('uninstall',5)).ok)
    assert.deepEqual(await query(),[])
    await app.dispose()
    app = await t.boot()
    assert.deepEqual(await query(),[])
    assert.equal(app.pluginToolNames.length,0)
    assert.equal(app.mcpToolNames.length,0)
  } finally { await app.dispose(); t.cleanup() }
})

test('原生回合只在匹配时装配组合包 Skill，停用后新会话不再收到内容', async () => {
  const t = fixture()
  let app = await t.boot()
  try {
    const pkg = {format:'voidia-package/1',id:'hint-test',name:'hint',version:'1.0.0',
      skills:[{name:'hint-guide',markdown:'ONLY_MATCHED_SKILL_7751',triggers:['测试配套技能']}]}
    await app.plugins.packages.change('install',pkg.id,0,pkg)
    await app.plugins.packages.change('enable',pkg.id,1)
    await app.dispose()
    app = await t.boot()
    const llm = app.ctx.get('llm') as { setTestResponder(fn:(request:unknown)=>AsyncIterable<unknown>):void }
    const agents = app.ctx.get('agents') as {create(options:unknown):Promise<{agent:{status:string;followup(msg:unknown):void}}>}
    const requests: string[] = []
    llm.setTestResponder(async function* (req) {
      requests.push(JSON.stringify(req))
      yield {type:'text-delta',text:'done'}
      yield {type:'finish',reason:'stop',usage:{inputTokens:15,outputTokens:8}}
    })
    const ask = async (sid:string,text:string) => {
      app.authority.registerPrimarySession(sid)
      const {agent} = await agents.create({sessionId:sid,meta:{cwd:t.workspace},
        agentOptions:{provider:'deepseek-official',model:'deepseek-flash'}})
      requests.length = 0
      agent.followup({role:'user',content:text,source:{kind:'user'}})
      const started = Date.now()
      while (agent.status === 'running' || agent.status === 'queued') {
        assert.ok(Date.now()-started<15000)
        await new Promise(resolve=>setTimeout(resolve,20))
      }
      assert.ok(requests.length)
      return requests.some(s=>s.includes('ONLY_MATCHED_SKILL_7751'))
    }
    assert.equal(await ask('plain','请简短回答这句话'),false)
    assert.equal(await ask('matching','请测试配套技能'),true)
    await app.plugins.packages.change('disable',pkg.id,2)
    assert.equal(await ask('disabled','请测试配套技能'),false)
  } finally { await app.dispose(); t.cleanup() }
})

test('共享 MCP 引用与同名冲突均不接管已有服务，停用和卸载保持原服务与文件', async () => {
  const t = fixture()
  const pkg = example()
  const config = join(t.dataRoot,'mcp-servers.json')
  const shared = 'measure_demo'
  writeFileSync(join(t.workspace,'server.cjs'),pkg.files['server.cjs'])
  const raw = JSON.stringify({format:'voidia-mcp/1',servers:[{serverName:shared,transport:'stdio',command:process.execPath,
    args:['server.cjs'],enabled:true,trust:'external',sandbox:'strict'}]})
  writeFileSync(config,raw)
  let app = await t.boot()
  try {
    const manager = app.plugins.packages
    const linked = {...pkg,mcp:[{ref:shared}],cli:[],files:{}}
    await manager.change('install',pkg.id,0,linked)
    await manager.change('enable',pkg.id,1)
    await app.dispose()
    app = await t.boot()
    const packages = app.plugins.packages
    const item = packages.list()[0]!
    assert.equal(item.state,'active')
    assert.ok(item.mcp[0]?.shared)
    assert.ok(item.mcp[0]?.connected)
    await packages.change('uninstall',pkg.id,2)
    assert.deepEqual(app.mcpToolNames,['mcp__measure_demo__square'])
    assert.equal(readFileSync(config,'utf8'),raw)
    await packages.change('install',pkg.id,0,linked)
    await assert.rejects(packages.change('enable',pkg.id,1),/刷新/)
    assert.equal(packages.list()[0]!.revision,4)
    assert.throws(() => app.authority.auditLog.append({kind:'model',sessionId:'p'},{
      kind:'package.changed',pluginId:pkg.id,action:'enable',digest:item.digest,revision:5,version:pkg.version,
    }))
  } finally { await app.dispose(); t.cleanup() }
})

test('原生工具依赖按已注册工具检查，不会因导入 Skill 自行打开 Zemax 桥接', async () => {
  const t = fixture()
  const app = await t.boot()
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../examples/zemax-readonly.package.json',import.meta.url),'utf8'))
    const p = app.plugins.packages
    await p.change('install',pkg.id,0,pkg)
    await assert.rejects(p.change('enable',pkg.id,1),/zemax_readonly/)
    assert.equal(p.list()[0]!.state,'disabled')
    assert.equal(existsSync(join(t.dataRoot,'zemax-readonly.config.json')),false)
    assert.throws(()=>parseToolPackage({...pkg,requiresTools:['owner/stop']}))
    await p.change('install',pkg.id,1,{...pkg,version:'1.1.0',requiresTools:['voidia_academic_search']})
    await p.change('enable',pkg.id,2)
    assert.equal(p.list()[0]!.state,'restart')
    await p.change('disable',pkg.id,3)
    await p.change('install',pkg.id,4,{...pkg,version:'1.2.0',requiresTools:['voidia_intent_list']})
    await p.change('enable',pkg.id,5)
    await app.dispose()
    const restarted = await t.boot()
    try { assert.equal(restarted.plugins.packages.list()[0]!.state,'active') } finally { await restarted.dispose() }
  } finally { await app.dispose(); t.cleanup() }
})

test('一个服务握手失败时整个包停止，不残留其他工具和技能', async () => {
  const t = fixture()
  const pkg = example()
  pkg.mcp.push({serverName:'missing',command:'node',args:['no-such-server.cjs']})
  let app = await t.boot()
  try {
    await app.plugins.packages.change('install',pkg.id,0,pkg)
    await app.plugins.packages.change('enable',pkg.id,1)
    await app.dispose()
    app = await t.boot()
    const p = app.plugins.packages
    assert.equal(p.list()[0]!.state,'blocked')
    assert.match(p.list()[0]!.problem ?? '',/missing/)
    assert.equal(app.pluginToolNames.length,0)
    assert.equal(app.mcpToolNames.length,0)
    app.authority.registerPrimarySession('p')
    assert.equal(p.skillText('p','@measure'),'')
  } finally { await app.dispose(); t.cleanup() }
})

test('依赖缺失、同名 MCP 及审批后文件变化不执行，保留所有者现有配置', async () => {
  const t=fixture()
  const pkg=example()
  const config=join(t.dataRoot,'mcp-servers.json')
  const raw=JSON.stringify({format:'voidia-mcp/1',servers:[{serverName:'measure_demo',transport:'stdio',command:'node',enabled:false}]})
  writeFileSync(config,raw)
  let app=await t.boot()
  try {
    const p=app.plugins.packages
    await p.change('install',pkg.id,0,pkg)
    await assert.rejects(async()=>p.change('enable',pkg.id,1),/MCP/)
    await p.change('install',pkg.id,1,{...pkg,version:'1.1.0',mcp:[{ref:'missing'}]})
    await assert.rejects(async()=>p.change('enable',pkg.id,2),/missing/)
    await p.change('install',pkg.id,2,{...pkg,version:'1.2.0',mcp:[]})
    await p.change('enable',pkg.id,3)
    const item=p.list()[0]!
    await app.dispose()
    writeFileSync(join(t.dataRoot,'plugin-packages',item.digest+'.json'),'{}')
    app=await t.boot()
    assert.equal(app.plugins.packages.list()[0]!.state,'blocked')
    assert.equal(app.pluginToolNames.length,0)
    assert.equal(readFileSync(config,'utf8'),raw)
    await app.plugins.packages.change('disable',pkg.id,4)
    await app.plugins.packages.change('uninstall',pkg.id,5)
  } finally { await app.dispose(); t.cleanup() }
})
