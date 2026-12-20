import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-canvas-eng-'))
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } })

const copyMts = (rel, name, rewrites = []) => {
  let src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
  for (const [from, to] of rewrites) src = src.replaceAll(from, to)
  fs.writeFileSync(path.join(TMP, name), src)
}

copyMts('src/renderer/lib/canvasCache.ts', 'canvasCache.mts')
copyMts('src/renderer/lib/semanticZoom.ts', 'semanticZoom.mts')
copyMts('src/renderer/lib/canvasLayout.ts', 'canvasLayout.mts', [
  ['./canvasCache.ts', './canvasCache.mts'],
  ['./semanticZoom.ts', './semanticZoom.mts'],
])
copyMts('src/renderer/lib/canvasGestures.ts', 'canvasGestures.mts')
copyMts('src/renderer/lib/whiteboard.ts', 'whiteboard.mts')
copyMts('src/renderer/lib/boardImporter.ts', 'boardImporter.mts', [['./whiteboard.ts', './whiteboard.mts']])

const {
  MACRO_ENTER_ZOOM,
  MACRO_EXIT_ZOOM,
  createInitialSemanticZoomState,
  fitCanvas,
  resolveSemanticTierTransition,
  semanticZoomReducer,
  computeStarMapLayout,
  projectPriestessMarginNotes,
} = await import(pathToFileURL(path.join(TMP, 'semanticZoom.mts')).href)

const {
  RegionIndex,
  ByteLru,
  BodyLoader,
  BODY_CACHE_MAX_BYTES,
  MARKDOWN_CACHE_MAX_BYTES,
} = await import(pathToFileURL(path.join(TMP, 'canvasCache.mts')).href)
const {
  computeGlobalLayout,
  filterVisibleSubtree,
  selectViewportNodes,
  planChunkedMount,
  computeActiveContextHalo,
  MAX_DETAIL_DOM_NODES,
  MAX_OVERVIEW_DOM_NODES,
} = await import(pathToFileURL(path.join(TMP, 'canvasLayout.mts')).href)
const {
  DRAG_THRESHOLD_PX,
  exceededDragThreshold,
  shouldStartCardDrag,
  decideWheelAction,
  shouldHandleCardClick,
  decidePointerEndAction,
  popEscapeLayer,
} = await import(pathToFileURL(path.join(TMP, 'canvasGestures.mts')).href)
const { convertLegacyBoardsToPatchOps } = await import(pathToFileURL(path.join(TMP, 'boardImporter.mts')).href)

test('RegionIndex handles 1000 nodes insert/update/delete/query and overlap detection', () => {
  const idx = new RegionIndex(1024)
  for (let i = 0; i < 1000; i++) {
    idx.set(`n${i}`, { x: (i % 20) * 350, y: Math.floor(i / 20) * 300, w: 300, h: 190 })
  }
  assert.equal(idx.size, 1000)
  const hits = idx.query({ x: 0, y: 0, w: 700, h: 600 })
  assert.ok(hits.includes('n0'))
  assert.ok(hits.includes('n1'))
  assert.ok(!hits.includes('n999'))
  idx.delete('n0')
  assert.ok(!idx.query({ x: 0, y: 0, w: 100, h: 100 }).includes('n0'))
  const overlaps = idx.findOverlaps({ x: 350, y: 0, w: 200, h: 100 }, 'n1')
  assert.equal(overlaps.length, 0)
})

test('ByteLru enforces byte budgets and refreshes LRU order', () => {
  assert.equal(BODY_CACHE_MAX_BYTES, 16 * 1024 * 1024)
  assert.equal(MARKDOWN_CACHE_MAX_BYTES, 4 * 1024 * 1024)
  const lru = new ByteLru(100, (v) => v.length)
  lru.set('a', '1'.repeat(40))
  lru.set('b', '2'.repeat(40))
  assert.equal(lru.bytes, 80)
  // Touch 'a' so 'b' becomes oldest
  assert.ok(lru.get('a'))
  lru.set('c', '3'.repeat(40))
  assert.equal(lru.has('a'), true)
  assert.equal(lru.has('b'), false)
  assert.equal(lru.has('c'), true)
  assert.equal(lru.bytes, 80)
})

