/**
 * `/verify-clean` 的参数解析与执行核心。
 *
 * v1 斜杠（`src/cli/commands/task-commands.ts`）与 Owner v2 `task.verify-clean`
 * （`chat-serve.ts` 装配 → `owner-mutate-extra.ts`）共用这一份实现：两边都解析
 * `--deny/--bench/--no-repro/--apply`、都做账本回执与可选自动裁决，避免两条入口漂移。
 */
import { resolve } from 'node:path'
import type { Authority } from '../../authority/index.ts'
import { formatUnknownError } from '../../core/error-text.ts'
import type { Ledger, TaskId, TaskSnapshot } from '../../ledger/index.ts'
import { runCleanRoomVerification, type CleanRoomVerifyResult } from './clean-room-verifier.ts'

export const CLEAN_VERIFY_USAGE = '用法：/verify-clean [<taskId>] [--deny <源码路径,...>] [--bench <基准路径,...>] [--no-repro] [--apply]'

export interface CleanVerifyParsed {
  taskId?: string
  applyRuling: boolean
  noRepro: boolean
  denyPaths: string[]
  benchPaths: string[]
}

export type CleanVerifyParseResult = { ok: true; value: CleanVerifyParsed } | { ok: false; message: string }

function splitCsvPaths(raw: string, workspace: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .map((p) => resolve(workspace, p))
}

export function parseCleanVerifyArg(rawArg: string, workspace: string): CleanVerifyParseResult {
  const tokens = rawArg.trim() === '' ? [] : rawArg.trim().split(/\s+/)
  let explicitTaskId = ''
  let applyRuling = false
  let noRepro = false
  const denyPaths: string[] = []
  const benchPaths: string[] = []

  for (let i = 0; i < tokens.length; i += 1) {
    const tk = tokens[i]!
    if (tk === '--apply') {
      applyRuling = true
    } else if (tk === '--no-repro') {
      noRepro = true
    } else if (tk === '--deny' || tk === '--bench') {
      const next = tokens[i + 1]
      if (next === undefined || next.startsWith('--')) return { ok: false, message: CLEAN_VERIFY_USAGE }
      const target = tk === '--deny' ? denyPaths : benchPaths
      target.push(...splitCsvPaths(next, workspace))
      i += 1
    } else if (tk.startsWith('--')) {
      return { ok: false, message: `未知选项 ${tk}；${CLEAN_VERIFY_USAGE}` }
    } else if (explicitTaskId === '') {
      explicitTaskId = tk
    } else {
      return { ok: false, message: CLEAN_VERIFY_USAGE }
    }
  }
  return {
    ok: true,
    value: {
      ...(explicitTaskId === '' ? {} : { taskId: explicitTaskId }),
      applyRuling,
      noRepro,
      denyPaths,
      benchPaths,
    },
  }
}

export interface CleanVerifyOwnerDeps {
  ctx: { get(name: string): unknown }
  authority: Authority
  ledger: Ledger
  workspace: string
  dataRoot: string
  parentSessionId: string
  provider: string
  model: string
  costBlocked?: () => boolean
  /** 自动裁决落账后的学习回写（情绪/经验事实/归因）；失败不影响裁决。 */
  onRuling?: (taskId: string, kind: 'accept' | 'reject', reason: string) => void
}

export type CleanVerifyOwnerOutcome =
  | {
    ok: true
    taskId: string
    task: TaskSnapshot
    result: CleanRoomVerifyResult
    ruling: 'accept' | 'reject' | null
    messages: string[]
  }
  | { ok: false; code: 'bad-request' | 'conflict' | 'unavailable' | 'internal'; message: string }

