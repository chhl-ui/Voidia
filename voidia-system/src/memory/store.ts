/**
 * 记忆模块：存储与检索对外门面（`MemoryStore`）。
 *
 * 事实来源是 `memory_events`（只追加哈希链），`mem_facts` 等是投影。
 * 具体实现按领域拆分至 `store-search.ts` / `store-facts.ts` / `store-observations.ts` /
 * `store-intents.ts` / `store-turns.ts` 与既有专责模块，本文件保持 100% 稳定公开契约。
 */
import type { DatabaseSync } from 'node:sqlite'
import { verifyChainRows, type ChainVerifyResult } from '../chain/index.ts'
import { importLoCoMoData, importLongMemEvalData } from './benchmark-import.ts'
import { compileCognitiveProjections, type CompileCognitiveOptions } from './cognitive-compiler.ts'
import {
  readConsolidationCursor,
  runConsolidation,
  consolidationStats as readConsolidationStats,
  type ConsolidateOptions,
  type ConsolidateResult,
} from './consolidate.ts'
import {
  buildForgetPlan,
  collectSessionForgetIds,
  executeForget,
  readBodyForForget,
} from './forget-ops.ts'
import {
  queryFactImportanceStats,
  queryInjectionRecords,
  queryLonelyFacts,
} from './observability-ops.ts'
import {
  detectWritebackConflicts,
  readMemoryHeadSeq,
  type WritebackConflict,
  type WritebackScope,
} from './optimistic-writeback.ts'
import {
  compilePolicyRules,
  listActivePolicyRules,
  searchActivePolicyRules,
  type CompilePolicyOptions,
  type ListPolicyOptions,
  type SearchPolicyOptions,
} from './policy-mem.ts'
import { openMemoryDb } from './schema.ts'
import {
  compileTimeline,
  queryTimeline,
  type CompileTimelineOptions,
  type QueryTimelineOptions,
} from './timeline.ts'
import {
  compileWorldModel,
  getWorldStateHistory,
  listActiveWorldStates,
  searchActiveWorldStates,
  type CompileWorldModelOptions,
  type ListWorldStatesOptions,
  type SearchWorldStatesOptions,
} from './world-model.ts'
import {
  appendMemoryEvent,
  SCOPE,
  type AppendMemoryEventInput,
  type StoreInternalContext,
} from './store-context.ts'
import * as factsOps from './store-facts.ts'
import * as intentsOps from './store-intents.ts'
import * as observationsOps from './store-observations.ts'
import { searchMemory } from './store-search.ts'
import * as turnsOps from './store-turns.ts'
import type {
  ActorKind,
  AssertFactInput,
  CognitiveCompileResult,
  CompileStageResult,
  CreateIntentInput,
  FactMeta,
  ForgetPlan,
  ForgetResult,
  ImportStats,
  InjectionRecord,
  IntentRow,
  IntentStatus,
  MemoryEventRow,
  MemoryHit,
  MemoryQuery,
  ObservationRow,
  Origin,
  PinnedFactView,
  PolicyRuleRow,
  RecentSummary,
  RecentTurn,
  RecordInjectionInput,
  RecordObservationInput,
  RecordTurnInput,
  TimelineEventRow,
  TurnEntityMention,
  UpdateSpokenOffsetInput,
  WorldStateRow,
} from './types.ts'

export {
  BASELINE_FACT_IMPORTANCE,
  DEFAULT_FACT_MIN_IMPORTANCE,
  escapeLike,
  resolveFactMinImportance,
  resolvePersonaScope,
  turnEntitiesSql,
  visiblePersonaScopes,
} from './store-helpers.ts'

export class MemoryStore {
  private readonly db: DatabaseSync
  private readonly ctx: StoreInternalContext

  private constructor(db: DatabaseSync) {
    this.db = db
    this.ctx = {
      db,
      appendEvent: (input: AppendMemoryEventInput) => appendMemoryEvent(db, input),
    }
  }

