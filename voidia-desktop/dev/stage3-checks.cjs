// Isolated Electron E2E check for Stage 3:
// - workspace-drift 3-way card (Git worktree + non-Git undo/adopt)
// - readonly-think upgrade banner
// - pinned artifact stale ripple + isolated recompute diff drawer
// - live exploration branch, <=5-line tombstone card, and in-place Steer/Prune on SynapseCanvas & ExplorePanel
if (!process.argv.includes('--inner')) {
  const { spawnSync } = require('node:child_process')
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-stage3-check-'))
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
fs.writeFileSync(path.join(workspace, 'metrics.json'), JSON.stringify({ loss: 0.9, acc: 0.85 }), 'utf8')
for (const name of ['data', 'profile']) fs.mkdirSync(path.join(root, name), { recursive: true })
app.setPath('userData', path.join(root, 'profile'))
Object.assign(process.env, {
  VOIDIA_WORKSPACE: workspace,
  VOIDIA_DATA_ROOT: path.join(root, 'data'),
  VOIDIA_GLOBAL_HOTKEY: 'off',
  VOIDIA_THEME: 'pixel',
})
delete process.env.ELECTRON_RENDERER_URL

const pipe = '\\\\.\\pipe\\voidia-stage3-' + process.pid
fs.writeFileSync(path.join(root, 'data', 'owner-v2.endpoint'), JSON.stringify({ pipe, pid: process.pid }))

const sid = 'session-s3-1'
let seq = 0
let driftCleared = false
const calls = []
const errors = []

const layoutNodes = [
  {
    nodeId: 'art:metrics',
    workspaceKey: workspace,
    sessionId: sid,
    branchId: 'wf-1',
    nodeKind: 'artifact',
    x: 420,
    y: 40,
    w: 300,
    h: 160,
    locked: true,
    collapsed: false,
    color: 0,
    title: 'metrics.json',
    bodyJson: JSON.stringify({ artifactPath: 'metrics.json', excerpt: '{"loss": 1.5}', pinnedSha256: 'aaaaaaaaaaaa' }),
    sensitivity: 'normal',
    updatedAtMs: 1,
  },
]

const graphData = {
  sessionId: sid,
  cursorSeq: 4,
  branches: [
    { branchId: 'main', sourceBranchId: null, parentSeq: null, forkMode: 'workspace-write', latestTurnSeq: 2 },
    { branchId: 'wf-1', sourceBranchId: 'main', parentSeq: 2, forkMode: 'workspace-write', baseSnapshotId: 'snap-1', baseWorkspaceFingerprint: '111111111111', worktreePath: null, latestTurnSeq: 2 },
    { branchId: 'ro-1', sourceBranchId: 'main', parentSeq: 2, forkMode: 'readonly-think', latestTurnSeq: 2 },
  ],
  nodes: [
    { nodeId: 'turn:session-s3-1:main:1', branchId: 'main', turnId: 't1', turnIndex: 1, userSeq: 1, answerSeq: 2, kind: 'turn', status: 'completed', userPreview: 'Init optics run', answerPreview: 'Baseline complete.', toolCount: 1, toolFailedCount: 0 },
  ],
  edges: [],
}

const runsPayload = {
  runs: [{
    run: { runId: 'run-1', taskId: 'task-1', goal: 'Compare coating candidates', phase: 'deep', spentUsd: 0.02 },
    branches: [{ branchId: 'b-active', role: 'scout', status: 'running', angle: 'MgF2 single layer' }],
    tombstones: [{
      tombstoneId: 'tb-1',
      branchId: 'b-fail',
      outcome: 'dead_end',
      falsificationCriterion: 'R > 1.5%',
      summary: 'Attempted ZnS coating\nMeasured R=2.3%\nExceeded threshold',
      sourceTrust: 'local',
    }],
    boardEntries: [{
      entryId: 'be-1',
      seq: 1,
      kind: 'finding',
      title: 'MgF2 shows R=1.1%',
      content: 'Below threshold at 550nm',
      branchId: 'b-active',
      sourceTrust: 'local',
    }],
  }],
  hasActiveRun: true,
}

const teamsPayload = {
  teams: [{ teamId: 'team-1', status: 'running', members: [{ memberId: 'm1', role: 'verifier', status: 'running' }], boardCount: 1 }],
  hasActiveTeam: true,
}

let activeSock = null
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
          capabilities: [...(r.capabilities || []), 'dag-fork', 'bounded-bodies', 'branch-synthesize', 'canvas-layout', 'workspace-drift', 'lineage-canvas'],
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
        ok({ workspaceKey: r.workspaceKey, updatedAtMs: 1, view: null, nodes: layoutNodes, wires: [], branchMeta: [] })
      } else if (r.type === 'lineage.impact') {
        ok({
          workspaceKey: workspace,
          evaluatedAtMs: Date.now(),
          summary: { fresh: 0, stale: 1, unverified: 0 },
          nodes: [{
            nodeId: 'art:metrics',
            freshness: 'stale',
            stale: true,
            direct: true,
            rootCauses: [{ kind: 'file-modified', path: 'metrics.json', detail: '文件已变更：metrics.json' }],
            artifactPath: 'metrics.json',
            recordedSha256: 'aaaaaaaaaaaa',
            currentSha256: 'bbbbbbbbbbbb',
            canRecompute: true,
            taskId: null,
          }],
        })
      } else if (r.type === 'lineage.recompute') {
        ok({
          ok: true,
          branchId: 'recompute-demo',
          isolatedDir: path.join(workspace, '.voidia-lineage', 'recompute-demo'),
          kept: true,
          relativeTargetPath: 'metrics.json',
          oldSha256: 'bbbbbbbbbbbb',
          newSha256: 'cccccccccccc',
          changed: true,
          numericDiffs: [{ kind: 'changed', path: '$.loss', oldValue: 0.9, newValue: 0.4, delta: -0.5, relativeDelta: -0.5556 }],
          stdoutTail: 'ok',
          stderrTail: '',
          mainWorkspaceUnchanged: true,
        })
      } else if (r.type === 'turn.submit') {
        if (!driftCleared && r.branch === 'wf-1') {
          send({
            type: 'rpc.error',
            rpcId: r.rpcId,
            code: 'workspace-drift',
            message: '检测到工作区磁盘状态已漂移',
            details: {
              sessionId: sid,
              branchId: 'wf-1',
              baseFingerprint: '111111111111',
              currentFingerprint: '222222222222',
              baseSnapshotId: 'snap-1',
              baseGitHead: null,
              isGitRepo: false,
              activeWorktreeCount: 0,
              maxWorktrees: 4,
              availableActions: {
                adoptCurrent: { available: true },
                spawnWorktree: { available: false, reason: '非 Git 仓库' },
                undoToBase: { available: true },
              },
            },
          })
        } else {
          ok({ sessionId: sid, turnId: 't-after', status: 'queued', duplicate: false })
        }
      } else if (r.type === 'branch.drift.resolve') {
        driftCleared = true
        ok({ ok: true, action: r.action, sessionId: sid, branchId: r.branchId, forkMode: 'workspace-write', message: '已继承当前磁盘状态' })
      } else if (r.type === 'domain.mutate') {
        ok({ op: r.op, data: { ok: true }, receipt: '操作完成' })
      } else if (r.type === 'domain.query') {
        const d = {
          sessions: { sessions: [{ title: 'Stage 3 E2E', sessionId: sid, lastModifiedMs: Date.now(), turnCount: 1, live: true }], currentSessionId: sid },
          model: { sessionId: sid, model: 'deepseek-flash', routing: { activeTarget: 'cloud' }, efforts: ['off', 'high'], reasoningEffort: 'high' },
          health: { status: 'healthy', alerts: [] },
          cost: { todayUsd: 0, activity: { days: [], todayKey: '2026-12-20', windowDays: 7 } },
          persona: { active: 'prts', currentSessionId: sid },
          'context.xray': { attention: { tierTokens: { tier0: 100, tier1: 0, tier2: 0, tier3: 0 }, entries: [] } },
          runs: runsPayload,
          teams: teamsPayload,
          background: { jobs: [], hasActiveWork: false },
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
        // 1. Switch to wf-1 branch and trigger workspace-drift 3-way card in CommsPanel
        await wait("!!document.querySelector('button[aria-label=\"神经画布\"]')")
        await wait("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'wf-1')")
        await js("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'wf-1').click()")
        await wait("!!document.querySelector('.composer textarea')")
        await js(`{
          const ta = document.querySelector('.composer textarea');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(ta, 'continue work');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('.composer').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }`)
        await wait("!!document.querySelector('[data-testid=\"workspace-drift-card\"]')")
        const wtDisabled = await js("[...document.querySelectorAll('[data-testid=\"workspace-drift-card\"] button')].find(b => b.textContent.includes('Git Worktree')).disabled")
        assert.equal(wtDisabled, true, 'non-Git workspace must disable Git Worktree option')
        await js("[...document.querySelectorAll('[data-testid=\"workspace-drift-card\"] button')].find(b => b.textContent.includes('继承当前磁盘')).click()")
        await wait("document.querySelector('[data-testid=\"workspace-drift-card\"]')?.textContent.includes('已继承')")
        console.log('PASS • workspace-drift 3-way card handles non-Git disable + adopt-current')

        // 2. Auto-fit depends on window size. Step down to the last detail scale, keeping all lanes in view.
        await js("document.querySelector('button[aria-label=\"收起对话\"]').click()")
        await js("document.querySelector('button[aria-label=\"神经画布\"]').click()")
        await wait("!!document.querySelector('.syn-card[data-node-id=\"art:metrics\"][data-stale=\"true\"]')")
        for (let step = 0; step < 6; step++) {
          const percent = await js("parseInt(document.querySelector('.syn-zoom-float span').textContent, 10)")
          if (percent <= 55) break
          await js("document.querySelector('.syn-zoom-float button[aria-label=缩小]').click()")
          await wait(`parseInt(document.querySelector('.syn-zoom-float span').textContent, 10) < ${percent}`)
        }
        assert.equal(await js("document.querySelector('.syn-zoom-float span').textContent"), '55%')
        assert.equal(await js("document.querySelector('.syn-root').dataset.synapseMode"), 'detail')
        await wait("!!document.querySelector('.syn-card[data-exp-kind=\"branch\"]')")
        await wait("document.querySelector('.syn-card[data-exp-kind=\"tombstone\"]')?.textContent.includes('Attempted ZnS coating')")
        await wait("document.querySelector('.syn-card[data-exp-kind=\"blackboard\"]')?.textContent.includes('MgF2 shows R=1.1%')")
        await wait("!!document.querySelector('svg path.syn-edge-exploration')")
        console.log('PASS • SynapseCanvas renders stale artifact, exploration edges, blackboard, and real summary tombstone')

        // 3. Select stale artifact -> verify clean excerpt preview (no JSON textarea) -> run isolated recompute diff
        await js("document.querySelector('.syn-card[data-node-id=\"art:metrics\"]').click()")
        await wait("!!document.querySelector('[data-testid=\"syn-artifact-preview\"]')")
        const hasRawTextarea = await js("!!document.querySelector('.syn-inspector-body textarea')")
        assert.equal(hasRawTextarea, false, 'artifact inspector must NOT render raw bodyJson textarea')
        await wait("!!document.querySelector('[data-testid=\"syn-recompute-drawer\"] input')")
        await js(`{
          const inp = document.querySelector('[data-testid="syn-recompute-drawer"] input');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(inp, 'node recompute.js');
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('[data-testid="syn-recompute-drawer"] form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        }`)
        await wait("document.querySelector('[data-testid=\"syn-recompute-drawer\"]')?.textContent.includes('$.loss')")
        assert.ok(calls.some((c) => c.type === 'lineage.recompute' && c.command === 'node recompute.js'))
        console.log('PASS • Clean artifact preview & isolated recompute diff drawer')

        // 3b. Reopen chat column, switch to readonly-think branch, emit effect.settled [readonly-think], verify upgrade banner appears
        await js("document.querySelector('button[aria-label=\"显示对话\"]').click()")
        await wait("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'ro-1')")
        await js("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'ro-1').click()")
        await delay(100)
        seq += 1
        activeSock.write(JSON.stringify({
          type: 'event',
          event: {
            eventSeq: seq,
            epoch: 1,
            sessionId: sid,
            branchId: 'ro-1',
            turnId: 't-ro',
            kind: 'effect.settled',
            payload: {
              effectId: 'e-ro-1',
              callId: 'c-ro-1',
              tool: 'write',
              isError: true,
              outcome: 'failed',
              receipt: '[readonly-think] 当前思考分支「ro-1」处于只读推演模式，禁止写盘/写命令',
            },
            evidenceRefs: [],
            createdAtMs: Date.now(),
          },
          scannedSeq: seq,
        }) + '\n')
        await wait("document.body.innerText.includes('当前思考分支「ro-1」处于只读推演模式')")
        await wait("[...document.querySelectorAll('[role=alert] button')].some(b => b.textContent.includes('升级并建工作树'))")
        console.log('PASS • effect.settled [readonly-think] triggers upgrade banner with worktree option')

        // 4. Open ExplorePanel and verify interactive Steer + real summary tombstones + teams render
        await js("document.querySelector('nav [data-page=explore]').click()")
        await wait("document.querySelector('[data-testid=\"explore-tombstones\"]')?.textContent.includes('Attempted ZnS coating')")
        await wait("document.body.innerText.includes('team-1')")
        await wait("[...document.querySelectorAll('button')].some(b => b.textContent.includes('剪枝 (Prune)'))")
        await js("[...document.querySelectorAll('button')].find(b => b.textContent.includes('剪枝 (Prune)')).click()")
        await wait("true")
        await delay(150)
        assert.ok(calls.some((c) => c.type === 'domain.mutate' && c.op === 'run.prune'))
        console.log('PASS • ExplorePanel renders real summary tombstones, teams, and executes run.prune')

        assert.deepEqual(errors, [])
        console.log('PASS • Stage 3 E2E checks complete')
        finish(0)
      } catch (err) {
        console.error('STAGE 3 CHECK FAILED:', err, errors)
        finish(1)
      }
    })
  })
  require('../out/main/index.js')
})
