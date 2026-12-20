/**
 * M1–M3 加固 · 认知编译三投影的 sensitivity 继承。
 *
 * 旧实现只在 turn/fact/observation 上保存 local-only；PolicyMem / Timeline /
 * WorldModel 的派生行没有 sensitivity，导致 localOnlyRoots 配置时只能整体禁用编译。
 * 这里钉住：来源含 local-only 则投影 local-only（单调、合并保持）、标准来源保持
 * standard、local-only 原文不送生成器、旧库打开时自动补列并回填。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore, type TextGenerator } from '../../src/memory/index.ts'
import { SCHEMA } from '../../src/memory/schema.ts'
import { makeTmp } from '../support/tmp.ts'

function fakeGen(replies: string[] = ['[]']): TextGenerator & { prompts: string[] } {
  const prompts: string[] = []
  let i = 0
  return {
    model: 'fake-cognitive-sensitivity',
    prompts,
    async generate(prompt: string): Promise<string> {
      prompts.push(prompt)
      const reply = replies[Math.min(i, replies.length - 1)] ?? '[]'
      i += 1
      return reply
    },
  }
}

test('CGS1 PolicyMem：local-only 从 turn/fact 继承、合并单调保持，且原文不送生成器', async () => {
  const t = makeTmp('voidia-cgs1-')
  const store = MemoryStore.open(t.db())
  try {
    // 含「偏好」关键词但不匹配确定性偏好句式：旧实现会把它送进 generator。
    const secretTurn = store.recordTurn({
      actor: 'system', sessionId: 's-cgs1-secret', turnIndex: 0, speaker: 'user',
      text: '我的偏好是一件代号 SECRET-LENS-9 的镜头。',
      sensitivity: 'local-only',
      occurredAtMs: 1_700_000_000_000,
    })
    // 同一句偏好先 local-only 后 standard：合并后必须保持 local-only（污点单调）。
    store.recordTurn({
      actor: 'system', sessionId: 's-cgs1-a', turnIndex: 0, speaker: 'user',
      text: '我偏好周末去海湾徒步。',
      sensitivity: 'local-only',
      occurredAtMs: 1_700_000_001_000,
    })
    store.recordTurn({
      actor: 'system', sessionId: 's-cgs1-b', turnIndex: 0, speaker: 'user',
      text: '我偏好周末去海湾徒步。',
      occurredAtMs: 1_700_000_002_000,
    })
    // 事实自身默认 standard，但来源 turn 是 local-only：规则必须继承来源的 local-only。
    store.assertFact({
      actor: 'system', subject: '博士', predicate: '相机偏好', object: 'SECRET-LENS-9', slot: '相机',
      provenance: 'inferred', confirmationBasis: 'model-inferred', confidence: 0.75,
      validFromMs: 1_700_000_000_000, sourceTurnIds: [secretTurn],
    })
    store.assertFact({
      actor: 'system', subject: '博士', predicate: '饮品偏好', object: '手冲黑咖啡', slot: '饮品',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
      validFromMs: 1_700_000_003_000, sourceTurnIds: [],
    })

    const gen = fakeGen()
    const result = await store.compileCognitiveProjections({ generator: gen, nowMs: 1_700_000_010_000 })
    assert.equal(result.policy.abortedByConflict, false)

    const rules = store.listPolicyRules({ limit: 100 })
    const secretRule = rules.find((r) => r.ruleText.includes('SECRET-LENS-9'))
    assert.ok(secretRule, '事实派生的相机偏好规则应存在')
    assert.equal(secretRule!.sensitivity, 'local-only', '事实 sensitivity=standard 但来源 turn 为 local-only，规则必须继承')

    const walkRule = rules.find((r) => r.ruleText.includes('海湾徒步'))
    assert.ok(walkRule, '偏好句式派生的规则应存在')
    assert.equal(walkRule!.sensitivity, 'local-only', 'local-only 规则被同文 standard 来源合并后不得降级')

    const coffeeRule = rules.find((r) => r.ruleText.includes('手冲黑咖啡'))
    assert.ok(coffeeRule, '标准事实派生的规则应存在')
    assert.equal(coffeeRule!.sensitivity, 'standard')

    assert.equal(
      gen.prompts.some((p) => p.includes('SECRET-LENS-9')),
      false,
      'local-only turn 原文绝不能进入模型生成器提示词',
    )

    const hit = store.searchPolicyRules({ text: 'SECRET-LENS-9', limit: 10 })
      .find((r) => r.ruleId === secretRule!.ruleId)
    assert.equal(hit?.sensitivity, 'local-only', 'searchPolicyRules 必须返回 sensitivity')
  } finally {
    t.cleanup(store)
  }
})

test('CGS2 Timeline / WorldModel：从来源 turn/fact 继承 local-only，同值合并与查询保持', async () => {
  const t = makeTmp('voidia-cgs2-')
  const store = MemoryStore.open(t.db())
  try {
    const secretTurn = store.recordTurn({
      actor: 'system', sessionId: 's-cgs2-secret', turnIndex: 0, speaker: 'user',
      text: '在「隐秘基地」完成了机密校准。',
      sensitivity: 'local-only',
      occurredAtMs: 1_700_100_000_000,
    })
    const publicTurn = store.recordTurn({
      actor: 'system', sessionId: 's-cgs2-public', turnIndex: 0, speaker: 'user',
      text: '在「公开中心」完成了公开校准。',
      occurredAtMs: 1_700_100_001_000,
    })
    store.recordTurn({
      actor: 'system', sessionId: 's-cgs2-plain', turnIndex: 0, speaker: 'user',
      text: '在「公开广场」完成了公开校准。',
      occurredAtMs: 1_700_100_001_500,
    })
    // 事实显式 local-only，但来源 turn 是 standard：WorldModel 必须继承事实的 local-only。
    store.assertFact({
      actor: 'system', subject: '博士', predicate: '机密参数', object: '蓝鲸-7 参数', slot: '机密参数',
      provenance: 'inferred', confirmationBasis: 'model-inferred', confidence: 0.75,
      validFromMs: 1_700_100_002_000, sourceTurnIds: [publicTurn], sensitivity: 'local-only',
    })
    // 标准来源的事实必须保持 standard。
    store.assertFact({
      actor: 'system', subject: '博士', predicate: '饮品偏好', object: '手冲黑咖啡', slot: '饮品',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
      validFromMs: 1_700_100_003_000, sourceTurnIds: [publicTurn],
    })

    await store.compileCognitiveProjections({ nowMs: 1_700_100_010_000 })

    const secretEvents = store.queryTimeline({ text: '隐秘基地', limit: 20 })
    assert.ok(secretEvents.length >= 1, '应编译出隐秘基地时间线')
    for (const ev of secretEvents) {
      assert.equal(ev.sensitivity, 'local-only', 'Timeline 必须继承 local-only turn')
    }
    // 公开中心这一轮挂着一条 local-only fact：事件也必须是 local-only（事实→时间线传染）。
    // 另用没有 local-only 关联的「公开广场」验证 standard 路径。
    const publicEvents = store.queryTimeline({ text: '公开广场', limit: 20 })
    assert.ok(publicEvents.length >= 1)
    const publicOnly = publicEvents.filter((ev) => ev.eventSummary.includes('公开广场'))
    assert.ok(publicOnly.length >= 1, '应包含公开中心的 Timeline 事件')
    for (const ev of publicOnly) assert.equal(ev.sensitivity, 'standard')

    const states = store.listWorldStates({ limit: 100 })
    const secretState = states.find((s) => s.currentValue === '蓝鲸-7 参数')
    const coffeeState = states.find((s) => s.currentValue === '手冲黑咖啡')
    assert.ok(secretState && coffeeState)
    assert.equal(secretState!.sensitivity, 'local-only', 'WorldModel 必须继承 local-only fact')
    assert.equal(coffeeState!.sensitivity, 'standard')

    const searched = store.searchWorldStates({ text: '机密参数', limit: 10 })
      .find((s) => s.stateId === secretState!.stateId)
    assert.equal(searched?.sensitivity, 'local-only', 'searchWorldStates 必须返回 sensitivity')
    const history = store.worldStateHistory('博士', '机密参数')
    assert.ok(history.length >= 1)
    for (const row of history) assert.equal(row.sensitivity, 'local-only', '历史状态同样保持 sensitivity')

    // 同值合并：后到的 standard 来源不得把已有 local-only 状态降级。
    store.assertFact({
      actor: 'system', subject: '博士', predicate: '机密参数', object: '蓝鲸-7 参数', slot: '机密参数',
      provenance: 'inferred', confirmationBasis: 'model-inferred',
      validFromMs: 1_700_100_004_000, sourceTurnIds: [publicTurn],
    })
    await store.compileWorldModel({ nowMs: 1_700_100_020_000 })
    const merged = store.listWorldStates({ limit: 100 }).find((s) => s.stateId === secretState!.stateId)
    assert.equal(merged?.sensitivity, 'local-only', '同值合并后 local-only 不得降级为 standard')
    assert.ok(secretTurn.length > 0, 'local-only 源 turn 应存在')
  } finally {
    t.cleanup(store)
  }
})

function legacyCognitiveSchema(): string {
  let schema = SCHEMA
  for (const table of ['mem_policy_rules', 'mem_timeline_events', 'mem_world_states']) {
    const start = schema.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (`)
    assert.ok(start >= 0, `SCHEMA 缺少 ${table}`)
    const end = schema.indexOf(');', start)
    assert.ok(end > start)
    const block = schema.slice(start, end + 2)
    const stripped = block.replace(/^[ \t]*sensitivity[ \t]+TEXT[^\n]*\n/m, '')
    assert.notEqual(stripped, block, `${table} 旧 schema 应含 sensitivity 列以便本测试剥离`)
    schema = schema.slice(0, start) + stripped + schema.slice(end + 2)
  }
  return schema
}

test('CGS3 旧认知投影库打开时补 sensitivity 列，并从来源回填 local-only', () => {
  const t = makeTmp('voidia-cgs3-')
  try {
    const path = t.db()
    const raw = new DatabaseSync(path)
    raw.exec(legacyCognitiveSchema())
    const insTurn = raw.prepare(
      'INSERT INTO mem_turns (turn_id, session_id, turn_index, speaker, origin, sensitivity) VALUES (?,?,?,?,?,?)',
    )
    insTurn.run('turn-secret-old', 's-old', 0, 'user', 'live', 'local-only')
    insTurn.run('turn-standard-old', 's-old', 1, 'user', 'live', 'standard')
    raw.prepare(
      `INSERT INTO mem_policy_rules (rule_id, domain, rule_text, provenance, confirmation_basis, source_turn_ids, updated_at_ms)
       VALUES (?,?,?,?,?,?,?)`,
    ).run('rule-old-local', 'd', '旧私密规则 OLD-SECRET-RULE', 'stated', 'owner-stated', '["turn-secret-old"]', 1)
    raw.prepare(
      `INSERT INTO mem_policy_rules (rule_id, domain, rule_text, provenance, confirmation_basis, source_turn_ids, updated_at_ms)
       VALUES (?,?,?,?,?,?,?)`,
    ).run('rule-old-standard', 'd', '旧公开规则', 'stated', 'owner-stated', '["turn-standard-old"]', 1)
    raw.prepare(
      `INSERT INTO mem_timeline_events (event_id, entity_key, event_summary, session_id, source_turn_ids, updated_at_ms)
       VALUES (?,?,?,?,?,?)`,
    ).run('tl-old-local', '旧实体', '旧私密时间线 OLD-SECRET-TL', 's-old', '["turn-secret-old"]', 1)
    raw.prepare(
      `INSERT INTO mem_timeline_events (event_id, entity_key, event_summary, session_id, source_turn_ids, updated_at_ms)
       VALUES (?,?,?,?,?,?)`,
    ).run('tl-old-standard', '公开实体', '旧公开时间线', 's-old', '["turn-standard-old"]', 1)
    raw.prepare(
      `INSERT INTO mem_world_states (state_id, subject, slot_key, current_value, provenance, confirmation_basis, source_turn_ids, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run('ws-old-local', '博士', '旧私密槽', 'OLD-SECRET-WS', 'stated', 'owner-stated', '["turn-secret-old"]', 1)
    raw.prepare(
      `INSERT INTO mem_world_states (state_id, subject, slot_key, current_value, provenance, confirmation_basis, source_turn_ids, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run('ws-old-standard', '博士', '旧公开槽', '旧公开值', 'stated', 'owner-stated', '["turn-standard-old"]', 1)
    raw.close()

    const store = MemoryStore.open(path)
    try {
      const rules = store.listPolicyRules({ limit: 50 })
      assert.equal(rules.find((r) => r.ruleId === 'rule-old-local')?.sensitivity, 'local-only')
      assert.equal(rules.find((r) => r.ruleId === 'rule-old-standard')?.sensitivity, 'standard')
      // 旧行没有 FTS/锚点规范化回填，直接读库核对迁移结果（查询路径见 CGS2）。
      const verify = new DatabaseSync(path, { readOnly: true })
      try {
        const one = verify.prepare('SELECT sensitivity FROM mem_timeline_events WHERE event_id = ?')
        assert.equal((one.get('tl-old-local') as { sensitivity: string }).sensitivity, 'local-only')
        assert.equal((one.get('tl-old-standard') as { sensitivity: string }).sensitivity, 'standard')
      } finally {
        verify.close()
      }
      const states = store.listWorldStates({ limit: 50 })
      assert.equal(states.find((s) => s.stateId === 'ws-old-local')?.sensitivity, 'local-only')
      assert.equal(states.find((s) => s.stateId === 'ws-old-standard')?.sensitivity, 'standard')
    } finally {
      store.close()
    }
  } finally {
    t.cleanup()
  }
})
