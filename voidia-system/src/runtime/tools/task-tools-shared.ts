/**
 * task-tools.ts 的纯辅助：任务现场摘要、步骤事实、任务详情文本、
 * repro 清洗与证据产物自检告警；不注册工具、不写账本。
 */
import { extname } from 'node:path'
import { blockingArtifactProblems, isStructuredDeliverablePath, verifyArtifact } from '../../artifacts/index.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import type {
  Ledger,
  ReproCapsule,
  StepRecord,
  TaskBlockedReason,
  TaskId,
  TaskReviewBrief,
  TaskSnapshot,
} from '../../ledger/index.ts'

export function summarize(snap: TaskSnapshot): Record<string, unknown> {
  return { taskId: snap.id, phase: snap.phase, revision: snap.revision }
}

/**
 * 模型侧阅读现场的规模上限。
 *
 * 为什么要有上限：账本没有步骤上限（长任务可以几百步），一次全量喂进上下文
 * 会挤掉记忆/技能等注入链。超限时只给**最近** N 条（最新的进展最有判断价值），
 * 同时 `stepCount` 仍报真实总数，模型不会把「看到的条数」当成「全部步数」。
 */
const MAX_STEPS_IN_DETAIL = 20
const MAX_EVIDENCE_IN_DETAIL = 10

/** 模型判断「做到哪」「有没有开始」的最小充分集。 */
interface StepFacts {
  stepCount: number
  lastStepNo: number | null
  lastStepStatus: StepRecord['status'] | null
  failedStepNos: number[]
}

function factsFrom(steps: readonly StepRecord[]): StepFacts {
  const last = steps.length > 0 ? steps[steps.length - 1] : undefined
  return {
    stepCount: steps.length,
    lastStepNo: last?.stepNo ?? null,
    lastStepStatus: last?.status ?? null,
    failedStepNos: steps.filter((s) => s.status === 'failed').map((s) => s.stepNo),
  }
}

export function stepFacts(ledger: Ledger, taskId: TaskId): StepFacts {
  return factsFrom(ledger.steps(taskId))
}

/**
 * `voidia_task_get` 的返回体：把 `TaskSnapshot` 里本来就有的现场 + `steps()` / `evidence()`
 * 一并交给模型。
 *
 * 为什么必须有：2026-11-14 的 V1-10 resume 实测里，任务停在「已批准、未执行」、账本 0 步，
 * 模型只拿到 `{taskId, phase, revision}`，无法确认「还没开始」，于是自己写 sqlite 脚本翻库，
 * 34 次工具调用后用尽回合时限。数据一直在库里，缺的只是这个出口。
 *
 * 纯读，不改任何状态；归属校验在调用方 `taskIdOf` 里，不在这里放宽。
 */
interface TaskDetail {
  taskId: TaskId
  title: string
  objective: string
  phase: TaskSnapshot['phase']
  revision: number
  stepCount: number
  steps: Array<{ stepNo: number; name: string; status: StepRecord['status'] }>
  stepsTruncated: boolean
  lastStepNo: number | null
  lastStepStatus: StepRecord['status'] | null
  failedStepNos: number[]
  evidence: Array<{ artifactPath: string; sha256: string; producedBy: string }>
  resume: TaskSnapshot['resume']
  usage: TaskSnapshot['usage']
  budget: TaskSnapshot['budget']
  blockedReason?: TaskBlockedReason
  review?: TaskReviewBrief
  lastRejection?: string
}

export function buildDetail(ledger: Ledger, taskId: TaskId): TaskDetail {
  const snap = ledger.get(taskId)
  const all = ledger.steps(taskId)
  const facts = factsFrom(all)
  const kept = all.length > MAX_STEPS_IN_DETAIL ? all.slice(-MAX_STEPS_IN_DETAIL) : all
  const detail: TaskDetail = {
    taskId: snap.id,
    title: snap.title,
    objective: snap.objective,
    phase: snap.phase,
    revision: snap.revision,
    stepCount: facts.stepCount,
    steps: kept.map((s) => ({ stepNo: s.stepNo, name: s.name, status: s.status })),
    stepsTruncated: all.length > kept.length,
    lastStepNo: facts.lastStepNo,
    lastStepStatus: facts.lastStepStatus,
    failedStepNos: facts.failedStepNos,
    evidence: ledger.evidence(taskId).slice(-MAX_EVIDENCE_IN_DETAIL)
      .map((e) => ({ artifactPath: e.artifactPath, sha256: e.sha256, producedBy: e.producedBy })),
    resume: snap.resume,
    usage: snap.usage,
    budget: snap.budget,
  }
  if (snap.blockedReason !== undefined) detail.blockedReason = snap.blockedReason
  if (snap.review !== undefined) detail.review = snap.review
  if (snap.lastRejection !== undefined) detail.lastRejection = snap.lastRejection
  return detail
}