test('BodyLoader prioritizes P0 over P1, guards retry loops, and aborts on pause', async () => {
  const calls = []
  let failOnce = true
  const cache = new ByteLru(1024 * 1024, (v) => JSON.stringify(v).length)
  const loader = new BodyLoader({
    cache,
    maxConcurrent: 1,
    batchSize: 2,
    fetchBatch: async (items, signal) => {
      calls.push(items.map((i) => `${i.branchId}:${i.seq}`))
      if (signal.aborted) throw new Error('aborted')
      if (failOnce && items[0].seq === 99) {
        failOnce = false
        throw new Error('boom')
      }
      const out = {}
      for (const it of items) out[`${it.branchId}:${it.seq}`] = { userText: `u${it.seq}` }
      return out
    },
  })

  loader.enqueue([
    { key: 'main:1', branchId: 'main', seq: 1, priority: 1 },
    { key: 'main:2', branchId: 'main', seq: 2, priority: 1 },
    { key: 'main:3', branchId: 'main', seq: 3, priority: 0 },
  ])
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(cache.has('main:3'), true)
  assert.equal(cache.has('main:1'), true)

  // Failed request must not infinite-loop on repeated enqueue
  loader.enqueue([{ key: 'main:99', branchId: 'main', seq: 99, priority: 0 }])
  await new Promise((r) => setTimeout(r, 20))
  const afterFail = calls.length
  loader.enqueue([{ key: 'main:99', branchId: 'main', seq: 99, priority: 0 }])
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(calls.length, afterFail)
  assert.equal(loader.hasFailed('main:99'), true)

  // Explicit retry clears failure
  loader.retry({ key: 'main:99', branchId: 'main', seq: 99, priority: 0 })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(cache.has('main:99'), true)

  // Pause cancels queued work immediately
  loader.pause()
  assert.equal(loader.isPaused, true)
  assert.equal(loader.pendingCount, 0)
})

test('computeGlobalLayout + filterVisibleSubtree preserve world coords and survive cycles', () => {
  const graph = {
    sessionId: 's1',
    branches: [
      { branchId: 'main', sourceBranchId: null, parentSeq: null },
      { branchId: 'alt', sourceBranchId: 'main', parentSeq: 2 },
    ],
    nodes: [
      { nodeId: 't1', branchId: 'main', userSeq: 1, userPreview: 'q1' },
      { nodeId: 't2', branchId: 'main', userSeq: 2, userPreview: 'q2' },
      { nodeId: 't3', branchId: 'main', userSeq: 3, userPreview: 'q3' },
      { nodeId: 'a1', branchId: 'alt', userSeq: 4, userPreview: 'alt1' },
      { nodeId: 'a2', branchId: 'alt', userSeq: 5, userPreview: 'alt2' },
    ],
    edges: [
      { fromNodeId: 't1', toNodeId: 't2', kind: 'trunk' },
      { fromNodeId: 't2', toNodeId: 't3', kind: 'trunk' },
      { fromNodeId: 't2', toNodeId: 'a1', kind: 'fork' },
      { fromNodeId: 'a1', toNodeId: 'a2', kind: 'trunk' },
      // Cycle via fork edge to verify cycle-safe DFS
      { fromNodeId: 'a2', toNodeId: 'a1', kind: 'fork' },
    ],
  }
  const layout = computeGlobalLayout(graph, [])
  const beforeCoords = new Map(layout.nodes.map((n) => [n.nodeId, `${n.x},${n.y}`]))

  const focused = filterVisibleSubtree(layout, { focusedBranchId: 'alt' })
  assert.equal(focused.visibleNodeIds.has('t1'), true)
  assert.equal(focused.visibleNodeIds.has('t2'), true)
  assert.equal(focused.visibleNodeIds.has('t3'), false)
  assert.equal(focused.visibleNodeIds.has('a1'), true)
  for (const n of focused.visibleNodes) {
    assert.equal(`${n.x},${n.y}`, beforeCoords.get(n.nodeId))
  }

  const collapsed = filterVisibleSubtree(layout, { collapsedNodeIds: new Set(['t2']) })
  assert.equal(collapsed.visibleNodeIds.has('t2'), true)
  assert.equal(collapsed.visibleNodeIds.has('t3'), false)
  assert.equal(collapsed.visibleNodeIds.has('a1'), false)
  assert.equal(collapsed.hiddenDescendantCount.get('t2'), 3)
})

