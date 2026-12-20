/**
 * VOIDIA / 普瑞赛斯双频道独立会话回归测试（PC1–PC6）：
 * - 按会话绑定人格提示词（防串台 + 保各自 Prompt Cache）
 * - 双频道惰性创建、往返切换复用原会话
 * - 运行中拒绝切频道（fail-closed）
 * - 单频道 /new 仅重置当前频道，另一频道与绑定任务不受影响
 * - owner-mutate / owner-query 联动契约与 V1-04 权限不变量
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersonaStore } from '../../src/persona/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { Authority } from '../../src/authority/index.ts'
import { attachPersonaSection } from '../../src/runtime/context/persona-section.ts'
import {
  PERSONA_WORK_BRIDGE_MAX_CHARS,
  PERSONA_WORK_BRIDGE_PROVIDER_ID,
  buildPersonaWorkBridge,
  createPersonaChannelManager,
  registerPersonaWorkBridgeProvider,
  type ChannelAgentLike,
} from '../../src/runtime/owner/persona-channels.ts'
import { NativeProviderRegistry } from '../../src/runtime/context/declarative-providers.ts'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { isSyntheticSessionId } from '../../src/runtime/cognition/session-table.ts'
import { startRuntime } from '../../src/runtime/start.ts'

const OWNER = { kind: 'owner' } as const

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function seedTwoPersonas(dir: string): PersonaStore {
  const store = PersonaStore.open(join(dir, 'persona.sqlite'))
  store.define(OWNER, { preset: 'voidia', core: 'VOIDIA核心底线', style: '冷静战术风格' })
  store.define(OWNER, { preset: 'priestess', core: '普瑞赛斯核心底线', style: '温柔沉浸风格' })
  store.switchTo(OWNER, 'voidia')
  return store
}

interface FakeAgent extends ChannelAgentLike {
  session: { id: string }
  status: string
}

function makeFakeAgentRegistry(initialSessionId: string) {
  const map = new Map<string, FakeAgent>()
  const createdIds: string[] = []
  const initial: FakeAgent = { session: { id: initialSessionId }, status: 'idle' }
  map.set(initialSessionId, initial)
  return {
    map,
    createdIds,
    registry: {
      get(id: string): FakeAgent | undefined {
        return map.get(id)
      },
      list(): FakeAgent[] {
        return [...map.values()]
      },
      async create(opts: { sessionId: string }): Promise<{ agent: FakeAgent }> {
        createdIds.push(opts.sessionId)
        const a: FakeAgent = { session: { id: opts.sessionId }, status: 'idle' }
        map.set(opts.sessionId, a)
        return { agent: a }
      },
    },
  }
}

test('PC1 PersonaStore.renderPrefix(preset?) 支持按指定预设渲染且默认行为不变', () => {
  const dir = makeTempDir('voidia-pc1-')
  const store = seedTwoPersonas(dir)
  try {
    assert.equal(store.renderPrefix(), 'VOIDIA核心底线\n冷静战术风格')
    assert.equal(store.renderPrefix('voidia'), 'VOIDIA核心底线\n冷静战术风格')
    assert.equal(store.renderPrefix('priestess'), '普瑞赛斯核心底线\n温柔沉浸风格')
    assert.throws(() => store.renderPrefix('nonexistent'), /NOT_FOUND|no row|unknown/i)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC2 attachPersonaSection 按 sessionId 绑定人格，两会话并存互不串台', () => {
  const dir = makeTempDir('voidia-pc2-')
  const store = seedTwoPersonas(dir)
  try {
    let registered: { name: string; order: number; text: string | ((context: unknown) => string) } | undefined
    const fakeCtx = {
      get(name: string) {
        if (name !== 'systemPrompt') return undefined
        return {
          section(s: { name: string; order: number; text: string | ((context: unknown) => string) }) {
            registered = s
          },
        }
      },
    }
    const bindings = new Map<string, string>([
      ['sess-voidia', 'voidia'],
      ['sess-priestess', 'priestess'],
    ])
    const ok = attachPersonaSection(
      fakeCtx as never,
      (preset) => store.renderPrefix(preset),
      '\n运行时事实：test',
      { resolvePresetForSession: (sid) => bindings.get(sid) },
    )
    assert.equal(ok, true)
    assert.equal(typeof registered?.text, 'function')
    const render = registered!.text as (ctx?: unknown) => string

    // 当前全局是 voidia，但 sess-priestess 仍稳定渲染普瑞赛斯
    assert.match(render({ agent: { session: { id: 'sess-voidia' } } }), /^VOIDIA核心底线/)
    assert.match(render({ agent: { session: { id: 'sess-priestess' } } }), /^普瑞赛斯核心底线/)

    // 切全局到 priestess 后，sess-voidia 仍稳定保持 VOIDIA 前缀（保 Prompt Cache），未绑定会话回落全局
    store.switchTo(OWNER, 'priestess')
    assert.match(render({ agent: { session: { id: 'sess-voidia' } } }), /^VOIDIA核心底线/)
    assert.match(render({ agent: { session: { id: 'sess-priestess' } } }), /^普瑞赛斯核心底线/)
    assert.match(render({ agent: { session: { id: 'sess-unbound' } } }), /^普瑞赛斯核心底线/)
    assert.match(render(undefined), /^普瑞赛斯核心底线/)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC3 PersonaChannelManager 惰性建频道、往返切换复用原会话且不误判为合成会话', async () => {
  const dir = makeTempDir('voidia-pc3-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  const fakeAgents = makeFakeAgentRegistry('voidia-serve-init')
  authority.registerPrimarySession('voidia-serve-init')
  const boundPersonas = new Map<string, string>()
  let activeSessionId = 'voidia-serve-init'
  const switches: string[] = []

  try {
    const mgr = createPersonaChannelManager({
      persona: store,
      agents: fakeAgents.registry,
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      initialSessionId: 'voidia-serve-init',
      currentSessionId: () => activeSessionId,
      bindSessionPersona: (sid, preset) => { boundPersonas.set(sid, preset) },
      applyExternalSwitch: (_agent, sid) => {
        activeSessionId = sid
        switches.push(sid)
      },
    })

    assert.equal(boundPersonas.get('voidia-serve-init'), 'voidia')
    assert.deepEqual(mgr.channelsSnapshot(), { voidia: 'voidia-serve-init' })

    // 首次切到普瑞赛斯：惰性新建独立会话
    const r1 = await mgr.switchChannel('priestess')
    assert.equal(r1.active, 'priestess')
    assert.equal(r1.created, true)
    assert.equal(r1.previousSessionId, 'voidia-serve-init')
    assert.notEqual(r1.sessionId, 'voidia-serve-init')
    assert.equal(isSyntheticSessionId(r1.sessionId), false)
    assert.equal(activeSessionId, r1.sessionId)
    assert.equal(authority.hasSessionScope(r1.sessionId), true)
    assert.equal(boundPersonas.get(r1.sessionId), 'priestess')
    const priestessSid = r1.sessionId

    // 切回 VOIDIA：复用原会话，不新建
    const r2 = await mgr.switchChannel('voidia')
    assert.equal(r2.active, 'voidia')
    assert.equal(r2.created, false)
    assert.equal(r2.sessionId, 'voidia-serve-init')
    assert.equal(r2.previousSessionId, priestessSid)
    assert.equal(activeSessionId, 'voidia-serve-init')

    // 再切回普瑞赛斯：复用刚才的普瑞赛斯会话，不新建
    const r3 = await mgr.switchChannel('priestess')
    assert.equal(r3.active, 'priestess')
    assert.equal(r3.created, false)
    assert.equal(r3.sessionId, priestessSid)
    assert.equal(fakeAgents.createdIds.length, 1)
    assert.deepEqual(switches, [priestessSid, 'voidia-serve-init', priestessSid])
    assert.deepEqual(mgr.activeSessionIds().sort(), ['voidia-serve-init', priestessSid].sort())
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC4 运行中拒绝切频道（fail-closed），人格库与会话状态均不变', async () => {
  const dir = makeTempDir('voidia-pc4-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  const fakeAgents = makeFakeAgentRegistry('voidia-serve-busy')
  authority.registerPrimarySession('voidia-serve-busy')
  let activeSessionId = 'voidia-serve-busy'

  try {
    const mgr = createPersonaChannelManager({
      persona: store,
      agents: fakeAgents.registry,
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      initialSessionId: 'voidia-serve-busy',
      currentSessionId: () => activeSessionId,
      applyExternalSwitch: (_a, sid) => { activeSessionId = sid },
    })

    // 模拟当前回合正在生成
    fakeAgents.map.get('voidia-serve-busy')!.status = 'running'
    await assert.rejects(
      () => mgr.switchChannel('priestess'),
      (err: unknown) => (err as { code?: string })?.code === 'conflict',
    )
    assert.equal(store.activePreset(), 'voidia')
    assert.equal(activeSessionId, 'voidia-serve-busy')
    assert.equal(fakeAgents.createdIds.length, 0)
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC5 单频道 /new 仅重置当前频道槽位，另一频道会话与绑定任务保持不动', async () => {
  const dir = makeTempDir('voidia-pc5-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  const fakeAgents = makeFakeAgentRegistry('voidia-serve-1')
  authority.registerPrimarySession('voidia-serve-1')
  const boundPersonas = new Map<string, string>()
  let activeSessionId = 'voidia-serve-1'

  try {
    // 给 VOIDIA 频道绑定一个任务
    const draft = ledger.create(OWNER, { title: '光学仿真', objective: '跑通 ZOS-API', acceptance: { kind: 'owner-confirm' } })
    const act = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    ledger.bindSession(OWNER, { id: act.id, revision: act.revision }, 'voidia-serve-1')

    const mgr = createPersonaChannelManager({
      persona: store,
      agents: fakeAgents.registry,
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      initialSessionId: 'voidia-serve-1',
      currentSessionId: () => activeSessionId,
      bindSessionPersona: (sid, preset) => { boundPersonas.set(sid, preset) },
      applyExternalSwitch: (_a, sid) => { activeSessionId = sid },
    })

    // 切到普瑞赛斯：不绑定 VOIDIA 任务
    const r1 = await mgr.switchChannel('priestess')
    assert.equal(r1.boundTask, null)
    assert.equal(ledger.taskForSession(r1.sessionId), undefined)

    // 在普瑞赛斯频道执行 /new（替换 priestess 槽位）
    const newPriestessSid = 'voidia-priestess-new-2'
    fakeAgents.map.set(newPriestessSid, { session: { id: newPriestessSid }, status: 'idle' })
    authority.registerPrimarySession(newPriestessSid)
    activeSessionId = newPriestessSid
    mgr.recordSessionChange(newPriestessSid)

    assert.equal(boundPersonas.get(newPriestessSid), 'priestess')
    assert.equal(mgr.channelsSnapshot().voidia, 'voidia-serve-1')
    assert.equal(mgr.channelsSnapshot().priestess, newPriestessSid)

    // 切回 VOIDIA：仍然回到 voidia-serve-1，绑定任务完好无损
    const r2 = await mgr.switchChannel('voidia')
    assert.equal(r2.sessionId, 'voidia-serve-1')
    assert.equal(r2.boundTask?.id, draft.id)
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC6 owner-mutate persona.switch 与 owner-query persona 返回频道映射，且严守 V1-04 权限不变量', async () => {
  const dir = makeTempDir('voidia-pc6-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  const fakeAgents = makeFakeAgentRegistry('voidia-serve-om')
  authority.registerPrimarySession('voidia-serve-om')
  let activeSessionId = 'voidia-serve-om'
  const patches: Array<{ domain: string; op: string; patch: unknown }> = []

  try {
    const mgr = createPersonaChannelManager({
      persona: store,
      agents: fakeAgents.registry,
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      initialSessionId: 'voidia-serve-om',
      currentSessionId: () => activeSessionId,
      applyExternalSwitch: (_a, sid) => { activeSessionId = sid },
    })

    const mutate = createOwnerMutate({
      ledger,
      persona: store,
      authority,
      currentSessionId: () => activeSessionId,
      switchPersonaChannel: (preset) => mgr.switchChannel(preset),
      onPatch: (p) => patches.push({ domain: p.domain, op: p.op, patch: p.patch }),
    })
    const query = createOwnerQuery({
      ledger,
      persona: store,
      sessionsRoot: join(dir, 'sessions'),
      currentSessionId: () => activeSessionId,
      personaChannels: () => mgr.channelsSnapshot(),
    })

    const grantsBefore = authority.activeGrants().length
    const res = await mutate({ type: 'owner/mutate', id: 'm1', op: 'persona.switch', args: { preset: 'priestess' } })
    assert.equal(res.ok, true)
    const data = res.data as { active: string; sessionId: string; previousSessionId: string; created: boolean; channels: Record<string, string> }
    assert.equal(data.active, 'priestess')
    assert.equal(data.previousSessionId, 'voidia-serve-om')
    assert.equal(data.created, true)
    assert.equal(data.sessionId, activeSessionId)
    assert.equal(data.channels.voidia, 'voidia-serve-om')
    assert.equal(data.channels.priestess, data.sessionId)
    assert.equal(patches.length, 1)
    assert.equal(patches[0]!.domain, 'persona')

    // V1-04：切频道不能新增/放宽任何权限 grant
    assert.equal(authority.activeGrants().length, grantsBefore)

    const q = await query({ type: 'query', id: 'q1', what: 'persona' })
    assert.equal(q.ok, true)
    const qData = q.data as { active: string; presets: string[]; channels: Record<string, string>; currentSessionId: string }
    assert.equal(qData.active, 'priestess')
    assert.equal(qData.currentSessionId, data.sessionId)
    assert.equal(qData.channels.voidia, 'voidia-serve-om')
    assert.equal(qData.channels.priestess, data.sessionId)
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC7 并发切频道单飞锁防重复建会话，且 preset=clock 不误判为合成会话', async () => {
  const dir = makeTempDir('voidia-pc7-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  store.define(OWNER, { preset: 'clock', core: '自定义时钟风格', style: '' })
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  authority.registerPrimarySession('voidia-serve-c7')
  let activeSessionId = 'voidia-serve-c7'
  let releaseCreate: (() => void) | undefined
  const map = new Map<string, FakeAgent>([['voidia-serve-c7', { session: { id: 'voidia-serve-c7' }, status: 'idle' }]])
  const createdIds: string[] = []

  try {
    const mgr = createPersonaChannelManager({
      persona: store,
      agents: {
        get: (id) => map.get(id),
        create: async ({ sessionId }) => {
          createdIds.push(sessionId)
          await new Promise<void>((resolve) => { releaseCreate = resolve })
          const a: FakeAgent = { session: { id: sessionId }, status: 'idle' }
          map.set(sessionId, a)
          return { agent: a }
        },
      },
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      initialSessionId: 'voidia-serve-c7',
      currentSessionId: () => activeSessionId,
      applyExternalSwitch: (_a, sid) => { activeSessionId = sid },
    })

    const first = mgr.switchChannel('clock')
    await assert.rejects(
      () => mgr.switchChannel('priestess'),
      (err: unknown) => (err as { code?: string })?.code === 'conflict',
    )
    releaseCreate?.()
    const res = await first
    assert.equal(createdIds.length, 1)
    assert.equal(isSyntheticSessionId(res.sessionId), false)
    assert.match(res.sessionId, /^voidia-ch-clock-/)
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC8 跨频道工作态势桥：≤300 字、一次注入、只读任务账本、权限不漂移', async () => {
  const dir = makeTempDir('voidia-pc8-')
  const workspace = join(dir, 'ws')
  const store = seedTwoPersonas(dir)
  const coreDb = join(dir, 'core.sqlite')
  const ledger = Ledger.open(coreDb)
  const authority = Authority.open(coreDb, { workspaceRoots: [workspace], protectedRoots: [dir] })
  const fakeAgents = makeFakeAgentRegistry('voidia-serve-bridge')
  const initialSid = 'voidia-serve-bridge'
  authority.registerPrimarySession(initialSid)
  let activeSessionId = initialSid

  try {
    const mgr = createPersonaChannelManager({
      persona: store,
      agents: fakeAgents.registry,
      authority,
      ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      initialSessionId: initialSid,
      currentSessionId: () => activeSessionId,
      applyExternalSwitch: (_a, sid) => { activeSessionId = sid },
    })
    const grantsBefore = authority.activeGrants().length

    // VOIDIA 频道刚结案一项：带 verification 审查面。
    const draft = ledger.create(OWNER, {
      title: '光谱标定',
      objective: '标定 480nm 谱段',
      acceptance: { kind: 'owner-confirm' },
    })
    const active = ledger.activate(OWNER, draft)
    ledger.bindSession(OWNER, { id: active.id, revision: active.revision }, initialSid)
    const bound = ledger.get(active.id)
    const claimed = ledger.claimDone(OWNER, { id: bound.id, revision: bound.revision }, {
      review: {
        assumptions: ['仅验证 480nm 谱段'],
        blindSpots: ['未覆盖 1064nm'],
        verification: '独立复算通过',
      },
    })
    const done = ledger.ownerAccept({ id: claimed.id, revision: claimed.revision })
    assert.equal(done.phase, 'done')
    assert.deepEqual(ledger.recentClosedTasksForSession(initialSid, 2).map((t) => t.id), [done.id])
    assert.equal(ledger.taskForSession(initialSid), undefined, 'taskForSession 仍只返回未结任务')

    // 切到普瑞赛斯：桥应带另一频道刚结案 + 核验要点。
    const r1 = await mgr.switchChannel('priestess')
    const priestessSid = r1.sessionId
    const bridge1 = mgr.takeWorkBridge(priestessSid)
    assert.ok(bridge1, '切频道后应生成一条待注入态势')
    assert.ok(Array.from(bridge1!).length <= PERSONA_WORK_BRIDGE_MAX_CHARS)
    assert.match(bridge1!, /\[跨频道工作态势·只读\]/)
    assert.match(bridge1!, /光谱标定/)
    assert.match(bridge1!, /已结案/)
    assert.match(bridge1!, /核验：独立复算通过/)
    assert.equal(bridge1!.includes('普瑞赛斯核心底线'), false, '桥不得读取人格前缀/私域文本')
    assert.equal(mgr.takeWorkBridge(priestessSid), undefined, '态势是一次性注入')

    // 普瑞赛斯频道出现进行中任务后切回 VOIDIA：桥应带另一频道的活跃相位。
    const d2 = ledger.create(OWNER, {
      title: '日常整理',
      objective: '整理本周资料',
      acceptance: { kind: 'owner-confirm' },
    })
    const a2 = ledger.activate(OWNER, d2)
    ledger.bindSession(OWNER, { id: a2.id, revision: a2.revision }, priestessSid)
    const r2 = await mgr.switchChannel('voidia')
    assert.equal(r2.sessionId, initialSid)
    const bridge2 = mgr.takeWorkBridge(initialSid)
    assert.ok(bridge2)
    assert.match(bridge2!, /日常整理/)
    assert.match(bridge2!, /进行中/)
    assert.ok(Array.from(bridge2!).length <= PERSONA_WORK_BRIDGE_MAX_CHARS)

    // 通过声明式 registry 的 ephemeral provider 真正读一次：第二次为空（一次性）。
    const registry = new NativeProviderRegistry()
    const off = registerPersonaWorkBridgeProvider(registry, (sid) => mgr.takeWorkBridge(sid))
    try {
      await mgr.switchChannel('priestess')
      const provider = registry.list().find((p) => p.id === PERSONA_WORK_BRIDGE_PROVIDER_ID)
      assert.ok(provider, 'persona-bridge provider 应已注册')
      assert.equal(provider!.channel, 'ephemeral')
      const stepCtx = {
        session: { id: priestessSid, cwd: workspace },
        agent: {},
        user: {},
        history: [],
        turn: 1,
        step: 1,
      }
      const first = await provider!.read(stepCtx as never, new AbortController().signal)
      assert.equal(first.length, 1)
      const message = first[0] as { role?: string; content?: Array<{ type?: string; text?: string }> }
      assert.equal(message.role, 'user')
      assert.match(message.content?.[0]?.text ?? '', /跨频道工作态势/)
      const second = await provider!.read(stepCtx as never, new AbortController().signal)
      assert.deepEqual(second, [])
    } finally {
      off()
    }

    assert.equal(registry.list().length, 0)
    assert.equal(authority.activeGrants().length, grantsBefore, '桥与切频道不得新增/放宽任何 grant')
  } finally {
    authority.close()
    ledger.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PC9 工作态势桥硬上限 300 字：超长时截断且只取另一频道最近 2 项结案', () => {
  const title = '很长很长的任务标题'.repeat(10)
  const long = '很长很长的验收核验说明文字'.repeat(12)
  const task = (id: string, updatedAt: number, phase: 'done' | 'cancelled') => ({
    id,
    title: `${id}：${title}`,
    objective: '',
    phase,
    revision: 1,
    acceptance: { kind: 'owner-confirm' as const },
    budget: {},
    usage: { costUsd: 0, rounds: 0, ms: 0 },
    resume: { lastCompletedStep: null, next: null, open: [] },
    review: {
      assumptions: ['假设'],
      blindSpots: ['盲区'],
      verification: long,
    },
    createdAt: updatedAt,
    updatedAt,
  })
  const tasks = [task('t1', 10, 'done'), task('t2', 30, 'cancelled'), task('t3', 20, 'done')]
  const fakeLedger = {
    taskForSession: () => undefined,
    recentClosedTasksForSession: () => tasks,
  } as never
  const text = buildPersonaWorkBridge({
    targetSessionId: 'target',
    channels: { voidia: 'other', priestess: 'target' },
    ledger: fakeLedger,
  })
  assert.ok(text)
  assert.ok(Array.from(text!).length <= PERSONA_WORK_BRIDGE_MAX_CHARS)
  assert.match(text!, /t2/)
  assert.match(text!, /t3/)
  assert.equal(text!.includes('t1'), false, '只取最近 2 项')
  assert.equal(buildPersonaWorkBridge({
    targetSessionId: 'target',
    channels: { voidia: 'other', priestess: 'target' },
    ledger: { taskForSession: () => undefined, recentClosedTasksForSession: () => [] } as never,
  }), undefined)
})

test('PC10 切频道后的下一回合经 Native pipeline 收到一次 ephemeral 态势桥，再下一回合不再重复', async () => {
  const dir = makeTempDir('voidia-pc10-')
  const dataRoot = join(dir, 'data')
  const workspace = join(dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  try {
    const persona = app.persona
    assert.ok(persona, 'native runtime should expose PersonaStore')
    if (!persona!.listPresets().includes('voidia')) {
      persona!.define(OWNER, { preset: 'voidia', core: 'VOIDIA core', style: 'tactical' })
    }
    if (!persona!.listPresets().includes('priestess')) {
      persona!.define(OWNER, { preset: 'priestess', core: 'Priestess core', style: 'warm' })
    }
    if (persona!.activePreset() !== 'voidia') persona!.switchTo(OWNER, 'voidia')

    const requests: Array<{ messages?: unknown[] }> = []
    const llm = (app.ctx as { get(name: string): unknown }).get('llm') as {
      setTestResponder(fn: (req: unknown) => AsyncIterable<unknown>): void
    }
    llm.setTestResponder((req) => {
      requests.push(req as { messages?: unknown[] })
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: 'stop', usage: { inputTokens: 10, outputTokens: 1 } }
      })()
    })

    const agents = (app.ctx as { get(name: string): unknown }).get('agents') as {
      get(id: string): { status: string; followup?(message: unknown): void; whenIdle?(): Promise<void> } | undefined
      create(opts: {
        sessionId: string
        meta: { cwd: string }
        agentOptions: { provider: string; model: string }
      }): Promise<{ agent: { status: string } }>
    }
    const initialSid = 'pc10-initial'
    app.authority.registerPrimarySession(initialSid)
    await agents.create({
      sessionId: initialSid,
      meta: { cwd: workspace },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })

    const draft = app.ledger.create(OWNER, {
      title: '完成光谱核对',
      objective: '核对光谱结果',
      acceptance: { kind: 'owner-confirm' },
    })
    const active = app.ledger.activate(OWNER, draft)
    app.ledger.bindSession(OWNER, { id: active.id, revision: active.revision }, initialSid)
    const bound = app.ledger.get(active.id)
    const claimed = app.ledger.claimDone(OWNER, { id: bound.id, revision: bound.revision }, {
      review: { assumptions: ['核验假设'], blindSpots: ['盲区'], verification: '独立复算通过' },
    })
    app.ledger.ownerAccept({ id: claimed.id, revision: claimed.revision })

    let current = initialSid
    const mgr = createPersonaChannelManager({
      persona,
      agents: agents as never,
      authority: app.authority,
      ledger: app.ledger,
      workspace,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      initialSessionId: initialSid,
      currentSessionId: () => current,
      applyExternalSwitch: (_a, sid) => { current = sid },
      onSessionIdChanged: (sid) => { current = sid },
    })
    const off = registerPersonaWorkBridgeProvider(app.nativeProviders, (sid) => mgr.takeWorkBridge(sid))
    try {
      const switched = await mgr.switchChannel('priestess')
      const agent = agents.get(switched.sessionId)
      assert.ok(agent?.followup && agent.whenIdle)

      agent!.followup!({ role: 'user', content: '继续刚才的工作', source: { kind: 'user' } })
      await agent!.whenIdle!()
      assert.equal(requests.length, 1)
      const firstSerialized = JSON.stringify(requests[0]!.messages)
      assert.match(firstSerialized, /跨频道工作态势·只读/)
      assert.match(firstSerialized, /完成光谱核对/)
      assert.match(firstSerialized, /核验：独立复算通过/)
      assert.match(firstSerialized, /ephemeral|系统态势|跨频道工作态势/, 'provider message should be present in the model request')

      requests.length = 0
      agent!.followup!({ role: 'user', content: '再来一句', source: { kind: 'user' } })
      await agent!.whenIdle!()
      assert.equal(requests.length, 1)
      assert.equal(JSON.stringify(requests[0]!.messages).includes('跨频道工作态势'), false,
        '一次性态势桥不应在后续回合重复注入')
    } finally {
      off()
    }
  } finally {
    await app.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
