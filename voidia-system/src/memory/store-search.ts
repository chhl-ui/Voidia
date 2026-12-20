/**
 * MemoryStore 零向量纯字面混合检索实现（FTS5 + LIKE 兜底 + 实体扩散 + 时间线/世界模型/策略融合）。
 *
 * 受 479 题 LongMemEval 检索门禁守卫。
 */
import { extractEntities } from './extract.ts'
import {
  isPreferenceSeekingQuery,
  listActivePolicyRules,
  searchActivePolicyRules,
} from './policy-mem.ts'
import { parseTemporalHints } from './temporal-hints.ts'
import { queryTimeline } from './timeline.ts'
import { tokenize } from './tokenize.ts'
import { coerceSourceTrust } from './trust.ts'
import {
  canonicalizeSubjectNorm,
  findRetiredStateTurnIds,
  isAdditiveWorldSlot,
  searchActiveWorldStates,
} from './world-model.ts'
import { DEFAULT_LIMIT, SCOPE, type StoreInternalContext } from './store-context.ts'
import {
  collectSourceTurnIds,
  countHits,
  escapeLike,
  recency,
  RECENCY_WEIGHT,
  rowImportance,
  SPREAD_RRF_WEIGHT,
  TEMPORAL_HINT_BOOST,
} from './store-helpers.ts'
import { searchObservations } from './store-observations.ts'
import type { MemoryHit, MemoryQuery, Origin, PolicyRuleRow, RecallPath } from './types.ts'


function expandTurnsByIds(
  ctx: StoreInternalContext,
  turnIds: readonly string[],
  scope: string,
  origins: readonly Origin[],
  originSlots: string,
  nowMs: number,
  temporalBoostFor: (atMs: number | null) => number,
  recallPath: RecallPath,
): MemoryHit[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  for (const id of turnIds) {
    if (id !== '' && !seen.has(id)) {
      seen.add(id)
      ordered.push(id)
    }
  }
  if (ordered.length === 0) return []
  const rows = ctx.db.prepare(
    `SELECT t.turn_id, t.session_id, t.turn_index, t.external_id, t.origin,
            t.occurred_at_ms, t.occurred_raw, t.sensitivity, b.body
       FROM mem_turns t
       LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
      WHERE t.turn_id IN (${ordered.map(() => '?').join(',')})
        AND t.scope = ? AND t.deleted_at_ms IS NULL
        AND t.origin IN (${originSlots})`,
  ).all(...ordered, scope, ...origins) as unknown as Array<{
    turn_id: string
    session_id: string
    turn_index: number
    external_id: string | null
    origin: Origin
    occurred_at_ms: number | null
    occurred_raw: string | null
    sensitivity: string
    body: string | null
  }>
  const byId = new Map(rows.map((r) => [r.turn_id, r]))
  const out: MemoryHit[] = []
  for (const id of ordered) {
    const r = byId.get(id)
    if (r === undefined) continue
    out.push({
      kind: 'turn',
      id: r.turn_id,
      score: (1 + RECENCY_WEIGHT * (r.occurred_at_ms === null ? 0.5 : recency(r.occurred_at_ms, nowMs)))
        * temporalBoostFor(r.occurred_at_ms),
      origin: r.origin,
      sessionId: r.session_id,
      turnIndex: r.turn_index,
      ...(r.external_id === null ? {} : { externalId: r.external_id }),
      occurredAtMs: r.occurred_at_ms,
      ...(r.occurred_raw === null ? {} : { occurredRaw: r.occurred_raw }),
      text: r.body ?? '',
      ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
      recallPath,
    })
  }
  return out
}