test('selectViewportNodes enforces 80 detail / 320 overview caps and planChunkedMount honors budget', () => {
  const nodes = Array.from({ length: 500 }, (_, i) => ({
    nodeId: `n${i}`,
    nodeKind: 'turn',
    branchId: 'main',
    x: (i % 20) * 320,
    y: Math.floor(i / 20) * 220,
    w: 300,
    h: 190,
    locked: false,
    collapsed: false,
    color: 0,
    title: null,
    bodyJson: null,
    sensitivity: 'normal',
  }))
  const idx = new RegionIndex()
  for (const n of nodes) idx.set(n.nodeId, n)
  const hugeVp = { x: -1000, y: -1000, w: 20000, h: 20000 }

  const detail = selectViewportNodes(nodes, idx, hugeVp, 1.0, new Set(['n499']))
  assert.equal(detail.mode, 'detail')
  assert.equal(detail.nodes.length, MAX_DETAIL_DOM_NODES)
  assert.ok(detail.nodes.some((n) => n.nodeId === 'n499'))

  const overview = selectViewportNodes(nodes, idx, hugeVp, 0.4)
  assert.equal(overview.mode, 'overview')
  assert.equal(overview.nodes.length, MAX_OVERVIEW_DOM_NODES)

  let fakeNow = 0
  const plan = planChunkedMount(['a', 'b', 'c', 'd'], new Set(), 0, 6, () => {
    fakeNow += 4
    return fakeNow
  })
  assert.equal(plan.toMount.length, 2)
  assert.deepEqual(plan.remaining, ['c', 'd'])
})

test('canvasGestures enforces all 5 conflict rules and Escape close stack', () => {
  assert.equal(DRAG_THRESHOLD_PX, 5)
  assert.equal(exceededDragThreshold(10, 10, 13, 13), false)
  assert.equal(exceededDragThreshold(10, 10, 15, 10), true)
  assert.equal(shouldStartCardDrag({ targetInSelectableBody: true, button: 0 }), false)
  assert.equal(shouldStartCardDrag({ targetInSelectableBody: false, button: 2 }), false)
  assert.equal(shouldStartCardDrag({ targetInSelectableBody: false, button: 0 }), true)
  assert.equal(decideWheelAction({ ctrlKey: false, metaKey: false, targetCanScrollVertically: true, deltaY: 20, scrollTop: 0, scrollHeight: 400, clientHeight: 150 }), 'native-scroll')
  assert.equal(decideWheelAction({ ctrlKey: true, metaKey: false, targetCanScrollVertically: true, deltaY: 20, scrollTop: 0, scrollHeight: 400, clientHeight: 150 }), 'zoom')
  assert.equal(shouldHandleCardClick({ detail: 2, dragged: false }), false)
  assert.equal(shouldHandleCardClick({ detail: 1, dragged: true }), false)
  assert.equal(shouldHandleCardClick({ detail: 1, dragged: false }), true)
  assert.equal(decidePointerEndAction('pointercancel', 'drag-card'), 'commit')
  assert.equal(decidePointerEndAction('blur', 'wire'), 'cancel')
  assert.equal(popEscapeLayer({ wiring: true, contextMenu: true, inspector: true, selection: true, focusBranch: true }), 'wiring')
  assert.equal(popEscapeLayer({ wiring: false, contextMenu: false, inspector: true, selection: true, focusBranch: true }), 'inspector')
  assert.equal(popEscapeLayer({ wiring: false, contextMenu: false, inspector: false, selection: false, focusBranch: true }), 'focusBranch')
})

