/**
 * voidia-desktop ↔ voidia-system 所有者协议契约测试。
 * 从 owner-protocol.ts 解析词表，核对桌面端 query/mutate 调用与 pipe-client.cjs 头注释。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

function resolveSystemDir() {
  const env = process.env.VOIDIA_SYSTEM_DIR || process.env.PRTS_SYSTEM_DIR
  if (env) return env
  const sibling = path.resolve(__dirname, '..', '..', 'voidia-system')
  if (fs.existsSync(sibling)) return sibling
  return fs.existsSync('C:\\voidia-system') ? 'C:\\voidia-system' : 'C:\\prts-system'
}

const SYSTEM_DIR = resolveSystemDir()
const PROTO = path.join(SYSTEM_DIR, 'src', 'runtime', 'owner-protocol.ts')
const ROOT = path.join(__dirname, '..')

if (!fs.existsSync(PROTO)) {
  throw new Error(`找不到 ${PROTO}；请设置 VOIDIA_SYSTEM_DIR 指向 voidia-system 根目录`)
}
const protoText = fs.readFileSync(PROTO, 'utf8')

/** 取 `export type <name> =` 之后到下一个空行/`export` 之前的字符串字面量集合。 */
function unionLiterals(name) {
  const m = protoText.match(new RegExp(`export type ${name}\\s*=([\\s\\S]*?)(?:\\n\\s*\\n|\\nexport )`))
  assert.ok(m, `owner-protocol.ts 缺少 type ${name}`)
  return new Set([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]))
}

function jsFiles(dir) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...jsFiles(p))
    else if (e.name.endsWith('.js')) out.push(p)
  }
  return out
}

const rendererFiles = [
  ...jsFiles(path.join(ROOT, 'renderer', 'workbench')),
  ...jsFiles(path.join(ROOT, 'renderer', 'pixel')),
  path.join(ROOT, 'renderer', 'renderer.js'),
  path.join(ROOT, 'renderer', 'pages.js'),
].filter((f) => fs.existsSync(f))

function calls(re) {
  const hits = []
  for (const f of rendererFiles) {
    const text = fs.readFileSync(f, 'utf8')
    for (const m of text.matchAll(re)) hits.push({ file: path.relative(ROOT, f), value: m[1] })
  }
  return hits
}

test('PC1 桌面端 query(...) 的 what 全部在 QueryWhat 内', () => {
  const allowed = unionLiterals('QueryWhat')
  const bad = calls(/(?<![\w.])query\(\s*'([^']+)'/g).filter((h) => !allowed.has(h.value))
  assert.deepEqual(bad, [])
})

test('PC2 桌面端 mutate(...) 的 op 全部在 OwnerMutateOp 内', () => {
  const allowed = unionLiterals('OwnerMutateOp')
  const bad = calls(/(?<![\w.])mutate\(\s*'([^']+)'/g).filter((h) => !allowed.has(h.value))
  assert.deepEqual(bad, [])
})

test('PC3 pipe-client.cjs 头注释的 what / domain 词表与服务端一致', () => {
  const head = fs.readFileSync(path.join(ROOT, 'pipe-client.cjs'), 'utf8').split('\n').slice(0, 60).join('\n')
  const whatLine = head.match(/what:\s*([\w|.-]+)/)
  assert.ok(whatLine, 'pipe-client.cjs 头注释缺少 what: 词表')
  assert.deepEqual([...new Set(whatLine[1].split('|'))].sort(), [...unionLiterals('QueryWhat')].sort())
  const domLine = head.match(/domain:\s*([\w|]+)/)
  assert.ok(domLine, 'pipe-client.cjs 头注释缺少 domain: 词表')
  assert.deepEqual([...new Set(domLine[1].split('|'))].sort(), [...unionLiterals('StatePatchDomain')].sort())
})

test('PC4 pipe-client.cjs 导出与 API 方法', () => {
  const pc = require('../pipe-client.cjs')
  for (const k of ['OWNER_ENDPOINT_FILE', 'encode', 'lineParser', 'readPipeName', 'reconnectDelayMs', 'connect']) {
    assert.ok(k in pc, `缺少导出 ${k}`)
  }
  assert.equal(pc.OWNER_ENDPOINT_FILE, 'terminal.endpoint')
  assert.equal(pc.encode({ a: 1 }), '{"a":1}\n')
  const got = []
  const feed = pc.lineParser((m) => got.push(m), () => got.push('bad'))
  feed('{"x":1}\nnot-json\n')
  assert.deepEqual(got, [{ x: 1 }, 'bad'])
  assert.equal(pc.reconnectDelayMs(1), 1000)
  assert.equal(pc.reconnectDelayMs(99), 5000)
  const src = fs.readFileSync(path.join(ROOT, 'pipe-client.cjs'), 'utf8')
  for (const m of ['sendPrompt', 'answer', 'status', 'query', 'mutate', 'abort', 'close']) {
    assert.match(src, new RegExp(`\\b${m}\\(`), `connect() API 缺少 ${m}`)
  }
})

