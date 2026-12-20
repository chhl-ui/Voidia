/**
 * Stage E1 · 探索分支提示词构造与回合收敛 steer 文案（纯叶子模块）。
 */
import type { TaskSnapshot } from '../ledger/index.ts'
import { formatTombstonesForPrompt, type ExplorationTombstone } from './tombstone.ts'
import type { ExplorationBranch, ExplorationRun } from './types.ts'

export const ROUND_BUDGET_CONVERGE_STEER_PROMPT =
  '[系统回合预算] 这是最后一次模型生成。你的第一个动作必须且只能是调用 voidia_board_post，模板：{"kind":"dead_end","title":"分支侦查截止","content":"已核实: ...；未能完成: ...；证据: ...","evidenceRefs":["<实际读取或产生文件的绝对路径>"]}。只有结论明确且 evidenceRefs 可复核时才可把 kind 改为 finding；没有可复核证据不得写 finding。content 必须 <=300 字。调用成功后立刻结束，禁止再调用任何其他工具。'

const BRANCH_TASK_OBJECTIVE_MAX_CHARS = 2400

function clipMiddlePreserveEnds(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const budget = Math.max(0, maxChars - 80)
  const headChars = Math.ceil(budget * 0.6)
  const tailChars = Math.floor(budget * 0.4)
  const omitted = text.length - headChars - tailChars
  return `${text.slice(0, headChars)}\n…[主任务目标中段截断 ${omitted} 字符，头尾保留]…\n${text.slice(text.length - tailChars)}`
}

function formatTaskAcceptance(acceptance: TaskSnapshot['acceptance']): string {
  if (acceptance.kind === 'owner-confirm') return 'owner-confirm（最终由所有者确认）'
  return `checks: ${acceptance.checks.map((check) => {
    if (check.kind === 'file-exists') return `file-exists(${check.path})`
    return `file-sha256(${check.path}, ${check.sha256})`
  }).join('; ')}`
}

export function buildBranchPrompt(
  run: ExplorationRun,
  branch: ExplorationBranch,
  workspace: string,
  executionBudgetMs: number,
  task?: Pick<TaskSnapshot, 'objective' | 'acceptance'>,
  priorTombstones?: readonly ExplorationTombstone[],
): string {
  const isScout = branch.role === 'scout'
  const roleDesc = isScout
    ? 'Phase A 只读侦察 Scout：只收集事实、定位问题或证伪方向，严禁修改文件；读主工作区文件可直接用相对路径或主工作区绝对路径，并尽快向共享黑板写入 finding 或 dead_end。'
    : 'Phase B 深潜验证 Deep-Dive：在你隔离的可写目录内实现方案、运行测试或计算，并向共享黑板写入 finding / dead_end / artifact_candidate。你只能写自己的隔离目录；严禁写入主工作区、主工作区 out/ 或其他分支目录，越界写会被 Authority 拒绝并计入安全失败。'
  const cwdLine = isScout
    ? `当前工作目录(cwd, 只读主工作区): ${workspace}`
    : `你的隔离可写目录(cwd): ${branch.workDir}`
  const lines = [
    '[探索分支上下文]',
    `探索单: ${run.runId}`,
  ]
  if (task !== undefined && task.objective.trim() !== '') {
    lines.push(
      `主任务目标(权威上下文): ${clipMiddlePreserveEnds(task.objective.trim(), BRANCH_TASK_OBJECTIVE_MAX_CHARS)}`,
      `主任务验收: ${formatTaskAcceptance(task.acceptance)}`,
    )
  }
  lines.push(
    `探索目标(goal): ${clipMiddlePreserveEnds(run.goal.trim(), 1200)}`,
    `主工作区(只读参考): ${workspace}`,
    `执行预算: 本分支最多约 ${Math.max(1, Math.ceil(executionBudgetMs / 1000))} 秒。先收集最关键证据并尽早写黑板；最迟到预算 70% 时必须已写出一条 finding/dead_end/question_for_owner，若预算不足以完成也要说明阻塞，不要静默耗尽时间。`,
    `回合预算: 最多 ${run.budget.maxRoundsPerBranch} 轮模型生成；最后一轮必须用于收敛并写黑板/总结，不得在最后一轮继续发起新侦察。`,
    `黑板纪律: 关键结论、死胡同或候选产物路径请调用 voidia_board_post（runId='${run.runId}'，单条 <= 500 字，长内容落你的工作目录并在 evidenceRefs 引用路径）。finding 只是未验证分支主张；数值/计算类结论必须给出可复核 evidenceRefs（工作区内已存在文件的绝对路径），否则不得包装成 finding，应写 hypothesis/dead_end/question_for_owner。`,
    '反轮询纪律: 不得反复读取尚不存在的产物或路径；一次不存在后必须改用 glob/working_directory 核实前提、调整策略或写 dead_end。只有你自己刚写入或命令明确产出后，才可复读验证。',
    '',
    '[分支分工]',
    `分支: ${branch.branchId} | 角色: ${branch.role}`,
    `探索轴 (angle): ${branch.angle}`,
    `证伪条件 (falsificationCriterion): ${branch.falsificationCriterion}`,
    cwdLine,
    roleDesc,
  )
  if (branch.contextFiles !== undefined && branch.contextFiles.length > 0) {
    lines.push('参考文件(只读):')
    for (const f of branch.contextFiles) lines.push(`- ${f}`)
  }
  if (priorTombstones !== undefined && priorTombstones.length > 0) {
    const tbSection = formatTombstonesForPrompt(priorTombstones)
    if (tbSection !== '') {
      lines.push('', tbSection)
    }
  }
  lines.push(
    '',
    '[分支任务]',
    branch.prompt,
  )
  return lines.join('\n')
}
