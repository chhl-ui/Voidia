/**
 * Wave 4 纯函数单测：endpoint / config-path / window-state / log-sink。
 * 与 test/ipc-validate.test.mjs 一致：把 TS 源拷到临时目录 .mts 再 import
 * （本包 package.json 无 "type":"module"，Node 对 .ts 按 CJS 处理）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-w4-'))
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } })

function loadModule(rel) {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', rel), 'utf8')
  const out = path.join(TMP, rel.replace(/\.ts$/, '.mts'))
  fs.writeFileSync(out, src)
  return import(pathToFileURL(out).href)
}

const endpoint = await loadModule('endpoint.ts')
const configPath = await loadModule('config-path.ts')
const windowState = await loadModule('window-state.ts')
const logSink = await loadModule('log-sink.ts')
const workspace = await loadModule('workspace-fs.ts')

test('账本证据 · 摘要对应预览读取的原字节，排除受保护目录、链接和工作区外路径',()=>{
  const root = fs.mkdtempSync(path.join(TMP,'evidence-'))
  const data = path.join(root,'private')
  fs.mkdirSync(data)
  fs.mkdirSync(path.join(root,'成果'))
  fs.symlinkSync(path.join(root,'成果'),path.join(root,'alias'),'junction')
  fs.writeFileSync(path.join(data,'data.txt'),'secret')
  const preview = file=>workspace.previewFile(root,file,[data])
  for(const name of ['记录.md','数据.csv','模型.json','样本.png','文档.pdf','图表.xlsx']) {
    const file = path.join(root,'成果',name)
    const bytes = Buffer.from('\ufeff{"test": 42}\r\n')
    fs.writeFileSync(file,bytes)
    const expected = createHash('sha256').update(bytes).digest('hex')
    assert.equal(preview(file).sha256,expected,name)
    assert.equal(preview(fs.realpathSync.native(file)).sha256,expected,name)
    assert.equal(preview('成果/'+name).sha256,expected,name)
    assert.equal(preview('alias/'+name).ok,false)
    assert.equal(workspace.previewFile(root,file).sha256,undefined)
  }
  assert.equal(preview('private/data.txt').ok,false)
  assert.equal(preview('../workspace-fs.mts').ok,false)
  fs.writeFileSync(path.join(root,'大文件.md'),'a'.repeat(300000))
  assert.equal(preview('大文件.md').sha256,undefined)
})

test('文件桌面 · PDF 只读字节限制在文件范围内，超过 50 MiB 时不加载正文', () => {
  const root = fs.mkdtempSync(path.join(TMP,'pdf-'))
  const file = path.join(root,'报告.pdf')
  const bytes = Buffer.from('%PDF-1.4\n%%EOF')
  fs.writeFileSync(file,bytes)
  const result = workspace.previewFile(root, '报告.pdf')
  assert.deepEqual(Buffer.from(result.pdfBytes),bytes)
  assert.equal(result.pdfBytes.buffer.byteLength,bytes.length)
  fs.truncateSync(file,50*1024*1024+1)
  assert.equal(workspace.previewFile(root,'报告.pdf').pdfBytes,undefined)
})

test('文件桌面 · 最近修改限定在当前目录树内，跳过隐藏、依赖及链接，按路径检索', async () => {
  const root = fs.mkdtempSync(path.join(TMP, 'desk-'))
  for (const dir of ['项目/结果','项目/.cache','项目/node_modules','其他']) {
    fs.mkdirSync(path.join(root, dir), {recursive:true})
    fs.writeFileSync(path.join(root, dir, '数据.csv'), 'x,y')
  }
  fs.symlinkSync(path.join(root,'其他'), path.join(root,'项目','链接'), 'junction')
  fs.writeFileSync(path.join(root,'项目','说明.md'), '文档')
  fs.utimesSync(path.join(root,'项目','说明.md'), 1, 1)
  const recent = query => workspace.listRecentFiles(root, '项目', {query})
  const result = await recent('')
  assert.equal(result.ok, true)
  assert.deepEqual(result.entries.map(e=>e.relPath), ['项目/结果/数据.csv','项目/说明.md'])
  assert.deepEqual((await recent('结果')).entries.map(e=>e.kind), ['csv'])
  assert.equal((await workspace.listRecentFiles(root, '..')).ok, false)
  assert.equal((await workspace.listRecentFiles(root, '已删除')).ok, false)
})

test('文件桌面 · 排序后取最近 120 个文件，保留扫描与结果截断提示', async () => {
  const root = fs.mkdtempSync(path.join(TMP,'recent-'))
  for (let i=0; i<=125; i++) {
    const file = path.join(root, String(i).padStart(3,'0')+'.txt')
    fs.writeFileSync(file, String(i))
    fs.utimesSync(file, i+1, i+1)
  }
  const result = await workspace.listRecentFiles(root)
  assert.equal(result.truncated, true)
  assert.equal(result.entries.length, 120)
  assert.equal(result.entries[0].name,'125.txt')
  assert.equal(result.entries.at(-1).name,'006.txt')
})

test('EP1 endpoint 解析：pid / ownerPipe 收敛与坏数据回落 undefined', () => {
  const { parseEndpointPid, parseSupervisorEndpoint, readEndpointPid, readSupervisorEndpoint } = endpoint
  assert.equal(parseEndpointPid('{"pid":4321}'), 4321)
  assert.equal(parseEndpointPid('{"pid":0}'), undefined)
  assert.equal(parseEndpointPid('{"pid":-3}'), undefined)
  assert.equal(parseEndpointPid('{"pid":"12"}'), undefined)
  assert.equal(parseEndpointPid('not json'), undefined)
  assert.equal(parseEndpointPid(''), undefined)

  assert.deepEqual(parseSupervisorEndpoint('{"ownerPipe":"\\\\pipe\\\\x","pid":9}'), { ownerPipe: '\\pipe\\x', pid: 9 })
  assert.equal(parseSupervisorEndpoint('{"ownerPipe":"","pid":9}'), undefined)
  assert.equal(parseSupervisorEndpoint('{"ownerPipe":"\\\\pipe\\\\x","pid":0}'), undefined)
  assert.equal(parseSupervisorEndpoint('null'), undefined)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-ep-'))
  try {
    assert.equal(readEndpointPid(dir), undefined)
    fs.writeFileSync(path.join(dir, 'owner-v2.endpoint'), JSON.stringify({ pid: 4321, pipe: '\\\\.\\pipe\\x' }))
    assert.equal(readEndpointPid(dir), 4321)
    fs.writeFileSync(path.join(dir, 'supervisor.endpoint'), JSON.stringify({ ownerPipe: '\\\\.\\pipe\\sup', pid: 88 }))
    assert.deepEqual(readSupervisorEndpoint(dir), { ownerPipe: '\\\\.\\pipe\\sup', pid: 88 })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('EP2 isAlive：当前进程为真，pid ≤ 0 与非法值一律当死', () => {
  assert.equal(endpoint.isAlive(process.pid), true)
  assert.equal(endpoint.isAlive(0), false)
  assert.equal(endpoint.isAlive(-1), false)
  assert.equal(endpoint.isAlive(2147483647), false)
})

test('EP3 requestSupervisorStop 经命名管道发 S2 stop 并等 stopped 回执，超时/缺失返回 false', async t => {
  const mkPipe = (tag) => process.platform === 'win32'
    ? '\\\\.\\pipe\\prts-' + tag + '-' + randomUUID()
    : path.join(TMP, tag + '-' + randomUUID() + '.sock')
  const pipe = mkPipe('stop')
  let received = ''
  let replyId = ''
  const server = net.createServer((s) => {
    s.on('data', (c) => {
      received += String(c)
      try {
        const m = JSON.parse(received.split('\n')[0])
        replyId = m.id
        if (m.type === 'stop' && m.level === 'S2') s.write(JSON.stringify({ type: 'stopped', id: m.id }) + '\n')
      } catch { /* ignore */ }
    })
  })
  await new Promise((res, rej) => { server.once('error', rej); server.listen(pipe, res) })
  t.after(() => server.close())
  assert.equal(await endpoint.requestSupervisorStop(pipe, 1500), true)
  const sent = JSON.parse(received.split('\n')[0])
  assert.equal(sent.type, 'stop')
  assert.equal(sent.level, 'S2')
  assert.equal(sent.id, replyId)

  const silentPipe = mkPipe('silent')
  const silent = net.createServer(() => {})
  await new Promise((res, rej) => { silent.once('error', rej); silent.listen(silentPipe, res) })
  t.after(() => silent.close())
  assert.equal(await endpoint.requestSupervisorStop(silentPipe, 120), false)
  assert.equal(await endpoint.requestSupervisorStop(mkPipe('missing'), 300), false)
})