  static open(path: string): MemoryStore {
    return new MemoryStore(openMemoryDb(path))
  }

  close(): void {
    this.db.close()
  }

  // ── 语义事实与生命周期 ───────────────────────────────────────────

  assertFact(input: AssertFactInput): string {
    return factsOps.assertFact(this.ctx, input)
  }

  deleteFact(input: { actor: ActorKind; factId: string }): string {
    return factsOps.deleteFact(this.ctx, input)
  }

  retireFacts(opts?: Parameters<typeof factsOps.retireFacts>[1]): ReturnType<typeof factsOps.retireFacts> {
    return factsOps.retireFacts(this.ctx, opts)
  }

  restoreFacts(input: Parameters<typeof factsOps.restoreFacts>[1]): number {
    return factsOps.restoreFacts(this.ctx, input)
  }

  reinforceFacts(input: Parameters<typeof factsOps.reinforceFacts>[1]): number {
    return factsOps.reinforceFacts(this.ctx, input)
  }

  lifecycleStats(nowMs: number = Date.now()): ReturnType<typeof factsOps.lifecycleStats> {
    return factsOps.lifecycleStats(this.ctx, nowMs)
  }

  async consolidateFacts(
    opts: Parameters<typeof factsOps.consolidateFacts>[1],
  ): ReturnType<typeof factsOps.consolidateFacts> {
    return factsOps.consolidateFacts(this.ctx, opts)
  }

  recentCorrections(
    opts?: Parameters<typeof factsOps.recentCorrections>[1],
  ): ReturnType<typeof factsOps.recentCorrections> {
    return factsOps.recentCorrections(this.ctx, opts)
  }

  factMeta(factIds: readonly string[]): Map<string, FactMeta> {
    return factsOps.factMeta(this.ctx, factIds)
  }

  factIdByIdentity(subject: string, predicate: string, object: string): string | undefined {
    return factsOps.factIdByIdentity(this.ctx, subject, predicate, object)
  }

  countFacts(): number {
    return factsOps.countFacts(this.ctx)
  }

  correctFact(input: { factId: string; object: string; actor?: ActorKind }): string {
    return factsOps.correctFact(this.ctx, input)
  }

  pinFact(input: { actor: ActorKind; factId: string; reason?: string }): void {
    factsOps.pinFact(this.ctx, input)
  }

  unpinFact(input: { actor: ActorKind; factId: string; reason?: string }): void {
    factsOps.unpinFact(this.ctx, input)
  }

  proposePinFact(input: { actor: ActorKind; factId: string; reason: string }): void {
    factsOps.proposePinFact(this.ctx, input)
  }

  listPinnedFacts(opts: { limit?: number } = {}): PinnedFactView[] {
    return factsOps.listPinnedFacts(this.ctx, opts)
  }

  listProposedPins(opts: { limit?: number } = {}): PinnedFactView[] {
    return factsOps.listProposedPins(this.ctx, opts)
  }

  findActiveFact(
    subject: string,
    predicate: string,
    object: string,
  ): { factId: string; pinned: boolean; proposedPin: boolean } | null {
    return factsOps.findActiveFact(this.ctx, subject, predicate, object)
  }

  // ── 混合检索 ─────────────────────────────────────────────────────

  search(q: MemoryQuery): MemoryHit[] {
    return searchMemory(this.ctx, q)
  }

  // ── 观察区与向量索引 ─────────────────────────────────────────────

  recordObservation(input: RecordObservationInput): string {
    return observationsOps.recordObservation(this.ctx, input)
  }

  listHotObservations(
    opts?: Parameters<typeof observationsOps.listHotObservations>[1],
  ): ObservationRow[] {
    return observationsOps.listHotObservations(this.ctx, opts)
  }

  searchObservations(
    opts: Parameters<typeof observationsOps.searchObservations>[1],
  ): ObservationRow[] {
    return observationsOps.searchObservations(this.ctx, opts)
  }

