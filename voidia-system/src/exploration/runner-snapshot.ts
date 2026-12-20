/**
 * Stage E1 · 探索运行状态快照、完成度契约、预算展望与集成指南聚合（runner-snapshot）。
 */
import type { TaskId, TaskPhase } from '../ledger/index.ts'
import type {
  ExplorationBranchExecutionEvidence,
  ExplorationBudgetOutlook,
  ExplorationFinishContract,
  ExplorationIntegrationGuide,
  ExplorationRunnerDeps,
  RunStatusSnapshot,
} from './runner-types.ts'
import { buildArtifactManifest, isBranchTerminal } from './runner-artifacts.ts'
import type { ExplorationBranch, ExplorationRun } from './types.ts'

type SnapshotDeps = Pick<ExplorationRunnerDeps, 'store' | 'ledger' | 'authority' | 'workspace'>

function buildFinishContract(
  deps: Pick<ExplorationRunnerDeps, 'ledger'>,
  taskId: TaskId,
): ExplorationFinishContract {
  let taskPhase: TaskPhase | 'unknown' = 'unknown'
  let registeredEvidenceCount = 0
  let evidencePaths: string[] = []
  try {
    const task = deps.ledger.get(taskId)
    taskPhase = task.phase
    const allEvidencePaths = deps.ledger.evidence(taskId).map((e) => e.artifactPath)
    registeredEvidenceCount = allEvidencePaths.length
    evidencePaths = allEvidencePaths.slice(-8)
  } catch { /* 快照仍必须可用；账本读取失败时 phase/evidence 标记 unknown/空 */ }
  return {
    taskId,
    taskPhase,
    registeredEvidenceCount,
    registeredEvidencePaths: evidencePaths,
    requiredOrder: [
      '1. 先核对黑板与 artifactManifest，锁定打算依赖的候选产物；只读决定结论所需的最小文件集，不要遍历重读分支源码',
      '2. 独立复核的指定路径是 voidia_explore_adjudicate：它对候选产物做结构校验与同基准 Clean-Room 盲验，验证者读不到分支求解源码，结论与你不同源——这是结构性独立复核，不只用于多候选冲突，采信任何分支产物（含单一候选）前都应走它；候选并行验证且单候选成本有界',
      '3. 严禁在整合阶段亲自全量重算（重写求解脚本、重跑扫描、重新拟合）：分支实测执行成本见 budgetOutlook.recomputeCostFloorMs，重算至少要再付同级耗时且必然挤占收尾预算，而且自我重算与求解同源，不算独立复核；你亲自做的核对仅限轻量级：重读最终产物、核对 schema 键名与类型、量级/单位/不变量抽查',
      '4. adjudicate 给出推荐分支且产物与主任务最终 schema 完全一致时，调用 voidia_explore_promote（runId/branchId/sourcePath/destRelPath）；Promotion Gate 会原子复制到主工作区并自动登记 K1 evidence，不要手工复制后重复登记；仍需转换/合并/修订时，把最终交付物写入主工作区',
      '5. adjudicate 全部 fail 说明候选不可采信，按剩余预算决定重开分支或记 dead_end；inconclusive/超时不是重算许可证——降级为轻量核对加黑板交叉证据复核，并在证据登记时注明复核等级',
      '6. 若未由 voidia_explore_promote 自动登记，调用 voidia_task_add_evidence，artifactPath 指向主工作区最终交付物；证据登记成功后立即调用 voidia_task_claim_done，不要先输出最终答复，不要继续重读分支源码',
    ],
    warning: '黑板 evidenceRefs 只证明文件存在且可复核，不证明数值正确，也不会自动登记为任务证据；只有 voidia_explore_promote 成功后才算已自动登记 evidence。inconclusive 不是重算许可证，全量重算在整合阶段永远不是合规路径。',
  }
}

const buildBudgetOutlook = (run: ExplorationRun, branches: readonly ExplorationBranch[]): ExplorationBudgetOutlook => {
  const nowMs = Date.now()
  const runElapsedMs = Math.max(0, nowMs - run.createdAtMs)
  const runRemainingWallMs = Math.max(0, run.budget.maxWallMs - runElapsedMs)
  const branchExecutionEvidence: ExplorationBranchExecutionEvidence[] = branches
    .filter((b) => typeof b.executionMs === 'number' && b.executionMs > 0)
    .map((b) => ({ branchId: b.branchId, status: b.status, executionMs: Math.floor(b.executionMs ?? 0) }))
    .sort((a, b) => b.executionMs - a.executionMs)
  const recomputeCostFloorMs = branchExecutionEvidence.length > 0
    ? branchExecutionEvidence[0]!.executionMs
    : undefined
  const elapsedSec = Math.round(runElapsedMs / 1000)
  const remainSec = Math.round(runRemainingWallMs / 1000)
  const decisionLine = recomputeCostFloorMs === undefined
    ? `run 已进行 ${elapsedSec}s、剩余墙钟约 ${remainSec}s；暂无分支执行成本实测。整合阶段禁止全量重算：独立复核走 voidia_explore_adjudicate（候选并行、成本有界），你的核对仅限轻量抽查。`
    : `run 已进行 ${elapsedSec}s、剩余墙钟约 ${remainSec}s；分支实测执行成本最高 ${Math.round(recomputeCostFloorMs / 1000)}s——亲自全量重算至少要再付同级耗时，在整合阶段不可行。独立复核必须走 voidia_explore_adjudicate（候选并行、成本有界），你的核对仅限轻量抽查（schema 键名/量级/不变量）。`
  return {
    runElapsedMs,
    runRemainingWallMs,
    branchExecutionEvidence,
    ...(recomputeCostFloorMs === undefined ? {} : { recomputeCostFloorMs }),
    decisionLine,
  }
}