test('computeActiveContextHalo highlights ancestor path + active wires and exposes dropped wires', () => {
  const graph = {
    sessionId: 's1',
    nodes: [
      { nodeId: 't1', branchId: 'main', userSeq: 1 },
      { nodeId: 't2', branchId: 'main', userSeq: 2 },
    ],
    edges: [{ fromNodeId: 't1', toNodeId: 't2', kind: 'trunk' }],
  }
  const wires = [
    { wireId: 'w-keep', fromNodeId: 'note:1', toNodeId: 't2', wireKind: 'context-ref', enabled: true },
    { wireId: 'w-drop', fromNodeId: 'note:2', toNodeId: 't2', wireKind: 'context-ref', enabled: true },
    { wireId: 'w-vis', fromNodeId: 'note:3', toNodeId: 't2', wireKind: 'visual-only', enabled: true },
  ]
  const xray = {
    attention: {
      tierTokens: { tier0: 100, tier1: 50, tier2: 200, tier3: 40 },
      entries: [
        { id: 'canvas-wire-w-keep', chain: 'canvas-wires', tier: 3, tokens: 30, kept: true },
        { id: 'wire:w-drop', chain: 'canvas-wires', tier: 3, tokens: 500, kept: false, dropReason: 'wire-budget' },
        { id: 'mem-1', chain: 'memory', tier: 3, tokens: 10, kept: true },
      ],
    },
  }
  const halo = computeActiveContextHalo('t2', graph, wires, xray)
  assert.ok(halo.ancestorNodeIds.has('t1'))
  assert.ok(halo.ancestorNodeIds.has('t2'))
  assert.ok(halo.activeWireIds.has('w-keep'))
  assert.ok(!halo.activeWireIds.has('w-drop'))
  assert.ok(!halo.activeWireIds.has('w-vis'))
  assert.ok(halo.droppedWireIds.has('w-drop'))
  assert.ok(halo.activeSourceNodeIds.has('note:1'))
  assert.equal(halo.tokenBreakdown.wires, 30)
  assert.equal(halo.tokenBreakdown.memory, 10)
  assert.equal(halo.tokenBreakdown.total, 390)
})

test('convertLegacyBoardsToPatchOps maps notes/links/strokes deterministically as visual-only', () => {
  const boards = [{
    version: 1,
    id: 'b1',
    name: 'Legacy Board',
    view: { x: 0, y: 0, zoom: 1 },
    scene: {
      notes: [
        { id: 'n1', x: 10, y: 20, h: 116, text: 'First line\nSecond line', color: 0 },
        { id: 'n2', x: 300, y: 20, h: 116, text: 'Note 2', color: 1 },
      ],
      links: [
        { id: 'l1', from: 'n1', to: 'n2' },
        { id: 'self', from: 'n1', to: 'n1' },
      ],
      strokes: [{ id: 's1', color: 1, points: [{ x: 5, y: 5 }, { x: 50, y: 60 }] }],
    },
  }]
  const ops = convertLegacyBoardsToPatchOps(boards, 'ws-1')
  assert.equal(ops.filter((o) => o.op === 'node.upsert').length, 3)
  const wires = ops.filter((o) => o.op === 'wire.upsert')
  assert.equal(wires.length, 1)
  assert.equal(wires[0].wire.wireKind, 'visual-only')
  assert.equal(wires[0].wire.fromNodeId, 'note:legacy:b1:n1')
  // Deterministic idempotency
  assert.deepEqual(convertLegacyBoardsToPatchOps(boards, 'ws-1'), ops)
})

