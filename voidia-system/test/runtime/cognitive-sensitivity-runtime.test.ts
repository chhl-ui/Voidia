/**
 * M1–M3 加固 · local-only 认知投影的运行时可识别性。
 *
 * 投影带 sensitivity 只是第一步：Tier1 快照、自动注入的 [认知记忆摘要]、
 * voidia_memory_recall 的 timeline/world_state/observations 模式都必须识别 local-only
 * 并锁定当前会话；localOnlyRoots 配置也不能再整体关闭认知编译。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DisposeRegistry } from '../../src/runtime/boot/disposables.ts'
import { setupMemoryRetrieval } from '../../src/runtime/boot/memory-runtime.ts'
import { attachMemoryInjection } from '../../src/runtime/context/memory-inject.ts'
import { buildTier1SnapshotFromMemory } from '../../src/runtime/context/tier1-snapshot.ts'
import { createMemoryTools } from '../../src/runtime/tools/memory-tools.ts'
import type { ToolRegistry } from '../../src/runtime/tools/task-tools.ts'
import { MemoryStore, type TextGenerator } from '../../src/memory/index.ts'
import { makeTmp } from '../support/tmp.ts'

type PreStepHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

function fakeHookCtx(): {
  ctx: { on(name: string, fn: PreStepHandler): () => void }
  fire: PreStepHandler
} {
  let handler: PreStepHandler | undefined
  return {
    ctx: {
      on(name: string, fn: PreStepHandler): () => void {
        if (name === 'agent/pre-step') handler = fn
        return () => { handler = undefined }
      },
    },
    fire: (payload, next) => {
      if (handler === undefined) throw new Error('未注册 agent/pre-step')
      return handler(payload, next)
    },
  }
}

interface CapturedTool {
  name: string
  execute: (args: unknown, exec?: unknown) => Promise<unknown>
}

function fakeTools(): { registry: ToolRegistry; get(name: string): CapturedTool } {
  const defs = new Map<string, CapturedTool>()
  return {
    registry: {
      register(d: unknown): () => void {
        const def = d as CapturedTool
        defs.set(def.name, def)
        return () => { defs.delete(def.name) }
      },
    } as unknown as ToolRegistry,
    get(name: string): CapturedTool {
      const found = defs.get(name)
      if (found === undefined) throw new Error(`工具未注册：${name}`)
      return found
    },
  }
}

test('CGSR1 localOnlyRoots 配置不再禁用认知编译开关', async () => {
  const t = makeTmp('voidia-cgsr1-')
  const store = MemoryStore.open(t.db())
  const prev = process.env.VOIDIA_COGNITIVE_COMPILE
  delete process.env.VOIDIA_COGNITIVE_COMPILE
  const disposables = new DisposeRegistry()
  try {
    const setup = setupMemoryRetrieval({
      tools: { register: () => () => {} } as unknown as ToolRegistry,
      memory: store,
      meterGeneration: (g: TextGenerator) => g,
      disposables,
      // 旧接口的 localOnlyRoots 门控参数：现在必须被忽略，不能关闭编译。
      localOnlyRootsConfigured: true,
    } as never)
    assert.equal(setup.cognitiveCompile, true, '配置 localOnlyRoots 后认知编译必须保持开启')
    assert.equal(setup.cognitiveRecall, true)
  } finally {
    if (prev === undefined) delete process.env.VOIDIA_COGNITIVE_COMPILE
    else process.env.VOIDIA_COGNITIVE_COMPILE = prev
    await disposables.dispose()
    t.cleanup(store)
  }
})

test('CGSR2 自动注入的 [认知记忆摘要] 含 local-only 时回调锁定会话', async () => {
  const t = makeTmp('voidia-cgsr2-')
  const store = MemoryStore.open(t.db())
  try {
    const turnId = store.recordTurn({
      actor: 'system', sessionId: 's-cgsr2-src', turnIndex: 0, speaker: 'user',
      text: '我的偏好是一件代号 COG-LOCK-ONLY-7 的镜头。',
      sensitivity: 'local-only',
      occurredAtMs: 1_700_200_000_000,
    })
    store.assertFact({
      actor: 'system', subject: '博士', predicate: '相机偏好', object: 'COG-LOCK-ONLY-7', slot: '相机',
      provenance: 'inferred', confirmationBasis: 'model-inferred', confidence: 0.9,
      validFromMs: 1_700_200_000_000, sourceTurnIds: [turnId],
    })
    await store.compileCognitiveProjections({ nowMs: 1_700_200_010_000 })

    const hook = fakeHookCtx()
    const locks: Array<{ sessionId: string; keys: readonly string[] }> = []
    const inj = attachMemoryInjection(hook.ctx, {
      store,
      includeCognitiveContext: true,
      policyQuota: 4,
      timelineQuota: 4,
      worldStateQuota: 4,
      onCognitiveLocalOnly: (sessionId, keys) => { locks.push({ sessionId, keys }) },
    })
    try {
      const res = (await hook.fire(
        {
          agent: { session: { id: 'sess-cgsr2-new' } },
          messages: [{
            id: 'm1', role: 'user',
            content: [{ type: 'text', text: '请按我的相机偏好 COG-LOCK-ONLY-7 推荐镜头' }],
            source: { kind: 'user' },
          }],
          turn: 1,
          step: 0,
        },
        async () => ({ kind: 'enter', messages: [{ id: 'sys', role: 'user', content: [{ type: 'text', text: 'q' }] }] }),
      )) as { kind: string; messages: Array<{ content: Array<{ text: string }> }> }

      assert.equal(res.messages.length, 2, '认知摘要应被注入')
      assert.ok(res.messages[1]!.content[0]!.text.includes('COG-LOCK-ONLY-7'))
      assert.equal(locks.length, 1, '认知摘要里的 local-only 条目必须触发一次会话锁定回调')
      assert.equal(locks[0]!.sessionId, 'sess-cgsr2-new')
      assert.ok(locks[0]!.keys.some((k) => k.startsWith('cog:')), '回调应带上实际注入的认知条目 key')
    } finally {
      inj.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})

test('CGSR3 voidia_memory_recall 的 world_state/timeline/observations 模式命中 local-only 时锁定会话', async () => {
  const t = makeTmp('voidia-cgsr3-')
  const store = MemoryStore.open(t.db())
  try {
    const turnId = store.recordTurn({
      actor: 'system', sessionId: 's-cgsr3-src', turnIndex: 0, speaker: 'user',
      text: '在「暗港研究所」完成了秘密测试。',
      sensitivity: 'local-only',
      occurredAtMs: 1_700_300_000_000,
    })
    store.assertFact({
      actor: 'system', subject: '博士', predicate: '机密参数', object: 'COG-TOOL-ONLY-8', slot: '机密参数',
      provenance: 'inferred', confirmationBasis: 'model-inferred', confidence: 0.9,
      validFromMs: 1_700_300_000_000, sourceTurnIds: [turnId],
    })
    const obsId = store.recordObservation({
      entityKey: '机密观测', summary: '观测到 COG-OBS-ONLY-9', sensitivity: 'local-only',
      sourceTurnIds: [turnId], priority: 'P1', tier: 'active',
    })
    await store.compileCognitiveProjections({ nowMs: 1_700_300_010_000 })

    const reg = fakeTools()
    const locks: Array<{ sessionId: string; keys: readonly string[] }> = []
    const tools = createMemoryTools(reg.registry, {
      store,
      onLocalOnlyHits: (sessionId, keys) => { locks.push({ sessionId, keys }) },
    })
    try {
      const recall = reg.get('voidia_memory_recall')
      const exec = { sessionId: 'sess-cgsr3-new' }

      locks.length = 0
      const ws = (await recall.execute({ mode: 'world_state', query: '机密参数', limit: 5 }, exec)) as {
        message: string
        hits: Array<{ id: string }>
      }
      assert.ok(ws.message.includes('COG-TOOL-ONLY-8'))
      assert.equal(locks.length, 1, 'world_state 命中 local-only 必须锁定')
      assert.equal(locks[0]!.sessionId, 'sess-cgsr3-new')

      locks.length = 0
      const tl = (await recall.execute({ mode: 'timeline', query: '暗港研究所', limit: 5 }, exec)) as {
        message: string
        hits: Array<{ id: string }>
      }
      assert.ok(tl.message.includes('暗港研究所'))
      assert.equal(locks.length, 1, 'timeline 命中 local-only 必须锁定')
      assert.equal(locks[0]!.sessionId, 'sess-cgsr3-new')

      locks.length = 0
      const obs = (await recall.execute({ mode: 'observations', query: 'COG-OBS-ONLY-9', limit: 5 }, exec)) as {
        message: string
        hits: Array<{ id: string }>
      }
      assert.ok(obs.message.includes('COG-OBS-ONLY-9'))
      assert.equal(locks.length, 1, 'observations 命中 local-only 必须锁定')
      assert.equal(locks[0]!.sessionId, 'sess-cgsr3-new')
      assert.ok(obsId.length > 0)
    } finally {
      tools.dispose()
    }
  } finally {
    t.cleanup(store)
  }
})

test('CGSR4 Tier1 快照为实际收录的 local-only 事实/规则/状态/观察给出本地锁标记', async () => {
  const t = makeTmp('voidia-cgsr4-')
  const store = MemoryStore.open(t.db())
  try {
    const pinnedId = store.assertFact({
      actor: 'owner', subject: '博士', predicate: '绝密约定', object: 'ONLY-LOCAL-PINNED-1',
      provenance: 'stated', confirmationBasis: 'owner-stated', pinned: true, sensitivity: 'local-only',
    })
    const turnId = store.recordTurn({
      actor: 'system', sessionId: 's-cgsr4-src', turnIndex: 0, speaker: 'user',
      text: '我的偏好是一件代号 COG-TIER1-ONLY-2 的镜头。',
      sensitivity: 'local-only',
      occurredAtMs: 1_700_400_000_000,
    })
    store.assertFact({
      actor: 'system', subject: '博士', predicate: '相机偏好', object: 'COG-TIER1-ONLY-2', slot: '相机',
      provenance: 'inferred', confirmationBasis: 'model-inferred', confidence: 0.9,
      validFromMs: 1_700_400_000_000, sourceTurnIds: [turnId],
    })
    const obsId = store.recordObservation({
      entityKey: '机密观测', summary: 'COG-TIER1-OBS-3', sensitivity: 'local-only',
      sourceTurnIds: [turnId], priority: 'P1', tier: 'active',
    })
    await store.compileCognitiveProjections({ nowMs: 1_700_400_010_000 })
    const ruleId = store.listPolicyRules({ limit: 50 }).find((r) => r.ruleText.includes('COG-TIER1-ONLY-2'))!.ruleId
    const stateId = store.listWorldStates({ limit: 50 }).find((s) => s.currentValue === 'COG-TIER1-ONLY-2')!.stateId

    const snap = buildTier1SnapshotFromMemory(store, { includeInferred: true, includeObservations: true })
    assert.ok(snap !== null)
    assert.ok(snap.text.includes('ONLY-LOCAL-PINNED-1'))
    assert.ok(snap.text.includes('COG-TIER1-ONLY-2'))
    assert.ok(snap.text.includes('COG-TIER1-OBS-3'))
    const local = new Set(snap.localOnlyIds ?? [])
    for (const id of [pinnedId, ruleId, stateId, obsId]) {
      assert.equal(local.has(id), true, `Tier1 localOnlyIds 缺少 ${id}`)
    }
  } finally {
    t.cleanup(store)
  }
})