  archiveObservations(obsIds: readonly string[]): number {
    return observationsOps.archiveObservations(this.ctx, obsIds)
  }

  applyReflectionCommit(
    opts: Parameters<typeof observationsOps.applyReflectionCommit>[1],
  ): ReturnType<typeof observationsOps.applyReflectionCommit> {
    return observationsOps.applyReflectionCommit(this.ctx, opts)
  }

  // ── 意图提醒（V1-14） ────────────────────────────────────────────

  createIntent(input: CreateIntentInput): string {
    return intentsOps.createIntent(this.ctx, input)
  }

  cancelIntent(input: { actor: ActorKind; intentId: string }): void {
    intentsOps.cancelIntent(this.ctx, input)
  }

  markFired(input: { actor: ActorKind; intentId: string; firedAtMs: number; sessionId?: string }): void {
    intentsOps.markFired(this.ctx, input)
  }

  getIntent(intentId: string): IntentRow | undefined {
    return intentsOps.getIntent(this.ctx, intentId)
  }

  listIntents(opts: { status?: IntentStatus } = {}): IntentRow[] {
    return intentsOps.listIntents(this.ctx, opts)
  }

  dueIntents(nowMs: number): IntentRow[] {
    return intentsOps.dueIntents(this.ctx, nowMs)
  }

  // ── 回合、摘要、画像、话题与投影 ─────────────────────────────────

  latestTurnIdOfSession(sessionId: string, scope = SCOPE): string | null {
    return turnsOps.latestTurnIdOfSession(this.ctx, sessionId, scope)
  }

  recentTurns(opts?: Parameters<typeof turnsOps.recentTurns>[1]): RecentTurn[] {
    return turnsOps.recentTurns(this.ctx, opts)
  }

  recentSummaries(opts?: Parameters<typeof turnsOps.recentSummaries>[1]): RecentSummary[] {
    return turnsOps.recentSummaries(this.ctx, opts)
  }

  turnEntities(turnIds: readonly string[]): Map<string, TurnEntityMention[]> {
    return turnsOps.turnEntities(this.ctx, turnIds)
  }

  recordTurn(input: RecordTurnInput): string {
    return turnsOps.recordTurn(this.ctx, input)
  }

  updateSpokenOffset(input: UpdateSpokenOffsetInput): void {
    turnsOps.updateSpokenOffset(this.ctx, input)
  }

  putProfile(input: Parameters<typeof turnsOps.putProfile>[1]): string {
    return turnsOps.putProfile(this.ctx, input)
  }

  putSummary(input: Parameters<typeof turnsOps.putSummary>[1]): string {
    return turnsOps.putSummary(this.ctx, input)
  }

  lastOwnerTurnAtMs(): number | undefined {
    return turnsOps.lastOwnerTurnAtMs(this.ctx)
  }

  turnsForSession(
    sessionId: Parameters<typeof turnsOps.turnsForSession>[1],
    opts?: Parameters<typeof turnsOps.turnsForSession>[2],
  ): ReturnType<typeof turnsOps.turnsForSession> {
    return turnsOps.turnsForSession(this.ctx, sessionId, opts)
  }

  turnsAroundSessionIndex(
    sessionId: Parameters<typeof turnsOps.turnsAroundSessionIndex>[1],
    centerIndex: Parameters<typeof turnsOps.turnsAroundSessionIndex>[2],
    radius?: Parameters<typeof turnsOps.turnsAroundSessionIndex>[3],
  ): ReturnType<typeof turnsOps.turnsAroundSessionIndex> {
    return turnsOps.turnsAroundSessionIndex(this.ctx, sessionId, centerIndex, radius)
  }

  sessionsWithTurns(
    limit = 20,
    opts: { fromMs?: number; toMs?: number } = {},
  ): Array<{
    sessionId: string
    turnCount: number
    lastAtMs: number | null
    firstText: string
  }> {
    return turnsOps.sessionsWithTurns(this.ctx, limit, opts)
  }