test('computeGlobalLayout projects exploration branches, <=5-line tombstones, teams, and stale lineage flags without moving locked nodes', () => {
  const graph = {
    sessionId: 's1',
    branches: [{ branchId: 'main', sourceBranchId: null, parentSeq: null, forkMode: 'workspace-write', latestTurnSeq: 1 }],
    nodes: [{ nodeId: 'turn:s1:main:1', branchId: 'main', userSeq: 1, status: 'completed', userPreview: 'Hi' }],
    edges: [],
  }
  const persisted = [
    {
      nodeId: 'art:metrics',
      nodeKind: 'artifact',
      branchId: 'main',
      x: 120,
      y: 260,
      w: 300,
      h: 160,
      locked: true,
      collapsed: false,
      title: 'metrics.json',
      bodyJson: JSON.stringify({ artifactPath: 'metrics.json' }),
      sensitivity: 'normal',
    },
  ]
  const extras = {
    runs: [{
      run: { runId: 'run-1' },
      branches: [{ branchId: 'b-active', status: 'running', angle: 'Sweep focal length' }],
      tombstones: [{
        tombstoneId: 'tb-1',
        branchId: 'b-fail',
        outcome: 'dead_end',
        summary: 'l1\nl2\nl3\nl4\nl5\nl6-truncated',
        falsificationCriterion: 'RMSE > 0.5',
      }],
      boardEntries: [{
        entryId: 'be-1',
        seq: 1,
        kind: 'finding',
        title: 'Peak transmittance found',
        content: '98.4% at 550nm',
        sourceTrust: 'local',
      }],
    }],
    teams: [{ teamId: 'team-1', status: 'running', members: [{ memberId: 'm1' }], boardCount: 2, boardEntries: [] }],
    lineageByNodeId: {
      'art:metrics': {
        nodeId: 'art:metrics',
        freshness: 'stale',
        stale: true,
        direct: true,
        rootCauses: [{ kind: 'file-modified', path: 'metrics.json' }],
      },
    },
  }
  const layout = computeGlobalLayout(graph, persisted, extras)
  const art = layout.byId.get('art:metrics')
  assert.equal(art.x, 120)
  assert.equal(art.y, 260)
  assert.equal(art.locked, true)
  assert.equal(art.lineage?.stale, true)

  const expBranch = layout.byId.get('exp:run-1:b-active')
  assert.ok(expBranch)
  assert.equal(expBranch.explorationMeta?.kind, 'branch')

  const tomb = layout.byId.get('tomb:run-1:tb-1')
  assert.ok(tomb)
  assert.equal(tomb.explorationMeta?.kind, 'tombstone')
  assert.deepEqual(tomb.explorationMeta?.summaryLines, ['l1', 'l2', 'l3', 'l4', 'l5'])

  const board = layout.byId.get('board:run-1')
  assert.ok(board)
  assert.equal(board.explorationMeta?.kind, 'blackboard')

  const team = layout.byId.get('team:team-1')
  assert.ok(team)
  assert.equal(team.explorationMeta?.kind, 'team')

  // Exploration subgraph edges connect anchor turn -> branch, tombstone, blackboard, team
  const expEdges = layout.edges.filter((e) => e.kind === 'exploration')
  assert.ok(expEdges.some((e) => e.fromNodeId === 'turn:s1:main:1' && e.toNodeId === 'exp:run-1:b-active'))
  assert.ok(expEdges.some((e) => e.fromNodeId === 'turn:s1:main:1' && e.toNodeId === 'tomb:run-1:tb-1'))
  assert.ok(expEdges.some((e) => e.fromNodeId === 'turn:s1:main:1' && e.toNodeId === 'board:run-1'))
  assert.ok(expEdges.some((e) => e.fromNodeId === 'turn:s1:main:1' && e.toNodeId === 'team:team-1'))
  // Zero overlap between auto-placed exploration cards
  assert.ok(tomb.y >= expBranch.y + expBranch.h || Math.abs(tomb.x - expBranch.x) > 0)
})

test('Stage 4 semanticZoom hysteresis keeps zoom=0.4 in Meso overview and preserves state across macro/meso/micro', () => {
  assert.equal(MACRO_ENTER_ZOOM, 0.28)
  assert.equal(MACRO_EXIT_ZOOM, 0.32)
  // Critical U6 compatibility: zoom=0.4 stays strictly in meso!
  assert.equal(resolveSemanticTierTransition('meso', 0.4, { enableMacroStarMap: true }), 'meso')
  assert.equal(resolveSemanticTierTransition('meso', 0.27, { enableMacroStarMap: true }), 'macro')
  // Hysteresis prevents flicker inside 0.28..0.32
  assert.equal(resolveSemanticTierTransition('macro', 0.3, { enableMacroStarMap: true }), 'macro')
  assert.equal(resolveSemanticTierTransition('macro', 0.33, { enableMacroStarMap: true }), 'meso')
  // Bench mode and disabled toggle block macro entry
  assert.equal(resolveSemanticTierTransition('meso', 0.1, { enableMacroStarMap: true, isBenchMode: true }), 'meso')
  assert.equal(resolveSemanticTierTransition('meso', 0.1, { enableMacroStarMap: false }), 'meso')

  // Full round-trip preserves mesoCamera, focusedBranchId, collapsedIds, selectedNodeId
  let s = createInitialSemanticZoomState({
    mesoCamera: { x: 512, y: -120, zoom: 1.15 },
    focusedBranchId: 'exp-a',
    collapsedIds: ['turn:s1:main:1'],
    selectedNodeId: 'art:metrics',
  })
  s = semanticZoomReducer(s, { type: 'set-tier', tier: 'macro' })
  assert.equal(s.tier, 'macro')
  s = semanticZoomReducer(s, { type: 'set-macro-camera', camera: { x: 40, y: 20, zoom: 0.9 } })
  s = semanticZoomReducer(s, { type: 'enter-micro-artifact', relPath: 'metrics.json', nodeId: 'art:metrics', startLine: 2, endLine: 5 })
  assert.equal(s.tier, 'micro')
  s = semanticZoomReducer(s, { type: 'return-meso' })
  assert.equal(s.tier, 'meso')
  assert.deepEqual(s.mesoCamera, { x: 512, y: -120, zoom: 1.15 })
  assert.equal(s.focusedBranchId, 'exp-a')
  assert.deepEqual(s.collapsedIds, ['turn:s1:main:1'])
  assert.equal(s.selectedNodeId, 'art:metrics')
})

