/**
 * MemoryStore 纯辅助函数与检索/生命周期常量（从 store.ts 拆出，零副作用）。
 */
import { decayedImportance, IMPORTANCE_HALF_LIFE_DAYS } from './lifecycle.ts'
import { DEFAULT_FACT_MIN_IMPORTANCE } from './observability-ops.ts'
import type { IntentRow, IntentStatus, PersonaScope } from './types.ts'
import { readVoidiaEnv } from '../core/env-compat.ts'

export { DEFAULT_FACT_MIN_IMPORTANCE } from './observability-ops.ts'

export function collectSourceTurnIds(rows: Array<{ source_turn_ids: string | null }>): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    if (r.source_turn_ids === null) continue
    try {
      const parsed: unknown = JSON.parse(r.source_turn_ids)
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === 'string' && id !== '' && !seen.has(id)) {
            seen.add(id)
            ordered.push(id)
          }
        }
      }
    } catch { /* 坏 JSON 当「没有来源」——不让一条脏派生项炸掉整次检索 */ }
  }
  return ordered
}

/**
 * P1a：命中查询时间线索窗口的 turn，分数乘 1.5。
 *
 * 起始值，不是定论——temporal 题占比高但噪声也大，必须过 479 题门（G1）才留。
 * 只作用于 turn（事件），不作用于 fact/摘要：后两者的时间语义不同。
 */
export const TEMPORAL_HINT_BOOST = 1.5

/**
 * 事实重要性的基线：`assertFact` 未显式给值时落这个数（`importance ?? 0.5`）。
 * 情绪加权（`importanceFromValence`）在此基础上上下浮动。
 */
export const BASELINE_FACT_IMPORTANCE = 0.5

/**
 * 解析 `VOIDIA_CLOCK_FACT_MIN_IMPORTANCE`。
 *
 * 与 `start.ts` 的 `envNum` 同口径：有限正数才生效，空串 / NaN / 负数 / 0 一律回落默认。
 * 抽到库里是为了让「时钟怎么判」与「`/clock` 怎么显示」用同一个函数——
 * 两处各读一遍 env 会在改配置后出现「显示 0.6、实际按 0.5 判」的分叉。
 */
export function resolveFactMinImportance(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number(readVoidiaEnv(env, 'VOIDIA_CLOCK_FACT_MIN_IMPORTANCE') ?? '')
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_FACT_MIN_IMPORTANCE
}

/**
 * 意图触发时刻的合法窗口（V1-14）。
 *
 * 为什么要有下限：太近的时刻会在同一会话内触发，用户刚说完就被"提醒"，是噪声。
 * 为什么要有上限：两年的意图等于没有意图，还会永久占着 pending 表。
 * 这两个数是产品判断，不是物理常量——调整时改这里并同步文档。
 */
const INTENT_MIN_LEAD_MS = 60_000
const INTENT_MAX_LEAD_MS = 2 * 365 * 86_400_000

/** 时间校验：模型解析出的绝对时刻不可全信，这里是硬闸门。 */
export function validateFireAt(fireAtMs: number, nowMs: number): void {
  if (!Number.isFinite(fireAtMs)) throw new Error(`intent: 非法的触发时刻 ${String(fireAtMs)}`)
  if (fireAtMs <= nowMs) throw new Error('intent: 触发时刻必须在未来（过去的时间无法触发）')
  if (fireAtMs - nowMs < INTENT_MIN_LEAD_MS) throw new Error('intent: 触发时刻过近，至少 1 分钟之后')
  if (fireAtMs - nowMs > INTENT_MAX_LEAD_MS) throw new Error('intent: 触发时刻过远，最多 2 年')
}

/** `mem_intents` 的原始行（snake_case），只在 store 内部流转。 */
export interface RawIntentRow {
  intent_id: string
  condition_raw: string
  action: string
  fire_at_ms: number
  status: string
  created_at_ms: number
  fired_at_ms: number | null
  cancelled_at_ms: number | null
  source_turn_id: string | null
  session_id: string | null
}