  summarySourceTurns(summaryId: string): string[] {
    return turnsOps.summarySourceTurns(this.ctx, summaryId)
  }

  countSummaries(opts: { origin?: Origin } = {}): number {
    return turnsOps.countSummaries(this.ctx, opts)
  }

  countProfiles(opts: { origin?: Origin } = {}): number {
    return turnsOps.countProfiles(this.ctx, opts)
  }

  listTopics(opts: { limit?: number } = {}): ReturnType<typeof turnsOps.listTopics> {
    return turnsOps.listTopics(this.ctx, opts)
  }

  rebuildProjections(): void {
    turnsOps.rebuildProjections(this.ctx)
  }

  recordInjection(input: RecordInjectionInput): void {
    turnsOps.recordInjection(this.ctx, input)
  }

  // ── 观测、巩固、导入、遗忘与认知编译委托 ─────────────────────────

  /**
   * **惦记着的事**：重要、且很久没被提起的事实。
   *
   * 这是给时钟（`wake-clock.ts`）的第三路数据源，也是唯一一条**不看时间截止**的：
   * 到期意图看 `fire_at_ms`、停滞任务看 `updatedAt`，而这里看的是 `importance`
   * ——「这件事在我心里有分量，而且我很久没想起它了」。
   *
   * 在此之前 `importance` 只是一个存着的字段：`9980ad5` 给它装上了赋值者
   * （情绪效价决定写入强度），但没有人读它。这个查询是第一个读者。
   *
   * ## 为什么这次是真的「像人」一点了
   *
   * 闹钟的触发理由是「时间到了」，这里的触发理由是「我惦记」。同一个定时器，
   * 读的东西不一样，说出来的话就不一样。
   *
   * ## 为什么阈值默认高于基线
   *
   * 默认 `minImportance = 0.6`，高于 `assertFact` 的 0.5 兜底。基线重要性的事实
   * 是「记下了但不特别」——把它们全算进候选，等于每次 tick 都可能念叨一件普通旧事。
   * 想让旧数据也参与，得先回填 importance（另一步）。
   *
   * **2026-11-14 实测（挂账核查）**：生产 59 条有效事实里 49 条 >0.5，最高 **0.542**、
   * 无一条 ≥0.6——也就是说这条路径在生产上**当前不会触发**。原因不是 bug：
   * `importance = 0.5 + valence × 0.35`，0.542 对应巩固那一刻 valence≈+0.12，
   * 属于弱正向噪声，把阈值降到 0.5 只会让它念叨「读取 secrets 密钥」这类操作细节。
   * 因此**保持阈值不变**，改为可观测：`/clock` 打出候选数与当前最高重要性
   * （`factImportanceStats`），让「没有可惦记的事」与「路径坏了」能分开。
   * 解冻条件：出现 consolidation 时 valence ≥ ~0.29 的事实（importance ≥ 0.6）。
   *
   * `access_count` 不参与筛选：它衡量「被用过几次」，而这里要的是「多久没碰」。
   * 两者混进一个分数会让「常用但很久没提」和「重要但没碰过」分不开。
   */
  lonelyFacts(opts: {
    nowMs: number
    /** 重要性下限，默认 `DEFAULT_FACT_MIN_IMPORTANCE`（0.6，高于基线 0.5）。 */
    minImportance?: number
    /** 至少多久没被访问过，默认 14 天。NULL 的 last_access_ms 视为「从未提起」。 */
    minIdleMs?: number
    /** 最多几条，默认 5。 */
    limit?: number
  }): Array<{ factId: string; text: string; importance: number; lastAccessMs: number | null }> {
    return queryLonelyFacts(this.db, SCOPE, opts)
  }

  /**
   * 惦记路径的可观测量（2026-11-14 挂账核查后补）。
   */
  factImportanceStats(opts: {
    nowMs: number
    minImportance?: number
    minIdleMs?: number
  }): { active: number; maxImportance: number | null; eligible: number; minImportance: number } {
    return queryFactImportanceStats(this.db, SCOPE, opts)
  }

