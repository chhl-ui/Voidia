/**
 * Stage E1 · Promotion Gate（确定性晋升门禁）：
 *
 * 将胜出分支工作区（`.voidia-subtask/...`）内产出的候选交付物原子落入主工作区并登记 K1 `evidence`：
 * 1. 校验分支归属与源路径必须在分支隔离目录内（防越界拷贝）；
 * 2. 校验目标路径经 `resolveWorkspacePath`（防写 `.git` / 受保护根 / 覆盖冲突）；
 * 3. 对支持结构化校验的扩展名强制运行 `verifyArtifact`（不通过绝不写盘、绝不登记证据）；
 * 4. 可选校验 6 字段最小复现胶囊（`requireRepro`）；
 * 5. 原子写入目标路径 → `ledger.addEvidence` → 标记 `winnerBranchId` 与分支级资产归因，
 *    **且绝不删除落败 / dead_end / pruned 分支或黑板负结果（红线 #6）**。
 */
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'
import { verifyArtifact } from '../artifacts/index.ts'
import { isWithin, realpathBestEffort, resolveWorkspacePath, type Authority } from '../authority/index.ts'
import { checkReproCompleteness, type Ledger, type ReproCapsule, type TaskId } from '../ledger/index.ts'
import type { MetaAssetInjection } from '../runtime/context/meta-asset-inject.ts'
import type { ExplorationStore } from './store.ts'
import type { PromotionResult } from './types.ts'

export interface PromoteBranchDeps {
  store: ExplorationStore
  ledger: Ledger
  authority: Pick<Authority, 'protectedRootPaths'>
  workspace: string
  metaAssetInjection?: Pick<MetaAssetInjection, 'recordBranchOutcome'>
  /** M3-3 预埋：晋升原子写盘前的全局工作区快照回调。 */
  onBeforePromoteWrite?: (info: {
    taskId: TaskId
    runId: string
    branchId: string
    destAbs: string
    sourcePath: string
  }) => void
}

export interface PromoteBranchInput {
  runId: string
  branchId: string
  sourcePath: string
  destRelPath?: string
  actor: { kind: 'owner' } | { kind: 'model'; sessionId: string }
  requireFormula?: boolean
  requireRepro?: boolean
  /**
   * M3-2 / M3 复检修复：默认要求分支已通过 Clean-Room 盲验或本次 verifyScript 独立核验，
   * 未过硬拒绝写盘。仅显式 `false` 才允许跳过（库级测试/迁移场景）。
   */
  requireVerification?: boolean
  /** 可选确定性独立核验脚本回调（返回 ok=false 即阻断晋升）。 */
  verifyScript?: (ctx: {
    runId: string
    branchId: string
    sourcePath: string
  }) => { ok: boolean; detail?: string }
  repro?: ReproCapsule
  overwrite?: boolean
  finalizeRun?: boolean
}

const VERIFIABLE_EXTS = new Set(['.xlsx', '.docx', '.md', '.json', '.csv', '.png', '.pdf'])

