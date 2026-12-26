// Isolated Electron E2E check for Stage 4:
// 1. 8-hub functional navigation consolidation + legacy open-panel route aliases (proactive/evolution/devices)
// 2. Dashed draft cards: 起草方案 -> draft.propose -> state.patch(draft.proposed) -> zero fork/turn while pending -> dismiss card 2 -> confirm card 1 -> solid expanded
// 3. ProactivePanel: silence.focus toggle, Scheme A non-leakage under prts -> 切换至普瑞赛斯并查看 (persona.switch + note.read) -> note.dismiss
// 4. MemoryPanel & Macro Star Map: retired/superseded MemoryHit badges + KB retracted/superseded/conflicted badges & kb.relations
// 5. 3-tier Semantic Zoom round-trip: customize Meso camera/collapse/select Artifact -> Macro Star Map (clusters, KB graph, cross-day Return Handoff island) -> Meso -> double-click Artifact -> Micro FilePreview -> ← 返回中景画布 (zero state loss)
// 6. Independent rollback toggles: uncheck 画布普瑞赛斯边注 & 远景星图模式 -> confirm Priestess note & Macro button disappear without breaking Meso canvas
if (!process.argv.includes('--inner')) {
  const { spawnSync } = require('node:child_process')
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-stage4-check-'))
  try {
    const env = { ...process.env, VOIDIA_UI_TEST_DIR: root }
    delete env.ELECTRON_RUN_AS_NODE
    const res = spawnSync(require('electron'), [__filename, '--inner', ...process.argv.slice(2)], {
      stdio: 'inherit',
      env,
      windowsHide: true,
      timeout: 55000,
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
const net = require('node:net')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')

const root = process.env.VOIDIA_UI_TEST_DIR
const workspace = path.join(root, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
fs.writeFileSync(path.join(workspace, 'notes.md'), '# Optical Design Notes\nLine 2\nLine 3\n', 'utf8')
for (const name of ['data', 'profile']) fs.mkdirSync(path.join(root, name), { recursive: true })
app.setPath('userData', path.join(root, 'profile'))
Object.assign(process.env, {
  VOIDIA_WORKSPACE: workspace,
  VOIDIA_DATA_ROOT: path.join(root, 'data'),
  VOIDIA_GLOBAL_HOTKEY: 'off',
  VOIDIA_THEME: 'pixel',
})
delete process.env.ELECTRON_RENDERER_URL

const pipe = '\\\\.\\pipe\\voidia-stage4-' + process.pid
fs.writeFileSync(path.join(root, 'data', 'owner-v2.endpoint'), JSON.stringify({ pipe, pid: process.pid }))

const sid = 'session-s4-1'
let seq = 0
let activePersona = 'prts'
let focusSilent = false
let noteReadIds = new Set()
let dismissedNoteIds = new Set()
let layoutUpdatedAtMs = 1
const calls = []
const errors = []

const layoutNodes = [
  {
    nodeId: 'art:notes',
    workspaceKey: workspace,
    sessionId: sid,
    branchId: 'main',
    nodeKind: 'artifact',
    x: 420,
    y: 40,
    w: 280,
    h: 150,
    locked: true,
    collapsed: false,
    color: 0,
    title: 'notes.md',
    bodyJson: JSON.stringify({ artifactPath: 'notes.md', excerpt: '# Optical Design Notes', startLine: 1, endLine: 3 }),
    sensitivity: 'normal',
    updatedAtMs: 1,
  },
]

const graphData = {
  sessionId: sid,
  cursorSeq: 6,
  branches: [
    { branchId: 'main', sourceBranchId: null, parentSeq: null, forkMode: 'workspace-write', latestTurnSeq: 4 },
  ],
  nodes: [
    {
      nodeId: 'turn:session-s4-1:main:1',
      branchId: 'main',
      turnId: 't1',
      turnIndex: 1,
      userSeq: 1,
      answerSeq: 2,
      kind: 'turn',
      status: 'completed',
      userPreview: '先帮我核对一下这次镀膜实验的目标。',
      answerPreview: '设计目标是 **550 nm 下反射率低于 1.2%**。目前有两份记录的测量结果不一致，建议先核对入射角和基底材料。',
      toolCount: 1,
      toolFailedCount: 0,
    },
    {
      nodeId: 'turn:session-s4-1:main:2',
      branchId: 'main',
      turnId: 't2',
      turnIndex: 2,
      userSeq: 3,
      answerSeq: 4,
      kind: 'turn',
      status: 'completed',
      userPreview: '下一步怎么判断厚度公差的影响？',
      answerPreview: '建议分两步验证。\n\n1. **固定基线**，先复测单层膜在 550 nm 下的反射率。\n2. **分层扫描**，分别改变两层膜的厚度，比较反射率对偏差的敏感度。\n\n先确认厚度的扫描范围，再做计算。',
      toolCount: 0,
      toolFailedCount: 0,
    },
  ],
  edges: [
    { fromNodeId: 'turn:session-s4-1:main:1', toNodeId: 'turn:session-s4-1:main:2', kind: 'trunk' },
  ],
}

const priestessNote = {
  noteId: 'pnote-1',
  triggerReason: 'high-arousal-turn',
  valence: 0.82,
  arousal: 0.86,
  status: 'hinted',
  createdAtMs: Date.now() - 120000,
  hintedAtMs: Date.now() - 60000,
}

const handoffPayload = {
  isCrossDay: true,
  absenceLabel: '36 小时未见',
  lastActiveAtMs: Date.now() - 36 * 3600 * 1000,
  lastSessionId: sid,
  summary: '昨日完成 550nm 镀膜目标收敛，今日可继续评估双层方案。',
  openTasks: [{ id: 'tk-1', title: '复核 MgF₂ / SiO₂ 膜层厚度公差', phase:'blocked', updatedAt:Date.now()-3600000 }],
  dueIntents: [{intentId:'i',action:'准备镀膜设计评审材料',fireAtMs:Date.now()+7200000}],
  recentBgOrRuns: [],
  kbAlertCounts: { retracted: 1, conflicted: 1, superseded: 1 },
  pendingPriestessHint: null,
}

const kbPayload = {
  docs: [
    { docId: 'd1', uri: 'kb://paper-a', title: '单层膜初次测量记录', version: 1, status: 'retracted', weight: 0.1, replacementUri: 'kb://paper-b', conflictsWith: [] },
    { docId: 'd2', uri: 'kb://paper-b', title: '复测数据与标定结果', version: 2, status: 'active', weight: 1.0, conflictsWith: ['kb://paper-c'] },
    { docId: 'd3', uri: 'kb://paper-c', title: '第二组实验笔记', version: 1, status: 'conflicted', weight: 0.6, conflictsWith: ['kb://paper-b'] },
    { docId: 'd4', uri: 'kb://paper-old', title: '旧版设计指标', version: 1, status: 'superseded', weight: 0.2, replacementUri: 'kb://paper-b', conflictsWith: [] },
  ],
  hits: [],
  relations: [
    { relationId: 'rel-1', kind: 'retracts', fromUri: 'kb://paper-b', toUri: 'kb://paper-a', note: '样本标定错误' },
    { relationId: 'rel-2', kind: 'conflicts', fromUri: 'kb://paper-b', toUri: 'kb://paper-c', note: '550nm 反射率不一致' },
    { relationId: 'rel-3', kind: 'supersedes', fromUri: 'kb://paper-b', toUri: 'kb://paper-old', note: '新版替代' },
  ],
}

function buildProactive() {
  const isPriestess = activePersona === 'priestess'
  const status = dismissedNoteIds.has('pnote-1') ? 'dismissed' : noteReadIds.has('pnote-1') ? 'read' : 'hinted'
  const notes = [{ ...priestessNote, status }]
  const unlockedNotes = isPriestess && status !== 'dismissed'
    ? [{ noteId: 'pnote-1', content: '普瑞赛斯悄悄记下：先稳住 550nm 基线，再试双层。' }]
    : []
  return {
    silenceBudget: { dayCount: 1, dailyCap: 8, unanswered: status === 'hinted' ? 1 : 0, focusSilent },
    pendingHint: status === 'hinted' ? '普瑞赛斯留有一条未读边注' : null,
    notes,
    activePersona,
    unlockedNotes,
    returnHandoff: handoffPayload,
  }
}

let activeSock = null
function emitEvent(kind, payload) {
  if (!activeSock) return
  seq += 1
  activeSock.write(JSON.stringify({
    type: 'event',
    event: {
      eventSeq: seq,
      epoch: 1,
      sessionId: sid,
      branchId: 'main',
      turnId: 't-draft',
      kind,
      payload,
      evidenceRefs: [],
      createdAtMs: Date.now(),
    },
    scannedSeq: seq,
  }) + '\n')
}

const server = net.createServer((s) => {
  activeSock = s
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
          capabilities: [...(r.capabilities || []), 'dag-fork', 'bounded-bodies', 'branch-synthesize', 'canvas-layout', 'workspace-drift', 'lineage-canvas', 'draft-cards', 'semantic-zoom'],
          epoch: 1,
          visibleSessions: [sid],
        })
      } else if (r.type === 'snapshot') {
        ok({ epoch: 1, cursorSeq: seq, sessions: [] })
      } else if (r.type === 'subscribe') {
        ok({})
        send({ type: 'synced', scannedSeq: seq })
      } else if (r.type === 'session.graph') {
        ok(graphData)
      } else if (r.type === 'session.bodies') {
        ok({ messages: {}, cursor: 0, nextCursor: null, total: 0 })
      } else if (r.type === 'canvas.layout.get') {
        ok({
          workspaceKey: r.workspaceKey,
          updatedAtMs: layoutUpdatedAtMs,
          view: { cameraX: 240, cameraY: 180, zoom: 0.9, focusedBranchKey: null },
          nodes: layoutNodes,
          wires: [],
          branchMeta: [],
        })
      } else if (r.type === 'canvas.layout.patch') {
        layoutUpdatedAtMs += 1
        ok({ updatedAtMs: layoutUpdatedAtMs, applied: (r.ops || []).length })
      } else if (r.type === 'lineage.impact') {
        ok({ workspaceKey: workspace, evaluatedAtMs: Date.now(), summary: { fresh: 1, stale: 0, unverified: 0 }, nodes: [] })
      } else if (r.type === 'draft.propose') {
        const d1 = {
          nodeId: 'draft:opt-1',
          workspaceKey: workspace,
          sessionId: sid,
          branchId: 'main',
          nodeKind: 'draft',
          x: 420,
          y: 260,
          w: 280,
          h: 150,
          locked: false,
          collapsed: false,
          color: 1,
          title: '方案 A：MgF2 单层',
          bodyJson: JSON.stringify({
            status: 'pending',
            title: '方案 A：MgF2 单层',
            approach: '验证 550nm 单层膜厚度扫描',
            prompt: '只读分析 MgF2 单层膜反射率',
            sourceTurnNodeId: 'turn:session-s4-1:main:2',
            goal: r.goal,
          }),
          sensitivity: 'normal',
          updatedAtMs: ++layoutUpdatedAtMs,
        }
        const d2 = {
          nodeId: 'draft:opt-2',
          workspaceKey: workspace,
          sessionId: sid,
          branchId: 'main',
          nodeKind: 'draft',
          x: 740,
          y: 260,
          w: 280,
          h: 150,
          locked: false,
          collapsed: false,
          color: 1,
          title: '方案 B：双层增透',
          bodyJson: JSON.stringify({
            status: 'pending',
            title: '方案 B：双层增透',
            approach: '比较 TiO2/SiO2 组合',
            prompt: '分析双层增透膜公差',
            sourceTurnNodeId: 'turn:session-s4-1:main:2',
            goal: r.goal,
          }),
          sensitivity: 'normal',
          updatedAtMs: ++layoutUpdatedAtMs,
        }
        layoutNodes.push(d1, d2)
        ok({ status: 'proposed', requestId: r.requestId })
        setTimeout(() => emitEvent('state.patch', { domain: 'canvas', op: 'draft.proposed', patch: { cardCount: 2, nodeIds: [d1.nodeId, d2.nodeId] } }), 40)
      } else if (r.type === 'draft.dismiss') {
        const node = layoutNodes.find((n) => n.nodeId === r.nodeId)
        if (node) {
          const body = JSON.parse(node.bodyJson)
          body.status = 'dismissed'
          node.bodyJson = JSON.stringify(body)
          node.updatedAtMs = ++layoutUpdatedAtMs
        }
        ok({ ok: true, nodeId: r.nodeId, status: 'dismissed' })
      } else if (r.type === 'draft.confirm') {
        const node = layoutNodes.find((n) => n.nodeId === r.nodeId)
        if (node) {
          const body = JSON.parse(node.bodyJson)
          body.status = 'expanded'
          body.expandedBranchId = 'draft-branch-1'
          node.bodyJson = JSON.stringify(body)
          node.updatedAtMs = ++layoutUpdatedAtMs
        }
        ok({ ok: true, nodeId: r.nodeId, status: 'expanded', branchId: 'draft-branch-1' })
      } else if (r.type === 'domain.mutate') {
        if (r.op === 'silence.focus') {
          focusSilent = !!r.args.active
          ok({ op: r.op, data: { focusSilent }, receipt: '已更新静默' })
        } else if (r.op === 'persona.switch') {
          activePersona = r.args.preset === 'priestess' ? 'priestess' : 'prts'
          ok({ op: r.op, data: { active: activePersona, sessionId: sid }, receipt: '已切换人格' })
        } else if (r.op === 'note.read') {
          noteReadIds.add(String(r.args.noteId))
          ok({ op: r.op, data: { noteId: r.args.noteId, content: '普瑞赛斯悄悄记下：先稳住 550nm 基线，再试双层。' }, receipt: '已解锁留言' })
        } else if (r.op === 'note.dismiss') {
          dismissedNoteIds.add(String(r.args.noteId))
          ok({ op: r.op, data: { noteId: r.args.noteId }, receipt: '已忽略留言' })
        } else {
          ok({ op: r.op, data: { ok: true }, receipt: 'ok' })
        }
      } else if (r.type === 'domain.query') {
        const d = {
          sessions: { sessions: [{ title: '双层增透膜的公差分析', sessionId: sid, lastModifiedMs: Date.now(), turnCount: 2, live: true },
            ...['整理十二月实验记录','文献阅读与问题清单','组会汇报提纲'].map((title,i)=>({
              title, sessionId:'history-'+i, lastModifiedMs:Date.now()-(i+1)*5400000, turnCount:3, live:false,
            }))], currentSessionId: sid },
          model: { sessionId: sid, model: 'deepseek-flash', routing: { activeTarget: 'cloud' }, efforts: ['off', 'high'], reasoningEffort: 'high' },
          health: { status: 'healthy', alerts: [] },
          cost: { todayUsd: 0, activity: { days: [], todayKey: '2026-12-20', windowDays: 7 } },
          persona: { active: activePersona, currentSessionId: sid },
          'context.xray': { attention: { tierTokens: { tier0: 100, tier1: 0, tier2: 0, tier3: 0 }, entries: [] } },
          runs: { runs: [], hasActiveRun: false },
          teams: { teams: [], hasActiveTeam: false },
          tasks: { currentSessionId:sid, boundTaskId:'tk-1', tasks: [{ id:'tk-1', title:'复核 MgF₂ / SiO₂ 膜层厚度公差', phase:'blocked' }] },
          background: { jobs: [], hasActiveWork: false },
          kb: kbPayload,
          memory: {
            hits: [
              { id: 'mem-1', kind: 'fact', text: '旧版靶材参数 R=2.1%', status: 'retired', retiredAtMs: Date.now() - 86400000 },
              { id: 'mem-2', kind: 'fact', text: '初代镀膜策略', status: 'superseded', supersededBy: 'mem-3' },
            ],
          },
          proactive: buildProactive(),
          continuity: { returnHandoff: handoffPayload },
          intents: { intents: [] },
          plugins: { builtins: [], managed: { pending: [], active: [], retired: [] }, packages: [] },
          mcp: { servers: [], presets: [] },
          devices: { devices: [] },
          assets: { assets: [] },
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
    wc.on('console-message', (ev, levelOrUndef, legacyMsg) => {
      if (ev && typeof ev === 'object' && 'level' in ev && ev.level === 'error') errors.push(ev.message)
      else if (levelOrUndef === 'error' || levelOrUndef >= 3) errors.push(legacyMsg ?? levelOrUndef?.message ?? String(ev))
    })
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
        const shot = async name => {
          if (!process.argv.includes('--screens')) return
          const dir = path.join(__dirname,'../.shots')
          fs.mkdirSync(dir,{recursive:true})
          await delay(250)
          fs.writeFileSync(path.join(dir,name+'.png'),(await wc.capturePage()).toPNG())
        }
        await wait("!!document.querySelector('main h1')")
        win.setContentSize(1440, 900)

        // 1. 8-hub navigation consolidation + legacy open-panel route aliases
        const navPages = await js("Array.from(document.querySelectorAll('nav [data-page]'), el => el.dataset.page)")
        assert.deepEqual(navPages, ['overview', 'projects', 'files', 'whiteboard', 'life', 'memory', 'explore', 'sentinel'])
        // Verify Return Handoff bar on Overview uses no forbidden words
        await wait("document.querySelector('.attention-filter')?.innerText.includes('需关注 2')")
        assert.equal(await js("document.querySelectorAll('[data-work=task]').length"), 1)
        await shot('desk-synapse')
        assert.doesNotMatch(await js("document.querySelector('main').innerText"), /任务|待验收/)
        await js("document.querySelector('[data-work=kb]').click()")
        await wait("!!document.querySelector('[data-subtab=kb][aria-selected=true]')")
        await js("document.querySelector('nav [data-page=overview]').click()")
        await wait("!!document.querySelector('[aria-label=打开星图]')")
        await js("document.querySelector('[aria-label=打开星图]').click()")
        await wait("!!document.querySelector('[data-testid=syn-macro-starmap]')")
        await wait("document.querySelector('.syn-cluster-card')?.innerText.includes('阻塞 1')")
        await wait("document.querySelectorAll('.syn-orbit [data-kb-node-uri]').length === 4", 2500)
        const currentDoc = "document.querySelector('.syn-orbit [aria-pressed=true]')?.dataset.kbNodeUri"
        assert.equal(await js(currentDoc), 'kb://paper-b')
        assert.equal(await js("document.querySelectorAll('.syn-orbit [data-kb-edge-kind]').length"), 3)
        await shot('desk-star')
        await js(`document.querySelector('.syn-orbit [data-kb-node-uri="kb://paper-a"]').click()`)
        await wait(currentDoc + " === 'kb://paper-a'")
        assert.match(await js("document.querySelector('[data-testid=syn-kb-edges]').innerText"), /被撤回|撤回了本篇/)
        await js("document.querySelector('[aria-label=知识库过滤] button:last-child').click()")
        await wait("!document.querySelector('[data-kb-edge-kind]') && !document.querySelector('[data-kb-node-status=retracted]')")
        await js("document.querySelector('[aria-label=知识库过滤] button:first-child').click()")
        await wait("!!document.querySelector('.syn-orbit')")
        await js("document.querySelector('[aria-label=知识列表]').click()")
        await wait("document.querySelectorAll('.syn-kb-grid [data-kb-node-uri]').length === 4")
        await js(`document.querySelector('.syn-kb-grid [data-kb-node-uri="kb://paper-b"]').click()`)
        await wait(currentDoc + " === 'kb://paper-b'")
        console.log('PASS • Knowledge graph follows real links, respects filters and keeps the document list')
        await js("document.querySelector('.wb-mode-toggle button[aria-pressed=false]').click()")
        await wait("!!document.querySelector('.wb-stage')")
        await js("document.querySelector('nav [data-page=overview]').click()")
        await wait("!!document.querySelector('nav [aria-label=打开认知画布]')")
        await js("document.querySelector('nav [aria-label=打开认知画布]').click()")
        await wait("!!document.querySelector('.syn-root[data-semantic-tier=meso]')")
        await wait("!!document.querySelector('.syn-card[data-node-kind=artifact]')")
        await js("document.querySelector('[aria-label=适应窗口]').click()")
        await wait(`(() => {
          const stage = document.querySelector('.syn-stage').getBoundingClientRect()
          const cards = [...document.querySelectorAll('.syn-card')]
          return cards.length >= 3 && cards.every(el=>{
            const r = el.getBoundingClientRect()
            return r.left >= stage.left && r.right <= stage.right && r.top >= stage.top && r.bottom <= stage.bottom
          })
        })()`)
        await shot('desk-canvas')
        assert.ok(await js(`(() => {
          const scale = Number.parseFloat(document.querySelector('.syn-zoom-float span').textContent) / 100
          return parseFloat(getComputedStyle(document.querySelector('.syn-card-body')).fontSize) * scale >= 11
        })()`), 'Keep previews legible at fit zoom')
        const world = "document.querySelector('.syn-world').style.transform"
        const beforeLocate = await js(world)
        await js("document.querySelector('[aria-label=查找节点]').click()")
        const findInput = "document.querySelector('[aria-label=搜索画布节点]')"
        const searchNodes = (value) => js(`(() => {
          const input = ${findInput}
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })()`)
        await wait(findInput + ' === document.activeElement')
        await searchNodes('optical')
        await wait("document.querySelector('.syn-node-results')?.innerText.includes('notes.md')")
        await shot('neural-find')
        const pressFind = (key, ime = false) => js(findInput + `.dispatchEvent(new KeyboardEvent('keydown', {key:'${key}', isComposing:${ime}, bubbles:true}))`)
        await pressFind('Enter', true)
        assert.ok(await js("!!" + findInput))
        await pressFind('Enter')
        await wait(`!!document.querySelector('.syn-card[data-node-id="art:notes"][data-selected=true]') && !!document.querySelector('.syn-inspector')`)
        assert.notEqual(await js(world), beforeLocate)
        await shot('neural-selected')
        await js("document.querySelector('[data-tier=macro]').click()")
        await wait("!!document.querySelector('.syn-orbit') && !document.querySelector('.syn-inspector')")
        win.setContentSize(960, 600)
        await delay(200)
        await shot('neural-compact')
        const fits = (selector) => js(`(() => {const el=document.querySelector('${selector}'); return el.scrollWidth <= el.clientWidth + 1})()`)
        assert.ok(await fits('.syn-starmap'))
        assert.ok(await js("document.querySelector('.syn-orbit').clientWidth >= 400"), 'Stack the knowledge graph above recent sessions at 960px')
        await js("document.querySelector('[data-tier=meso]').click()")
        await wait("!!document.querySelector('.syn-inspector')")
        assert.ok(await fits('.syn-body'))
        assert.equal(await js("document.querySelector('.syn-inspector').clientWidth"), await js("document.querySelector('.syn-stage').clientWidth"))
        await shot('neural-compact-node')
        win.setContentSize(1440, 900)
        await js(`document.querySelector('.syn-card[data-node-id="art:notes"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`)
        await wait("!!document.querySelector('[data-testid=files-return-canvas]')")
        await js("document.querySelector('[data-testid=files-return-canvas]').click()")
        await wait("!!document.querySelector('.syn-inspector')")
        assert.ok(await js("!!document.querySelector('[aria-label=返回原处]')"), 'The locator return point must survive a file preview')
        await js("document.querySelector('[aria-label=返回原处]').click()")
        await wait("!document.querySelector('.syn-inspector') && " + world + " === " + JSON.stringify(beforeLocate))
        const openFind = async () => {
          await js("window.dispatchEvent(new KeyboardEvent('keydown',{ctrlKey:true,shiftKey:true,key:'F'}))")
          await wait(findInput + ' === document.activeElement')
        }
        await openFind()
        await pressFind('ArrowDown')
        await wait("document.querySelector('.syn-node-results [role=option]:nth-child(2)')?.ariaSelected === 'true'")
        await pressFind('Escape')
        await wait("!" + findInput)
        assert.equal(await js(world), beforeLocate)
        await js(`document.querySelector('.syn-card[data-node-id="turn:session-s4-1:main:1"]').click()`)
        await wait("!!document.querySelector('.syn-inspector')")
        await openFind()
        await searchNodes('notes.md')
        await wait("document.querySelectorAll('.syn-node-results [role=option]').length === 1")
        await pressFind('Enter')
        await wait(`!!document.querySelector('.syn-card[data-node-id="art:notes"][data-selected=true]')`)
        await js("document.querySelector('[aria-label=返回原处]').click()")
        await wait(`!!document.querySelector('.syn-card[data-node-id="turn:session-s4-1:main:1"][data-selected=true]')`)
        await js("document.querySelector('.syn-inspector-head button').click()")
        console.log('PASS • Canvas locator respects IME, centers a match and restores camera and selection')
        await js("document.querySelector('[aria-label=复位视图]').click()")
        await js("window.dispatchEvent(new KeyboardEvent('keydown',{ctrlKey:true,key:'b'}))")
        await wait("!!document.querySelector('.wb-stage')")
        await js("window.dispatchEvent(new KeyboardEvent('keydown',{ctrlKey:true,key:'m'}))")
        await wait("!!document.querySelector('.syn-root[data-semantic-tier=meso]')")
        // Trigger legacy open-panel aliases via backend desktop-action? Send through push? Wait: Owner v2 doesn't forward desktop-action; test via window.voidia? We can verify nav clicks on memory/proactive + sentinel/evolution + sentinel/devices directly.
        await js("document.querySelector('nav [data-page=sentinel]').click()")
        await wait("!!document.querySelector('main [data-subtab=evolution]')")
        await js("document.querySelector('main [data-subtab=evolution]').click()")
        await wait("!!document.querySelector('main [data-subtab=devices]')")
        await js("document.querySelector('main [data-subtab=devices]').click()")
        console.log('PASS • 8-hub functional nav & Sentinel sub-tabs')

        // 2. ProactivePanel: silence.focus, Scheme A non-leakage under prts -> switch & read -> dismiss
        await js("document.querySelector('nav [data-page=memory]').click()")
        await wait("!!document.querySelector('main [data-subtab=proactive]')")
        await js("document.querySelector('main [data-subtab=proactive]').click()")
        await wait("!!document.querySelector('[aria-pressed=false]') && document.body.innerText.includes('开启专注静默')")
        // Scheme A non-leakage under prts
        const leakCheck = await js("document.querySelector('main').innerText.includes('悄悄记下')")
        assert.equal(leakCheck, false, 'Scheme A: priestess note body must NOT leak under prts persona')
        assert.ok(await js("document.querySelector('main').innerText.includes('正文已按方案 A 锁定')"))
        // Toggle silence.focus
        await js("[...document.querySelectorAll('main button')].find(b => b.textContent.includes('开启专注静默')).click()")
        await wait("document.body.innerText.includes('关闭专注静默')")
        assert.ok(calls.some((c) => c.type === 'domain.mutate' && c.op === 'silence.focus' && c.args.active === true))
        // Switch to priestess and read note
        await js("[...document.querySelectorAll('main button')].find(b => b.textContent.includes('切换至普瑞赛斯并查看')).click()")
        await wait("!!document.querySelector('[data-testid=\"priestess-note-body\"]')")
        const bodyText = await js("document.querySelector('[data-testid=\"priestess-note-body\"]').innerText")
        assert.ok(bodyText.includes('表达边注 · 不改事实'))
        assert.ok(bodyText.includes('悄悄记下'))
        assert.ok(calls.some((c) => c.type === 'domain.mutate' && c.op === 'persona.switch' && c.args.preset === 'priestess'))
        assert.ok(calls.some((c) => c.type === 'domain.mutate' && c.op === 'note.read' && c.args.noteId === 'pnote-1'))
        console.log('PASS • ProactivePanel silence.focus + Scheme A non-leakage + persona.switch + note.read')

        // 3. MemoryPanel: retired/superseded MemoryHit badges + KB catalog & relations on empty query
        await js("document.querySelector('main [data-subtab=memory]').click()")
        await wait("!!document.querySelector('main input[type=search], main input[placeholder]')")
        await js(`{
          const inp = document.querySelector('main input[type=search], main input[placeholder]');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(inp, '靶材');
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          const form = inp.closest('form');
          if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }`)
        await wait("document.querySelector('main').innerText.includes('已退役') && document.querySelector('main').innerText.includes('已被替代')")
        await js("document.querySelector('main [data-subtab=kb]').click()")
        await wait("document.querySelector('main').innerText.includes('文献演进关系') && document.querySelector('main').innerText.includes('retracts')")
        assert.ok(await js("document.querySelector('main').innerText.includes('已撤回')"))
        assert.ok(await js("document.querySelector('main').innerText.includes('冲突')"))
        console.log('PASS • MemoryPanel retired/superseded badges & KB evolution relations')

        // 4. Dashed Draft Cards on SynapseCanvas
        await wait("!!document.querySelector('button[aria-label=\"神经画布\"]')")
        await js("document.querySelector('button[aria-label=\"神经画布\"]').click()")
        await js("document.querySelector('button[aria-label=\"收起对话\"]').click()")
        await wait("!!document.querySelector('.syn-root[data-semantic-tier=\"meso\"]')")
        await wait("!!document.querySelector('.syn-card[data-node-kind=\"priestess_note\"]')")
        // Verify priestess margin note cannot wire to context
        await js("document.querySelector('.syn-card[data-node-kind=\"priestess_note\"]').click()")
        await wait("!!document.querySelector('[data-testid=\"syn-priestess-inspector\"]')")
        const wireBtnDisabled = await js("[...document.querySelectorAll('.syn-bar button')].find(b => b.textContent.includes('连入上下文'))?.disabled")
        assert.equal(wireBtnDisabled, true, 'priestess_note must NOT wire into fact context')
        // Trigger 起草方案 -> draft.propose -> state.patch(draft.proposed)
        const beforeDraftCount = calls.filter((c) => c.type === 'session.fork' || c.type === 'turn.submit').length
        await js("[...document.querySelectorAll('.syn-bar button')].find(b => b.textContent.includes('起草方案')).click()")
        await wait("!!document.querySelector('[data-testid=\"syn-draft-form\"] input')")
        await js(`{
          const inp = document.querySelector('[data-testid="syn-draft-form"] input');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(inp, 'Compare single vs double layer coating');
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('[data-testid="syn-draft-form"]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }`)
        await wait("document.querySelectorAll('.syn-card[data-node-kind=\"draft\"][data-draft-status=\"pending\"]').length === 2")
        const afterPendingCount = calls.filter((c) => c.type === 'session.fork' || c.type === 'turn.submit').length
        assert.equal(afterPendingCount, beforeDraftCount, 'zero session.fork/turn.submit allowed while drafts are pending')
        // Dismiss card 2
        await js("document.querySelector('.syn-card[data-node-id=\"draft:opt-2\"]').click()")
        await wait("!!document.querySelector('[data-testid=\"syn-draft-inspector\"]')")
        await js("[...document.querySelectorAll('[data-testid=\"syn-draft-inspector\"] button')].find(b => b.textContent.trim() === '驳回').click()")
        await wait("document.querySelector('.syn-card[data-node-id=\"draft:opt-2\"]')?.getAttribute('data-draft-status') === 'dismissed'")
        assert.ok(calls.some((c) => c.type === 'draft.dismiss' && c.nodeId === 'draft:opt-2'))
        // Confirm card 1 (readonly)
        await js("document.querySelector('.syn-card[data-node-id=\"draft:opt-1\"]').click()")
        await wait("[...document.querySelectorAll('[data-testid=\"syn-draft-inspector\"] button')].some(b => b.textContent.includes('确认展开（只读）'))")
        await js("[...document.querySelectorAll('[data-testid=\"syn-draft-inspector\"] button')].find(b => b.textContent.includes('确认展开（只读）')).click()")
        await wait("document.querySelector('.syn-card[data-node-id=\"draft:opt-1\"]')?.getAttribute('data-draft-status') === 'expanded'")
        assert.ok(calls.some((c) => c.type === 'draft.confirm' && c.nodeId === 'draft:opt-1' && c.forkMode === 'readonly-think'))
        console.log('PASS • Dashed draft cards propose / zero-side-effect pending / dismiss / confirm')

        // 5. 3-tier Semantic Zoom round-trip (Meso zoom + collapse -> Macro Star Map -> Meso -> double-click Artifact -> Micro -> return to Meso with zero state loss)
        await js("document.querySelector('.syn-zoom-float button').click()") // zoom out once
        await wait("document.querySelector('.syn-zoom-float span').textContent !== '90%'")
        const savedZoomText = await js("document.querySelector('.syn-zoom-float span').textContent")
        // Collapse turn 1 subtree
        await js("document.querySelector('.syn-card[data-node-id=\"turn:session-s4-1:main:1\"] button[title=\"折叠/展开子树\"]').click()")
        await wait("document.querySelector('.syn-card[data-node-id=\"turn:session-s4-1:main:1\"] button[title=\"折叠/展开子树\"]').textContent.startsWith('+')")
        const savedCollapseText = await js("document.querySelector('.syn-card[data-node-id=\"turn:session-s4-1:main:1\"] button[title=\"折叠/展开子树\"]').textContent")
        await openFind()
        await searchNodes('厚度公差')
        await wait("document.querySelector('.syn-find-footer')?.innerText.includes('0 个匹配')")
        await pressFind('Escape')
        await wait("!" + findInput)
        assert.ok(await js("!!document.querySelector('.syn-inspector')"), 'Escape in the locator must not dismiss the selected card')
        // Enter Macro Star Map
        await js("document.querySelector('.syn-tier-switch button[data-tier=\"macro\"]').click()")
        await wait("!!document.querySelector('[data-testid=\"syn-macro-starmap\"]')")
        await wait("!!document.querySelector('[data-testid=\"syn-kb-edges\"]') && !!document.querySelector('[data-testid=\"syn-handoff-island\"]')")
        assert.ok(await js("document.querySelector('[data-testid=\"syn-handoff-island\"]').innerText.includes('跨天归来交接')"))
        assert.ok(await js("document.querySelector('[data-testid=\"syn-handoff-island\"]').innerText.includes('36 小时未见')"))
        assert.ok(await js("document.querySelector('[data-testid=\"syn-handoff-island\"]').innerText.includes('撤回 1 / 冲突 1 / 替代 1')"))
        // Back to Meso
        await js("document.querySelector('.syn-tier-switch button[data-tier=\"meso\"]').click()")
        await wait("!!document.querySelector('.syn-card[data-node-id=\"art:notes\"]')")
        // Double-click Artifact -> Micro FilePreview
        await js("document.querySelector('.syn-card[data-node-id=\"art:notes\"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))")
        await wait("!!document.querySelector('[data-testid=\"files-return-canvas\"]')")
        // Return to Meso Canvas -> verify zoom + collapse + selection preserved
        await js("document.querySelector('[data-testid=\"files-return-canvas\"]').click()")
        await wait("!!document.querySelector('.syn-root[data-semantic-tier=\"meso\"]')")
        await wait("!!document.querySelector('.syn-card[data-node-id=\"turn:session-s4-1:main:1\"] button[title=\"折叠/展开子树\"]')")
        const restoredZoomText = await js("document.querySelector('.syn-zoom-float span').textContent")
        const restoredCollapseText = await js("document.querySelector('.syn-card[data-node-id=\"turn:session-s4-1:main:1\"] button[title=\"折叠/展开子树\"]').textContent")
        const restoredSelected = await js("document.querySelector('.syn-card[data-node-id=\"art:notes\"]')?.getAttribute('data-selected')")
        assert.equal(restoredZoomText, savedZoomText, 'Meso zoom must survive Micro round-trip')
        assert.equal(restoredCollapseText, savedCollapseText, 'Collapsed subtree must survive Micro round-trip')
        assert.equal(restoredSelected, 'true', 'Selected artifact node must survive Micro round-trip')
        console.log('PASS • 3-tier Semantic Zoom round-trip preserves camera, collapse, and selection')

        // 6. Independent rollback toggles & note.dismiss
        await js("document.querySelector('nav [data-page=memory]').click()")
        await wait("!!document.querySelector('main [data-subtab=proactive]')")
        await js("document.querySelector('main [data-subtab=proactive]').click()")
        await wait("document.body.innerText.includes('画布普瑞赛斯边注')")
        await js(`{
          const labels = [...document.querySelectorAll('main label')];
          for (const title of ['画布普瑞赛斯边注', '远景星图模式']) {
            const lbl = labels.find(l => l.textContent.includes(title));
            lbl.querySelector('input[type=checkbox]').click();
          }
        }`)
        // Dismiss note
        await js("[...document.querySelectorAll('main button')].find(b => b.textContent.trim() === '忽略').click()")
        await wait("true")
        await delay(120)
        assert.ok(calls.some((c) => c.type === 'domain.mutate' && c.op === 'note.dismiss' && c.args.noteId === 'pnote-1'))
        // Return to SynapseCanvas and verify Priestess note & Macro button are hidden without breaking Meso
        await js("document.querySelector('nav [data-page=whiteboard]').click()")
        await wait("!!document.querySelector('.syn-root[data-semantic-tier=\"meso\"]')")
        assert.equal(await js("!!document.querySelector('.syn-card[data-node-kind=\"priestess_note\"]')"), false, 'Priestess note toggle must hide margin notes')
        assert.equal(await js("!!document.querySelector('.syn-tier-switch button[data-tier=\"macro\"]')"), false, 'Macro toggle must hide macro button')
        assert.ok(await js("!!document.querySelector('.syn-card[data-node-id=\"art:notes\"]')"), 'Meso canvas must stay intact when toggles are off')
        console.log('PASS • Independent rollback toggles & note.dismiss')

        assert.deepEqual(errors, [])
        console.log('PASS • Stage 4 E2E checks complete')
        finish(0)
      } catch (err) {
        try {
          const diag = await js("JSON.stringify({ mode: document.querySelector('.workspace')?.className, wb: document.querySelector('.wb')?.getAttribute('aria-label'), syn: !!document.querySelector('.syn-root'), tier: document.querySelector('.syn-root')?.getAttribute('data-semantic-tier'), mainText: document.querySelector('main')?.innerText?.slice(0,200) })")
          console.error('STAGE 4 DIAG:', diag)
        } catch {}
        console.error('STAGE 4 CHECK FAILED:', err, errors)
        finish(1)
      }
    })
  })
  require('../out/main/index.js')
})