const buildIntegrationGuide = (
  deps: SnapshotDeps,
  run: ExplorationRun,
  branches: readonly ExplorationBranch[],
): ExplorationIntegrationGuide => {
  const activeBranchIds = branches
    .filter((b) => b.status === 'queued' || b.status === 'running')
    .map((b) => b.branchId)
  const suspendedBranchIds = branches
    .filter((b) => b.status === 'blocked' || b.status === 'interrupted')
    .map((b) => b.branchId)
  const terminalBranchIds = branches
    .filter((b) => isBranchTerminal(b.status))
    .map((b) => b.branchId)
  const prunableBranchIds = [...activeBranchIds]
  const artifactManifest = buildArtifactManifest(deps, run.runId, branches)
  const finishContract = buildFinishContract(deps, run.taskId)
  const boardCount = deps.store.countBoardEntries(run.runId)
  const state: ExplorationIntegrationGuide['state'] =
    activeBranchIds.length > 0 || suspendedBranchIds.length > 0
      ? 'partial-active'
      : boardCount > 0
        ? 'ready-to-integrate'
        : 'no-board-output'
  const summary = `分支 ${branches.length} 条：活跃 ${activeBranchIds.length}、挂起 ${suspendedBranchIds.length}、终态 ${terminalBranchIds.length}；黑板 ${boardCount} 条、可复核文件 ${artifactManifest.length} 个。`
  const recommendedNextActions: string[] = []
  if (activeBranchIds.length > 0) {
    recommendedNextActions.push(
      `仍有 ${activeBranchIds.length} 条 queued/running 分支；wait 超时不是失败，先利用当前 boardEntries 与 artifactManifest 推进主线，只有确认某条活跃分支无价值时才 prune；严禁用 Start-Sleep、循环轮询或反复 status 空等分支。`,
    )
  }
  if (suspendedBranchIds.length > 0) {
    recommendedNextActions.push(
      `blocked/interrupted 分支不是终态：先处理动作卡、审批或恢复；不要把它们当作已完成结论，也不要误 prune。`,
    )
  }
  if (terminalBranchIds.length > 0) {
    recommendedNextActions.push(
      `终态分支 ${terminalBranchIds.join(', ')} 已固定，不得重复 prune；直接使用其黑板交接与 evidenceRefs，不要对已终态分支再次调用 voidia_explore_prune。`,
    )
  }
  if (artifactManifest.length > 0) {
    recommendedNextActions.push(
      `artifactManifest 已列出 ${artifactManifest.length} 个当前存在的可复核文件；只打开决定结论所需的最小文件集，不要遍历重读全部分支源码；采信任一候选产物前，独立复核走 voidia_explore_adjudicate（Clean-Room 盲验、候选并行、成本有界），胜出且 schema 一致的候选经 voidia_explore_promote 走 Promotion Gate；严禁在整合阶段亲自全量重算重数值工作，你的核对仅限轻量抽查；不要空等全部后台分支结束。`,
    )
  } else {
    recommendedNextActions.push(
      '当前没有可复核产物文件；不能凭分支印象编结论，需要主线自行求解、等待活跃分支或把失败方向记为 dead_end。',
    )
  }
  if (finishContract.registeredEvidenceCount === 0) {
    recommendedNextActions.push(
      '收尾优先级：先 voidia_explore_adjudicate 完成独立复核；schema 一致的胜出候选直接用 voidia_explore_promote（自动登记 evidence），否则先把最终交付物写入主工作区 out/ 并做轻量核对（schema 键名/量级/不变量抽查），再调 voidia_task_add_evidence（artifactPath=最终交付物路径），成功后立即 voidia_task_claim_done；不要先输出最终答复。',
    )
  } else {
    recommendedNextActions.push(
      `已登记 ${finishContract.registeredEvidenceCount} 件任务证据；若全部必需交付物都已登记，下一工具必须是 voidia_task_claim_done，若仍缺交付物则先补 voidia_task_add_evidence。`,
    )
  }
  return {
    state,
    summary,
    activeBranchIds,
    suspendedBranchIds,
    terminalBranchIds,
    prunableBranchIds,
    doNotPruneBranchIds: [...terminalBranchIds],
    prunePolicy: '终态分支（completed/failed/pruned）已不可改变，不得重复 prune；只有 queued/running 且确无价值的分支才应剪枝，blocked/interrupted 先处理审批或恢复。',
    artifactManifest,
    finishContract,
    budgetOutlook: buildBudgetOutlook(run, branches),
    recommendedNextActions,
  }
}

export function buildRunStatusSnapshot(
  deps: SnapshotDeps,
  runId: string,
  fallbackRun?: ExplorationRun,
): RunStatusSnapshot {
  const run = deps.store.getRun(runId) ?? fallbackRun
  if (run === undefined) throw new Error(`exploration-runner: unknown run ${runId}`)
  const branches = deps.store.listBranches(runId)
  const activeBranchCount = branches.filter((b) => b.status === 'queued' || b.status === 'running').length
  return {
    integration: buildIntegrationGuide(deps, run, branches),
    run,
    branches,
    boardCount: deps.store.countBoardEntries(runId),
    boardEntries: deps.store.listBoardEntries(runId, { limit: 12, tail: true }),
    activeBranchCount,
  }
}
