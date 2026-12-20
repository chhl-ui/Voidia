/**
 * M2-3 去除双人格硬编码与数据驱动 PersonaProfile 测试套件（PG1–PG5）：
 * - PG1: 第三人格自定义 profile（routingPreference / proactiveProfile / voiceProfile）哈希链保真 + rebuildProjections 一致
 * - PG2: V1-04 硬不变量：PersonaProfileMeta 严禁任何 capability / grant / tool / task 字段，模型通道写 profile 必 FORBIDDEN
 * - PG3: 第三人格 mem_observations 跨人格隔离（resolvePersonaScope / visiblePersonaScopes 通用任意 scopeId）
 * - PG4: 既有旧 SQLite 库硬编码 `CHECK (persona_scope IN ('shared','voidia','priestess'))` 事务原子迁移无损保留行与 FTS 对齐
 * - PG5: 数据驱动主动节奏（resolvePersonaProactiveProfile）与通用非活跃频道留言槽（openChannelNoteStore）支持第三人格
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  MemoryStore,
  resolvePersonaScope,
  visiblePersonaScopes,
} from '../../src/memory/index.ts'
import { PersonaStore } from '../../src/persona/index.ts'
import {
  evaluateChannelNoteTrigger,
  openChannelNoteStore,
  openPriestessNoteStore,
  resolvePersonaProactiveProfile,
} from '../../src/proactive/index.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' as const }
const MODEL = { kind: 'model' as const, sessionId: 'sess-model' }

test('PG1 第三人格 PersonaProfileMeta：define / setProfile 进哈希链，verifyChain 与 rebuildProjections 保真', () => {
  const t = makeTmp('voidia-pg1-')
  const store = PersonaStore.open(join(t.dir, 'persona.sqlite'))
  try {
    store.define(OWNER, {
      preset: 'kaltsit',
      core: '冷静严谨的罗德岛首席医疗官与战略顾问。',
      style: '言辞克制、逻辑严密、不省略关键前提。',
      profile: {
        routingPreference: { preferredProfile: 'deepseek', preferLocal: false },
        proactiveProfile: { maxPerSession: 3, minTurnsBetween: 2, cooldownMs: 86_400_000, allowEmotionalCare: false },
        voiceProfile: { voiceId: 'kaltsit-v1', speed: 0.95, pitch: 1.0 },
      },
    })

    const initial = store.get('kaltsit')!
    assert.equal(initial.revision, 1)
    assert.equal(initial.profile?.routingPreference?.preferredProfile, 'deepseek')
    assert.equal(initial.profile?.proactiveProfile?.maxPerSession, 3)
    assert.equal(initial.profile?.voiceProfile?.voiceId, 'kaltsit-v1')

    const updated = store.setProfile(OWNER, { preset: 'kaltsit', revision: initial.revision }, {
      routingPreference: { preferredProfile: 'strata', preferLocal: true },
      proactiveProfile: { maxPerSession: 1, minTurnsBetween: 5, cooldownMs: 172_800_000, allowEmotionalCare: false },
      voiceProfile: { voiceId: 'kaltsit-v2', speed: 1.0, pitch: 0.98 },
    })
    assert.equal(updated.revision, 2)
    assert.equal(updated.profile?.routingPreference?.preferLocal, true)
    assert.equal(updated.profile?.proactiveProfile?.minTurnsBetween, 5)

    assert.equal(store.switchTo(OWNER, 'kaltsit'), 'kaltsit')
    assert.equal(store.verifyChain().ok, true)

    store.rebuildProjections()
    const rebuilt = store.get('kaltsit')!
    assert.deepEqual(rebuilt, updated)
    assert.equal(store.activePreset(), 'kaltsit')
  } finally {
    store.close()
    t.cleanup()
  }
})

test('PG2 V1-04 零权限字段守卫：profile 严禁 capability/grant/tool/task 且模型通道 FORBIDDEN', () => {
  const t = makeTmp('voidia-pg2-')
  const store = PersonaStore.open(join(t.dir, 'persona.sqlite'))
  try {
    store.define(OWNER, { preset: 'ami', core: '第三人格核心' })
    const cur = store.get('ami')!

    // 模型通道禁止修改 profile
    assert.throws(
      () => store.setProfile(MODEL, { preset: 'ami', revision: cur.revision }, { voiceProfile: { voiceId: 'x' } }),
      /only owner may change the profile/,
    )

    // 任意权限/能力字段均在入口被拒收
    for (const badKey of ['capabilities', 'grants', 'tools', 'taskAccess', 'allowShell']) {
      assert.throws(
        () => store.setProfile(OWNER, { preset: 'ami', revision: cur.revision }, { [badKey]: true } as never),
        /forbids unknown or capability field/,
        `必须拒收权限/未知字段: ${badKey}`,
      )
    }

    assert.equal(store.verifyChain().ok, true)
  } finally {
    store.close()
    t.cleanup()
  }
})

test('PG3 第三人格记忆域隔离：resolvePersonaScope / visiblePersonaScopes 支持任意非空 scopeId', () => {
  assert.equal(resolvePersonaScope(undefined), 'shared')
  assert.equal(resolvePersonaScope('  '), 'shared')
  assert.equal(resolvePersonaScope('SHARED'), 'shared')
  assert.equal(resolvePersonaScope('VOIDIA'), 'voidia')
  assert.equal(resolvePersonaScope('Kaltsit'), 'kaltsit')

  assert.deepEqual(visiblePersonaScopes('shared'), ['shared'])
  assert.deepEqual(visiblePersonaScopes('voidia'), ['shared', 'voidia'])
  assert.deepEqual(visiblePersonaScopes('kaltsit'), ['shared', 'kaltsit'])

  const t = makeTmp('voidia-pg3-')
  const mem = MemoryStore.open(t.db('memory.sqlite'))
  try {
    mem.recordObservation({
      entityKey: '博士',
      summary: '全人格共享偏好：夜间写作使用暗色主题。',
      personaScope: 'shared',
      sourceTurnIds: ['t-shared'],
    })
    mem.recordObservation({
      entityKey: '博士',
      summary: 'voidia 专属观察：偏好直接先给表格结论。',
      personaScope: 'voidia',
      sourceTurnIds: ['t-voidia'],
    })
    mem.recordObservation({
      entityKey: '博士',
      summary: 'kaltsit 专属观察：汇报医疗方案须附带禁忌症清单。',
      personaScope: 'kaltsit',
      sourceTurnIds: ['t-kal'],
    })

    const forKal = mem.listHotObservations({ personaScopes: visiblePersonaScopes('kaltsit'), limit: 20 })
    assert.ok(forKal.some((o) => o.personaScope === 'shared'))
    assert.ok(forKal.some((o) => o.personaScope === 'kaltsit'))
    assert.equal(forKal.some((o) => o.personaScope === 'voidia'), false, 'kaltsit 绝不可见 voidia 专属观察')

    const forVoidia = mem.listHotObservations({ personaScopes: visiblePersonaScopes('voidia'), limit: 20 })
    assert.equal(forVoidia.some((o) => o.personaScope === 'kaltsit'), false, 'voidia 绝不可见 kaltsit 专属观察')
  } finally {
    t.cleanup(mem)
  }
})

test('PG4 旧库 CHECK 约束原子迁移：既有 IN (shared,voidia,priestess) 表无损重建且保留历史行与 FTS', () => {
  const t = makeTmp('voidia-pg4-')
  const dbPath = t.db('legacy-memory.sqlite')

  // 1) 手工构造一个带有旧硬编码 CHECK 约束的 mem_observations 库并写入历史行
  const legacy = new DatabaseSync(dbPath)
  try {
    legacy.exec(`
      CREATE TABLE mem_observations (
        obs_id            TEXT PRIMARY KEY,
        scope             TEXT NOT NULL DEFAULT 'voidia',
        origin            TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live','benchmark')),
        persona_scope     TEXT NOT NULL DEFAULT 'shared' CHECK (persona_scope IN ('shared','voidia','priestess')),
        tier              TEXT NOT NULL DEFAULT 'active' CHECK (tier IN ('active','reflected','archived')),
        priority          TEXT NOT NULL DEFAULT 'P1' CHECK (priority IN ('P0','P1','P2')),
        entity_key        TEXT NOT NULL,
        summary           TEXT NOT NULL,
        event_date_ms     INTEGER,
        event_date_raw    TEXT,
        observed_at_ms    INTEGER NOT NULL,
        source_trust      TEXT NOT NULL DEFAULT 'local' CHECK (source_trust IN ('owner','local','external')),
        source_turn_ids   TEXT NOT NULL,
        source_fact_ids   TEXT NOT NULL DEFAULT '[]',
        supersedes_obs_id TEXT,
        updated_at_ms     INTEGER NOT NULL,
        deleted_at_ms     INTEGER
      );
      CREATE VIRTUAL TABLE mem_fts_observations USING fts5(body, tokenize='trigram');
    `)
    const ins = legacy.prepare(`
      INSERT INTO mem_observations (obs_id, persona_scope, entity_key, summary, observed_at_ms, source_turn_ids, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, '[]', ?)
    `).run('obs-legacy-1', 'priestess', '博士', '旧库历史观察：深夜听雨放松', 1_700_000_000_000, 1_700_000_000_000)
    legacy.prepare('INSERT INTO mem_fts_observations(rowid, body) VALUES (?, ?)').run(ins.lastInsertRowid, '博士 旧库历史观察：深夜听雨放松')

    // 验证旧库确实拒绝第三人格写入
    assert.throws(() => {
      legacy.prepare(`
        INSERT INTO mem_observations (obs_id, persona_scope, entity_key, summary, observed_at_ms, source_turn_ids, updated_at_ms)
        VALUES ('obs-bad', 'kaltsit', '博士', 'test', 1, '[]', 1)
      `).run()
    }, /CHECK constraint failed/)
  } finally {
    legacy.close()
  }

  // 2) 用 MemoryStore.open 打开，自动完成原子迁移，旧行与 FTS 完好且可直接写入第三人格观察
  const migrated = MemoryStore.open(dbPath)
  try {
    const existing = migrated.listHotObservations({ personaScopes: ['shared', 'priestess'], limit: 10 })
    assert.equal(existing.length, 1)
    assert.equal(existing[0]!.obsId, 'obs-legacy-1')

    migrated.recordObservation({
      entityKey: '博士',
      summary: '迁移后写入的第三人格观察：手术室排班确认。',
      personaScope: 'kaltsit',
      sourceTurnIds: ['t-k1'],
    })
    const kalList = migrated.listHotObservations({ personaScopes: ['shared', 'kaltsit'], limit: 10 })
    assert.equal(kalList.length, 1)
    assert.equal(kalList[0]!.personaScope, 'kaltsit')
  } finally {
    t.cleanup(migrated)
  }
})

test('PG5 数据驱动主动节奏与通用非活跃频道留言槽：支持任意第三人格且兼容 priestess 旧接口', () => {
  // 数据驱动节奏覆盖默认配置
  const customPace = resolvePersonaProactiveProfile(
    'kaltsit',
    {},
    { maxPerSession: 5, minTurnsBetween: 3, cooldownMs: 120_000, allowEmotionalCare: true },
  )
  assert.equal(customPace.persona, 'kaltsit')
  assert.equal(customPace.maxPerSession, 5)
  assert.equal(customPace.minTurnsBetween, 3)
  assert.equal(customPace.cooldownMs, 120_000)
  assert.equal(customPace.allowEmotionalCare, true)

  // 通用触发评估支持任意目标人格
  const trig = evaluateChannelNoteTrigger({
    activePersona: 'voidia',
    targetPersona: 'kaltsit',
    valence: -0.9,
    arousal: 0.85,
  })
  assert.equal(trig.shouldCreate, true)
  if (trig.shouldCreate) {
    assert.match(trig.hint, /kaltsit/)
  }
  const samePersona = evaluateChannelNoteTrigger({
    activePersona: 'kaltsit',
    targetPersona: 'kaltsit',
    valence: -0.9,
    arousal: 0.85,
  })
  assert.equal(samePersona.shouldCreate, false)

  // 同一个 SQLite 文件可同时托管 priestess 与第三人格 kaltsit 的独立留言槽
  const t = makeTmp('voidia-pg5-')
  const dbPath = join(t.dir, 'notes.sqlite')
  const priestessStore = openPriestessNoteStore(dbPath)
  const kalStore = openChannelNoteStore(dbPath, { targetPersona: 'kaltsit' })
  try {
    priestessStore.createNote({ content: '普瑞赛斯留言正文', triggerReason: 'extreme', valence: -0.8, arousal: 0.9 })
    kalStore.createNote({ content: '凯尔希留言正文', triggerReason: 'extreme', valence: -0.8, arousal: 0.9 })

    // 未切到 kaltsit 时锁定不泄露正文
    const locked = kalStore.unlockForPersona('voidia')
    assert.equal(locked.unlocked, false)
    if (!locked.unlocked) assert.match(locked.hint, /kaltsit/)

    // 切到 kaltsit 仅解锁 kaltsit 留言，不串读 priestess 留言
    const unlocked = kalStore.unlockForPersona('kaltsit')
    assert.equal(unlocked.unlocked, true)
    if (unlocked.unlocked) {
      assert.equal(unlocked.notes.length, 1)
      assert.equal(unlocked.notes[0]!.content, '凯尔希留言正文')
      assert.equal(unlocked.notes[0]!.targetPersona, 'kaltsit')
    }

    // priestess 槽位完好独立
    const pPending = priestessStore.pendingHint()
    assert.ok(pPending !== null)
    const pUnlocked = priestessStore.unlockForPersona('priestess')
    assert.equal(pUnlocked.unlocked, true)
    if (pUnlocked.unlocked) {
      assert.equal(pUnlocked.notes.length, 1)
      assert.equal(pUnlocked.notes[0]!.content, '普瑞赛斯留言正文')
    }
  } finally {
    kalStore.close()
    priestessStore.close()
    t.cleanup()
  }
})
