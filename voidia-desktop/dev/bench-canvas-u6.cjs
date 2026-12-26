// Isolated Electron U6 benchmark: 300 & 1,000 synthetic nodes (Spec §3 U6).
// Hard-fails (exit 1) if DOM caps, hidden release, extra memory (<180 MiB), or drag p95 (<=20 ms) fail.
if (!process.argv.includes('--inner')) {
  const { spawnSync } = require('node:child_process')
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-bench-u6-'))
  try {
    const env = { ...process.env, VOIDIA_UI_TEST_DIR: root }
    delete env.ELECTRON_RUN_AS_NODE
    const res = spawnSync(
      require('electron'),
      [__filename, '--inner', '--voidia-canvas-bench', '--js-flags=--expose-gc', '--enable-precise-memory-info'],
      { stdio: 'inherit', env, windowsHide: true, timeout: 60000 },
    )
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

const pipe = '\\\\.\\pipe\\voidia-u6-' + process.pid
fs.writeFileSync(path.join(root, 'data', 'owner-v2.endpoint'), JSON.stringify({ pipe, pid: process.pid }))
const sid = 'session-u6'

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
      const send = (m) => s.write(JSON.stringify(m) + '\n')
      const ok = (data) => send({ type: 'rpc.ok', rpcId: r.rpcId, data })
      if (r.type === 'hello') ok({ major: 2, minor: 2, capabilities: [...(r.capabilities || []), 'canvas-layout'], epoch: 1, visibleSessions: [sid] })
      else if (r.type === 'snapshot') ok({ epoch: 1, cursorSeq: 0, sessions: [] })
      else if (r.type === 'subscribe') { ok({}); send({ type: 'synced', scannedSeq: 0 }) }
      else if (r.type === 'session.graph') ok({ sessionId: sid, branches: [{ branchId: 'main', sourceBranchId: null, parentSeq: null, latestTurnSeq: 1 }], nodes: [], edges: [] })
      else if (r.type === 'canvas.layout.get') ok({ workspaceKey: r.workspaceKey, updatedAtMs: 1, view: null, nodes: [], wires: [], branchMeta: [] })
      else if (r.type === 'domain.query') {
        const d = {
          sessions: { sessions: [{ title: 'U6 Bench', sessionId: sid, lastModifiedMs: Date.now(), turnCount: 0, live: true }], currentSessionId: sid },
          model: { sessionId: sid, model: 'deepseek-flash', routing: { activeTarget: 'cloud' }, efforts: ['off'], reasoningEffort: 'off' },
          health: { status: 'healthy', alerts: [] },
          cost: { todayUsd: 0, activity: { days: [], todayKey: '2026-12-20', windowDays: 7 } },
          persona: { active: 'prts', currentSessionId: sid },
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
      } else ok({ data: {} })
    }
  })
})

function buildGraph(count) {
  const branches = []
  const lanes = 6
  for (let b = 0; b < lanes; b++) {
    branches.push({
      branchId: b === 0 ? 'main' : `b${b}`,
      sourceBranchId: b === 0 ? null : 'main',
      parentSeq: b === 0 ? null : b * 2,
      latestTurnSeq: count,
    })
  }
  const nodes = []
  const edges = []
  const lastByBranch = new Map()
  for (let i = 1; i <= count; i++) {
    const branchId = branches[i % lanes].branchId
    const nodeId = `turn:u6:${branchId}:${i}`
    nodes.push({
      nodeId,
      branchId,
      userSeq: i,
      answerSeq: i,
      kind: 'turn',
      status: 'completed',
      userPreview: `Question #${i} testing optical tolerance`,
      answerPreview: `Response #${i} with bounded preview text.`,
      toolCount: i % 5 === 0 ? 2 : 0,
      toolFailedCount: 0,
    })
    const prev = lastByBranch.get(branchId)
    if (prev) edges.push({ fromNodeId: prev, toNodeId: nodeId, kind: 'trunk' })
    lastByBranch.set(branchId, nodeId)
  }
  return { sessionId: sid, branches, nodes, edges }
}

function rendererWorkingSetMiB() {
  const m = app.getAppMetrics().find((x) => x.type === 'Tab')
  return m?.memory?.workingSetSize ? m.memory.workingSetSize / 1024 : 0
}

function finish(code) {
  try { server.close() } catch { /* ignore */ }
  app.exit(code)
}