test('PC5 桌面端启动与重启链接入 K3 Supervisor，且所有者管道只发合法 stop/status 消息', () => {
  const cmdSrc = fs.readFileSync(path.join(ROOT, 'voidia-desktop.cmd'), 'utf8')
  assert.match(cmdSrc, /npm run chat:supervised/, 'voidia-desktop.cmd 应通过 chat:supervised 启动')
  assert.ok(!/[^\x00-\x7F]/.test(cmdSrc), 'voidia-desktop.cmd 必须保持纯 ASCII（防 cmd.exe GBK 乱码）')

  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.cjs'), 'utf8')
  assert.match(mainSrc, /src\/cli\/chat-supervisor\.ts/, 'main.cjs 重启链应拉起 chat-supervisor.ts')
  assert.match(mainSrc, /supervisor\.endpoint/, 'main.cjs 应感知 supervisor.endpoint')

  const supProtoPath = path.join(SYSTEM_DIR, 'src', 'supervisor', 'protocol.ts')
  assert.ok(fs.existsSync(supProtoPath), `找不到 ${supProtoPath}`)
  const supProto = fs.readFileSync(supProtoPath, 'utf8')
  assert.match(supProto, /export interface StopRequest \{ type: 'stop'/, 'supervisor/protocol.ts 应定义 StopRequest')
  assert.match(mainSrc, /type:\s*'stop'/, 'main.cjs 应通过 stop 消息请求 Supervisor 停机')
})

test('owner trash integration deletes native history, memory and local Git only after confirmed preview',async t=>{
  const load = rel => import(require('node:url').pathToFileURL(path.join(SYSTEM_DIR,'src',rel)).href)
  const {createOwnerMutate} = await load('runtime/owner/owner-mutate.ts')
  const {SessionJournal} = await load('runtime/native/journal.ts')
  const {MemoryStore} = await load('memory/index.ts')
  const {createTrash} = require('../trash.cjs')
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'voidia-trash-bridge-'))
  const root = path.join(fs.realpathSync.native(dir),'ws')
  const repo = path.join(root,'example')
  const dataRoot = path.join(dir,'data')
  const sid = 'test-recorded'
  const file = path.join(dataRoot,'native-sessions',sid+'.sqlite')
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.mkdirSync(repo,{recursive:true})
  const {AuditLog} = await load('audit/index.ts')
  const auditLog = AuditLog.open(path.join(dataRoot,'audit.sqlite'))
  const memory = MemoryStore.open(path.join(dataRoot,'memory.sqlite'))
  try {
    const journal = new SessionJournal(file,true)
    journal.commit(0,[{kind:'sessionScope',turnId:'',sessionId:sid,cwd:repo,worker:false}])
    journal.close()
    memory.recordTurn({actor:'owner',sessionId:sid,turnIndex:0,speaker:'user',text:'sample',occurredAtMs:1})
    const git = (...args)=>require('node:child_process').execFileSync('git',args,{cwd:repo,windowsHide:true})
    git('init','-q')
    fs.writeFileSync(path.join(repo,'sample.txt'),'history')
    git('add','.')
    git('-c','user.name=test','-c','user.email=test@example.org','commit','-qm','initial')
    fs.appendFileSync(path.join(repo,'sample.txt'),'unstaged')
    let live = false
    const owner = createOwnerMutate({dataRoot,memory,auditLog,currentSessionId:()=> 'current',agents:{get:()=>live?{}:undefined}})
    const trash = createTrash(root,[dataRoot],async args=>{
      const r = await owner({type:'owner/mutate',id:'integration',op:'sessions.purge',args})
      if (!r.ok) throw Error(r.error.message)
      return r.data
    },async()=>true)
    const input = {root,names:['example'],ids:[sid]}
    const plan = await trash.preview(input)
    assert.equal(plan.turns,1)
    live = true
    await assert.rejects(trash.commit(plan.token))
    assert.ok(fs.existsSync(file) && fs.existsSync(path.join(repo,'.git')))
    live = false
    assert.ok(await trash.commit((await trash.preview(input)).token))
    assert.equal(fs.existsSync(repo),false)
    assert.equal(fs.existsSync(file),false)
    assert.deepEqual(memory.turnsForSession(sid),[])
  } finally {auditLog.close();memory.close()}
})