  /**
   * 跑一批巩固（Wave 2，规则部分）：实体抽取 + 共现边 + 主题计数 + 水位线。
   *
   * 不调模型，零 API 成本。达到 `maxTurns` 而仍有剩余时 `stopped === 'budget'`，
   * 调用方循环调用即可接着跑；取消（`signal`）只在批边界生效，不会留下半成品。
   */
  consolidateRules(opts: ConsolidateOptions = {}): ConsolidateResult {
    return runConsolidation(this.db, opts)
  }

  /** 巩固水位线与产出规模。 */
  consolidationStats(scope?: string): ReturnType<typeof readConsolidationStats> {
    return readConsolidationStats(this.db, scope)
  }

  /** 当前巩固游标（最后一条已处理 turn 的 rowid）。 */
  consolidationCursor(scope?: string): number {
    return readConsolidationCursor(this.db, scope)
  }

  /**
   * 导入 LoCoMo 结构（`locomo10.json`）。
   */
  importLoCoMo(data: unknown): ImportStats {
    return importLoCoMoData((input) => this.recordTurn(input), data)
  }

  /**
   * 导入 LongMemEval 结构（`longmemeval_oracle.json` 等）。
   */
  importLongMemEval(data: unknown): ImportStats {
    return importLongMemEvalData((input) => this.recordTurn(input), data)
  }

  // ------------------------------------------------------------ P0-2a：所有者删除与纠正

  /** 只读删除计划：级联见 docs/design-memory-forget.md §1。不存在/已删 → notFound，不报错。 */
  planForget(ids: string[]): ForgetPlan {
    return buildForgetPlan(this.db, ids)
  }

  /** 供 forgetFlow 的会话日志扫描读正文——只在删除执行前有效。 */
  readBodyForForget(kind: 'turn' | 'fact' | 'summary' | 'profile', id: string): string | null {
    return readBodyForForget(this.db, kind, id)
  }

  /**
   * 所有者删除：事务内重算 plan 后执行——plan→forget 间的写入（巩固、新 turn）
   * 会被重新级联进来，不会漏删。
   */
  forget(ids: string[], actor: ActorKind = 'owner'): ForgetResult {
    return executeForget(this.db, (e) => this.ctx.appendEvent(e), ids, actor)
  }

  /** 只读规划会话级记忆库级联删除（turn + 衍生事实/会话卡/摘要/投影/向量）。 */
  planForgetSession(sessionIds: string[]): ForgetPlan {
    return this.planForget(collectSessionForgetIds(this.db, sessionIds))
  }

  /**
   * 所有者按会话删除记忆库原文并级联清理衍生心智卡/事实/摘要/投影/向量（仅 owner）。
   * 对应会话在库中无任何活跃 turn/summary 时返回空计划（ok: true）。
   */
  forgetSessionTurns(sessionIds: string[], actor: ActorKind = 'owner'): ForgetResult {
    if (actor !== 'owner') {
      throw new Error('FORBIDDEN: only owner can forget session turns')
    }
    const ids = collectSessionForgetIds(this.db, sessionIds)
    if (ids.length === 0) {
      return {
        ok: true,
        plan: {
          turns: [],
          facts: [],
          profiles: [],
          summaries: [],
          policyRules: [],
          timelineEvents: [],
          worldStates: [],
          observations: [],
          vectors: 0,
          mentions: 0,
          orphanEntities: 0,
          sessionsToRebuild: [],
          notFound: [],
          causeOf: {},
        },
      }
    }
    return this.forget(ids, actor)
  }

  /**
   * 读回注入清单，用于事后解释「她当时为什么这么说」与将来的预算标定。
   */
  injectionRecords(opts: { sessionId?: string; outcome?: 'injected' | 'skipped'; limit?: number } = {}): InjectionRecord[] {
    return queryInjectionRecords(this.db, opts)
  }