export function promoteBranchArtifact(deps: PromoteBranchDeps, input: PromoteBranchInput): PromotionResult {
  const { store, ledger, authority, workspace } = deps
  const run = store.getRun(input.runId)
  if (run === undefined) {
    throw new Error(`promote: exploration run ${input.runId} does not exist`)
  }
  const branch = store.getBranch(input.branchId)
  if (branch === undefined || branch.runId !== run.runId) {
    throw new Error(`promote: branch ${input.branchId} does not belong to run ${input.runId}`)
  }

  const task = ledger.get(run.taskId)
  if (task === null) {
    throw new Error(`promote: task ${run.taskId} does not exist`)
  }
  if (task.phase === 'done' || task.phase === 'cancelled' || task.phase === 'stopped-by-owner') {
    throw new Error(`promote: task ${task.id} is terminal '${task.phase}'`)
  }

  const branchRoot = realpathBestEffort(branch.workDir)
  const srcAbs = isAbsolute(input.sourcePath)
    ? resolve(input.sourcePath)
    : resolve(branch.workDir, input.sourcePath)
  if (!existsSync(srcAbs) || !statSync(srcAbs).isFile()) {
    throw new Error(`promote: source file not found: ${srcAbs}`)
  }
  const srcReal = realpathBestEffort(srcAbs)
  if (!isWithin(srcReal, branchRoot)) {
    throw new Error(`promote: sourcePath ${input.sourcePath} must stay inside branch workDir (${branch.workDir})`)
  }
  const protectedRoots = authority.protectedRootPaths()
  if (protectedRoots.some((r) => isWithin(srcReal, r))) {
    throw new Error(`promote: sourcePath is inside protected root: ${srcAbs}`)
  }

  const destRel = typeof input.destRelPath === 'string' && input.destRelPath.trim() !== ''
    ? input.destRelPath.trim()
    : `out/${basename(srcAbs)}`
  const destAbs = resolveWorkspacePath(destRel, {
    workspace,
    protectedRoots,
    paramName: 'destRelPath',
    label: '晋升产物路径',
  })
  const wsReal = realpathBestEffort(workspace)
  if (isWithin(realpathBestEffort(destAbs), resolve(wsReal, '.git'))
    || isWithin(realpathBestEffort(destAbs), resolve(wsReal, '.voidia-subtask'))) {
    throw new Error(`promote: destRelPath ${destRel} cannot write into .git or .voidia-subtask`)
  }
  if (existsSync(destAbs) && input.overwrite !== true) {
    throw new Error(`promote: destination already exists (pass overwrite=true to replace): ${destAbs}`)
  }

  let artifactCheck: PromotionResult['artifactCheck']
  const ext = extname(srcAbs).toLowerCase()
  if (VERIFIABLE_EXTS.has(ext)) {
    const res = verifyArtifact(srcAbs, { requireFormula: input.requireFormula === true })
    artifactCheck = {
      ok: res.ok,
      kind: res.kind,
      stats: res.stats as Record<string, unknown>,
    }
    if (!res.ok) {
      const detail = res.problems.map((p) => `[${p.code}] ${p.detail}`).join('; ')
      throw new Error(`promote: artifact check failed for ${basename(srcAbs)}: ${detail}`)
    }
  }

  if (input.requireRepro === true) {
    const reproRes = checkReproCompleteness(input.repro)
    if (!reproRes.ok) {
      throw new Error(`promote: missing required repro capsule fields: ${reproRes.missing.join(', ')}`)
    }
  }

  let verifiedNow = branch.verificationVerdict === 'pass'
  if (input.verifyScript !== undefined) {
    const scriptRes = input.verifyScript({
      runId: run.runId,
      branchId: branch.branchId,
      sourcePath: srcAbs,
    })
    if (!scriptRes.ok) {
      throw new Error(`promote: independent verification script failed: ${scriptRes.detail ?? 'verification returned ok=false'}`)
    }
    verifiedNow = true
    const verifiedAtMs = Date.now()
    store.upsertBranch({
      ...branch,
      verificationVerdict: 'pass',
      verifiedAtMs,
      updatedAtMs: verifiedAtMs,
    })
  }
  if (input.requireVerification !== false && !verifiedNow) {
    throw new Error(
      `promote: branch ${branch.branchId} has not passed independent verification (current=${branch.verificationVerdict ?? 'unverified'})`,
    )
  }

  deps.onBeforePromoteWrite?.({
    taskId: run.taskId,
    runId: run.runId,
    branchId: branch.branchId,
    destAbs,
    sourcePath: srcAbs,
  })

  mkdirSync(dirname(destAbs), { recursive: true })
  const tmpDest = `${destAbs}.promote-${randomUUID().slice(0, 8)}`
  try {
    copyFileSync(srcAbs, tmpDest)
    renameSync(tmpDest, destAbs)
  } catch (error) {
    try {
      if (existsSync(tmpDest)) unlinkSync(tmpDest)
    } catch { /* ignore */ }
    throw error
  }

  // onBeforePromoteWrite 可能追加工作区快照事件推进 revision，落证据前需重读最新修订号。
  const latestTask = ledger.get(run.taskId)
  const updated = ledger.addEvidence(
    input.actor,
    { id: latestTask.id, revision: latestTask.revision },
    {
      artifactPath: destAbs,
      producedBy: `explore:${run.runId}/${branch.branchId}`,
      ...(input.repro === undefined ? {} : { repro: input.repro }),
    },
  )

  const nowMs = Date.now()
  store.upsertRun({
    ...run,
    winnerBranchId: branch.branchId,
    phase: input.finalizeRun === false ? 'converge' : 'done',
    updatedAtMs: nowMs,
  })

  // 分支级 RSI 归因：胜出分支记正例，能力失败分支记负例（剪枝分支不记负样本）；负结果记录保留不动。
  const winnerSessionId = input.actor.kind === 'model' ? input.actor.sessionId : undefined
  if (deps.metaAssetInjection?.recordBranchOutcome !== undefined) {
    deps.metaAssetInjection.recordBranchOutcome(run.taskId, branch.branchId, true, winnerSessionId)
    for (const b of store.listBranches(run.runId)) {
      if (b.branchId !== branch.branchId && b.status === 'failed') {
        deps.metaAssetInjection.recordBranchOutcome(run.taskId, b.branchId, false, winnerSessionId)
      }
    }
  }

  // 回写 episode 对照关联（若本次运行已落盘 episode）
  const links = store.listEpisodeLinks(run.runId)
  if (links.length > 0) {
    const winnerLink = links.find((l) => l.branchId === branch.branchId)
    store.updateWinnerContrast(run.runId, branch.branchId, winnerLink?.episodeId)
  }

  const updatedEvidence = ledger.evidence(updated.id)

  return {
    runId: run.runId,
    branchId: branch.branchId,
    sourcePath: srcAbs,
    destPath: destAbs,
    evidenceCount: updatedEvidence.length,
    ...(artifactCheck === undefined ? {} : { artifactCheck }),
    ...(input.repro === undefined ? {} : { repro: input.repro }),
  }
}
