/** T0-a 试用核销 CLI：报表构造在 `src/runtime/trial-report.ts`，此处只留格式化与命令入口。 */
import { formatUnknownError } from '../core/error-text.ts'
import { buildTrialReport } from '../runtime/owner/trial-report.ts'
import type { TrialReport } from '../runtime/owner/trial-report.ts'
import { buildM4TrialReport, formatM4TrialReport } from '../runtime/owner/m4-trial-report.ts'
import { resolveVoidiaDir } from '../core/env-compat.ts'
import { recordMemoryMiss, startM4Trial } from '../runtime/owner/m4-trial.ts'
import type { M4MemoryMissCategory } from '../runtime/owner/m4-trial.ts'
import { readVoidiaEnv } from '../core/env-compat.ts'
export { buildTrialReport } from '../runtime/owner/trial-report.ts'
export type {
  BuildTrialReportOptions, TrialCostBucket, TrialMentionSample, TrialReport,
} from '../runtime/owner/trial-report.ts'

export function formatTrialReport(r: TrialReport): string {
  const lines: string[] = [
    `Voidia T0-a 试用核销只读报告（${r.generatedAt}）`,
    `数据根: ${r.dataRoot} | 当前模型预设: ${r.activeProfile ?? '未设置(默认)'}`
      + (r.sinceMs === null ? '' : ` | 费用起算: ${new Date(r.sinceMs).toISOString()}`),
    '',
    `[V1-13 跨日试用] 活跃日历天: ${r.gates.v1_13_crossDaysProgress}`
      + (r.tasks.activityDates.length > 0 ? ` (${r.tasks.activityDates[0]} .. ${r.tasks.activityDates[r.tasks.activityDates.length - 1]})` : ''),
    `[任务账本] 总计 ${r.tasks.total} (${Object.entries(r.tasks.byPhase).map(([k, v]) => `${k}:${v}`).join(', ') || '无'})`,
    `[记忆与知识库] turns=${r.memory.turns} | 在役事实=${r.memory.activeFacts} (推论卡=${r.memory.inferredCards}) | KB=${r.kb.exists ? `${r.kb.docs} 篇 / ${r.kb.chunks} 块` : '未建库'}`,
    `[T3-a 解冻门槛] verifier 经验事实: ${r.gates.t3a_verifierFactsProgress} | 驳回后修复轨迹: ${r.gates.t3a_rejectFixProgress}`,
    `[V1-16 费用分账] model=${r.cost.model.entries} 笔 (${r.cost.model.inputTokens} in / ${r.cost.model.outputTokens} out / $${r.cost.model.usd.toFixed(6)})`
      + ` | consolidation=${r.cost.consolidation.entries} 笔 ($${r.cost.consolidation.usd.toFixed(6)})`
      + ` | 合计=$${r.cost.totalUsd.toFixed(6)}`
      + (r.cost.priceWarning ? ' [提示: 存在本地零计费或未配单价调用]' : ''),
    `[V1-07 主动回忆] 留痕=${r.proactive.totalMentions} 条`
      + (r.proactive.recentMentions.length > 0
        ? `（最近一条: ${r.proactive.recentMentions[0]!.mentionedAtIso} ${r.proactive.recentMentions[0]!.kind}:${r.proactive.recentMentions[0]!.memoryId}）`
        : ''),
    `[V1-12 审计信号] stop.*=${r.audit.stopEvents} | tool.denied=${r.audit.toolDeniedEvents}`,
  ]
  return lines.join('\n')
}

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