  /** 读取当前 `memory_events` 链尾 seq（P1-d 乐观并发基线）。 */
  headSeq(): number {
    return readMemoryHeadSeq(this.db)
  }

  /** 检测自 `baseSeq` 之后发生的事件是否与写回作用域冲突。 */
  detectWritebackConflicts(baseSeq: number, scope: WritebackScope): WritebackConflict[] {
    return detectWritebackConflicts(this.db, baseSeq, scope)
  }

  /** P1-e PolicyMem：编译偏好与行为规则（带 base_seq 乐观并发与 trust 传染）。 */
  compilePolicyRules(opts: CompilePolicyOptions = {}): Promise<CompileStageResult> {
    return compilePolicyRules(this.db, opts)
  }

  /** P1-e PolicyMem：查询当前在役规则。 */
  listPolicyRules(opts: ListPolicyOptions = {}): PolicyRuleRow[] {
    return listActivePolicyRules(this.db, opts)
  }

  /** 按查询相关性检索在役 PolicyMem 规则。 */
  searchPolicyRules(opts: SearchPolicyOptions): PolicyRuleRow[] {
    return searchActivePolicyRules(this.db, opts)
  }

  /** P1-e Timeline：从跨会话对话与事实编译时间线骨架。 */
  compileTimeline(opts: CompileTimelineOptions = {}): CompileStageResult {
    return compileTimeline(this.db, opts)
  }

  /** P1-e Timeline：按实体/关键词按时间升序查询整链事件（无日期查询友好）。 */
  queryTimeline(opts: QueryTimelineOptions): TimelineEventRow[] {
    return queryTimeline(this.db, opts)
  }

  /** P1-e WorldModel：同槽折叠为活跃状态图（L2 旧值退役 + previous_state_id 链）。 */
  compileWorldModel(opts: CompileWorldModelOptions = {}): CompileStageResult {
    return compileWorldModel(this.db, opts)
  }

  /** P1-e WorldModel：查询活跃状态快照（已排除 retired）。 */
  listWorldStates(opts: ListWorldStatesOptions = {}): WorldStateRow[] {
    return listActiveWorldStates(this.db, opts)
  }

  /** 按查询相关性检索活跃 WorldModel 状态。 */
  searchWorldStates(opts: SearchWorldStatesOptions): WorldStateRow[] {
    return searchActiveWorldStates(this.db, opts)
  }

  /** P1-e WorldModel：查询某主题某槽位的完整状态演进史。 */
  worldStateHistory(
    subject: string,
    slotKey: string,
    opts: { scope?: string; origin?: Origin; origins?: Origin[] } = {},
  ): WorldStateRow[] {
    return getWorldStateHistory(this.db, subject, slotKey, opts)
  }

  /** P1-e：顺序运行 PolicyMem → Timeline → WorldModel 三阶段认知编译器。 */
  compileCognitiveProjections(opts: CompileCognitiveOptions = {}): Promise<CognitiveCompileResult> {
    return compileCognitiveProjections(this.db, opts)
  }

  /** 链校验。投影是事件序列的纯函数，链断则投影不可信。 */
  verifyChain(): ChainVerifyResult {
    const rows = this.db.prepare(
      `SELECT seq, prev_hash, hash, event_id, kind, occurred_at_ms, occurred_raw,
              recorded_at_ms, actor_kind, scope, payload_json
         FROM memory_events ORDER BY seq`,
    ).all() as unknown as Array<MemoryEventRow & { seq: number }>
    return verifyChainRows(rows, (r) => ({
      seq: r.seq,
      event_id: r.event_id,
      kind: r.kind,
      occurred_at_ms: r.occurred_at_ms,
      occurred_raw: r.occurred_raw,
      recorded_at_ms: r.recorded_at_ms,
      actor_kind: r.actor_kind,
      scope: r.scope,
      payload_json: r.payload_json,
    }))
  }
}