test('CP1 配置路径选择：VOIDIA_CONFIG > VOIDIA_CONFIG_PATH > PRTS_CONFIG > PRTS_CONFIG_PATH > voidia.config.json > prts.config.json，不回落退役 prts.yml', () => {
  const { pickConfigPath } = configPath
  const primaryPath = path.join('C:/data', 'voidia.config.json')
  const legacyPath = path.join('C:/data', 'prts.config.json')

  const seen = []
  assert.equal(pickConfigPath({ VOIDIA_CONFIG: ' C:/a.json ', VOIDIA_CONFIG_PATH: 'C:/b.json' }, 'C:/data', (p) => { seen.push(p); return true }), 'C:/a.json')
  assert.deepEqual(seen, ['C:/a.json'])

  const seen2 = []
  assert.equal(pickConfigPath({ VOIDIA_CONFIG: '   ', VOIDIA_CONFIG_PATH: 'C:/b.json' }, 'C:/data', (p) => { seen2.push(p); return p === 'C:/b.json' }), 'C:/b.json')
  assert.deepEqual(seen2, ['C:/b.json'])

  const seenLegacy = []
  assert.equal(pickConfigPath({ PRTS_CONFIG: 'C:/old.json' }, 'C:/data', (p) => { seenLegacy.push(p); return p === 'C:/old.json' }), 'C:/old.json')
  assert.deepEqual(seenLegacy, ['C:/old.json'])

  const all = []
  pickConfigPath({ VOIDIA_CONFIG: 'C:/missing.json' }, 'C:/data', (p) => { all.push(p); return p === legacyPath })
  assert.deepEqual(all, ['C:/missing.json', primaryPath, legacyPath])

  const third = []
  assert.equal(pickConfigPath({}, 'C:/data', (p) => { third.push(p); return false }), '')
  assert.deepEqual(third, [primaryPath, legacyPath])

  const candidates = [...seen, ...seen2, ...seenLegacy, ...third]
  assert.equal(candidates.some((p) => p.endsWith('.yml') || p.endsWith('.yaml')), false)
})

