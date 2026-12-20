/**
 * M3-2 · 串行假设分叉「失败墓碑」（≤5 行确定性摘要）与证伪判据强校验（纯叶子模块）：
 *
 * - 拒绝敷衍占位符（`none` / `n/a` / `无` / `暂无` / `todo` / 纯标点等），
 *   严格模式额外要求有效长度 >= 4，逼迫每条分支在起跑前定死可证伪判据；
 * - 分支落败/证伪/超时/循环止损/剪枝时，零额外 LLM 调用确定性提炼 **≤5 行、≤360 字**失败墓碑，
 *   保留负结果数据库行不动（红线 #6），供后继洁净分支注入，彻底避开把前序脏转录喂进下一窗口。
 */
import { randomUUID } from 'node:crypto'
import type { BoardEntry, ExplorationBranch } from './types.ts'
import type { WorktreeDiffSnapshot } from './worktree.ts'

export type TombstoneOutcomeKind = 'dead_end' | 'failed' | 'timeout' | 'loop-abort' | 'pruned'

export interface ExplorationTombstone {
  tombstoneId: string
  runId: string
  branchId: string
  angle: string
  falsificationCriterion: string
  outcome: TombstoneOutcomeKind
  /** M3 复检：墓碑继承来源黑板条目/分支会话的污点，后继注入时据此打污点。 */
  sourceTrust?: 'local' | 'external'
  errorCode?: string
  /** 严格 <= 5 非空行且 <= 360 字符。 */
  summary: string
  diffSummary?: string
  createdAtMs: number
}

export const TOMBSTONE_MAX_LINES = 5
export const TOMBSTONE_MAX_CHARS = 360
export const TOMBSTONE_PROMPT_MAX_ITEMS = 6
export const TOMBSTONE_PROMPT_MAX_CHARS = 2_200

const PLACEHOLDER_FALSIFICATION_WORDS = new Set([
  'none',
  'n/a',
  'na',
  'null',
  'undefined',
  'nil',
  'todo',
  'tbd',
  'empty',
  '无',
  '暂无',
  '没有',
  '待定',
  '待补充',
  '略',
  '随便',
  '任意',
  '不限',
  '默认',
])

