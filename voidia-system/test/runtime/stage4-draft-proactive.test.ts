/**
 * Stage 4 unit tests:
 * - U5 dashed draft card prompt & fenced JSON parser (strict + explicit fallback, 0% false trigger)
 * - Priestess budgeted margin note trigger (`tryCreateBudgetedChannelNote`) + SilenceBudget enforcement
 * - `canvas-wires-inject` Priestess fact isolation & inactive draft exclusion
 * - `owner-query` Scheme A zero-leakage (`proactive`), `returnHandoff`, `kb.relations`, and `memory` retired/superseded status
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AuditLog } from '../../src/audit/index.ts'
import { Authority } from '../../src/authority/index.ts'
import { CanvasLayoutStore } from '../../src/canvas/index.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { EmotionStore } from '../../src/emotion/index.ts'
import { KbStore } from '../../src/kb/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { findForOwner } from '../../src/memory/forget-flow.ts'
import {
  createSilenceBudget,
  openPriestessNoteStore,
  tryCreateBudgetedChannelNote,
} from '../../src/proactive/index.ts'
import { createCanvasWiresProvider } from '../../src/runtime/context/canvas-wires-inject.ts'
import { attachAuthorityGuard } from '../../src/runtime/guards/authority-wiring.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import {
  buildDraftCanvasNodes,
  buildDraftProposalPrompt,
  buildReturnHandoff,
  createDraftReadonlyTracker,
  parseDraftCardsBlock,
} from '../../src/runtime/native/owner-v2-stage4.ts'

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'voidia-stage4-unit-'))
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
}

test('S4-U1 parseDraftCardsBlock enforces strict fence, 2..4 cards, 0% false trigger, and explicit fallback', () => {
  const prompt = buildDraftProposalPrompt({ goal: '优化双胶合镜头二级光谱', contextHint: '486-656nm' })
  assert.match(prompt, /严格只读/)
  assert.match(prompt, /```voidia-draft-cards/)
  assert.match(prompt, /优化双胶合镜头二级光谱/)

  const valid = `以下是建议方案：
\`\`\`voidia-draft-cards
{
  "version": 1,
  "goal": "优化双胶合镜头",
  "cards": [
    {
      "id": "opt-a",
      "title": "只读解析推演",
      "approach": "先用消色差条件重算玻璃组合",
      "risk": "low",
      "estimatedCost": "5 min",
      "forkMode": "readonly-think",
      "prompt": "分析 F/d/C 玻璃阿贝数与部分色散组合。"
    },
    {
      "id": "opt-b",
      "title": "隔离写分叉优化",
      "approach": "复制 .zmx 在工作树内跑 HAMMER 优化",
      "risk": "medium",
      "estimatedCost": "20 min",
      "forkMode": "workspace-write",
      "prompt": "在独立写分叉内运行评价函数优化并对比 RMS。"
    }
  ]
}
\`\`\``
  const ok = parseDraftCardsBlock(valid)
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.usedFallback, false)
    assert.equal(ok.cards.length, 2)
    assert.equal(ok.cards[0]!.risk, 'low')
    assert.equal(ok.cards[1]!.forkMode, 'workspace-write')
  }

  // Reject 1 card or 5 cards
  const oneCard = `\`\`\`voidia-draft-cards\n${JSON.stringify({ cards: [{ id: '1', title: 't', approach: 'a', risk: 'low', forkMode: 'readonly-think', prompt: 'p' }] })}\n\`\`\``
  assert.equal(parseDraftCardsBlock(oneCard).ok, false)

  const fiveCards = `\`\`\`voidia-draft-cards\n${JSON.stringify({
    cards: Array.from({ length: 5 }, (_, i) => ({
      id: `c${i}`, title: `t${i}`, approach: `a${i}`, risk: 'low', forkMode: 'readonly-think', prompt: `p${i}`,
    })),
  })}\n\`\`\``
  assert.equal(parseDraftCardsBlock(fiveCards).ok, false)

  // Normal text MUST NOT trigger (0% false trigger rate)
  assert.equal(parseDraftCardsBlock('球差是指近轴与远轴光线焦点不重合的现象。').ok, false)
  const bareJson = JSON.stringify({
    goal: '普通输出',
    cards: [
      { id: '1', title: 'A', approach: 'a', risk: 'low', forkMode: 'readonly-think', prompt: 'pa' },
      { id: '2', title: 'B', approach: 'b', risk: 'high', forkMode: 'workspace-write', prompt: 'pb' },
    ],
  })
  // Without explicit fallback flag, bare JSON MUST NOT trigger
  assert.equal(parseDraftCardsBlock(bareJson).ok, false)
  // With explicit fallback flag (only for explicit /draft turns), bare JSON succeeds and flags usedFallback=true
  const fb = parseDraftCardsBlock(`好的，方案如下：${bareJson}`, { allowBareJsonFallback: true })
  assert.equal(fb.ok, true)
  if (fb.ok) assert.equal(fb.usedFallback, true)

  const tracker = createDraftReadonlyTracker()
  assert.equal(tracker.isActive('s1', 'main'), false)
  const rel1 = tracker.enter('s1', 'main')
  const rel2 = tracker.enter('s1', 'main')
  assert.equal(tracker.isActive('s1', 'main'), true)
  rel1()
  assert.equal(tracker.isActive('s1', 'main'), true)
  rel2()
  assert.equal(tracker.isActive('s1', 'main'), false)
})

test('S4-U2 tryCreateBudgetedChannelNote enforces Scheme A and decrements SilenceBudget', () =>
  withTempDir((dir) => {
    const notes = openPriestessNoteStore(join(dir, 'proactive.sqlite'))
    try {
      const budget = createSilenceBudget({ dailyCap: 2, minGapMs: 60_000, ignoreThreshold: 2, backoffBaseMs: 300_000 })
      const t0 = 1_760_000_000_000

      // Already in priestess -> blocked
      const inPriestess = tryCreateBudgetedChannelNote({
        store: notes,
        activePersona: 'priestess',
        valence: -0.9,
        arousal: 0.9,
        silenceBudget: budget,
        content: '不应写入',
        nowMs: t0,
      })
      assert.equal(inPriestess.created, false)

      // 1st extreme event under VOIDIA -> created + hinted + SilenceBudget incremented!
      const r1 = tryCreateBudgetedChannelNote({
        store: notes,
        activePersona: 'voidia',
        valence: -0.85,
        arousal: 0.85,
        silenceBudget: budget,
        content: '第一条边注正文（保密）',
        nowMs: t0,
      })
      assert.equal(r1.created, true)
      assert.equal(budget.snapshot(t0).dayCount, 1)
      assert.equal(budget.snapshot(t0).unanswered, 1)

      // Within minGapMs -> blocked
      const rGap = tryCreateBudgetedChannelNote({
        store: notes,
        activePersona: 'voidia',
        valence: 0.9,
        arousal: 0.9,
        silenceBudget: budget,
        content: '太快了',
        nowMs: t0 + 10_000,
      })
      assert.equal(rGap.created, false)
      assert.equal(rGap.reason, 'silence-budget:min-gap')

      // After minGapMs -> 2nd note hits dailyCap
      const r2 = tryCreateBudgetedChannelNote({
        store: notes,
        activePersona: 'voidia',
        valence: 0.82,
        arousal: 0.88,
        silenceBudget: budget,
        content: '第二条边注正文',
        nowMs: t0 + 120_000,
      })
      assert.equal(r2.created, true)
      assert.equal(budget.snapshot(t0 + 120_000).dayCount, 2)

      // 3rd note -> blocked by dailyCap
      const r3 = tryCreateBudgetedChannelNote({
        store: notes,
        activePersona: 'voidia',
        valence: -0.95,
        arousal: 0.95,
        silenceBudget: budget,
        content: '超上限',
        nowMs: t0 + 240_000,
      })
      assert.equal(r3.created, false)
      assert.equal(r3.reason, 'silence-budget:daily-cap')

      // focusSilent blocks immediately
      budget.setFocusSilent(true)
      const rFocus = tryCreateBudgetedChannelNote({
        store: notes,
        activePersona: 'voidia',
        valence: -0.95,
        arousal: 0.95,
        silenceBudget: budget,
        content: '专注静默',
        nowMs: t0 + 90_000_000,
      })
      assert.equal(rFocus.created, false)
      assert.equal(rFocus.reason, 'silence-budget:focus-silent')
    } finally {
      notes.close()
    }
  }))

test('S4-U3 canvas-wires physically isolates priestess_note and excludes dismissed/expanded drafts', () =>
  withTempDir((dir) => {
    const coreDb = openCoreDb(join(dir, 'core.sqlite'))
    const authority = Authority.fromAudit(AuditLog.fromDb(coreDb), {
      workspaceRoots: [dir],
      protectedRoots: [join(dir, '.protected')],
    })
    const canvas = CanvasLayoutStore.open(join(dir, 'canvas-layout.sqlite'))
    try {
      const draftNodes = buildDraftCanvasNodes({
        sessionId: 's1',
        groupId: 'dg1',
        goal: '测试草案',
        sourceBranch: 'main',
        sourceSeq: 2,
        sourceTurnNodeId: 'turn:s1:main:1',
        cards: [
          { id: 'c1', title: '待确认', approach: 'a1', risk: 'low', estimatedCost: '1m', forkMode: 'readonly-think', prompt: 'p1' },
          { id: 'c2', title: '已驳回', approach: 'a2', risk: 'low', estimatedCost: '1m', forkMode: 'readonly-think', prompt: 'p2' },
        ],
      })
      const dismissedBody = JSON.stringify({ ...JSON.parse(draftNodes[1]!.bodyJson!), status: 'dismissed' })
      canvas.patchLayout({
        workspaceKey: dir,
        ops: [
          { op: 'node.upsert', node: draftNodes[0]! },
          { op: 'node.upsert', node: { ...draftNodes[1]!, bodyJson: dismissedBody } },
          {
            op: 'node.upsert',
            node: {
              nodeId: 'pnote:secret-1',
              sessionId: 's1',
              branchId: 'main',
              nodeKind: 'priestess_note',
              title: '普瑞赛斯边注',
              bodyJson: JSON.stringify({ text: 'SECRET_EMOTIONAL_MARGIN_NOTE' }),
              sensitivity: 'normal',
            },
          },
          {
            op: 'node.upsert',
            node: {
              nodeId: 'note:ok-1',
              sessionId: 's1',
              branchId: 'main',
              nodeKind: 'note',
              title: '实验笔记',
              bodyJson: JSON.stringify({ text: 'NORMAL_EXPERIMENT_FACT' }),
              sensitivity: 'normal',
            },
          },
          // Wire Priestess note into branch -> MUST BE BLOCKED
          {
            op: 'wire.upsert',
            wire: {
              wireId: 'w-priestess',
              fromNodeId: 'pnote:secret-1',
              toNodeId: 'branch:s1:main',
              wireKind: 'context-ref',
              enabled: true,
            },
          },
          // Wire normal note into pending draft -> ALLOWED
          {
            op: 'wire.upsert',
            wire: {
              wireId: 'w-pending-draft',
              fromNodeId: 'note:ok-1',
              toNodeId: draftNodes[0]!.nodeId,
              wireKind: 'context-ref',
              enabled: true,
            },
          },
        ],
      })

      assert.deepEqual(canvas.listDraftNodeIds('s1', 'main'), [draftNodes[0]!.nodeId])

      const provider = createCanvasWiresProvider({
        store: canvas,
        authority,
        workspace: dir,
        protectedRoots: [join(dir, '.protected')],
      })
      const items = provider.read({
        session: { id: 's1' },
        branch: 'main',
        step: 1,
        turn: 1,
        messages: [],
      } as never, new AbortController().signal) as Array<{ content?: Array<{ text?: string }> }>
      const rendered = items.map((m) => m.content?.[0]?.text ?? '').join('\n')
      assert.doesNotMatch(rendered, /SECRET_EMOTIONAL_MARGIN_NOTE/)
      assert.match(rendered, /NORMAL_EXPERIMENT_FACT/)
      const dropped = provider.lastDroppedEntries?.({
        session: { id: 's1' },
        branch: 'main',
        step: 1,
        turn: 1,
        messages: [],
      } as never) ?? []
      assert.ok(dropped.some((d) => d.id === 'wire:w-priestess' && d.dropReason === 'priestess-fact-isolation'))
    } finally {
      canvas.close()
      authority.close()
      coreDb.close()
    }
  }))

test('S4-U4 owner-query exposes Scheme-A-safe proactive, returnHandoff, kb.relations, and memory retired/superseded status', () =>
  withTempDir(async (dir) => {
    const ledger = Ledger.open(join(dir, 'core.sqlite'))
    const memory = MemoryStore.open(join(dir, 'memory.sqlite'))
    const kb = KbStore.open(join(dir, 'kb.sqlite'))
    const emotion = EmotionStore.open(join(dir, 'emotion.sqlite'))
    const notes = openPriestessNoteStore(join(dir, 'proactive.sqlite'))
    const budget = createSilenceBudget({ dailyCap: 5 })
    try {
      const nowMs = Date.now()
      // Create a fact and supersede it
      const oldFact = memory.assertFact({
        actor: 'owner',
        subject: 'optics',
        predicate: 'target-wavelength',
        object: '旧实验主波长设置为 587nm 钠黄光',
        origin: 'live',
        provenance: 'stated',
        confirmationBasis: 'owner-stated',
      })
      const newFactId = memory.correctFact({
        factId: oldFact,
        object: '532nm 绿光',
        actor: 'owner',
      })
      const memHits = findForOwner(memory, '587nm')
      const hitOld = memHits.find((h) => h.id === oldFact)
      assert.ok(hitOld, 'retired/superseded fact should be visible in owner search')
      assert.equal(hitOld.status, 'superseded')
      assert.equal(hitOld.supersededBy, newFactId)
      assert.ok(typeof hitOld.retiredAtMs === 'number')

      // KB relations
      kb.ingest({ uri: 'kb://a', title: 'Old Paper', content: 'old conclusion' })
      kb.ingest({ uri: 'kb://b', title: 'New Paper', content: 'replaces old' })
      kb.ingest({ uri: 'kb://c', title: 'Erratum', content: 'retracts b' })
      kb.supersede('kb://a', 'kb://b', 'better measurement')
      kb.retract('kb://b', 'kb://c', 'calibration bug')

      // Create & read a Priestess note
      const created = notes.createNote({
        content: 'SECRET_PRIESTESS_ONLY_BODY',
        triggerReason: 'extreme-emotion-event',
        valence: -0.9,
        arousal: 0.9,
        nowMs: nowMs - 3_600_000,
      })
      notes.unlockForPersona('priestess', created.noteId, nowMs)

      // Active persona = voidia -> ZERO body leakage
      let activePersona = 'voidia'
      const query = createOwnerQuery({
        ledger,
        memory,
        kb,
        emotion,
        priestessNotes: notes,
        silenceBudget: budget,
        persona: {
          activePreset: () => activePersona,
          listPresets: () => ['voidia', 'priestess'],
        },
        sessionsRoot: join(dir, 'sessions'),
        currentSessionId: () => 's1',
      })

      const proVoidia = await query({ type: 'query', id: 'q1', what: 'proactive' })
      if (!proVoidia.ok) throw Error(proVoidia.error.message)
      const p1 = proVoidia.data as Record<string, any>
      assert.equal(p1.activePersona, 'voidia')
      assert.deepEqual(p1.unlockedNotes, [])
      assert.doesNotMatch(JSON.stringify(p1), /SECRET_PRIESTESS_ONLY_BODY/)
      assert.ok(p1.returnHandoff)
      assert.equal(p1.returnHandoff.kbAlertCounts.retracted, 2)

      // Active persona = priestess -> unlockedNotes includes read body
      activePersona = 'priestess'
      const proPri = await query({ type: 'query', id: 'q2', what: 'proactive' })
      if (!proPri.ok) throw Error(proPri.error.message)
      const p2 = proPri.data as Record<string, any>
      assert.equal(p2.activePersona, 'priestess')
      assert.equal(p2.unlockedNotes.length, 1)
      assert.match(p2.unlockedNotes[0].content, /SECRET_PRIESTESS_ONLY_BODY/)

      // KB query returns relations
      const kbRes = await query({ type: 'query', id: 'q3', what: 'kb' })
      if (!kbRes.ok) throw Error(kbRes.error.message)
      const kData = kbRes.data as Record<string, any>
      assert.equal(kData.relations.length, 2)
      assert.equal(kData.docs.length, 3)

      // Return handoff helper respects cross-day detection
      const handoff = buildReturnHandoff({
        memory: { listIntents: () => [], lastOwnerTurnAtMs: () => nowMs - 10 * 3_600_000 },
        emotion,
        ledger,
        kb,
        priestessNotes: notes,
        nowMs,
      })
      assert.equal(handoff.isCrossDay, true)
      assert.ok(handoff.absenceLabel && handoff.absenceLabel.includes('10 小时'))
    } finally {
      notes.close()
      emotion.close()
      kb.close()
      memory.close()
      ledger.close()
    }
  }))

test('S4-U5 K2a guard synchronously denies fs.write and shell while draftReadonlyTracker is active', () =>
  withTempDir((dir) => {
    const coreDb = openCoreDb(join(dir, 'core.sqlite'))
    const authority = Authority.fromAudit(AuditLog.fromDb(coreDb), {
      workspaceRoots: [dir],
      protectedRoots: [join(dir, '.protected')],
    })
    authority.registerPrimarySession('s-draft')
    const tracker = createDraftReadonlyTracker()
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const fakeCtx = {
      on(name: string, fn: (...args: unknown[]) => unknown) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => {}
      },
      get() { return undefined },
    }
    let guardFn: ((execution: unknown) => string | undefined) | undefined
    const fakeTools = {
      guard(fn: (execution: unknown) => string | undefined) {
        guardFn = fn
        return () => { guardFn = undefined }
      },
    }
    const wiring = attachAuthorityGuard(fakeCtx, fakeTools, authority, {
      defaultCwd: dir,
      resolveBranchPolicy: (_sid, branchId) => ({
        branchId,
        forkMode: 'workspace-write',
        worktreePath: null,
        baseWorkspaceFingerprint: null,
      }),
      checkSharedBranchDrift: (sid, branchId) => (
        tracker.isActive(sid, branchId)
          ? `[draft-readonly] 当前分支「${branchId}」正在执行只读草案规划，禁止写盘/删除/写命令。`
          : null
      ),
    })
    const invokeGuard = (tool: string, args: Record<string, unknown>): string | undefined => {
      assert.ok(guardFn, 'tools.guard listener must be registered')
      return guardFn({
        callId: 'c1',
        name: tool,
        arguments: args,
        agent: { session: { id: 's-draft', activeBranch: 'main' } },
      })
    }
    try {
      const release = tracker.enter('s-draft', 'main')
      const writeDeny = invokeGuard('write', { file_path: join(dir, 'out.txt'), content: 'x' })
      assert.ok(writeDeny && writeDeny.includes('[draft-readonly]'), `expected write denial, got ${String(writeDeny)}`)
      const shellDeny = invokeGuard('pwsh', { command: 'echo hi' })
      assert.ok(shellDeny && shellDeny.includes('[draft-readonly]'), `expected shell denial, got ${String(shellDeny)}`)

      release()
      const writeAfter = invokeGuard('write', { file_path: join(dir, 'out.txt'), content: 'x' })
      assert.ok(writeAfter === undefined || !writeAfter.includes('[draft-readonly]'))
      const shellAfter = invokeGuard('pwsh', { command: 'echo hi' })
      assert.ok(shellAfter === undefined || !shellAfter.includes('[draft-readonly]'))
    } finally {
      wiring.dispose()
      authority.close()
      coreDb.close()
    }
  }))