export function searchMemory(ctx: StoreInternalContext, q: MemoryQuery): MemoryHit[] {
  const nowMs = q.nowMs ?? Date.now()
  const origins = q.includeOrigin ?? ['live']
  if (origins.length === 0) return []
  const scope = q.scope ?? SCOPE
  const limit = q.limit ?? DEFAULT_LIMIT
  const tokens = tokenize(q.text)
  if (tokens.length === 0) return []
  // P1a：查询里的时间线索（yesterday / 3 days ago / on 2023-04-10 / in 2023 …）
  // 变成 [fromMs, toMs] 窗口；落在窗口内的 turn 加权，不改过滤（过滤会丢证据）。
  const temporalHints = parseTemporalHints(q.text, q.hintAnchorMs ?? nowMs)
  const temporalBoostFor = (atMs: number | null): number => {
    if (atMs === null || temporalHints.length === 0) return 1
    for (const h of temporalHints) {
      if (atMs >= h.fromMs && atMs <= h.toMs) return TEMPORAL_HINT_BOOST
    }
    return 1
  }

  const cap = limit * 4
  const originSlots = origins.map(() => '?').join(',')
  // 分路的依据是 tokenizer 能力，不是查询语言（2026-11-01 实测）：
  // `trigram` 对 >=3 字符有效（英文子串、中文 3 字以上），对中文 2 字"镜头"恒为 0；
  // `unicode61` / `porter` 连中文 3 字都是 0，所以不用它们。
  const longTokens = tokens.filter((t) => [...t].length >= 3)
  const shortTokens = tokens.filter((t) => [...t].length < 3)

  // 两路的分数尺度不可比（bm25 越小越好 vs 命中词数越大越好），所以只比名次：
  // RRF（Reciprocal Rank Fusion）。§6.5 否决「三路分流」的理由是计分口径不可比，
  // 排名融合是这个顾虑的正面解法，而不是绕开它。
  const RRF_K = 60
  const fused = new Map<string, { hit: MemoryHit; rrf: number }>()
  const mergeRecall = (hits: MemoryHit[], path: RecallPath, weight: number, mode: 'add' | 'max'): void => {
    hits.forEach((h, i) => {
      const add = weight / (RRF_K + i + 1)
      const prev = fused.get(h.id)
      if (prev === undefined) fused.set(h.id, { hit: { ...h, recallPath: path, recallPaths: [path] }, rrf: add })
      else {
        prev.rrf = mode === 'max' ? Math.max(prev.rrf, add) : prev.rrf + add
        // 多路召回时记全来源：只留首次标签会让「向量是否真的立功」无法回答，
        // 而这正是本轮改动要回答的问题。
        const paths = prev.hit.recallPaths ?? [prev.hit.recallPath]
        if (!paths.includes(path)) {
          paths.push(path)
          prev.hit.recallPaths = paths
        }
      }
    })
  }
  const rank = (hits: MemoryHit[], path: RecallPath, weight = 1): void => {
    mergeRecall(hits, path, weight, 'add')
  }
  const rankFloor = (hits: MemoryHit[], path: RecallPath, weight = 1): void => {
    mergeRecall(hits, path, weight, 'max')
  }

  const ftsMatch = longTokens.length === 0
    ? null
    : longTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')

  // ---- 阶段一：session 级粗筛（v2.12）----
  // turn 级从 491 个候选里选 8 个，噪声淹信号（any@8 38.8%）；先定位 session
  // （每题中位 48 选 10）能把搜索空间压到约 100 turn，实测 all@10 80.8%。
  // 注意不能复用 turn 级索引聚合（实测只到 55.8%，低 25pp）——必须是真的 session 索引。
  // 默认关闭（0）：两阶段的**阶段一算法**还没选对。实测把它打开后 any@8 从
  // 38.8% 掉到 34.0%——因为阶段一用 FTS5 bm25 做长文档粗筛，any@3 只有 14.7%，
  // 而离线用「token 重叠 / sqrt(词数)」能到 85.6%（差 5.8 倍）。bm25 的打分被
  // session 聚合文本的长度稀释了。
  // 2026-11-14 实测证伪了「修好阶段一打分就能开」这条路（design-unbounded-context
  // §11.5，探针 scripts/probe-session-stage1.mjs）：那个 85.6% 的口径是「每题中位 48 个
  // 候选里选 3 个」，即题目自带 haystack 内部检索；换算到全库 23,854 个 session 竞争，
  // 同一条打分器的 session any@3 只有 1.0%（gold 首个位次中位 256），比 bm25 直接排序
  // （16.0%）还差一个数量级。bm25 的 top-200 已覆盖 84% 的 gold session——召回不是
  // 短板，**这层尺度下没有可用信号才是**。所以别再改阶段一权重：要动就动候选生成
  // （事实/摘要/向量表示）。
  const sessionLimit = q.sessionLimit ?? 0
  let allowedSessions: string[] | null = null
  if (sessionLimit > 0 && ftsMatch !== null) {
    const sessRows = ctx.db.prepare(
      `SELECT s.session_id AS sid
         FROM mem_fts_sessions
         JOIN mem_sessions s ON s.rowid = mem_fts_sessions.rowid
        WHERE mem_fts_sessions MATCH ?
          AND s.scope = ? AND s.origin IN (${originSlots})
        ORDER BY bm25(mem_fts_sessions)
        LIMIT ?`,
    ).all(ftsMatch, scope, ...origins, sessionLimit) as Array<{ sid: string }>
    // 阶段一颗粒无收时退回全库，避免「session 索引缺失 → 永远查不到」的静默失效
    if (sessRows.length > 0) allowedSessions = sessRows.map((r) => r.sid)
  }
  const sessionFilter = allowedSessions === null
    ? ''
    : ` AND t.session_id IN (${allowedSessions.map(() => '?').join(',')})`
  const sessionArgs = allowedSessions ?? []

  // ---- 路 1：FTS5 trigram（按 bm25 升序，越小越相关）----
  const ftsFacts: MemoryHit[] = ftsMatch === null ? [] : (
    ctx.db.prepare(
      `SELECT f.fact_id, f.provenance, f.origin, f.importance, f.recorded_at_ms, f.access_count, f.sensitivity, f.retired_at_ms, f.superseded_by, b.body
         FROM mem_fts_facts
         JOIN mem_facts f ON f.rowid = mem_fts_facts.rowid
         LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
        WHERE mem_fts_facts MATCH ?
          AND f.scope = ? AND f.deleted_at_ms IS NULL ${q.includeRetired ? '' : 'AND f.retired_at_ms IS NULL'}
          AND f.origin IN (${originSlots})
        ORDER BY bm25(mem_fts_facts)
        LIMIT ?`,
    ).all(ftsMatch, scope, ...origins, cap) as Array<{
      fact_id: string
      provenance: 'stated' | 'inferred'
      origin: Origin
      importance: number
      recorded_at_ms: number
      sensitivity?: string
      retired_at_ms?: number | null
      superseded_by?: string | null
      body: string | null
    }>
  ).map((r) => ({
    kind: 'fact' as const,
    id: r.fact_id,
    // importance 是写入时的强度，这里是**折算后的有效强度**（Wave 5）：
    // 衰减是纯函数而不是写回，理由见 lifecycle.ts 头部。
    score: (1 + RECENCY_WEIGHT * recency(r.recorded_at_ms, nowMs))
      * (0.5 + rowImportance(r, nowMs)),
    provenance: r.provenance,
    origin: r.origin,
    text: r.body ?? '',
    recallPath: 'fts-trigram' as RecallPath,
    ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
    ...(r.retired_at_ms !== undefined && r.retired_at_ms !== null ? { retiredAtMs: r.retired_at_ms } : {}),
    ...(r.superseded_by !== undefined && r.superseded_by !== null ? { supersededBy: r.superseded_by } : {}),
  }))

  const ftsTurns: MemoryHit[] = ftsMatch === null ? [] : (
    ctx.db.prepare(
      `SELECT t.turn_id, t.session_id, t.turn_index, t.external_id, t.origin,
              t.occurred_at_ms, t.occurred_raw, t.sensitivity, b.body
         FROM mem_fts_turns
         JOIN mem_turns t ON t.rowid = mem_fts_turns.rowid
         LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
        WHERE mem_fts_turns MATCH ?
          AND t.scope = ? AND t.deleted_at_ms IS NULL
          AND t.origin IN (${originSlots})${sessionFilter}
        ORDER BY bm25(mem_fts_turns)
        LIMIT ?`,
    ).all(ftsMatch, scope, ...origins, ...sessionArgs, cap) as unknown as Array<{
      turn_id: string
      session_id: string
      turn_index: number
      external_id: string | null
      origin: Origin
      occurred_at_ms: number | null
      occurred_raw: string | null
      sensitivity: string
      body: string | null
    }>
  ).map((r) => ({
    kind: 'turn' as const,
    id: r.turn_id,
    score: (1 + RECENCY_WEIGHT * (r.occurred_at_ms === null ? 0.5 : recency(r.occurred_at_ms, nowMs))) * temporalBoostFor(r.occurred_at_ms),
    origin: r.origin,
    sessionId: r.session_id,
    turnIndex: r.turn_index,
    ...(r.external_id === null ? {} : { externalId: r.external_id }),
    occurredAtMs: r.occurred_at_ms,
    ...(r.occurred_raw === null ? {} : { occurredRaw: r.occurred_raw }),
    text: r.body ?? '',
    ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
    recallPath: 'fts-trigram' as RecallPath,
  }))

  // ---- 画像路（v2.15 闸门）：独立表 + 独立 FTS + 独立名额 ----
  // Wave 0 实测：画像与普通 fact 混池时，37–43 条画像里无关的靠字面匹配挤进 top-8。
  // 身份独立是前提，名额独立是保证——两者缺一，画像永远选不中。
  const profileQuota = q.profileQuota ?? 0
  const profileHits: MemoryHit[] = profileQuota <= 0 || ftsMatch === null ? [] : (
    ctx.db.prepare(
      `SELECT p.profile_id, p.subject, p.aspect, p.profile_body, p.confidence
         FROM mem_fts_profiles
         JOIN mem_profiles p ON p.rowid = mem_fts_profiles.rowid
        WHERE mem_fts_profiles MATCH ?
          AND p.scope = ? AND p.deleted_at_ms IS NULL
          AND p.origin IN (${originSlots})
        ORDER BY bm25(mem_fts_profiles)
        LIMIT ?`,
    ).all(ftsMatch, scope, ...origins, profileQuota * 4) as Array<{
      profile_id: string
      subject: string
      aspect: string
      profile_body: string
      confidence: number
    }>
  ).map((r) => ({
    kind: 'profile' as const,
    // id 必须带命名空间前缀：`fused` 是按 id 合并的 Map，若 profile 与某条 fact
    // 同 id，后者的 kind 会被吞掉——实测就是「12 条画像命中、最终 0 条进结果」。
    id: `profile-${r.profile_id}`,
    // 画像没有时间衰减——它是归纳产物，不随原对话变旧
    score: 0.5 + r.confidence,
    origin: origins[0] ?? 'live',
    text: r.profile_body,
    recallPath: 'profile' as RecallPath,
  }))

  // ---- 摘要路（Wave B）：情景大意 ----
  // 与画像路同构：独立表、独立 FTS、独立名额。默认 0，保证不开摘要路时基线一字不变。
  const summaryQuota = q.summaryQuota ?? 0
  const summaryRows: Array<{ summary_id: string; body: string | null; source_turn_ids: string | null; sensitivity: string }> =
    summaryQuota <= 0 || ftsMatch === null ? [] : ctx.db.prepare(
      `SELECT s.summary_id, b.body, s.source_turn_ids, s.sensitivity
         FROM mem_fts_summaries
         JOIN mem_summaries s ON s.rowid = mem_fts_summaries.rowid
         LEFT JOIN mem_bodies b ON b.body_ref = s.body_ref
        WHERE mem_fts_summaries MATCH ?
          AND s.scope = ? AND s.deleted_at_ms IS NULL
          AND s.origin IN (${originSlots})
        ORDER BY bm25(mem_fts_summaries)
        LIMIT ?`,
    ).all(ftsMatch, scope, ...origins, summaryQuota * 4) as never
  const summaryHits: MemoryHit[] = summaryRows.map((r) => ({
    kind: 'summary' as const,
    // 命名空间前缀：fused 是按 id 合并的 Map，与 fact 同 id 时 kind 会被吞
    id: `summary-${r.summary_id}`,
    score: 1 + RECENCY_WEIGHT * 0.5,
    origin: origins[0] ?? 'live',
    text: r.body ?? '',
    ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
    recallPath: 'fts-trigram' as RecallPath,
  }))

  // ---- 摘要回表（C，2026-11-14）：摘要只是入口，答案在原文 ----
  // 此前摘要命中只产出 `kind:'summary'`，而门禁脚本只统计 `kind === 'turn'`
  // （`scripts/eval-longmemeval-retrieval.mjs`），于是这条路的 any@8 贡献**恒为 0**——
  // 生成再多摘要也测不出来。设计稿 §流式窗口 写的「命中摘要回表取原文」就是这条桥。
  // 权重显著低于直接命中：摘要有损，它是「指路牌」不是「证据本身」
  // （同 spread 的教训——扩散候选与直接命中同权时 any@8 掉 31pp）。
  // 注：基准库 `mem_summaries=0`，本条对 479 题**当前零影响**，G1 不可能因它退化。
  const SUMMARY_EXPAND_WEIGHT = 0.5
  const expandedTurns = expandTurnsByIds(ctx, 
    collectSourceTurnIds(summaryRows),
    scope,
    origins,
    originSlots,
    nowMs,
    temporalBoostFor,
    'summary-expand',
  )

  rank(ftsFacts, 'fts-trigram')
  rank(ftsTurns, 'fts-trigram')
  rank(profileHits, 'profile')
  rank(summaryHits, 'fts-trigram')
  // 回表候选排在摘要之后、权重更低：它们是摘要指向的原文，不是直接命中。
  rank(expandedTurns, 'summary-expand', SUMMARY_EXPAND_WEIGHT)

  // ---- 认知编译器三投影回表展开（P1-e / ADR-02）：默认 0 关闭，保证 479 题基线零漂移 ----
  const POLICY_EXPAND_WEIGHT = 0.15
  const POLICY_SEMANTIC_EXPAND_WEIGHT = 0.94
  const POLICY_FALLBACK_WEIGHT = 0.08
  const collectRuleTurnIds = (rules: readonly PolicyRuleRow[]): string[] => {
    const seen = new Set<string>()
    const ids: string[] = []
    for (const r of rules) {
      // sourceTurnIds 按写入时间正序排列，展开截断时优先取最新 turn（倒序），避免长会话只留开头丢掉后续进展
      for (let i = r.sourceTurnIds.length - 1; i >= 0; i--) {
        const tid = r.sourceTurnIds[i]
        if (tid !== undefined && tid !== '' && !seen.has(tid)) {
          seen.add(tid)
          ids.push(tid)
        }
      }
    }
    return ids
  }
  const policyQuota = q.policyQuota ?? 0
  if (policyQuota > 0) {
    const matchedRules = searchActivePolicyRules(ctx.db, {
      text: q.text,
      scope,
      origins,
      limit: policyQuota * 2,
    })
    const expandCap = policyQuota * 2
    if (matchedRules.length > 0) {
      const policyTurnIds = collectRuleTurnIds(matchedRules).slice(0, expandCap)
      const policyExpanded = expandTurnsByIds(ctx,
        policyTurnIds,
        scope,
        origins,
        originSlots,
        nowMs,
        temporalBoostFor,
        'policy-expand',
      )
      rank(policyExpanded, 'policy-expand', POLICY_EXPAND_WEIGHT)
    } else if (isPreferenceSeekingQuery(q.text)) {
      // 仅在查询显式寻求推荐/偏好时才回退到全量活跃偏好规则；寒暄或无关短句不灌入无关旧偏好原文
      const activeRules = listActivePolicyRules(ctx.db, { scope, origins, limit: policyQuota * 2 })
      const policyTurnIds = collectRuleTurnIds(activeRules).slice(0, expandCap)
      const policyExpanded = expandTurnsByIds(ctx,
        policyTurnIds,
        scope,
        origins,
        originSlots,
        nowMs,
        temporalBoostFor,
        'policy-expand',
      )
      rank(policyExpanded, 'policy-expand', POLICY_FALLBACK_WEIGHT)
    }
  }

  const TIMELINE_EXPAND_WEIGHT = 0.12
  const timelineQuota = q.timelineQuota ?? 0
  if (timelineQuota > 0) {
    const tlEvents = queryTimeline(ctx.db, { scope, origins, text: q.text, limit: timelineQuota * 4 })
    const seen = new Set<string>()
    const tlTurnIds: string[] = []
    for (const ev of tlEvents) {
      for (const tid of ev.sourceTurnIds) {
        if (tid !== '' && !seen.has(tid)) {
          seen.add(tid)
          tlTurnIds.push(tid)
        }
      }
    }
    const timelineExpanded = expandTurnsByIds(ctx, 
      tlTurnIds.slice(0, timelineQuota * 2),
      scope,
      origins,
      originSlots,
      nowMs,
      temporalBoostFor,
      'timeline-expand',
    )
    rankFloor(timelineExpanded, 'timeline-expand', TIMELINE_EXPAND_WEIGHT)
  }

  const WORLD_STATE_EXPAND_WEIGHT = 0.25
  const worldStateQuota = q.worldStateQuota ?? 0
  let retiredWorldTurnIds: Set<string> | null = null
  if (worldStateQuota > 0) {
    const matchedStates = searchActiveWorldStates(ctx.db, {
      text: q.text,
      scope,
      origins,
      limit: worldStateQuota * 2,
    })
    const activeWsTurnIds: string[] = []
    const activeWsTurnSet = new Set<string>()
    const pairKeys = new Set<string>()
    const pairs: Array<{ subjectNorm: string; slotKey: string }> = []
    for (const st of matchedStates) {
      if (
        st.pinned
        || st.confirmationBasis === 'owner-stated'
        || (st.confirmationBasis === 'model-inferred' && st.sourceTrust !== 'external' && !isAdditiveWorldSlot(st.slotKey))
      ) {
        const subjectNorm = canonicalizeSubjectNorm(st.subject)
        const pk = `${subjectNorm}\u0000${st.slotKey}`
        if (!pairKeys.has(pk)) {
          pairKeys.add(pk)
          pairs.push({ subjectNorm, slotKey: st.slotKey })
        }
      }
      for (let i = st.sourceTurnIds.length - 1; i >= 0; i--) {
        const tid = st.sourceTurnIds[i]
        if (tid !== undefined && tid !== '' && !activeWsTurnSet.has(tid)) {
          activeWsTurnSet.add(tid)
          activeWsTurnIds.push(tid)
        }
      }
    }
    const wsExpanded = expandTurnsByIds(ctx,
      activeWsTurnIds.slice(0, worldStateQuota * 2),
      scope,
      origins,
      originSlots,
      nowMs,
      temporalBoostFor,
      'world-state-expand',
    )
    rankFloor(wsExpanded, 'world-state-expand', WORLD_STATE_EXPAND_WEIGHT)

    if (pairs.length > 0) {
      const retired = findRetiredStateTurnIds(ctx.db, { scope, origins, pairs })
      for (const activeId of activeWsTurnSet) retired.delete(activeId)
      if (retired.size > 0) retiredWorldTurnIds = retired
    }
  }

  // ---- 路 2：LIKE 兜底（中文 2 字等短 token；FTS 颗粒无收时用全部 token 再兜一次）----
  // LIKE 兜底的存在理由只有一个：trigram 对中文 2 字恒为 0（设计意图见
  // test/memory/hybrid-search.test.ts 文件头）。判据必须按这个理由写，不能按
  // 「字符数 < 3」——实测（2026-11-05，24.6 万行基准库）：`up` / `am` / `5k` / `gm`
  // 这类英文短词会触发一次全表 LIKE，单条 886–948ms、命中 4.5k–12.2 万行，
  // 而召回价值为零（`up` 命中 87,837 行）。它们把 single-session-assistant 的
  // 996ms/题、preference 的 902ms/题 拖成纯 FTS 题型的 3–5 倍。
  // 英文短词只在 FTS 颗粒无收时兜底：`AI` / `5k` 这类缩写 trigram 同样搜不到。
  const cjkShort = shortTokens.filter((t) => /[\u4e00-\u9fff]/.test(t))
  const likeTokens = cjkShort.length > 0
    ? cjkShort
    : (fused.size === 0 && tokens.length > 0 ? tokens : [])
  if (likeTokens.length > 0) {
    const pats = likeTokens.map((t) => `%${escapeLike(t)}%`)
    // fact 的可检索口径 = subject + predicate + body + slot（与 FTS 建索引的
    // 文本一致）。slot 不能漏：「咖啡/相机」这类 2 字主题名走的就是这条
    // LIKE 兜底（trigram 要 ≥3 字符），漏掉等于 2 字 slot 名不可检索。
    const factConds = likeTokens
      .map(() => "(b.body LIKE ? ESCAPE '\\' OR f.subject LIKE ? ESCAPE '\\' OR f.predicate LIKE ? ESCAPE '\\' OR f.slot LIKE ? ESCAPE '\\')")
      .join(' OR ')
    const turnConds = likeTokens.map(() => "b.body LIKE ? ESCAPE '\\'").join(' OR ')
    const factHitExpr = likeTokens
      .map(() => `(CASE WHEN b.body LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END
                     + CASE WHEN f.subject LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END
                     + CASE WHEN f.predicate LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END
                     + CASE WHEN f.slot LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`)
      .join(' + ')
    const turnHitExpr = likeTokens
      .map(() => `(CASE WHEN b.body LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END)`)
      .join(' + ')

    const hasFtsHits = ftsFacts.length > 0 || ftsTurns.length > 0
    const likeFacts = (ctx.db.prepare(
      `SELECT f.fact_id, f.provenance, f.origin, f.importance, f.recorded_at_ms, f.access_count, f.sensitivity, f.retired_at_ms, f.superseded_by, b.body,
              (${factHitExpr}) AS hit_count
         FROM mem_facts f
         LEFT JOIN mem_bodies b ON b.body_ref = f.body_ref
        WHERE f.scope = ? AND f.deleted_at_ms IS NULL ${q.includeRetired ? '' : 'AND f.retired_at_ms IS NULL'}
          AND f.origin IN (${originSlots}) AND (${factConds})
        ORDER BY hit_count DESC, f.recorded_at_ms DESC
        LIMIT ?`,
    ).all(
      ...pats.flatMap((p) => [p, p, p, p]), scope, ...origins,
      ...pats.flatMap((p) => [p, p, p, p]), cap,
    ) as Array<{
      fact_id: string
      provenance: 'stated' | 'inferred'
      origin: Origin
      importance: number
      recorded_at_ms: number
      sensitivity?: string
      retired_at_ms?: number | null
      superseded_by?: string | null
      body: string | null
    }>).map((r) => ({
      kind: 'fact' as const,
      id: r.fact_id,
      score: (1 + RECENCY_WEIGHT * recency(r.recorded_at_ms, nowMs))
        * (0.5 + rowImportance(r, nowMs))
        * (hasFtsHits ? 1 : 1 + countHits(r.body, likeTokens)),
      provenance: r.provenance,
      origin: r.origin,
      text: r.body ?? '',
      recallPath: 'like' as RecallPath,
      ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
      ...(r.retired_at_ms !== undefined && r.retired_at_ms !== null ? { retiredAtMs: r.retired_at_ms } : {}),
      ...(r.superseded_by !== undefined && r.superseded_by !== null ? { supersededBy: r.superseded_by } : {}),
    }))

    const likeTurns = (ctx.db.prepare(
      `SELECT t.turn_id, t.session_id, t.turn_index, t.external_id, t.origin,
              t.occurred_at_ms, t.occurred_raw, t.sensitivity, b.body,
              (${turnHitExpr}) AS hit_count
         FROM mem_turns t
         LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
        WHERE t.scope = ? AND t.deleted_at_ms IS NULL
          AND t.origin IN (${originSlots}) AND (${turnConds})${sessionFilter}
        ORDER BY hit_count DESC, t.occurred_at_ms IS NULL, t.occurred_at_ms DESC
        LIMIT ?`,
    ).all(
      ...pats, scope, ...origins, ...pats, ...sessionArgs, cap,
    ) as unknown as Array<{
      turn_id: string
      session_id: string
      turn_index: number
      external_id: string | null
      origin: Origin
      occurred_at_ms: number | null
      occurred_raw: string | null
      sensitivity: string
      body: string | null
    }>).map((r) => ({
      kind: 'turn' as const,
      id: r.turn_id,
      score: (1 + RECENCY_WEIGHT * (r.occurred_at_ms === null ? 0.5 : recency(r.occurred_at_ms, nowMs)))
        * (hasFtsHits ? 1 : 1 + countHits(r.body, likeTokens))
        * temporalBoostFor(r.occurred_at_ms),
      origin: r.origin,
      sessionId: r.session_id,
      turnIndex: r.turn_index,
      ...(r.external_id === null ? {} : { externalId: r.external_id }),
      occurredAtMs: r.occurred_at_ms,
      ...(r.occurred_raw === null ? {} : { occurredRaw: r.occurred_raw }),
      text: r.body ?? '',
      ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
      recallPath: 'like' as RecallPath,
    }))

    // 当长词 FTS5 已命中时，对 2 字中文 LIKE 兜底降权（0.35）且不叠乘无界 countHits：
    // 避免高频 2 字词（如「安装/设置」）在长文里重复出现把稀缺高 IDF 长词（如「iConnect」）挤出 top-K；
    // 纯短词查询（FTS 无命中）保持原权重 1.0 与 countHits。
    const likeWeight = hasFtsHits ? 0.35 : 1
    rank(likeFacts, 'like', likeWeight)
    rank(likeTurns, 'like', likeWeight)
  }

  // ---- 路 4：扩散激活（Wave 4）----
  // 从直接命中的 turn 抽实体当种子 → 沿 mem_links 取 1 跳邻居 → 邻居经
  // mem_mentions 翻译成候选 turn。**不递归**：2 跳在 108 万条边上会爆炸，
  // 且「朋友的朋友」与查询的相关性没有任何证据支持。
  // 放在所有直接路之后：种子必须是已经算过分的命中，否则无从扩散。
  const spreadHops = q.spreadHops ?? 0
  if (spreadHops > 0 && fused.size > 0) {
    const spreadMinWeight = q.spreadMinWeight ?? 2
    const spreadLimit = q.spreadLimit ?? 8
    const spreadSeeds = q.spreadSeeds ?? 5

    const seedTurns = [...fused.values()]
      .filter((x) => x.hit.kind === 'turn')
      .sort((a, b) => b.rrf - a.rrf)
      .slice(0, spreadSeeds)

    const seedKeys = new Set<string>()
    for (const s of seedTurns) {
      for (const e of extractEntities(s.hit.text)) seedKeys.add(e.key)
    }

    const keys = [...seedKeys]
    if (keys.length > 0) {
      const inClause = keys.map(() => '?').join(',')
      const neighbors = new Set<string>()
      // 边是无向的但只存一份（规范化 from_key < to_key），所以两个方向都要查
      for (const r of ctx.db.prepare(
        `SELECT to_key AS k FROM mem_links
          WHERE from_key IN (${inClause}) AND kind = 'cooccur' AND weight >= ?`,
      ).all(...keys, spreadMinWeight) as unknown as Array<{ k: string }>) neighbors.add(r.k)
      for (const r of ctx.db.prepare(
        `SELECT from_key AS k FROM mem_links
          WHERE to_key IN (${inClause}) AND kind = 'cooccur' AND weight >= ?`,
      ).all(...keys, spreadMinWeight) as unknown as Array<{ k: string }>) neighbors.add(r.k)
      // 把种子自己剔掉，否则只是把它们再召回一次、白白占名额
      for (const k of keys) neighbors.delete(k)

      const nb = [...neighbors]
      if (nb.length > 0) {
        const nbClause = nb.map(() => '?').join(',')
        // 命中邻居越多的 turn 越可能是扩散目标；*4 是给「已被直接命中」的重复留余量
        const cand = ctx.db.prepare(
          `SELECT m.turn_id AS turnId, COUNT(*) AS overlap
             FROM mem_mentions m
            WHERE m.entity_key IN (${nbClause})
            GROUP BY m.turn_id
            ORDER BY overlap DESC, m.turn_id
            LIMIT ?`,
        ).all(...nb, spreadLimit * 4) as unknown as Array<{ turnId: string; overlap: number }>

        const want = cand.filter((c) => !fused.has(c.turnId)).slice(0, spreadLimit)
        if (want.length > 0) {
          const rows = ctx.db.prepare(
            `SELECT t.turn_id, t.session_id, t.turn_index, t.external_id, t.origin,
                    t.occurred_at_ms, t.occurred_raw, t.sensitivity, b.body
               FROM mem_turns t
               LEFT JOIN mem_bodies b ON b.body_ref = t.body_ref
              WHERE t.turn_id IN (${want.map(() => '?').join(',')})
                AND t.scope = ? AND t.deleted_at_ms IS NULL
                AND t.origin IN (${originSlots})`,
          ).all(...want.map((w) => w.turnId), scope, ...origins) as unknown as Array<{
            turn_id: string
            session_id: string
            turn_index: number
            external_id: string | null
            origin: Origin
            occurred_at_ms: number | null
            occurred_raw: string | null
            sensitivity: string
            body: string | null
          }>
          const byId = new Map(rows.map((r) => [r.turn_id, r]))
          const spreadHits: MemoryHit[] = []
          // 按 overlap 顺序重建——rank() 用数组下标当名次
          for (const w of want) {
            const r = byId.get(w.turnId)
            if (r === undefined) continue
            spreadHits.push({
              kind: 'turn',
              id: r.turn_id,
              // 扩散候选没有字面/语义分，用一个随命中邻居数递增的底分，
              // 让「命中 3 个邻居」比「命中 1 个邻居」排得前
              score: (1 + RECENCY_WEIGHT * (r.occurred_at_ms === null ? 0.5 : recency(r.occurred_at_ms, nowMs)))
                * (1 + 0.1 * w.overlap) * temporalBoostFor(r.occurred_at_ms),
              origin: r.origin,
              sessionId: r.session_id,
              turnIndex: r.turn_index,
              ...(r.external_id === null ? {} : { externalId: r.external_id }),
              occurredAtMs: r.occurred_at_ms,
              ...(r.occurred_raw === null ? {} : { occurredRaw: r.occurred_raw }),
              text: r.body ?? '',
              ...(r.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
              recallPath: 'spread',
            })
          }
          // 折扣而不是同权：实测同权时扩散把 any@8 从 32.8% 砸到 1.6%，
          // 而 any@32 只掉 2.8pp——候选没丢，是排序被扩散顶掉了。
          // 扩散是关联证据，不是匹配证据，不该与直接命中平起平坐。
          rank(spreadHits, 'spread', SPREAD_RRF_WEIGHT)
        }
      }
    }
  }

  // 被匹配活跃 WorldState 同槽退役前驱的来源 turn，必须在全部直达路（含 LIKE）之后降权，
  // 防止旧状态字面词多、把取代它的当前活跃状态挤出前列（CC3）。
  if (retiredWorldTurnIds !== null) {
    for (const tid of retiredWorldTurnIds) {
      const entry = fused.get(tid)
      if (entry !== undefined) entry.rrf *= 0.1
    }
  }

  // 分组名额：fact 与 turn 分开取，避免一方挤满（见 MemoryQuery.factQuota 的注释）。
  // 名额是上限不是固定值——fact 不足时缺口给 turn，fact 为空时行为与不带配额完全一致。
  const scored = [...fused.values()]
    .map(({ hit, rrf }) => ({ ...hit, score: rrf * hit.score }))
    .sort((a, b) => b.score - a.score)
  const profiles = scored.filter((h) => h.kind === 'profile').slice(0, profileQuota)
  // 摘要也要独立名额：与 turn 同池竞争时，短文本的命中密度更高，不分名额会把 turn 挤掉
  const summaries = scored.filter((h) => h.kind === 'summary').slice(0, summaryQuota)
  // M2：归档观察独立配额（默认 0 保 479 题检索基线不变）
  const obsQuota = q.obsQuota ?? 0
  const obsHits: MemoryHit[] = obsQuota <= 0
    ? []
    : searchObservations(ctx, {
      text: q.text,
      limit: obsQuota,
      tiers: ['archived'],
      includeExternal: false,
      ...(q.personaScopes === undefined ? {} : { personaScopes: q.personaScopes }),
    }).map((o, idx) => ({
      kind: 'observation' as const,
      id: o.obsId,
      score: 1 / (60 + idx + 1),
      origin: o.origin,
      occurredAtMs: o.eventDateMs,
      ...(o.eventDateRaw === null ? {} : { occurredRaw: o.eventDateRaw }),
      text: `[${o.priority} | ${o.entityKey}] ${o.summary}`,
      ...(o.sensitivity === 'local-only' ? { sensitivity: 'local-only' as const } : {}),
      recallPath: 'observation' as RecallPath,
    }))
  const reserved = profiles.length + summaries.length + obsHits.length
  const factQuota = q.factQuota ?? Math.ceil((limit - reserved) / 2)
  const facts = scored.filter((h) => h.kind === 'fact').slice(0, factQuota)
  const turnQuota = Math.max(0, limit - reserved - facts.length)
  const rest: MemoryHit[] = []
  const diversityCap = q.diversityCap ?? 0
  if (diversityCap > 0) {
    const perSession = new Map<string, number>()
    for (const h of scored) {
      if (h.kind === 'fact' || h.kind === 'profile' || h.kind === 'summary' || h.kind === 'observation') continue
      if (rest.length >= turnQuota) break
      const sid = h.kind === 'turn' ? (h.sessionId ?? '') : ''
      const used = perSession.get(sid) ?? 0
      if (sid !== '' && used >= diversityCap) continue
      perSession.set(sid, used + 1)
      rest.push(h)
    }
  } else {
    rest.push(...scored.filter((h) => h.kind !== 'fact' && h.kind !== 'profile' && h.kind !== 'summary' && h.kind !== 'observation')
      .slice(0, turnQuota))
  }
  // 分组配额决定「谁入选」，组内已按 score 排好；合并后总量已 <= limit，
  // 不能再全局重排后截断——那会把配额保证的小组整体挤掉（实测 profile 被 fact 挤出）。
  return [...profiles, ...summaries, ...obsHits, ...facts, ...rest].slice(0, limit)
}