server.listen(pipe, () => {
  app.once('browser-window-created', (_e, win) => {
    const wc = win.webContents
    const js = (code) => wc.executeJavaScript(code, true)
    const wait = async (expr, ms = 12000) => {
      const start = Date.now()
      while (Date.now() - start < ms) {
        if (await js(expr)) return
        await delay(40)
      }
      throw new Error('wait timeout: ' + expr)
    }

    wc.once('did-finish-load', async () => {
      try {
        await wait("!!document.querySelector('button[aria-label=\"神经画布\"]')")
        await js("document.querySelector('button[aria-label=\"神经画布\"]').click()")
        await wait("!!window.__voidiaCanvasBench")
        await delay(200)

        const baseHeap = await js("(window.gc?.(), performance.memory.usedJSHeapSize)")
        const baseRssMiB = rendererWorkingSetMiB()

        const results = {}
        for (const count of [300, 1000]) {
          const graph = buildGraph(count)
          await js(`window.__voidiaCanvasBench.injectGraph(${JSON.stringify(graph)}); window.__voidiaCanvasBench.setCamera({ x: 800, y: 1200, zoom: 1.0 })`)
          await delay(350)
          const detailStats = await js('window.__voidiaCanvasBench.getStats()')

          const heapMiB = (await js('(window.gc?.(), performance.memory.usedJSHeapSize)') - baseHeap) / (1024 * 1024)
          const rssExtraMiB = rendererWorkingSetMiB() - baseRssMiB

          await js('window.__voidiaCanvasBench.setCamera({ x: 1000, y: 3000, zoom: 0.38 })')
          await delay(350)
          const overviewStats = await js('window.__voidiaCanvasBench.getStats()')

          // 60-step pan drag frame time measurement at zoom 1.0
          await js('window.__voidiaCanvasBench.setCamera({ x: 600, y: 600, zoom: 1.0 })')
          await delay(200)
          const frameIntervals = await js(`new Promise((resolve) => {
            const deltas = [];
            let i = 0;
            let last = performance.now();
            function step(now) {
              deltas.push(now - last);
              last = now;
              i++;
              window.__voidiaCanvasBench.setCamera({ x: 600 + i * 18, y: 600 + i * 12, zoom: 1.0 });
              if (i >= 60) { resolve(deltas.slice(1)); return; }
              requestAnimationFrame(step);
            }
            requestAnimationFrame(step);
          })`)
          const sorted = [...frameIntervals].sort((a, b) => a - b)
          const p50 = sorted[Math.floor(sorted.length * 0.5)]
          const p95 = sorted[Math.floor(sorted.length * 0.95)]

          results[count] = {
            detailDomCards: detailStats.mountedCards,
            overviewDomCards: overviewStats.mountedCards,
            overviewMode: overviewStats.mode,
            extraJsHeapMiB: Number(heapMiB.toFixed(2)),
            extraRendererRssMiB: Number(rssExtraMiB.toFixed(2)),
            dragP50Ms: Number(p50.toFixed(2)),
            dragP95Ms: Number(p95.toFixed(2)),
          }
        }

        // Search across the layout after timing, without mounting every card or reading turn bodies.
        const target = '.syn-card[data-node-id="turn:u6:b4:1000"]'
        if (await js(`!!document.querySelector('${target}')`)) throw new Error('Target should start off screen')
        const initialTransform = await js("document.querySelector('.syn-world').style.transform")
        await js("document.querySelector('[aria-label=查找节点]').click()")
        await wait("document.querySelectorAll('.syn-node-results [role=option]').length === 24")
        await js(`(() => {
          const input = document.querySelector('[aria-label=搜索画布节点]')
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Question #1000')
          input.dispatchEvent(new Event('input', {bubbles: true}))
        })()`)
        await wait("document.querySelectorAll('.syn-node-results [role=option]').length === 1")
        await js("document.querySelector('.syn-node-results [role=option]').click()")
        await wait(`document.querySelector('${target}')?.dataset.selected === 'true'`)
        await wait(`(() => {
          const r = document.querySelector('${target}').getBoundingClientRect()
          const s = document.querySelector('.syn-stage').getBoundingClientRect()
          return Math.abs(r.left + r.width/2 - s.left - s.width/2) < 2 && Math.abs(r.top + r.height/2 - s.top - s.height/2) < 2
        })()`)
        await js("document.querySelector('[aria-label=返回原处]').click()")
        await wait("document.querySelector('.syn-world').style.transform === " + JSON.stringify(initialTransform))
        console.log('PASS • Locating the offscreen 1000th node and returning preserves viewport culling')

        // Hidden tab DOM release check
        await js("document.querySelector('nav [data-page=overview]').click()")
        await delay(200)
        const hiddenDomCards = await js("document.querySelectorAll('.syn-card').length")

        const report = { results, hiddenDomCards }
        console.log('[U6-BENCH]', JSON.stringify(report, null, 2))

        const failures = []
        if (results[300].detailDomCards > 80) failures.push(`300 detail DOM ${results[300].detailDomCards} > 80`)
        if (results[1000].detailDomCards > 80) failures.push(`1000 detail DOM ${results[1000].detailDomCards} > 80`)
        if (results[300].overviewDomCards > 320) failures.push(`300 overview DOM ${results[300].overviewDomCards} > 320`)
        if (results[1000].overviewDomCards > 320) failures.push(`1000 overview DOM ${results[1000].overviewDomCards} > 320`)
        if (hiddenDomCards !== 0) failures.push(`hidden DOM ${hiddenDomCards} !== 0`)
        if (results[300].extraRendererRssMiB >= 180) failures.push(`300 extra RSS ${results[300].extraRendererRssMiB} MiB >= 180 MiB`)
        if (results[300].dragP95Ms > 20) failures.push(`300 drag p95 ${results[300].dragP95Ms}ms > 20ms`)
        if (results[1000].dragP95Ms > 20) failures.push(`1000 drag p95 ${results[1000].dragP95Ms}ms > 20ms`)

        if (failures.length > 0) {
          console.error('U6 BENCHMARK FAILED:', failures.join('; '))
          finish(1)
          return
        }
        console.log('PASS • U6 benchmark thresholds met')
        finish(0)
      } catch (err) {
        console.error('U6 BENCHMARK ERROR:', err)
        finish(1)
      }
    })
  })
  require('../out/main/index.js')
})