/** 人读摘要。零步骤时**必须**说出「尚未开始」——这是实测缺口的正面治疗。 */
export function detailMessage(d: TaskDetail): string {
  const lines: string[] = []
  lines.push(`任务 ${d.taskId}（${d.phase}，rev ${d.revision}）：${d.title}`)
  lines.push(`目标：${d.objective}`)
  if (d.stepCount === 0) {
    lines.push('步骤：账本里 0 步 —— 这个任务尚未开始；本工具返回的就是全部现状，不要另写脚本去读数据库')
  } else {
    lines.push(`步骤：共 ${d.stepCount} 步${d.stepsTruncated ? `（只列最近 ${d.steps.length} 条）` : ''}`)
    for (const s of d.steps) lines.push(`  #${s.stepNo} ${s.status}  ${s.name}`)
    if (d.failedStepNos.length > 0) {
      lines.push(`失败步骤：${d.failedStepNos.map((n) => `#${n}`).join(' ')}`)
    }
  }
  if (d.resume.lastCompletedStep !== null) lines.push(`最后完成步骤：#${d.resume.lastCompletedStep}`)
  if (d.resume.next !== null) lines.push(`下一步：${d.resume.next}`)
  if (d.resume.open.length > 0) lines.push(`未关闭待办：${d.resume.open.join('；')}`)
  if (d.blockedReason !== undefined) {
    // 报出 by：model 只能解除自己造成的阻塞，看不到归因就会直接去试 unblock 然后被拒。
    const by = d.blockedReason.by !== undefined ? `（由 ${d.blockedReason.by} 造成）` : ''
    lines.push(`阻塞：${d.blockedReason.code} — ${d.blockedReason.message}${by}`)
    if (d.blockedReason.missingEvidence && d.blockedReason.missingEvidence.length > 0) {
      lines.push(`缺失一手证据：${d.blockedReason.missingEvidence.join('；')}`)
    }
    if (d.blockedReason.verifiedFacts && d.blockedReason.verifiedFacts.length > 0) {
      lines.push(`已核实事实：${d.blockedReason.verifiedFacts.join('；')}`)
    }
  }
  if (d.review !== undefined) {
    lines.push('30 秒审查面：')
    if (d.review.assumptions.length > 0) lines.push(`  核心假设：${d.review.assumptions.join('；')}`)
    if (d.review.blindSpots.length > 0) lines.push(`  未验证盲区：${d.review.blindSpots.join('；')}`)
    if (d.review.riskBoundary) lines.push(`  风险边界：${d.review.riskBoundary}`)
    if (d.review.tradeoffs) lines.push(`  取舍依据：${d.review.tradeoffs}`)
    if (d.review.verification) lines.push(`  独立复核：${d.review.verification}`)
  }
  if (d.lastRejection !== undefined) lines.push(`上次验收未通过：${d.lastRejection}`)
  lines.push(d.evidence.length > 0
    ? `证据 ${d.evidence.length} 件：${d.evidence.map((e) => e.artifactPath).join('；')}`
    : '证据：还没有登记')
  return lines.join('\n')
}

function isBlankString(v: unknown): boolean {
  return typeof v === 'string' && v.trim() === ''
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** 清洗可选 repro 胶囊：滤除模型常填的空字符串/null 占位值，非法非空值原样交由 ledger.addEvidence 拒绝。 */
export function sanitizeRepro(raw: unknown): ReproCapsule | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) return raw as ReproCapsule
  const cleaned: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(raw)) {
    if (key === 'command' || key === 'codeSha256' || key === 'envFingerprint') {
      if (val !== undefined && val !== null && !isBlankString(val)) cleaned[key] = val
    } else if (key === 'seed' || key === 'tolerance') {
      if (val !== undefined && val !== null && !isBlankString(val)) cleaned[key] = val
    } else if (key === 'inputSha256s') {
      if (val === undefined || val === null) continue
      if (!isPlainObject(val)) {
        cleaned[key] = val
      } else {
        const sub: Record<string, unknown> = {}
        for (const [k, hv] of Object.entries(val)) {
          if (hv !== undefined && hv !== null && !isBlankString(hv)) sub[k] = hv
        }
        if (Object.keys(sub).length > 0) cleaned[key] = sub
      }
    } else {
      cleaned[key] = val
    }
  }
  return Object.keys(cleaned).length === 0 ? undefined : (cleaned as ReproCapsule)
}

export function inspectEvidence(absPath: string): { warning: string; blocking: boolean } {
  const ext = extname(absPath).toLowerCase()
  if (!isStructuredDeliverablePath(absPath)) return { warning: '', blocking: false }
  try {
    const res = verifyArtifact(absPath)
    if (res.ok) return { warning: '', blocking: false }
    const blocking = blockingArtifactProblems(res).length > 0
    if (ext === '.json' && res.problems.some((p) => p.code === 'json-utf8-bom')) {
      return {
        warning: `\n[产物自检告警] 检测到 ${absPath} 含有 UTF-8 BOM（0xEF 0xBB 0xBF），严格 JSON 解析器会报错；请用 write 工具或 Python encoding='utf-8' 重写无 BOM 文件后再重新调用 voidia_task_add_evidence。`,
        blocking,
      }
    }
    if (ext === '.json') {
      const detail = res.problems.map((p) => p.detail).join('; ')
      return { warning: `\n[产物自检告警] ${absPath} 不是合法 JSON（${detail}）；请修复后再重新登记证据。`, blocking }
    }
    const detail = res.problems.map((p) => `[${p.code}] ${p.detail}`).join('; ')
    return {
      warning: blocking
        ? `\n[产物自检告警] ${absPath} 结构/语法校验未通过（${detail}）；请修复后再重新登记证据或调用 voidia_artifact_check 复核。`
        : `\n[产物自检告警] ${absPath} 有非阻断的版式或编码兼容问题（${detail}）；可继续登记和收尾，建议顺手修正。`,
      blocking,
    }
  } catch (err) {
    const msg = formatUnknownError(err)
    return { warning: `\n[产物自检告警] ${absPath} 校验异常（${msg}）；请核查后重新登记证据。`, blocking: true }
  }
}

export function inspectEvidenceWarning(absPath: string): string {
  return inspectEvidence(absPath).warning
}