test('fit canvas includes dragged positions and negative coordinates, with room for zoom controls', () => {
  const viewport = {width:720,height:560}
  const nodes = [{nodeId:'a',x:0,y:0,w:200,h:120},{nodeId:'b',x:330,y:300,w:200,h:120}]
  const camera = fitCanvas(nodes,{'a':{x:-600,y:-200}},viewport)
  assert.equal(camera.x,-35)
  assert.equal(camera.y,110)
  assert.ok(camera.zoom > .45 && camera.zoom <= .61)
  assert.ok(camera.zoom * 620 <= viewport.height - 96)
  assert.equal(fitCanvas([],{},viewport),null)
  assert.equal(fitCanvas(nodes,{}, {width:0,height:0}),null)
})

test('star map respects the owner binding and native exploration phases', () => {
  const star = computeStarMapLayout({
    sessions:[{sessionId:'s1'},{sessionId:'s2'}],
    currentSessionId:'s1', boundTaskId:'bound',
    tasks:[{id:'bound',phase:'blocked'},{id:'another',phase:'active'}],
    runs:['scout','deep','converge','done','interrupted','cancelled'].map(phase=>({run:{parentSessionId:'s1',phase}})),
  })
  assert.equal(star.clusters[0].activeRunCount,3)
  assert.equal(star.clusters[0].openTaskCount,1)
  assert.equal(star.clusters[0].blockedCount,1)
  assert.equal(star.clusters[1].openTaskCount,0)
  assert.equal(star.clusters[1].activeRunCount,0)
})

test('Stage 4 computeStarMapLayout projects Living KB relations and explicit statuses', () => {
  const star = computeStarMapLayout({
    sessions: [{ sessionId: 's1', title: 'Optics Run', lastModifiedMs: 100 }],
    tasks: [{ id: 't1', sessionId: 's1', phase: 'blocked' }],
    kbDocs: [
      { uri: 'kb://a', title: 'Old', version: 1, status: 'retracted', weight: 0.1, replacementUri: 'kb://c', conflictsWith: [] },
      { uri: 'kb://b', title: 'Mid', version: 1, status: 'superseded', weight: 0.25, replacementUri: 'kb://c', conflictsWith: [] },
      { uri: 'kb://c', title: 'New', version: 2, status: 'conflicted', weight: 0.6, replacementUri: null, conflictsWith: ['kb://d'] },
      { uri: 'kb://d', title: 'Alt', version: 1, status: 'active', weight: 1, replacementUri: null, conflictsWith: [] },
    ],
    kbRelations: [
      { relationId: 'r1', fromUri: 'kb://c', toUri: 'kb://b', kind: 'supersedes', note: 'better' },
      { relationId: 'r2', fromUri: 'kb://c', toUri: 'kb://a', kind: 'retracts', note: 'bad cal' },
      { relationId: 'r3', fromUri: 'kb://c', toUri: 'kb://d', kind: 'conflicts', note: 'disagree' },
    ],
    filter: 'alerts',
  })
  assert.equal(star.clusters.length, 1)
  assert.equal(star.clusters[0].blockedCount, 1)
  assert.equal(star.alertCount, 3)
  assert.equal(star.kbNodes.length, 3)
  assert.equal(star.kbEdges.length, 2)
  assert.ok(star.kbEdges.some((e) => e.kind === 'retracts'))
  assert.ok(star.kbEdges.some((e) => e.kind === 'supersedes'))
})

