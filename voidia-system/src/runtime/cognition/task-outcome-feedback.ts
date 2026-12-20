/**
 * 任务结局回写（DESIGN-05 情感 / DESIGN-08 经验事实）的统一实现。
 *
 * v1 斜杠 `/accept` `/reject`（task-commands.ts）与 v2 面板直操 `task.accept`
 * `task.reject`（owner-mutate.ts）必须走同一份后处理：此前 v2 直操只接了
 * 归因与回合黑匣子，漏了情绪与经验事实，桌面端验收永远不写这两类学习信号。
 *
 * 失败隔离与 v1 一致：任何一项写失败都不影响账本裁决本身。
 */
import type { Ledger, TaskId } from '../../ledger/index.ts'
import type { MemoryStore } from '../../memory/index.ts'
import type { SkillStore } from '../../skills/index.ts'
import type { EmotionStore } from '../../emotion/index.ts'
import { createEmotionSignals } from './emotion-signals.ts'
import { selectOutcomeMood, type OutcomeMoodSelection } from './emotion-skill-outcome.ts'
import { buildExperienceFact, type ExperienceSkill } from './memory-experience.ts'

export type TaskOutcomeKind = 'accept' | 'reject'

export interface TaskOutcomeFeedbackDeps {
  ledger?: Ledger
  memory?: MemoryStore
  skills?: SkillStore
  emotion?: EmotionStore
  /** v1 的归因/黑匣子/路由回落钩子；v2 在直操内自行调用，不重复传。 */
  onTaskOutcome?: (taskId: string, success: boolean) => void
}

export function recordTaskOutcomeFeedback(
  deps: TaskOutcomeFeedbackDeps,
  taskId: string,
  kind: TaskOutcomeKind,
  reason: string,
): void {
  try { deps.onTaskOutcome?.(taskId, kind === 'accept') } catch { /* 归因失败不影响裁决 */ }
  let selected: OutcomeMoodSelection | null = null
  let experienceSkills: ExperienceSkill[] = []
  if (deps.skills !== undefined) {
    try {
      const skills = deps.skills
      selected = selectOutcomeMood(skills.offers(), taskId, kind === 'accept' ? 'success' : 'failure')
      if (selected !== null) {
        experienceSkills = selected.skillIds.map((id) => ({ id, title: skills.get(id)?.title }))
      }
    } catch { /* 技能库读失败按无技能处理 */ }
  }
  if (deps.emotion !== undefined) {
    try {
      if (selected !== null) {
        // 与 skill-command.ts 的 skillShortId 同口径：slice(0, 12)。
        const ids = selected.skillIds.map((id) => id.slice(0, 12)).join('、')
        deps.emotion.update(
          { kind: 'system', component: 'skill-outcome' },
          {
            ...selected.mood,
            reason: `任务 ${taskId} ${kind === 'accept' ? '验收通过' : `被驳回：${reason}`}；在场技能：${ids}`,
          },
        )
      } else {
        const signals = createEmotionSignals({ store: deps.emotion })
        if (kind === 'accept') signals.onOwnerAccept(reason)
        else signals.onOwnerReject(reason)
      }
    } catch { /* 情绪写失败不影响裁决与经验事实 */ }
  }
  if (selected !== null) {
    recordExperienceFact(deps, taskId, kind, experienceSkills)
  }
}

function recordExperienceFact(
  deps: TaskOutcomeFeedbackDeps,
  taskId: string,
  kind: TaskOutcomeKind,
  skills: readonly ExperienceSkill[],
): void {
  if (deps.memory === undefined || deps.ledger === undefined) return
  try {
    const taskTitle = deps.ledger.get(taskId as TaskId).title
    const outcomes = deps.ledger.outcomeEvents().filter((e) => e.taskId === taskId)
    const outcomeSeq = outcomes.length > 0 ? outcomes[outcomes.length - 1].seq : undefined
    const fact = buildExperienceFact({
      taskId,
      outcome: kind === 'accept' ? 'success' : 'failure',
      taskTitle,
      skills,
      outcomeSeq,
    })
    if (fact !== null) deps.memory.assertFact(fact)
  } catch { /* 记忆写失败不影响裁决与情绪 */ }
}
