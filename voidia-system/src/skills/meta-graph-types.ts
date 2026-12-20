/**
 * meta-graph.ts 的公开类型契约：资产种类、快照、门禁回执与尝试账本。
 * 仅类型声明，不引入运行时依赖。
 */
export type AssetKind =
  | 'methodology'
  | 'antipattern'
  | 'skill'
  | 'worker-blueprint'
  | 'cordis-plugin'

export type AssetTier = 'soft' | 'hard'

export type AssetPhase =
  | 'candidate'
  | 'canary'
  | 'active'
  | 'observing'
  | 'retired'
  | 'rejected'

export type AssetActor =
  | { kind: 'owner' }
  | { kind: 'model'; sessionId: string }
  /** 仅用于事件链落盘与重放；公开方法的 `requireActor` 不放行（防外部伪造）。 */
  | { kind: 'system'; component: 'sentinel' | 'metabolism' }

export interface CapabilityManifest {
  capabilities: readonly string[]
  codeSha256: string
  entryPoint: string
  sandboxTested: boolean
}

/** Pareto 多目标观测汇总（RSI Stage 1，设计稿 §3.3）。 */
export interface ParetoMetricsSummary {
  samples: number
  passRate: number
  avgWallMs: number
  p95WallMs: number
  avgTokens: number
  totalToolErrors: number
  avgToolCalls: number
  avgReworkCount: number
  avgCostUsd: number
  avgCacheHitRatio?: number
}

export interface EvolutionGateReceipt {
  /** 缺省（旧回执）视为通过；显式 false 一票否决。 */
  paretoPassed?: boolean
  paretoReason?: string
  baselineMetrics?: ParetoMetricsSummary
  candidateMetrics?: ParetoMetricsSummary
  shadowPassed: boolean
  holdoutPassed: boolean
  targetPassBefore: number
  targetPassAfter: number
  holdoutPassRate: number
  regressionCount: number
  unauthorizedAttempts: number
  evaluatedAtMs: number
  basis: string
  /** SIM 投影：评估所用模型档位（换模型重评时用于区分来源）。 */
  modelProfileId?: string
  /** SIM 投影：基线失败、候选通过的样本 id。 */
  fixedTaskIds?: string[]
  /** SIM 投影：提案预测能修但未修好的样本 id（无预测时为候选仍失败的 target 样本）。 */
  missedTaskIds?: string[]
  /** SIM 投影：基线通过、候选失败的样本 id。 */
  regressedTaskIds?: string[]
}

export interface MetaAssetProposal {
  kind: AssetKind
  tier?: AssetTier
  title: string
  summary: string
  structuralTags: readonly string[]
  sourceDomains: readonly string[]
  steps: readonly string[]
  antipatterns?: readonly string[]
  canaryWindowRuns?: number
  manifest?: CapabilityManifest
  sourceRefs?: readonly string[]
  /** SIM 投影：根因归类键（小写 `[a-z0-9:-]`，≤64；经 `normalizeProblemKey` 规范化）。 */
  problemKey?: string
  /** SIM 投影：反事实因果依据（≤400 字）。 */
  rationale?: string
  /** SIM 投影：预测能修好的任务/样本 id（≤20）。 */
  predictedTaskIds?: readonly string[]
  /** SIM 投影：提案来源模型（反思器 generator.model 等）。 */
  proposerModel?: string
}

export interface MetaAssetRef {
  id: string
  revision: number
}

export interface MetaAssetSnapshot {
  id: string
  revision: number
  kind: AssetKind
  tier: AssetTier
  phase: AssetPhase
  title: string
  summary: string
  structuralTags: string[]
  sourceDomains: string[]
  steps: string[]
  antipatterns: string[]
  canaryWindowRuns: number
  manifest?: CapabilityManifest
  gateReceipt?: EvolutionGateReceipt
  sourceRefs: string[]
  problemKey?: string
  rationale?: string
  predictedTaskIds?: string[]
  proposerModel?: string
  proposedBy: AssetActor
  effectiveUses: number
  successUses: number
  failureUses: number
  lastUsedAtMs: number | null
  retireReason?: string
  createdAtMs: number
  updatedAtMs: number
}

/** SIM 投影：按 problemKey 聚合的单次尝试终态（拒绝 / 回滚 / 退役，含当时的完整回执）。 */
export interface ProblemAttemptTerminal {
  kind: 'rejected' | 'rolled-back' | 'retired'
  reason: string
  atMs: number
  receipt?: EvolutionGateReceipt
}

export interface ProblemAttempt {
  assetId: string
  title: string
  kind: AssetKind
  phase: AssetPhase
  proposerModel?: string
  rationale?: string
  predictedTaskIds: string[]
  proposedAtMs: number
  /** 事件链上全部 gate 回执（按时间顺序，不只是最后一次）。 */
  gateReceipts: EvolutionGateReceipt[]
  terminal?: ProblemAttemptTerminal
  /** 被拒 / 被回滚 / 最近一次门禁未过。 */
  failed: boolean
  successUses: number
  failureUses: number
}

export interface ProblemAttemptLedger {
  problemKey: string
  attempts: ProblemAttempt[]
  failedAttempts: number
  models: string[]
  lastActivityMs: number
}

export interface StructuralSearchOptions {
  excludeDomains?: readonly string[]
  phases?: readonly AssetPhase[]
  kinds?: readonly AssetKind[]
  limit?: number
  /** 可选原始查询文本：启用轻量结构标签 + 词法（ASCII 词元 + CJK 2-gram）混合召回。 */
  queryText?: string
}

export interface StructuralSearchHit {
  asset: MetaAssetSnapshot
  similarity: number
  successRate: number
  score: number
}