test('Stage 4 computeGlobalLayout lays out draft cards and Scheme-A Priestess margin notes', () => {
  const graph = {
    sessionId: 's1',
    branches: [
      { branchId: 'main', sourceBranchId: null, parentSeq: null },
      { branchId: 'draft-exec-1', sourceBranchId: 'main', parentSeq: 2 },
    ],
    nodes: [
      { nodeId: 'turn:s1:main:1', branchId: 'main', userSeq: 1, answerSeq: 2, userPreview: 'Q' },
      { nodeId: 'turn:s1:draft-exec-1:3', branchId: 'draft-exec-1', userSeq: 3, answerSeq: 4, userPreview: 'Exec' },
    ],
    edges: [{ fromNodeId: 'turn:s1:main:1', toNodeId: 'turn:s1:draft-exec-1:3', kind: 'fork' }],
  }
  const persisted = [
    {
      nodeId: 'draft:g1:0',
      nodeKind: 'draft',
      branchId: 'main',
      x: null, y: null, w: null, h: null,
      locked: false, collapsed: false, title: 'Option A',
      bodyJson: JSON.stringify({
        status: 'expanded', groupId: 'g1', order: 0, risk: 'low', forkMode: 'readonly-think',
        prompt: 'p1', sourceBranch: 'main', sourceTurnNodeId: 'turn:s1:main:1', expandedBranchId: 'draft-exec-1',
      }),
    },
    {
      nodeId: 'draft:g1:1',
      nodeKind: 'draft',
      branchId: 'main',
      x: null, y: null, w: null, h: null,
      locked: false, collapsed: false, title: 'Option B',
      bodyJson: JSON.stringify({
        status: 'pending', groupId: 'g1', order: 1, risk: 'high', forkMode: 'workspace-write',
        prompt: 'p2', sourceBranch: 'main', sourceTurnNodeId: 'turn:s1:main:1',
      }),
    },
  ]
  const proactiveVoidia = {
    activePersona: 'voidia',
    pendingHint: { noteId: 'n1', hint: '检测到普瑞赛斯有留言，是否切换？', triggerReason: 'extreme-emotion-event', createdAtMs: 1 },
    notes: [{ noteId: 'n1', status: 'hinted', triggerReason: 'extreme-emotion-event', createdAtMs: 1 }],
    unlockedNotes: [{ noteId: 'n1', content: 'SHOULD_BE_REDACTED' }],
  }
  assert.equal(projectPriestessMarginNotes(proactiveVoidia, false).length, 0)
  const lockedView = projectPriestessMarginNotes(proactiveVoidia, true)
  assert.equal(lockedView.length, 1)
  assert.equal(lockedView[0].locked, true)
  assert.equal(lockedView[0].content, null)

  const layout = computeGlobalLayout(graph, persisted, { proactive: proactiveVoidia, showPriestessNotes: true })
  assert.ok(layout.byId.get('draft:g1:0'))
  assert.ok(layout.byId.get('draft:g1:1'))
  assert.ok(layout.edges.some((e) => e.fromNodeId === 'turn:s1:main:1' && e.toNodeId === 'draft:g1:0' && e.kind === 'draft'))
  assert.ok(layout.edges.some((e) => e.fromNodeId === 'draft:g1:0' && e.toNodeId === 'turn:s1:draft-exec-1:3' && e.kind === 'trunk'))
  const pn = layout.byId.get('pnote:n1')
  assert.ok(pn)
  assert.equal(pn.priestessMeta?.locked, true)
  assert.equal(pn.priestessMeta?.content, null)

  const layoutHidden = computeGlobalLayout(graph, persisted, { proactive: proactiveVoidia, showPriestessNotes: false })
  assert.equal(layoutHidden.byId.get('pnote:n1'), undefined)
})