test('WS1 窗口状态解析：尺寸下限、取整、坏数据回落默认', () => {
  const { parseWindowState } = windowState
  const def = { width: 1440, height: 900, minWidth: 960, minHeight: 600 }
  assert.deepEqual(parseWindowState(undefined, def), { width: 1440, height: 900, maximized: false })
  assert.deepEqual(parseWindowState('not json', def), { width: 1440, height: 900, maximized: false })
  assert.deepEqual(parseWindowState(JSON.stringify({ width: 500, height: 500, maximized: true }), def), { width: 1440, height: 900, maximized: true })
  assert.deepEqual(parseWindowState(JSON.stringify({ width: 1200.6, height: 800.4, x: 10.7, y: 20.2 }), def), { width: 1201, height: 800, maximized: false, x: 11, y: 20 })
  assert.deepEqual(parseWindowState(JSON.stringify({ width: 1200, height: 800, x: 'a', y: 5 }), def), { width: 1200, height: 800, maximized: false })
})

test('WS2 窗口位置可见性：离屏坐标剔除，工作区内坐标保留，shot 模式直接默认', () => {
  const { loadWindowState, isVisibleOnWorkArea } = windowState
  const def = { width: 1440, height: 900, minWidth: 960, minHeight: 600 }
  const filePath = path.join(TMP, 'window-state.json')
  const wa = { x: 0, y: 0, width: 1920, height: 1080 }
  const screen = { getDisplayMatching: () => ({ workArea: wa }) }

  fs.writeFileSync(filePath, JSON.stringify({ x: 100, y: 100, width: 1440, height: 900, maximized: false }))
  assert.deepEqual(loadWindowState({ filePath, defaults: def, screen }), { width: 1440, height: 900, maximized: false, x: 100, y: 100 })
  assert.deepEqual(loadWindowState({ filePath, defaults: def, shot: true, screen }), { width: 1440, height: 900, maximized: false })

  fs.writeFileSync(filePath, JSON.stringify({ x: 5000, y: 100, width: 1440, height: 900, maximized: false }))
  assert.deepEqual(loadWindowState({ filePath, defaults: def, screen }), { width: 1440, height: 900, maximized: false })
  assert.deepEqual(loadWindowState({ filePath, defaults: def }), { width: 1440, height: 900, maximized: false })

  assert.equal(isVisibleOnWorkArea({ x: 100, y: 100, width: 1440, height: 900 }, wa), true)
  assert.equal(isVisibleOnWorkArea({ x: 5000, y: 100, width: 1440, height: 900 }, wa), false)
})

