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
    const res = spawnSync(require('electron'), [__filename, '--inner'], {
      stdio: 'inherit',
      env,
      windowsHide: true,
      timeout: 45000,
    })
    if (res.error) throw res.error
    process.exit(res.status ?? 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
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
let seq = 0
let updatedAtMs = 1
const layoutNodes = []
const layoutWires = []
const calls = []
const errors = []

const graphData = {
  sessionId: sid,
  cursorSeq: 4,
  branches: [{ branchId: 'main', sourceBranchId: null, parentSeq: null, forkMode: 'readonly-think', latestTurnSeq: 3 }],
  nodes: [
    { nodeId: 'turn:session-syn-1:main:1', branchId: 'main', turnId: 't1', turnIndex: 1, userSeq: 1, answerSeq: 2, kind: 'turn', status: 'completed', userPreview: 'Explain cavity drift', answerPreview: 'Thermal drift changes focal length.', toolCount: 2, toolFailedCount: 0 },
    { nodeId: 'turn:session-syn-1:main:3', branchId: 'main', turnId: 't2', turnIndex: 2, userSeq: 3, answerSeq: 4, kind: 'turn', status: 'completed', userPreview: 'Check 532nm coating', answerPreview: 'R < 0.2% verified.', toolCount: 0, toolFailedCount: 0 },
  ],
  edges: [
    { fromNodeId: 'turn:session-syn-1:main:1', toNodeId: 'turn:session-syn-1:main:3', kind: 'trunk' },
  ],
}

const server = net.createServer((s) => {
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
        ok({ messages: { 'main:1': { userText: 'Explain cavity drift', answerText: 'Thermal drift full body.' }, 'main:3': { userText: 'Check 532nm coating', answerText: 'R < 0.2% full body.' } }, cursor: 0, nextCursor: null, total: 2 })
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
      } else if (r.type === 'domain.query') {
        const d = {
          sessions: { sessions: [{ title: 'Optics DAG', sessionId: sid, lastModifiedMs: Date.now(), turnCount: 2, live: true }], currentSessionId: sid },
          model: { sessionId: sid, model: 'deepseek-flash', routing: { activeTarget: 'cloud' }, efforts: ['off', 'high'], reasoningEffort: 'high' },
          health: { status: 'healthy', alerts: [] },
          cost: { todayUsd: 0, activity: { days: [], todayKey: '2026-12-20', windowDays: 7 } },
          persona: { active: 'voidia', currentSessionId: sid },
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
          proactive: { notes: [] },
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
    wc.on('console-message', (_ev, level, msg) => { if (level >= 3) errors.push(msg) })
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
        await wait("!!document.querySelector('button[aria-label=\"神经画布\"]')")
        // Type unsent draft in linear composer, switch via button / Ctrl+M to Synapse Canvas, verify draft preserved
        await wait("!!document.querySelector('.composer textarea')")
        await js(`{
          const ta = document.querySelector('.composer textarea');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(ta, 'UNSENT-DRAFT-PRESERVED');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }`)
        await js("document.querySelector('button[aria-label=\"神经画布\"]').click()")
        await wait("document.querySelectorAll('.syn-card').length >= 2")
        assert.equal(await js("document.querySelector('.composer textarea').value"), 'UNSENT-DRAFT-PRESERVED')
        console.log('PASS • Dual-mode switch to Synapse Canvas preserves unsent draft')

        // Verify dropped wire ID from context.xray shows in token bar
        await wait("document.querySelector('[data-testid=\"syn-token-bar\"]')?.textContent.includes('dropped-demo')")
        console.log('PASS • Token bar surfaces dropped wire ID from context.xray')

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