export async function executeOwnerCleanVerify(
  deps: CleanVerifyOwnerDeps,
  parsed: CleanVerifyParsed,
): Promise<CleanVerifyOwnerOutcome> {
  let snap: TaskSnapshot
  try {
    const taskId = parsed.taskId !== undefined
      ? (parsed.taskId as TaskId)
      : deps.ledger.taskForSession(deps.parentSessionId)?.id
    if (taskId === undefined) {
      return { ok: false, code: 'bad-request', message: '本会话没有进行中的任务，请显式给 taskId' }
    }
    snap = deps.ledger.get(taskId)
  } catch (error) {
    return { ok: false, code: 'bad-request', message: `盲验失败：${formatUnknownError(error)}` }
  }

  const submission = deps.ledger.latestSubmissionRevision(snap.id)
  const evidence = deps.ledger.evidence(snap.id)
  const artifactPaths = [...new Set(evidence.map((ev) => resolve(deps.workspace, ev.artifactPath)))]
  if (artifactPaths.length === 0) {
    return { ok: false, code: 'bad-request', message: `盲验失败：任务 ${snap.id} 尚无任何已登记产物证据（evidence 为空）` }
  }
  if (deps.costBlocked?.() === true) {
    return { ok: false, code: 'conflict', message: '费用闸门未通过，Clean-Room 盲验已取消' }
  }

  const firstTolerance = evidence.find((ev) => ev.repro?.tolerance !== undefined)?.repro?.tolerance
  let res: CleanRoomVerifyResult
  try {
    res = await runCleanRoomVerification(
      {
        ctx: deps.ctx,
        authority: deps.authority,
        ledger: deps.ledger,
        workspace: deps.workspace,
        dataRoot: deps.dataRoot,
        parentSessionId: deps.parentSessionId,
        provider: deps.provider,
        model: deps.model,
        summaryWaitMs: 2_000,
      },
      {
        taskId: snap.id,
        problemSpec: snap.objective,
        artifactPaths,
        ...(parsed.benchPaths.length === 0 ? {} : { benchmarkPaths: parsed.benchPaths }),
        workerSourcePaths: parsed.denyPaths,
        ...(firstTolerance === undefined ? {} : { tolerance: firstTolerance }),
        requireReproCapsule: !parsed.noRepro,
      },
    )
  } catch (error) {
    return { ok: false, code: 'internal', message: `盲验失败：${formatUnknownError(error)}` }
  }

  const messages: string[] = []
  let cur = deps.ledger.get(snap.id)
  if (parsed.applyRuling && (cur.phase !== snap.phase || deps.ledger.latestSubmissionRevision(snap.id) !== submission)) {
    return { ok: false, code: 'conflict', message: '盲验期间任务版本已变化，请刷新并重新核验' }
  }
  if (cur.phase !== 'done' && cur.phase !== 'cancelled' && cur.phase !== 'stopped-by-owner') {
    const snippet = res.summary.trim() === '' ? '' : `\n${res.summary.trim().slice(0, 500)}`
    cur = deps.ledger.note(
      { kind: 'owner' },
      { id: cur.id, revision: cur.revision },
      `[clean-room] verdict=${res.verdict.toUpperCase()} session=${res.sessionId} repro=${String(res.reproVerified)}${snippet}`,
    )
  }
  messages.push(
    `[voidia] Clean-Room 盲验完成（${res.sessionId}）：结论 ${res.verdict.toUpperCase()}（证据 ${res.evidenceCount} 条，复现胶囊=${res.reproVerified ? '完备' : '未强制'}）`,
  )
  if (res.summary.trim() !== '') messages.push(res.summary.trim())

  let ruling: 'accept' | 'reject' | null = null
  if (parsed.applyRuling) {
    if (cur.phase !== 'verifying') {
      messages.push(`[voidia] 任务当前处于 '${cur.phase}'（非 verifying），未自动执行裁决`)
    } else if (res.verdict === 'pass') {
      const accepted = deps.ledger.ownerAccept({ id: cur.id, revision: cur.revision })
      messages.push(`[voidia] 已按盲验 PASS 自动验收 ${accepted.id}（${accepted.phase}）`)
      try { deps.onRuling?.(accepted.id, 'accept', `Clean-Room 盲验通过（${res.sessionId}）`) } catch { /* 回写失败不影响裁决 */ }
      cur = accepted
      ruling = 'accept'
    } else if (res.verdict === 'fail') {
      const reason = `Clean-Room 独立盲验未通过（${res.sessionId}）`
      const rejected = deps.ledger.ownerReject({ id: cur.id, revision: cur.revision }, reason)
      messages.push(`[voidia] 已驳回 ${rejected.id}（${rejected.phase}）：${reason}`)
      try { deps.onRuling?.(rejected.id, 'reject', reason) } catch { /* 回写失败不影响裁决 */ }
      cur = rejected
      ruling = 'reject'
    } else {
      messages.push('[voidia] 盲验结论为 INCONCLUSIVE，保持 verifying 等待人工裁决')
    }
  }
  return { ok: true, taskId: cur.id, task: cur, result: res, ruling, messages }
}