export function toIntentRow(r: RawIntentRow): IntentRow {
  return {
    intentId: r.intent_id,
    conditionRaw: r.condition_raw,
    action: r.action,
    fireAtMs: r.fire_at_ms,
    status: r.status as IntentStatus,
    createdAtMs: r.created_at_ms,
    firedAtMs: r.fired_at_ms,
    cancelledAtMs: r.cancelled_at_ms,
    sourceTurnId: r.source_turn_id,
    sessionId: r.session_id,
  }
}
/**
 * 时近衰减的权重上限（v2.7）。此前的 `score = recency × ...` 让 recency 成为乘性
 * 因子，实测把 bm25 名次靠前的证据压了下去：纯 FTS 探针 any@8 = 45.1%，
 * 实现只有 36.9%。改成 `1 + w×recency` 后，时间只提供微调，不覆盖 RRF 名次差异。
 *
 * `VOIDIA_RECENCY_WEIGHT` 可覆盖 w（默认 0.1）：它是「时间该有多大话语权」这一问题的
 * 实验旋钮。实测动机是 knowledge-update 的失败样本——top-5 全是比 gold 更新但无关
 * 的内容，说明时间信号在该题型上是负资产。改默认值之前必须用评测对照，不靠直觉。
 */
export const RECENCY_WEIGHT = (() => {
  const raw = Number(readVoidiaEnv(process.env, 'VOIDIA_RECENCY_WEIGHT') ?? '0.1')
  return Number.isFinite(raw) && raw >= 0 ? raw : 0.1
})()

/**
 * 扩散候选的 RRF 权重（Wave 4）。
 *
 * 实测依据：与直接命中同权时，250 题上 any@8 从 32.8% 掉到 1.6%（-31.2pp），
 * 而 any@32 只掉 2.8pp。候选没有被删掉，是被扩散顶出了前排——扩散候选的
 * score 系数（1+0.1×overlap）还高于直接命中，于是系统性压过真正匹配的内容。
 *
 * 扩散是「关联证据」而不是「匹配证据」，权重必须显著低于字面/语义命中。
 */
export const SPREAD_RRF_WEIGHT = 0.25

/** `LIKE` 通配符转义。不转义时一条含 `%` 的提问会命中全表（设计稿 §6.5）。 */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/** 命中几个查询词——`LIKE` 不产生相关度分，这是它的代替品。 */
export function countHits(body: string | null, tokens: string[]): number {
  if (!body) return 0
  const lower = body.toLowerCase()
  return tokens.filter((t) => lower.includes(t)).length
}

/** 时近衰减：半衰期 30 天。与 importance 一起构成第一版的全部排序信号。 */
export function recency(recordedAtMs: number, nowMs: number): number {
  const days = Math.max(0, (nowMs - recordedAtMs) / 86_400_000)
  return 1 / (1 + days / 30)
}

/**
 * 一行 fact 的折算重要性。
 *
 * `access_count` 是可选的：退役候选查询与生命周期统计不取这一列（它们只看写入强度
 * 与年龄），传进来的行没有该字段时按 0 处理——与没有这一维之前的行为一致。
 */
export function rowImportance(
  r: { importance: number; recorded_at_ms: number; access_count?: number },
  nowMs: number,
): number {
  return decayedImportance(r.importance, r.recorded_at_ms, nowMs, IMPORTANCE_HALF_LIFE_DAYS, r.access_count ?? 0)
}

/**
 * `turnEntities` 的查询文本（模块级导出，供计划测试用）。
 *
 * 为什么它值得单独抽出来：`e.scope = ?` 若留在 JOIN 条件上，SQLite 会选
 * 「先扫 scope='prts' 的全部实体、再逐个回查 mentions」——基准库（71.7 万条
 * mentions）上单次 **646ms**；装配每轮调它一次，把 V1-16 端到端 p95 推到 1610ms。
 * 差异无法用行为断言捕捉，只能靠 `EXPLAIN QUERY PLAN`，
 * 见 `test/memory/turn-entities-plan.test.ts`。
 */
export function turnEntitiesSql(idCount: number): string {
  return `SELECT m.turn_id, m.entity_key, e.name, e.mention_count
            FROM mem_mentions m CROSS JOIN mem_entities e ON e.entity_key = m.entity_key
           WHERE m.turn_id IN (${Array.from({ length: idCount }, () => '?').join(',')}) AND e.scope = ?`
}

/** 将人格预设名映射为通用观察人格域：空值或 shared 归 'shared'，任意非空预设名归规整小写 ID。 */
export function resolvePersonaScope(preset: string | undefined): PersonaScope {
  if (preset === undefined) return 'shared'
  const norm = preset.trim().toLowerCase()
  if (norm === '' || norm === 'shared') return 'shared'
  if (norm === 'voidia') return 'prts'
  return norm
}

/** 计算给定人格域可见的观察域列表：任意非 shared 专属人格可见 ['shared', scope]，其余仅可见 ['shared']。 */
export function visiblePersonaScopes(scope: PersonaScope | undefined): readonly PersonaScope[] {
  if (scope === undefined) return ['shared']
  const norm = scope.trim().toLowerCase()
  if (norm === '' || norm === 'shared') return ['shared']
  return ['shared', norm]
}