const ONLY_PUNCTUATION_RE = /^[\s.,;:!?~`'"\-_=+/\\|()[\]{}<>*#@$%^&，。；：！？、…—]+$/

export function isPlaceholderFalsificationCriterion(raw: string): boolean {
  const clean = raw.trim()
  if (clean === '') return true
  if (ONLY_PUNCTUATION_RE.test(clean)) return true
  const norm = clean.toLowerCase().replace(/\s+/g, '')
  return PLACEHOLDER_FALSIFICATION_WORDS.has(norm)
}

export function validateFalsificationCriterion(
  raw: unknown,
  opts?: { minLength?: number },
): string {
  if (typeof raw !== 'string') {
    throw new Error('exploration: falsificationCriterion must be a non-empty string')
  }
  const clean = raw.trim()
  if (isPlaceholderFalsificationCriterion(clean)) {
    throw new Error(
      `exploration: falsificationCriterion '${clean}' is a placeholder; specify a concrete falsifiable condition`,
    )
  }
  const minLen = opts?.minLength ?? 1
  if (clean.length < minLen) {
    throw new Error(
      `exploration: falsificationCriterion '${clean}' is too short (min ${minLen} chars); specify a concrete falsifiable condition`,
    )
  }
  return clean
}

export function clampTombstoneText(
  raw: string,
  maxLines = TOMBSTONE_MAX_LINES,
  maxChars = TOMBSTONE_MAX_CHARS,
): string {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, maxLines)
  let joined = lines.join('\n')
  if (joined.length > maxChars) {
    joined = `${joined.slice(0, maxChars - 1)}…`
  }
  return joined
}

function summarizeWorktreeDiff(diff?: WorktreeDiffSnapshot): string | undefined {
  if (diff === undefined) return undefined
  if (diff.changedFiles.length === 0) return 'worktree 无改动'
  const shown = diff.changedFiles.slice(0, 5).join(', ')
  const more = diff.changedFiles.length > 5 ? ` (+${diff.changedFiles.length - 5})` : ''
  return `变更文件(${diff.changedFiles.length}): ${shown}${more}`
}

/**
 * 判定已终结的探索分支是否应生成失败墓碑，并确定性提炼 ≤5 行极简原因（零额外 LLM 成本）。
 * - 正常完成且未写 `dead_end` 的分支不写墓碑；
 * - 未启动即因整单取消/竞速胜出而被剪枝的分支不写墓碑；
 * - 其余 `dead_end` / `failed` / `timeout` / `loop-abort` / 已启动后被剪枝分支均落盘墓碑。
 */
export function extractBranchFailureTombstone(input: {
  branch: ExplorationBranch
  boardEntries: readonly BoardEntry[]
  diffSnapshot?: WorktreeDiffSnapshot
  nowMs?: number
}): ExplorationTombstone | undefined {
  const { branch, boardEntries, diffSnapshot } = input
  const branchEntries = boardEntries.filter((e) => e.branchId === branch.branchId)
  const lastEntry = branchEntries[branchEntries.length - 1]
  const lastDeadEnd = [...branchEntries].reverse().find((e) => e.kind === 'dead_end')

  let outcome: TombstoneOutcomeKind | undefined
  if (branch.status === 'failed') {
    const code = (branch.errorCode ?? '').toLowerCase()
    if (code.includes('timeout') || code.includes('wall-clock') || code.includes('wall-share')) {
      outcome = 'timeout'
    } else if (code.includes('loop')) {
      outcome = 'loop-abort'
    } else {
      outcome = 'failed'
    }
  } else if (branch.status === 'pruned') {
    const code = (branch.errorCode ?? '').toLowerCase()
    if (
      code.startsWith('race-winner-settled:')
      || code === 'cancelled-before-start'
      || code === 'run-not-active'
      || code === 'aborted-before-start'
    ) {
      return undefined
    }
    outcome = code.includes('loop') ? 'loop-abort' : 'pruned'
  } else if (branch.status === 'completed') {
    // 只有模型在黑板把最后结论落为 dead_end（主动证伪止损）才记失败墓碑
    if (lastEntry?.kind === 'dead_end') {
      outcome = 'dead_end'
    } else {
      return undefined
    }
  } else {
    return undefined
  }

  const diffSummary = summarizeWorktreeDiff(diffSnapshot)
  const rawLines: string[] = []

  if (lastDeadEnd !== undefined) {
    if (lastDeadEnd.title.trim() !== '') rawLines.push(`结论：${lastDeadEnd.title.trim()}`)
    for (const ln of lastDeadEnd.content.split(/\r?\n/)) {
      const clean = ln.trim()
      if (clean !== '') rawLines.push(clean)
    }
  } else {
    if (branch.errorCode !== undefined && branch.errorCode.trim() !== '') {
      rawLines.push(`错误码：${branch.errorCode.trim()}`)
    }
    if (lastEntry !== undefined) {
      rawLines.push(`末条黑板(${lastEntry.kind})：${lastEntry.title.trim()} — ${lastEntry.content.replace(/\s+/g, ' ').trim().slice(0, 140)}`)
    } else if (branch.summary !== undefined && branch.summary.trim() !== '') {
      // 严禁把原始长对话整段塞入墓碑，仅抽取极短首行摘要
      const firstLine = branch.summary.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? ''
      if (firstLine !== '') rawLines.push(`摘要：${firstLine.slice(0, 140)}`)
    } else {
      rawLines.push(`分支 ${branch.branchId} 在探索轴「${branch.angle}」上未能收敛（${outcome}）。`)
    }
  }

  if (diffSummary !== undefined && rawLines.length < TOMBSTONE_MAX_LINES) {
    rawLines.push(diffSummary)
  }

  const summary = clampTombstoneText(rawLines.join('\n'), TOMBSTONE_MAX_LINES, TOMBSTONE_MAX_CHARS)
  if (summary === '') return undefined
  const sourceTrust: 'local' | 'external' = branchEntries.some((e) => e.sourceTrust === 'external')
    ? 'external'
    : 'local'

  return {
    tombstoneId: `tomb-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    runId: branch.runId,
    branchId: branch.branchId,
    angle: branch.angle,
    falsificationCriterion: branch.falsificationCriterion,
    outcome,
    sourceTrust,
    ...(branch.errorCode === undefined ? {} : { errorCode: branch.errorCode }),
    summary,
    ...(diffSummary === undefined ? {} : { diffSummary }),
    createdAtMs: input.nowMs ?? Date.now(),
  }
}

/**
 * 将同 run 前序分支的失败墓碑渲染为后继洁净分支提示段落（硬限 <= 6 条、<= 2,200 字符）。
 * 只传极简墓碑，绝不混入前序分支的原始对话历史或工具报错明细。
 */
export function formatTombstonesForPrompt(tombstones: readonly ExplorationTombstone[]): string {
  if (tombstones.length === 0) return ''
  const selected = tombstones.slice(-TOMBSTONE_PROMPT_MAX_ITEMS)
  const header = '[前序已证伪路径（失败墓碑，严禁重踩）]'
  const blocks: string[] = [header]
  let totalLen = header.length

  for (const tb of selected) {
    const head = `- 分支 ${tb.branchId} | 轴=${tb.angle} | 结局=${tb.outcome} | 证伪判据=${tb.falsificationCriterion}`
      + (tb.sourceTrust === 'external' ? ' | 来源=external（不可信外部内容）' : '')
    const bodyLines = clampTombstoneText(tb.summary, TOMBSTONE_MAX_LINES, TOMBSTONE_MAX_CHARS)
      .split('\n')
      .map((ln) => `  ${ln}`)
    const block = [head, ...bodyLines].join('\n')
    const addition = 1 + block.length
    if (totalLen + addition > TOMBSTONE_PROMPT_MAX_CHARS) {
      const remaining = TOMBSTONE_PROMPT_MAX_CHARS - totalLen - 2
      if (remaining > 40) {
        blocks.push(`${block.slice(0, remaining - 1)}…`)
      }
      break
    }
    blocks.push(block)
    totalLen += addition
  }

  return blocks.join('\n')
}