function parseTimeArg(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const t = raw.trim()
  const parsed = /^\d+$/.test(t) ? Number(t) : Date.parse(t)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

export function trialCommand(args: string[]): number {
  const sub = args[0]
  const rest = args.slice(1)
  const dataRoot = (): string => arg(rest, '--data-root') ?? readVoidiaEnv(process.env, 'VOIDIA_DATA_ROOT') ?? resolveVoidiaDir('data')
  if (sub === 'report') {
    const rawSince = arg(rest, '--since') ?? readVoidiaEnv(process.env, 'VOIDIA_COST_SINCE')
    const sinceMs = parseTimeArg(rawSince)
    const report = buildTrialReport(dataRoot(), sinceMs === undefined ? {} : { sinceMs })
    if (rest.includes('--json')) console.log(JSON.stringify(report, null, 2))
    else console.log(formatTrialReport(report))
    return 0
  }
  if (sub === 'm4') {
    const rawAsOf = arg(rest, '--as-of')
    const nowMs = parseTimeArg(rawAsOf)
    if (rawAsOf !== undefined && rawAsOf.trim() !== '' && nowMs === undefined) {
      console.error('prts trial m4: --as-of 必须是 ISO 时间或毫秒时间戳')
      return 2
    }
    const scorecardPath = arg(rest, '--scorecard')
    const report = buildM4TrialReport(dataRoot(), {
      ...(nowMs === undefined ? {} : { nowMs }),
      ...(scorecardPath === undefined ? {} : { scorecardPath }),
    })
    if (rest.includes('--json')) console.log(JSON.stringify(report, null, 2))
    else console.log(formatM4TrialReport(report))
    return 0
  }
  if (sub === 'start') {
    const rawDays = arg(rest, '--target-days')
    let targetDays: number | undefined
    if (rawDays !== undefined) {
      targetDays = Number(rawDays)
      if (!Number.isInteger(targetDays) || targetDays <= 0) {
        console.error('prts trial start: --target-days 必须是正整数')
        return 2
      }
    }
    const trialId = arg(rest, '--trial-id')
    const note = arg(rest, '--note')
    try {
      const result = startM4Trial(dataRoot(), {
        ...(targetDays === undefined ? {} : { targetDays }),
        ...(trialId === undefined ? {} : { trialId }),
        ...(note === undefined ? {} : { note }),
      })
      if (rest.includes('--json')) console.log(JSON.stringify(result, null, 2))
      else {
        console.log(result.created
          ? `M4 试用起算标记已写入：${result.event.trialId} @ ${new Date(result.event.atMs).toISOString()}（基线快照已存）`
          : `M4 试用起算标记已存在（幂等，不改写）：${result.event.trialId} @ ${new Date(result.event.atMs).toISOString()}`)
      }
      return 0
    } catch (err) {
      console.error(`voidia trial start: ${formatUnknownError(err)}`)
      return 2
    }
  }
  if (sub === 'miss') {
    const category = arg(rest, '--category')
    const turnId = arg(rest, '--turn-id')
    const memoryId = arg(rest, '--memory-id')
    if (category === undefined || turnId === undefined || memoryId === undefined) {
      console.error('usage: voidia trial miss --category <missed-preference|old-value-override|temporal-disorder|semantic-gap> --turn-id <id> --memory-id <id> [--session-id <id>] [--query <text>] [--note <text>] [--data-root <dir>] [--json]')
      return 2
    }
    try {
      const result = recordMemoryMiss(dataRoot(), {
        category: category as M4MemoryMissCategory,
        turnId, memoryId,
        ...(arg(rest, '--session-id') === undefined ? {} : { sessionId: arg(rest, '--session-id') }),
        ...(arg(rest, '--query') === undefined ? {} : { query: arg(rest, '--query') }),
        ...(arg(rest, '--note') === undefined ? {} : { note: arg(rest, '--note') }),
      })
      if (rest.includes('--json')) console.log(JSON.stringify(result, null, 2))
      else console.log(`记忆漏检样本已记录：${result.event.category} turn=${result.event.turnId} memory=${result.event.memoryId} seq=${result.event.seq}`)
      return 0
    } catch (err) {
      console.error(`voidia trial miss: ${formatUnknownError(err)}`)
      return 2
    }
  }
  console.error('usage: voidia trial <report|m4|start|miss> ... | prts trial report [--data-root <dir>] [--since <iso|ms>] [--json] | prts trial m4 [--data-root <dir>] [--as-of <iso|ms>] [--json] | prts trial start [--data-root <dir>] | prts trial miss ...')
  return 2
}