class FakeWin extends EventEmitter {
  constructor() {
    super()
    this.destroyed = false
    this.maximized = false
    this.bounds = { x: 1, y: 2, width: 1000, height: 700 }
    this.normal = { x: 3, y: 4, width: 900, height: 650 }
  }
  isDestroyed() { return this.destroyed }
  isMaximized() { return this.maximized }
  getBounds() { return this.bounds }
  getNormalBounds() { return this.normal }
}

test('WS3 窗口持久化：resize 防抖写盘，maximized 存 normal bounds，shot 不写', async () => {
  const { attachWindowStatePersistence, windowStatePath } = windowState
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-ws-'))
  try {
    const filePath = windowStatePath(dir)
    assert.ok(filePath.endsWith('window-state.json'))
    const bw = new FakeWin()
    attachWindowStatePersistence(bw, { filePath, debounceMs: 10 })
    bw.emit('resize')
    bw.emit('move')
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { x: 1, y: 2, width: 1000, height: 700, maximized: false })

    bw.maximized = true
    bw.normal = { x: 5, y: 6, width: 950, height: 680 }
    bw.emit('close')
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { x: 5, y: 6, width: 950, height: 680, maximized: true })

    const shotBw = new FakeWin()
    const shotPath = path.join(dir, 'shot', 'window-state.json')
    attachWindowStatePersistence(shotBw, { filePath: shotPath, shot: true })
    shotBw.emit('close')
    assert.equal(fs.existsSync(shotPath), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('LS1 log-sink：流状态判定与 EPIPE 退化', () => {
  const { stdoutAlive, writeStdout, createLog } = logSink
  const alive = { destroyed: false, writableEnded: false, writable: true, writes: [], write(t) { this.writes.push(t) } }
  assert.equal(stdoutAlive(alive), true)
  writeStdout('abc', alive)
  assert.deepEqual(alive.writes, ['abc'])
  assert.equal(stdoutAlive({ destroyed: true, writable: true, write() {} }), false)
  assert.equal(stdoutAlive({ destroyed: false, writableEnded: true, write() {} }), false)
  assert.equal(stdoutAlive({ destroyed: false, writable: false, write() {} }), false)

  const dead = { destroyed: true, write() { throw new Error('should not be called') } }
  writeStdout('x', dead)
  const epipe = { destroyed: false, write() { const e = new Error('broken'); e.code = 'EPIPE'; throw e } }
  writeStdout('y', epipe)
  const other = { destroyed: false, write() { const e = new Error('boom'); e.code = 'EBOOM'; throw e } }
  assert.throws(() => writeStdout('z', other), /boom/)

  const lines = []
  const log = createLog('[voidia-ui]', { log: (...a) => lines.push(a.join(' ')) })
  log('hello', 1)
  assert.deepEqual(lines, ['[voidia-ui] hello 1'])
  const silent = createLog('[voidia-ui]', { log: () => { const e = new Error('pipe'); e.code = 'EPIPE'; throw e } })
  assert.doesNotThrow(() => silent('x'))
})

test('LS2 guardStdStreams 给 stdout/stderr 挂 error 监听（管道错误不升级崩溃）', () => {
  const { guardStdStreams } = logSink
  const s1 = new EventEmitter()
  const s2 = new EventEmitter()
  guardStdStreams([s1, s2])
  assert.equal(s1.listenerCount('error'), 1)
  assert.equal(s2.listenerCount('error'), 1)
  assert.doesNotThrow(() => s1.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' })))
  guardStdStreams([undefined, null])
})

test('Owner v2 reads Chinese text even if a pipe buffer ends inside a character', async () => {
  const { lineParser } = await loadModule('owner-v2-client.ts')
  const received = []
  const parse = lineParser(value => received.push(value), line => assert.fail(line))
  const bytes = Buffer.from('{"text":"实验记录 🔬"}\n')
  for (const byte of bytes) parse(Buffer.from([byte]))
  assert.deepEqual(received, [{text:'实验记录 🔬'}])
})

test('Desktop shortcut builds the ignored Electron output on first use', () => {
  const script = fs.readFileSync(path.join(ROOT, 'voidia-desktop.cmd'), 'ascii')
  assert.match(script, /if (?:not )?exist .*out\\main\\index\.js/i)
  assert.ok(script.includes('call npm run build') && script.indexOf('call npm run build') < script.indexOf('node serve-alive.cjs'))
})

test('Delayed session lists cannot redirect a message after switching conversations', {timeout:5000}, async t => {
  const { connectOwnerV2, encode, lineParser } = await loadModule('owner-v2-client.ts')
  const pipe = process.platform==='win32' ? '\\\\.\\pipe\\voidia-session-'+randomUUID() : path.join(TMP,'owner.sock')
  const dir = fs.mkdtempSync(path.join(TMP,'sessions-'))
  fs.writeFileSync(path.join(dir,'owner-v2.endpoint'), JSON.stringify({pipe}))
  let release, submittedTo
  const late = Promise.withResolvers()
  const server = net.createServer(socket=>{
    socket.on('data',lineParser(r=>{
      const reply = data => socket.write(encode({type:'rpc.ok',rpcId:r.rpcId,data}))
      if (r.type==='hello') reply({major:2,epoch:1,capabilities:r.capabilities,visibleSessions:['one','two']})
      else if (r.type==='subscribe') { reply({}); socket.write(encode({type:'synced',scannedSeq:0})) }
      else if (r.what==='persona') reply({data:{currentSessionId:'one'}})
      else if (r.what==='sessions') release = ()=>reply({data:{currentSessionId:'one',sessions:[]}})
      else if (r.type==='session.switch') reply({sessionId:r.sessionId,switched:true})
      else if (r.type==='turn.submit') { submittedTo=r.sessionId; reply({}) }
      else reply({sessions:[]})
    },line=>assert.fail(line)))
  })
  await new Promise(resolve=>server.listen(pipe,resolve))
  t.after(()=>server.close())
  const client = await connectOwnerV2(dir,p=>{if (p.id==='slow') late.resolve()},()=>{})
  t.after(()=>client.close())
  client.query('slow','sessions')
  await client.sendPrompt('/switch two')
  release()
  await late.promise
  await client.sendPrompt('继续当前会话')
  assert.equal(submittedTo,'two')
})

test('Overview and completion share the same visible sessions in server order', async () => {
  const file = path.join(TMP,'projects.mts')
  fs.copyFileSync(path.join(ROOT,'src/renderer/lib/projects.ts'),file)
  const { activeWorkspace, moveSession, moveProject, saveProject } = await import(pathToFileURL(file).href)
  const map = new Map()
  const storage = {getItem:key=>map.get(key),setItem:(key,value)=>map.set(key,value)}
  const names = ['alpha','beta','archive','trash']
  const sessions = ['b','a','archived','trashed','hidden','other','free'].map(sessionId=>({sessionId,live:true}))
  for (const [id,name] of [['b','beta'],['a','alpha'],['hidden','archive'],['other','trash']]) {
    saveProject(storage,'root',id,name)
  }
  moveProject(storage,'root','archive','archive')
  moveProject(storage,'root','trash','trash')
  moveSession(storage,'root','archived','archive')
  moveSession(storage,'root','trashed','trash')
  const active = activeWorkspace(storage,'root',names,sessions)
  assert.equal(active.projectCount,2)
  assert.deepEqual(active.projectNames,['alpha','beta'])
  assert.equal(active.projectById.get('b'),'beta')
  assert.deepEqual(active.sessions.map(s=>s.sessionId),['b','a','free'])
})

test('文件桌面 · Office 新旧六种格式只传文件本身的字节，超限不读正文', () => {
  const root = fs.mkdtempSync(path.join(TMP,'office-'))
  for (const ext of ['doc','docx','xls','xlsx','ppt','pptx']) {
    const name = '样例.'+ext
    const bytes = Buffer.from('test-'+ext)
    fs.writeFileSync(path.join(root,name),bytes)
    const result = workspace.previewFile(root,name)
    assert.equal(result.kind,ext.length===3 ? ext+'x' : ext)
    assert.deepEqual(Buffer.from(result.officeBytes),bytes)
    assert.equal(result.officeBytes.buffer.byteLength,bytes.length)
    fs.truncateSync(path.join(root,name),50*1024*1024+1)
    assert.equal(workspace.previewFile(root,name).officeBytes,undefined)
  }
})

test('文件桌面 · 建目录/文本、改名和移动不覆盖同名文件，移动后可移回', () => {
  const root = fs.mkdtempSync(path.join(TMP,'move-'))
  const change = req=>workspace.changeWorkspace(root,req,[])
  assert.equal(change({op:'mkdir',dir:'',name:'笔记'}).relPath,'笔记')
  assert.equal(change({op:'mkdir',dir:'',name:'笔记'}).ok,false)
  assert.equal(change({op:'create',dir:'',name:'研究.md'}).ok,true)
  fs.writeFileSync(path.join(root,'研究.md'),'保留')
  assert.equal(change({op:'create',dir:'',name:'研究.md'}).ok,false)
  assert.equal(change({op:'move',path:'研究.md',dir:'笔记'}).relPath,'笔记/研究.md')
  fs.writeFileSync(path.join(root,'研究.md'),'另一份')
  assert.equal(change({op:'move',path:'笔记/研究.md',dir:''}).ok,false)
  assert.equal(change({op:'rename',path:'笔记/研究.md',name:'试验.md'}).relPath,'笔记/试验.md')
  assert.equal(change({op:'move',path:'笔记/试验.md',dir:''}).relPath,'试验.md')
  assert.equal(fs.readFileSync(path.join(root,'试验.md'),'utf8'),'保留')
  assert.equal(fs.readFileSync(path.join(root,'研究.md'),'utf8'),'另一份')
})

test('文件桌面 · 限定相对路径，拒绝链接、设备名、数据根和移动顶层项目', () => {
  const root = fs.mkdtempSync(path.join(TMP,'scope-'))
  const protectedDir = path.join(root,'data')
  fs.mkdirSync(protectedDir)
  fs.mkdirSync(path.join(root,'项目'))
  fs.symlinkSync(TMP,path.join(root,'穿越'),'junction')
  fs.symlinkSync(path.join(root,'项目'),path.join(root,'别名'),'junction')
  const change = req=>workspace.changeWorkspace(root,req,[protectedDir])
  for (const name of ['.', '..', '../a','a/b','NUL.txt','COM1','x:secret','a\\b','尾随.', '.git','',42]) {
    assert.equal(change({op:'mkdir',dir:'',name}).ok,false,String(name))
  }
  for (const dir of ['..',root,'穿越','别名','data','项目/..',null]) {
    assert.equal(change({op:'create',dir,name:'abc.txt'}).ok,false,String(dir))
  }
  assert.equal(change({op:'move',path:'项目',dir:'data'}).ok,false)
  assert.equal(change({op:'rename',path:'项目',name:'其他'}).ok,false)
  assert.equal(change({op:'create',dir:'',name:'test.pdf'}).ok,false)
  assert.equal(change({op:'delete',path:'项目'}).ok,false)
  assert.deepEqual(fs.readdirSync(protectedDir),[])
})

test('文件桌面 · UTF-8 原文保留 BOM 和 CRLF，外部修改后拒绝旧版本保存', () => {
  const root = fs.mkdtempSync(path.join(TMP,'edit-'))
  const file = path.join(root,'数据.json')
  fs.writeFileSync(file,'\ufeff{"n":1}\r\n')
  const result = workspace.previewFile(root,'数据.json')
  assert.ok(result.version)
  assert.equal(result.rawText,'{"n":1}\r\n')
  const save = text=>workspace.changeWorkspace(root,{op:'save',path:'数据.json',version:result.version,text},[])
  assert.equal(save('{"n":2}\n').ok,true)
  assert.equal(fs.readFileSync(file,'utf8'),'\ufeff{"n":2}\r\n')
  fs.writeFileSync(file,'外部更新')
  assert.equal(save('覆盖').ok,false)
  assert.equal(fs.readFileSync(file,'utf8'),'外部更新')
  assert.deepEqual(fs.readdirSync(root),['数据.json'])
})

test('文件桌面 · 二进制、截断、非 UTF-8 和超限的保存请求不写入', () => {
  const root = fs.mkdtempSync(path.join(TMP,'limits-'))
  for (const [name,bytes] of [['a.txt',Buffer.from([0xff])],['b.md',Buffer.from([0])],
    ['c.py',Buffer.alloc(262145,65)],['d.pdf',Buffer.from('file')]]) {
    fs.writeFileSync(path.join(root,name),bytes)
    const result = workspace.previewFile(root,name)
    assert.equal(result.version,undefined)
    assert.equal(workspace.changeWorkspace(root,{op:'save',path:name,text:'x',version:result.version},[]).ok,false)
  }
  fs.writeFileSync(path.join(root,'e.md'),'')
  const {version} = workspace.previewFile(root,'e.md')
  assert.ok(version)
  assert.equal(workspace.changeWorkspace(root,{op:'save',path:'e.md',version,text:'测'.repeat(100000)},[]).ok,false)
  assert.equal(fs.statSync(path.join(root,'e.md')).size,0)
})

test('文件桌面 · 指定根目录的拖入与对话收件箱分开，同名副本自动编号', () => {
  const root = fs.mkdtempSync(path.join(TMP,'import-'))
  const source = path.join(TMP,'导入.txt')
  fs.writeFileSync(source,'原文')
  assert.equal(workspace.stageFiles(root,[source],{targetRelDir:''}).files[0].relPath,'导入.txt')
  assert.equal(workspace.stageFiles(root,[source],{targetRelDir:''}).files[0].relPath,'导入-2.txt')
  assert.match(workspace.stageFiles(root,[source]).files[0].relPath,/^\.voidia-inbox\//)
  fs.symlinkSync(TMP,path.join(root,'link'),'junction')
  assert.equal(workspace.stageFiles(root,[source],{targetRelDir:'link'}).ok,false)
  assert.equal(fs.readFileSync(source,'utf8'),'原文')
})

test('文件桌面 · 草稿可另存到同目录，不允许覆盖、跨目录或写入二进制格式', ()=>{
  const root = fs.mkdtempSync(path.join(TMP,'draft-'))
  const copy = name=>workspace.changeWorkspace(root,{op:'create',dir:'',name,text:'未保存草稿'},[])
  assert.equal(copy('副本.md').ok,true)
  assert.equal(copy('副本.md').ok,false)
  assert.equal(copy('../副本.txt').ok,false)
  assert.equal(copy('副本.xlsx').ok,false)
  assert.equal(fs.readFileSync(path.join(root,'副本.md'),'utf8'),'未保存草稿')
  assert.equal(workspace.changeWorkspace(root,{op:'create',dir:'',name:'大.txt',text:'汉'.repeat(90000)},[]).ok,false)
  assert.deepEqual(fs.readdirSync(root),['副本.md'])
})

test('文件桌面 · 目录不能移入自身、变为一级项目或写入被保护的根，旧链接不跟随', ()=>{
  const root = fs.mkdtempSync(path.join(TMP,'dir-'))
  fs.mkdirSync(path.join(root,'项目','目录','子目录'),{recursive:true})
  const change = dir=>workspace.changeWorkspace(root,{op:'move',path:'项目/目录',dir},[])
  assert.equal(change('项目/目录/子目录').ok,false)
  assert.equal(change('').ok,false)
  const data = path.join(root,'秘密')
  fs.mkdirSync(data)
  const src = path.join(data,'记录.txt')
  fs.writeFileSync(src,'数据')
  for (const [file,dir] of [[src,''],[src,'秘密']]) {
    assert.equal(workspace.stageFiles(root,[file],{targetRelDir:dir,protectedRoots:[data]}).ok,false)
  }
  fs.symlinkSync(data,path.join(root,'别名'),'junction')
  assert.ok(!workspace.listDirectory(root).entries.some(e=>e.name==='别名'))
  assert.ok(!workspace.listDirectory(root,'',{query:'别名'}).entries.length)
})

test('文件桌面 · 冲突撤销不能把路径上的新文件挪走', ()=>{
  const root = fs.mkdtempSync(path.join(TMP,'undo-'))
  fs.mkdirSync(path.join(root,'子目录'))
  const file = path.join(root,'草稿.md')
  fs.writeFileSync(file,'初稿')
  const moved = workspace.changeWorkspace(root,{op:'move',path:'草稿.md',dir:'子目录'},[])
  assert.ok(moved.stamp)
  fs.writeFileSync(path.join(root,moved.relPath),'新版本')
  const result = workspace.changeWorkspace(root,{op:'move',path:moved.relPath,dir:'',stamp:moved.stamp},[])
  assert.equal(result.ok,false)
  assert.equal(fs.existsSync(file),false)
})

test('Owner v2.2 client supports steer, fork, graph, bodies, synthesize, branchId forwarding, and v2.1 degradation', {timeout:5000}, async t => {
  const { connectOwnerV2, encode, lineParser } = await loadModule('owner-v2-client.ts')
  // 1) v2.1 server without dag-fork cleanly returns null from sessionGraph
  const pipe21 = process.platform==='win32' ? '\\\\.\\pipe\\voidia-v21-deg-'+randomUUID() : path.join(TMP,'v21.sock')
  const dir21 = fs.mkdtempSync(path.join(TMP,'v21-'))
  fs.writeFileSync(path.join(dir21,'owner-v2.endpoint'), JSON.stringify({pipe:pipe21}))
  const srv21 = net.createServer(socket=>{
    socket.on('data',lineParser(r=>{
      const reply = data => socket.write(encode({type:'rpc.ok',rpcId:r.rpcId,data}))
      if (r.type==='hello') reply({major:2,minor:1,epoch:1,capabilities:r.capabilities,visibleSessions:['s1']})
      else if (r.type==='subscribe') { reply({}); socket.write(encode({type:'synced',scannedSeq:0})) }
      else if (r.what==='persona') reply({data:{currentSessionId:'s1'}})
      else reply({sessions:[]})
    },line=>assert.fail(line)))
  })
  await new Promise(resolve=>srv21.listen(pipe21,resolve))
  t.after(()=>srv21.close())
  const c21 = await connectOwnerV2(dir21,()=>{},()=>{})
  t.after(()=>c21.close())
  assert.equal(await c21.sessionGraph({sessionId:'s1'}), null)

  // 2) v2.2 server with dag-fork, steer, bodies, synthesize, branchId push
  const pipe22 = process.platform==='win32' ? '\\\\.\\pipe\\voidia-v22-full-'+randomUUID() : path.join(TMP,'v22.sock')
  const dir22 = fs.mkdtempSync(path.join(TMP,'v22-'))
  fs.writeFileSync(path.join(dir22,'owner-v2.endpoint'), JSON.stringify({pipe:pipe22}))
  const seen = []
  const pushed = []
  const srv22 = net.createServer(socket=>{
    socket.on('data',lineParser(r=>{
      seen.push(r)
      const reply = data => socket.write(encode({type:'rpc.ok',rpcId:r.rpcId,data}))
      if (r.type==='hello') reply({major:2,minor:2,epoch:1,capabilities:[...r.capabilities,'dag-fork','bounded-bodies','branch-synthesize'],visibleSessions:['s1']})
      else if (r.type==='subscribe') {
        reply({})
        socket.write(encode({type:'synced',scannedSeq:0}))
        socket.write(encode({type:'event',event:{eventSeq:1,epoch:1,sessionId:'s1',branchId:'branch-a',turnId:'t-live',kind:'turn.started',payload:{}},scannedSeq:1}))
      }
      else if (r.what==='persona') reply({data:{currentSessionId:'s1'}})
      else if (r.type==='snapshot') reply({epoch:1,cursorSeq:0,sessions:[{sessionId:'s1',activeTurnId:'t-live',pendingApprovals:[]}]})
      else if (r.type==='turn.steer') reply({accepted:true,turnId:r.expectedTurnId,mode:'queued-after-tools'})
      else if (r.type==='session.fork') reply({branchId:'branch-a',sourceBranchId:'main',parentSeq:r.atSeq,forkMode:r.mode,duplicate:false})
      else if (r.type==='session.graph') reply({sessionId:'s1',cursorSeq:1,branches:[{branchId:'main'}],nodes:[],edges:[]})
      else if (r.type==='session.bodies') reply({sessionId:'s1',messages:{},cursor:0,nextCursor:null,total:0})
      else if (r.type==='branch.synthesize') reply({seq:9,nodeId:'synth:s1:main:9',sourceBranch:r.sourceBranch,targetBranch:r.targetBranch,duplicate:false})
      else reply({})
    },line=>assert.fail(line)))
  })
  await new Promise(resolve=>srv22.listen(pipe22,resolve))
  t.after(()=>srv22.close())
  const c22 = await connectOwnerV2(dir22,p=>pushed.push(p),()=>{})
  t.after(()=>c22.close())
  const sr = await c22.steer('改用中文')
  assert.equal(sr.mode,'queued-after-tools')
  const fk = await c22.forkSession({sourceBranch:'main',atSeq:3,mode:'readonly-think'})
  assert.equal(fk.branchId,'branch-a')
  const g = await c22.sessionGraph({sessionId:'s1'})
  assert.equal(g.branches[0].branchId,'main')
  const bd = await c22.sessionBodies({selectors:[{branchId:'main',seq:1}]})
  assert.equal(bd.total,0)
  const sy = await c22.synthesizeBranch({sourceBranch:'branch-a',sourceSeqs:[5],targetBranch:'main',summary:'总结'})
  assert.equal(sy.nodeId,'synth:s1:main:9')
  await c22.sendPrompt('branch msg', undefined, true, 'branch-a')
  assert.equal(seen.find(r=>r.type==='turn.submit')?.branch, 'branch-a')
  assert.ok(pushed.some(p=>p.type==='event' && p.kind==='turn.started' && p.branchId==='branch-a'))
})
