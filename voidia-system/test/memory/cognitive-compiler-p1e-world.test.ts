/**
 * P1-e / ADR-02 认知编译器（PolicyMem → Timeline → WorldModel）回归测试（CC6–CC10）：
 * - CC6 PolicyMem 本地向量召回、minSim 门控与 L4 vectors 级联清理。
 * - CC7 P1 实体级提示词约束与 WorldModel 多值并存槽/单值覆盖槽分化。
 * - CC8 P2 Timeline 锚定实体优先直取与多词共现/停用时间词去噪。
 * - CC9 E1b 客观时间/计数回溯查询不得被擦边向量强插挤掉直接字面命中。
 * - CC10 无向量时寒暄句不触发 policy-expand 兜底；长会话展开优先取最新 turn。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { buildFactPrompt } from '../../src/memory/index.ts'
import {
  cleanupTempStores,
  openTempStore,
} from '../support/cognitive-compiler-fixture.ts'

after(cleanupTempStores)
test('CC6 PolicyMem 本地向量召回、minSim 门控与 L4 vectors 级联清理', async () => {
  const { store, dbPath } = openTempStore('voidia-p1e-cc6-')

  const tComedy = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc6-comedy',
    turnIndex: 0,
    speaker: 'user',
    text: "I prefer stand-up comedy specials like John Mulaney's Kid Gorgeous on weekends.",
    occurredAtMs: 1_700_000_000_000,
    sourceTrust: 'owner',
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc6-chore',
    turnIndex: 0,
    speaker: 'user',
    text: 'Yesterday I washed the car and reorganized garage storage bins.',
    occurredAtMs: 1_700_100_000_000,
  })

  await store.compilePolicyRules({ nowMs: 1_700_200_000_000 })

  // 1. 零向量纯字面：推荐偏好查询经 PolicyMem 召回源 turn
  const hitRules = store.searchPolicyRules({
    text: 'stand-up comedy specials',
    limit: 5,
  })
  assert.ok(hitRules.some((r) => /stand-up comedy/i.test(r.ruleText)), 'searchPolicyRules should match compiled preference')

  const hits = store.search({
    text: 'Can you recommend a show or movie tonight?',
    policyQuota: 4,
    limit: 8,
  })
  const recalled = hits.find((h) => h.id === tComedy)
  assert.ok(recalled !== undefined, 'PolicyMem recall must surface preference source turn for recommendation queries')
  assert.ok(
    recalled.recallPath === 'policy-expand' || (recalled.recallPaths ?? []).includes('policy-expand'),
  )

  // 2. 无关提问且无 FTS 命中 -> 返回空
  const missRules = store.searchPolicyRules({
    text: 'Should I repaint the garage shelving units?',
    limit: 5,
  })
  assert.equal(missRules.length, 0, 'unrelated query without overlap must return empty rules')

  // 3. L4 forget() 级联清理 policy_rule 及旧库遗留的 mem_vectors
  const compiledRuleIds = store.listPolicyRules({ limit: 20 }).map((r) => r.ruleId)
  assert.ok(compiledRuleIds.length >= 1)
  {
    const seed = new DatabaseSync(dbPath)
    const dummy = new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer)
    for (const rid of compiledRuleIds) {
      seed.prepare(
        'INSERT INTO mem_vectors (owner_kind, owner_id, model, dim, vector, updated_at_ms) VALUES (?,?,?,?,?,?)',
      ).run('policy_rule', rid, 'legacy', 4, dummy, Date.now())
    }
    seed.close()
  }
  const plan = store.planForget([tComedy])
  assert.ok(plan.vectors >= 1, 'ForgetPlan must count derived legacy policy_rule vector')
  const fRes = store.forget([tComedy], 'owner')
  assert.equal(fRes.ok, true)

  const raw = new DatabaseSync(dbPath, { readOnly: true })
  const vecCnt = (raw.prepare(`SELECT count(*) AS c FROM mem_vectors WHERE owner_kind = 'policy_rule'`).get() as { c: number }).c
  raw.close()
  assert.equal(vecCnt, 0, 'L4 forget must delete legacy policy_rule vectors from mem_vectors')

  // 4. 同域 model-inferred 规则共存不互相退役 + 闲聊寒暄句不进 PolicyMem + WorldModel 字面检索入 Top-8
  const { store: s2 } = openTempStore('voidia-p1e-cc6-b-')
  const tPool = s2.recordTurn({
    actor: 'system',
    sessionId: 's-cc6b-1',
    turnIndex: 0,
    speaker: 'user',
    text: 'I like hotels with a rooftop pool and great skyline view.',
    occurredAtMs: 1_700_000_000_000,
  })
  s2.recordTurn({
    actor: 'system',
    sessionId: 's-cc6b-2',
    turnIndex: 0,
    speaker: 'user',
    text: 'I like these ideas! Also I prefer rooms with a fireplace.',
    occurredAtMs: 1_700_050_000_000,
  })
  s2.assertFact({
    actor: 'system',
    subject: 'user',
    predicate: '偏好',
    object: '带屋顶泳池和城市夜景',
    slot: '酒店设施偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tPool],
  })
  s2.assertFact({
    actor: 'system',
    subject: 'user',
    predicate: '偏好',
    object: '带壁炉的房间',
    slot: '酒店设施偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
  })

  // WorldModel 装备事实（无 literal 重叠提问 "accessories for my photography setup"）+ 9 条弱字面 FTS 干扰轮
  const tGear = s2.recordTurn({
    actor: 'system',
    sessionId: 's-cc6b-gear',
    turnIndex: 0,
    speaker: 'user',
    text: 'I just upgraded to a Sony A7R IV full-frame body for mountain trips.',
    occurredAtMs: 1_700_080_000_000,
  })
  s2.assertFact({
    actor: 'system',
    subject: 'user',
    predicate: '设备型号',
    object: 'Sony A7R IV',
    slot: '相机型号',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tGear],
  })
  const tDirectFts = s2.recordTurn({
    actor: 'system',
    sessionId: 's-cc6b-direct',
    turnIndex: 0,
    speaker: 'user',
    text: 'Here are several camera accessories that complement a current photography setup cleanly.',
    occurredAtMs: 1_700_090_000_000,
  })
  let tWeakOverlap = ''
  for (let i = 0; i < 8; i++) {
    const tid = s2.recordTurn({
      actor: 'system',
      sessionId: `s-cc6b-weak-${i}`,
      turnIndex: 0,
      speaker: 'user',
      text: `Note #${i}: looking for photography setup tips or random accessory note.`,
      occurredAtMs: 1_700_010_000_000 + i * 1000,
    })
    if (i === 0) tWeakOverlap = tid
  }
  s2.assertFact({
    actor: 'system',
    subject: 'user',
    predicate: '摄影辅助',
    object: 'photography setup generic strap',
    slot: '相机配件杂项',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tWeakOverlap],
  })

  await s2.compilePolicyRules({ nowMs: 1_700_100_000_000 })
  s2.compileWorldModel({ nowMs: 1_700_100_000_000 })

  const activeHotelRules = s2.listPolicyRules({ limit: 50 }).filter((r) => r.domain === '酒店设施偏好')
  assert.equal(activeHotelRules.length, 2, 'non-exclusive model-inferred rules in same domain must coexist')
  assert.equal(
    s2.listPolicyRules({ limit: 50 }).some((r) => /^I like these ideas!?$/i.test(r.ruleText)),
    false,
    'chitchat filler must be excluded from PolicyMem',
  )

  const wsHits = s2.searchWorldStates({
    text: 'Sony A7R IV',
    limit: 5,
  })
  assert.ok(wsHits.some((w) => w.currentValue === 'Sony A7R IV'))

  const top8 = s2.search({
    text: '我的相机型号是什么',
    policyQuota: 4,
    worldStateQuota: 4,
    limit: 8,
  })
  const turnIdsTop8 = top8.filter((h) => h.kind === 'turn').map((h) => h.id)
  assert.ok(turnIdsTop8.includes(tGear), 'WorldModel equipment turn must enter top-8 via slot expansion')

  const directHits = s2.search({
    text: 'camera accessories complement current photography setup',
    policyQuota: 4,
    worldStateQuota: 4,
    limit: 8,
  }).filter((h) => h.kind === 'turn').map((h) => h.id)
  assert.equal(directHits[0], tDirectFts, 'direct FTS match must stay #1')
})

test('CC7 P1 实体级提示词约束与 WorldModel 多值并存槽/单值覆盖槽分化', () => {
  const { store, dbPath } = openTempStore('voidia-p1e-cc7-')

  // 1. 多值并存槽（课程、酒店设施偏好）的 model-inferred 事实并存活跃不互相退役，且均在 FTS 中可检
  const tCocktail = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-1',
    turnIndex: 0,
    speaker: 'user',
    text: 'I take a cocktail-making class on Fridays.',
    occurredAtMs: 1_700_000_000_000,
  })
  const tJapanese = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-2',
    turnIndex: 0,
    speaker: 'user',
    text: 'Started Japanese language classes this month.',
    occurredAtMs: 1_700_100_000_000,
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '正在学习',
    object: 'cocktail-making class on Fridays',
    slot: '课程',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tCocktail],
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '正在学习',
    object: 'Japanese language classes',
    slot: '课程',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tJapanese],
  })

  const tPool = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-3',
    turnIndex: 0,
    speaker: 'user',
    text: 'Prefer hotels with a rooftop pool.',
    occurredAtMs: 1_700_050_000_000,
  })
  const tFireplace = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-4',
    turnIndex: 0,
    speaker: 'user',
    text: 'Also love rooms with a fireplace.',
    occurredAtMs: 1_700_150_000_000,
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '偏好',
    object: '带屋顶泳池',
    slot: '酒店设施偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tPool],
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '偏好',
    object: '带壁炉',
    slot: '酒店设施偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tFireplace],
  })

  // 2. 标量单值覆盖槽（居住地、5K个人最好成绩）仍正确退役旧值并保留演进链
  const tCityOld = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-5',
    turnIndex: 0,
    speaker: 'user',
    text: 'I live in Chicago.',
    occurredAtMs: 1_700_000_000_000,
  })
  const tCityNew = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc7-6',
    turnIndex: 0,
    speaker: 'user',
    text: 'Moved to Melbourne.',
    occurredAtMs: 1_700_200_000_000,
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '居住在',
    object: 'Chicago',
    slot: '居住地',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tCityOld],
  })
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '居住在',
    object: 'Melbourne',
    slot: '居住地',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: [tCityNew],
  })

  const first = store.compileWorldModel({ nowMs: 1_700_300_000_000 })
  assert.equal(first.abortedByConflict, false)

  const activeCourses = store.listWorldStates({ limit: 50 }).filter((w) => w.slotKey === '课程')
  assert.equal(activeCourses.length, 2, 'additive slot 课程 must keep both inferred courses active')
  assert.ok(activeCourses.some((w) => w.currentValue.includes('cocktail-making')))
  assert.ok(activeCourses.some((w) => w.currentValue.includes('Japanese')))

  const activeHotel = store.listWorldStates({ limit: 50 }).filter((w) => w.slotKey === '酒店设施偏好')
  assert.equal(activeHotel.length, 2, 'additive slot 酒店设施偏好 must keep rooftop pool and fireplace coexisting')

  const raw = new DatabaseSync(dbPath, { readOnly: true })
  const ftsCocktail = (raw.prepare(`SELECT count(*) AS c FROM mem_fts_world_states WHERE mem_fts_world_states MATCH '"cocktail"'`).get() as { c: number }).c
  raw.close()
  assert.equal(ftsCocktail, 1, 'coexisting additive state must remain indexed in mem_fts_world_states')

  const cityHist = store.worldStateHistory('博士', '居住地')
  assert.equal(cityHist.length, 2)
  assert.equal(cityHist[0]!.status, 'retired')
  assert.equal(cityHist[0]!.currentValue, 'Chicago')
  assert.equal(cityHist[1]!.status, 'active')
  assert.equal(cityHist[1]!.currentValue, 'Melbourne')
  assert.equal(cityHist[1]!.previousStateId, cityHist[0]!.stateId)

  // 3. 多值并存槽幂等重跑不重复插入
  const second = store.compileWorldModel({ nowMs: 1_700_350_000_000 })
  assert.equal(second.written, 0)
  assert.equal(second.retired, 0)
  assert.equal(store.listWorldStates({ limit: 50 }).filter((w) => w.slotKey === '课程').length, 2)

  // 4. buildFactPrompt 包含统一主语「博士」约束与禁止泛槽提示
  const prompt = buildFactPrompt([{ index: 0, speaker: 'user', text: 'I like stand-up comedy.' }])
  assert.ok(prompt.includes('用户本人统一写「博士」'))
  for (const banned of ['课程', '活动', '兴趣爱好']) {
    assert.ok(prompt.includes(banned), `fact prompt must mention banned coarse slot ${banned}`)
  }
})

test('CC8 P2 Timeline: 锚定实体优先直取与多词共现/停用时间词去噪', () => {
  const { store } = openTempStore('voidia-p1e-cc8-')

  // 1. 目标跨会话实体 Nordstrom（2 条不同时间事件）+ 3 条含泛时间词的无关干扰实体
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-n1',
    turnIndex: 0,
    speaker: 'user',
    text: 'I stopped by Nordstrom and picked up a pair of running shoes.',
    occurredAtMs: 1_700_000_000_000,
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-n2',
    turnIndex: 0,
    speaker: 'user',
    text: 'Went back to Nordstrom during their anniversary sale for winter jackets.',
    occurredAtMs: 1_700_800_000_000,
  })

  // 3 个含 last/months/ago/recent/visited 泛词的无关实体事件
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-noise1',
    turnIndex: 0,
    speaker: 'user',
    text: 'I visited "Science Museum" last week and saw a planetarium show.',
    occurredAtMs: 1_699_000_000_000,
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-noise2',
    turnIndex: 0,
    speaker: 'user',
    text: 'Started "Meal Prep Sunday" several months ago to save weekday time.',
    occurredAtMs: 1_699_100_000_000,
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-noise3',
    turnIndex: 0,
    speaker: 'user',
    text: 'My friend recommended "Blue Bottle" during a recent coffee chat.',
    occurredAtMs: 1_699_200_000_000,
  })

  // 2. FTS 纯多词共现场景（无专名/引号实体）：多词命中实体压倒单词干扰实体
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-pottery',
    turnIndex: 0,
    speaker: 'user',
    text: 'signed up for a beginner pottery wheel glazing workshop on the weekend.',
    occurredAtMs: 1_700_500_000_000,
  })
  store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-wheel-noise',
    turnIndex: 0,
    speaker: 'user',
    text: 'replaced the squeaky steering wheel cover on my bike months ago.',
    occurredAtMs: 1_699_300_000_000,
  })

  const compiled = store.compileTimeline({ nowMs: 1_701_000_000_000 })
  assert.equal(compiled.abortedByConflict, false)
  assert.ok(compiled.written >= 7)

  const nordstromChain = store.queryTimeline({
    text: 'How many months have passed since my last Nordstrom sale visit?',
    limit: 8,
  })
  assert.equal(nordstromChain.length, 2, `expected only 2 Nordstrom events, got ${nordstromChain.length}`)
  assert.deepEqual(nordstromChain.map((e) => e.sessionId), ['s-cc8-n1', 's-cc8-n2'])
  assert.ok(nordstromChain.every((e) => e.entityKey === 'nordstrom'))

  const ftsMulti = store.queryTimeline({
    text: 'pottery wheel glazing workshop',
    limit: 8,
  })
  assert.equal(ftsMulti.length, 1, `expected only multi-token matching event, got ${ftsMulti.length}`)
  assert.equal(ftsMulti[0]!.sessionId, 's-cc8-pottery')

  // 3. GENERIC_SUBJECTS（博士/user）桶不整体展开，只返回实际多词命中的单条事件
  const tLaundry = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-gen-1',
    turnIndex: 0,
    speaker: 'user',
    text: 'sorting my weekly laundry colors and detergent schedule.',
    occurredAtMs: 1_698_000_000_000,
  })
  const tFishing = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-gen-2',
    turnIndex: 0,
    speaker: 'user',
    text: 'packed fly fishing flies and river waders for the weekend.',
    occurredAtMs: 1_698_100_000_000,
  })
  const tBaking = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc8-gen-3',
    turnIndex: 0,
    speaker: 'user',
    text: 'attended a baking class at a culinary school to make a birthday cake.',
    occurredAtMs: 1_700_900_000_000,
  })
  for (const [tid, obj] of [
    [tLaundry, 'weekly laundry schedule'],
    [tFishing, 'fly fishing gear'],
    [tBaking, 'baking class birthday cake'],
  ] as const) {
    store.assertFact({
      actor: 'system',
      subject: '博士',
      predicate: '事件',
      object: obj,
      slot: `slot-${tid}`,
      provenance: 'inferred',
      confirmationBasis: 'model-inferred',
      sourceTurnIds: [tid],
    })
  }
  store.compileTimeline({ nowMs: 1_701_100_000_000 })

  const genericRes = store.queryTimeline({
    text: 'baking class culinary school birthday cake',
    limit: 8,
  })
  assert.equal(genericRes.length, 1, `expected only matching generic-subject baking turn, got ${genericRes.length}`)
  assert.equal(genericRes[0]!.sessionId, 's-cc8-gen-3')
})

test('CC9 E1b 发现修复：客观时间/计数回溯查询不得被 PolicyMem 擦边向量 0.94 强插挤掉第 8 名直接字面命中', async () => {
  const { store } = openTempStore('voidia-p1e-cc9-')

  // 8 条客观历史记录（第 8 条是排在末尾的真实目标命中）
  const literalIds: string[] = []
  for (let i = 1; i <= 8; i++) {
    literalIds.push(store.recordTurn({
      actor: 'system',
      sessionId: `s-cc9-lit-${i}`,
      turnIndex: 0,
      speaker: 'user',
      text: `Hardware store receipt #${i}: purchased bolts and brackets${i < 8 ? ' hardware store' : ''}.`,
      occurredAtMs: 1_700_000_000_000 + (9 - i) * 10_000,
    }))
  }
  const eighthTarget = literalIds[7]!

  // 1 条无关偏好规则，但在 bge-m3 各向异性空间中擦边越过 minSim=0.50（sim ≈ 0.56）
  const tPrefNoise = store.recordTurn({
    actor: 'system',
    sessionId: 's-cc9-pref',
    turnIndex: 0,
    speaker: 'user',
    text: 'I prefer stainless steel kitchenware over plastic containers.',
    occurredAtMs: 1_700_200_000_000,
  })
  await store.compilePolicyRules({ nowMs: 1_700_300_000_000 })

  // 1) 纯客观过去回溯问题：不得让无关偏好规则挤走第 8 名直接 FTS 命中
  const factualHits = store.search({
    text: 'How many days passed since I visited the hardware store?',
    policyQuota: 4,
    limit: 8,
  }).filter((h) => h.kind === 'turn')
  const factualIds = factualHits.map((h) => h.id)
  assert.ok(factualIds.includes(eighthTarget), '客观计数/时间回溯查询不得被无关偏好挤掉第 8 名字面命中')
  assert.equal(factualIds.includes(tPrefNoise), false, '无关偏好在客观查询下不应盖过 8 条真实字面命中')

  // 2) 对照：显式推荐/建议查询经字面偏好召回源 turn
  const recHits = store.search({
    text: 'Can you recommend stainless steel containers for my kitchenware?',
    policyQuota: 4,
    limit: 8,
  }).filter((h) => h.kind === 'turn')
  assert.ok(recHits.some((h) => h.id === tPrefNoise), '推荐/建议类查询必须保留 PolicyMem 偏好召回')
})

test('CC10 无向量时寒暄句不得触发 policy-expand 兜底污染；长会话展开优先取最新 turn', async () => {
  const { store } = openTempStore('voidia-p1e-cc10-')
  const turnIds: string[] = []
  const baseMs = 1_796_250_000_000
  const texts = [
    '资料过大你分批次学习一下《应用光学》',
    '已提取 717 页文本，共 22 章',
    '按章节分批整理',
    '22 章已全部整理完毕',
    '先学习第一章',
    '第一章已学习完毕',
    '继续学习第二章',
    '第二章已学习完毕',
    '继续学习第三章',
    '第三章已学习完毕',
    '继续学习第四章',
    '已归档，前四章学习进度已保存，下次继续学习第五章',
  ]
  for (let i = 0; i < texts.length; i++) {
    turnIds.push(store.recordTurn({
      actor: 'system',
      sessionId: 's-cc10-optics',
      turnIndex: i,
      speaker: i % 2 === 0 ? 'user' : 'assistant',
      text: texts[i]!,
      occurredAtMs: baseMs + i * 60_000,
    }))
  }
  store.assertFact({
    actor: 'system',
    subject: '博士',
    predicate: '偏好',
    object: '按章顺序学习光学教材',
    slot: '学习偏好',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: turnIds,
  })
  store.assertFact({
    actor: 'system',
    subject: 'app_optics_text',
    predicate: 'status',
    object: 'chapters 1-4 completed, chapter 5 pending',
    slot: 'project-status',
    provenance: 'inferred',
    confirmationBasis: 'model-inferred',
    sourceTurnIds: turnIds,
  })
  await store.compileCognitiveProjections({ nowMs: baseMs + 20 * 60_000 })

  // 1) 无向量寒暄句零字面命中时，绝不得把无关偏好规则对应的早期对话灌进结果
  const greetHits = store.search({
    text: '嗨！普瑞赛斯。',
    limit: 5,
    policyQuota: 4,
    timelineQuota: 4,
    worldStateQuota: 4,
  })
  assert.equal(greetHits.length, 0, `寒暄句不应命中无关偏好兜底，实际返回 ${greetHits.length} 条`)

  // 2) 偏好/建议类查询触发 policy-expand 兜底时，必须优先展开最新进展（末尾 turn），而非从最早截断停在第一章
  const prefHits = store.search({
    text: '给我推荐接下来的安排',
    limit: 4,
    policyQuota: 2,
  })
  const prefTurnIds = prefHits.filter((h) => h.kind === 'turn').map((h) => h.id)
  assert.ok(
    prefTurnIds.includes(turnIds[turnIds.length - 1]!),
    `偏好兜底展开应优先包含最新归档 turn，实际仅含：${prefTurnIds.map((id) => turnIds.indexOf(id)).join(',')}`,
  )
  assert.equal(
    prefTurnIds.includes(turnIds[0]!),
    false,
    '最新优先截断后不应只保留最早的开场 turn',
  )

  // 3) world-state-expand 命中多源 turn 时同样优先展开最新 turn
  const wsHits = store.search({
    text: 'app_optics_text',
    limit: 4,
    worldStateQuota: 2,
  })
  const wsTurnIds = wsHits.filter((h) => h.kind === 'turn').map((h) => h.id)
  assert.ok(
    wsTurnIds.includes(turnIds[turnIds.length - 1]!),
    `world-state-expand 应优先包含最新 turn，实际：${wsTurnIds.map((id) => turnIds.indexOf(id)).join(',')}`,
  )
})
