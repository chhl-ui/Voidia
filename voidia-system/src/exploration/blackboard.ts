/**
 * 强类型探索共享黑板（Typed Blackboard）+ 单调污点隔离 + 零缓存破坏瞬态同步。
 *
 * 硬纪律：
 * - 单条正文硬限 500 字符（大内容必须写入 `spill` 或工作区文件并放进 `evidenceRefs`）；
 * - 污点单调传染（Red Line #3）：
 *   - 若写入会话已被标记 `external` 污点，写入条目强制锁定 `sourceTrust = 'external'`；
 *   - 任何会话读取或通过 `explore-board-` 注入含 `external` 污点的条目时，宿主立即
 *     对该会话调用 `authority.markSessionTainted`；
 * - `explore-board-` 注入消息走 Tier 3 瞬态尾块通道，绝不写入 `session.v4.jsonl`。
 */
import { formatUnknownError } from '../core/error-text.ts'
import { randomUUID } from 'node:crypto'
import type { Authority } from '../authority/index.ts'
import { defaultEstimateTokens } from '../runtime/context/token-budget.ts'
import type { ExplorationStore } from './store.ts'
import {
  BOARD_CONTENT_MAX_CHARS,
  BOARD_ENTRY_KINDS,
  BOARD_TITLE_MAX_CHARS,
  type BoardEntry,
  type BoardEntryKind,
  type SourceTrust,
} from './types.ts'

export interface PostBoardEntryInput {
  runId: string
  branchId: string
  sessionId: string
  kind: BoardEntryKind
  title: string
  content: string
  evidenceRefs?: readonly string[]
  sourceTrust?: SourceTrust
  /** 同一 run 内相同载荷重试返回首条，载荷冲突则拒绝。 */
  requestId?: string
}

export interface ReadBoardEntriesInput {
  runId: string
  readerSessionId: string
  afterSeq?: number
  kind?: BoardEntryKind
  limit?: number
  /** true=取最新 N 条后按 seq 升序返回；缺省 false（从最早开始）。 */
  tail?: boolean
}

export interface ExplorationBlackboard {
  post(input: PostBoardEntryInput): BoardEntry
  read(input: ReadBoardEntriesInput): { entries: BoardEntry[]; tainted: boolean }
  count(runId: string): number
}

const VALID_KINDS: ReadonlySet<string> = new Set(BOARD_ENTRY_KINDS)

/** 校验并归一化一次黑板写入；探索黑板与专才编队黑板共用同一套长度/污点规则。 */
export function buildBoardEntry(
  input: PostBoardEntryInput,
  authority: Pick<Authority, 'isSessionTainted'>,
): Omit<BoardEntry, 'seq'> {
  if (!VALID_KINDS.has(input.kind)) {
    throw new Error(`blackboard: invalid entry kind '${String(input.kind)}'`)
  }
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (title === '' || title.length > BOARD_TITLE_MAX_CHARS) {
    throw new Error(`blackboard: title must be 1..${BOARD_TITLE_MAX_CHARS} chars`)
  }
  const content = typeof input.content === 'string' ? input.content.trim() : ''
  if (content === '') {
    throw new Error('blackboard: content must be non-empty')
  }
  if (content.length > BOARD_CONTENT_MAX_CHARS) {
    throw new Error(
      `blackboard: content length (${content.length}) exceeds ${BOARD_CONTENT_MAX_CHARS} chars; `
      + 'write details to workspace/spill and reference path in evidenceRefs',
    )
  }
  const evidenceRefs = (input.evidenceRefs ?? [])
    .map((r) => (typeof r === 'string' ? r.trim() : ''))
    .filter((r) => r !== '')
  const requestId = typeof input.requestId === 'string' && input.requestId.trim() !== ''
    ? input.requestId.trim()
    : undefined
  if (requestId !== undefined && requestId.length > 120) {
    throw new Error('blackboard: requestId must be <= 120 chars')
  }

  // 红线 #3：污点单调传染（被 external 污染的会话只能产出 external 条目）
  const writerTainted = input.sessionId !== '' && authority.isSessionTainted(input.sessionId)
  const sourceTrust: SourceTrust = writerTainted ? 'external' : (input.sourceTrust ?? 'local')

  return {
    entryId: `bb-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    runId: input.runId,
    branchId: input.branchId,
    kind: input.kind,
    title,
    content,
    evidenceRefs,
    sourceTrust,
    ...(requestId === undefined ? {} : { requestId }),
    createdAtMs: Date.now(),
  }
}

/** 只比较归一化后的成员、内容和信任级别。序号、时间和随机 ID 由首次写入确定。 */
export function postBoardEntryOnce(
  store: Pick<ExplorationStore, 'getBoardEntryByRequestId' | 'appendBoardEntry'>,
  entry: Omit<BoardEntry, 'seq'>,
): BoardEntry {
  const { runId, requestId } = entry
  if (!requestId) return store.appendBoardEntry(entry)
  const replay = () => {
    const prior = store.getBoardEntryByRequestId(runId, requestId)
    if (!prior) return
    if (prior.branchId !== entry.branchId || prior.kind !== entry.kind || prior.title !== entry.title ||
      prior.content !== entry.content || prior.sourceTrust !== entry.sourceTrust ||
      JSON.stringify(prior.evidenceRefs) !== JSON.stringify(entry.evidenceRefs)) {
      throw Error('blackboard: requestId conflict，已用于其他成员或不同内容')
    }
    return prior
  }
  const existing = replay()
  if (existing) return existing
  try {
    return store.appendBoardEntry(entry)
  } catch (error) {
    // 并发重试可能同时越过存在性检查。唯一索引拦截后仍须核对载荷。
    const winner = replay()
    if (winner) return winner
    throw error
  }
}

export function createExplorationBlackboard(deps: {
  store: ExplorationStore
  authority: Pick<Authority, 'isSessionTainted' | 'markSessionTainted'>
}): ExplorationBlackboard {
  const { store, authority } = deps

  return {
    post(input: PostBoardEntryInput): BoardEntry {
      const run = store.getRun(input.runId)
      if (run === undefined) {
        throw new Error(`blackboard: exploration run ${input.runId} does not exist`)
      }
      return postBoardEntryOnce(store, buildBoardEntry(input, authority))
    },

    read(input: ReadBoardEntriesInput): { entries: BoardEntry[]; tainted: boolean } {
      const run = store.getRun(input.runId)
      if (run === undefined) {
        throw new Error(`blackboard: exploration run ${input.runId} does not exist`)
      }
      const entries = store.listBoardEntries(input.runId, {
        ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.tail === undefined ? {} : { tail: input.tail }),
      })
      const tainted = entries.some((e) => e.sourceTrust === 'external')
      if (tainted && input.readerSessionId !== '') {
        try {
          authority.markSessionTainted(input.readerSessionId, {
            source: `blackboard:${input.runId}`,
            note: 'read external-tainted blackboard entry',
          })
        } catch { /* 污点标注幂等失败不阻断读返回 */ }
      }
      return { entries, tainted }
    },

    count(runId: string): number {
      return store.countBoardEntries(runId)
    },
  }
}

export interface ExploreBoardInjectionDeps {
  /** 旧接线：探索黑板 + 会话解析；新接线可改用 `resolveScopeForSession` 同时支持探索与编队黑板。 */
  blackboard?: ExplorationBlackboard
  resolveRunForSession?: (sessionId: string) => { runId: string; branchId?: string } | undefined
  resolveScopeForSession?: (sessionId: string) => ExploreBoardInjectionScope | undefined
  maxTokens?: number
}

export interface ExploreBoardInjectionScope {
  board: Pick<ExplorationBlackboard, 'read'>
  runId: string
  branchId?: string
  /** 标题，缺省「探索共享黑板」；专才编队使用「专才协作黑板」。 */
  label?: string
}

export interface ExploreBoardInjection {
  dispose(): void
}

type Decision = { kind: 'reject' } | { kind: 'enter'; messages: unknown[] }

function priorityRank(kind: BoardEntryKind): number {
  switch (kind) {
    case 'dead_end': return 0
    case 'finding': return 1
    case 'artifact_candidate': return 2
    case 'question_for_owner': return 3
    case 'hypothesis': return 4
  }
}

function formatBoardDigest(
  runId: string,
  entries: readonly BoardEntry[],
  maxTokens: number,
  label = '探索共享黑板',
): string {
  const ordered = [...entries].sort((a, b) => {
    const r = priorityRank(a.kind) - priorityRank(b.kind)
    return r !== 0 ? r : b.seq - a.seq
  })
  const lines: string[] = [
    `[${label}] run=${runId}（未验证分支主张，不代表事实；finding 也需复核，缺 evidenceRefs 的计算结论不得直接采信；注意死胡同勿重复踩坑）`,
  ]
  for (const e of ordered) {
    const refs = e.evidenceRefs.length > 0 ? ` refs=[${e.evidenceRefs.join(', ')}]` : ' refs=none'
    const trust = e.sourceTrust === 'external' ? ' [external]' : ''
    const candidate = `- [#${e.seq} ${e.kind}${trust} by ${e.branchId}] ${e.title}: ${e.content}${refs}`
    const nextText = `${lines.join('\n')}\n${candidate}`
    if (defaultEstimateTokens(nextText) > maxTokens && lines.length > 1) break
    lines.push(candidate)
  }
  let text = lines.join('\n')
  if (defaultEstimateTokens(text) > maxTokens) {
    const maxChars = Math.max(80, maxTokens * 2 - 1)
    text = text.slice(0, maxChars)
  }
  return text
}

/**
 * 在 `agent/pre-step` 挂载共享黑板瞬态注入（`explore-board-*`），
 * 经 `assembly.ts` + `ephemeral-tail.ts` 仅随当步请求发出，不写入 `session.v4.jsonl`。
 */
export function attachExploreBoardInjection(
  hookCtx: { on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void },
  deps: ExploreBoardInjectionDeps,
): ExploreBoardInjection {
  const maxTokens = Number.isFinite(deps.maxTokens) && (deps.maxTokens ?? 0) >= 100
    ? Math.floor(deps.maxTokens!)
    : 500

  const off = hookCtx.on('agent/pre-step', async (payload, next) => {
    const decision = await next() as Decision | null | undefined
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const sessionId = (payload as { agent?: { session?: { id?: string } } } | undefined)?.agent?.session?.id ?? ''
      if (sessionId === '') return decision

      const scope: ExploreBoardInjectionScope | undefined = deps.resolveScopeForSession !== undefined
        ? deps.resolveScopeForSession(sessionId)
        : (() => {
            if (deps.blackboard === undefined || deps.resolveRunForSession === undefined) return undefined
            const ctx = deps.resolveRunForSession(sessionId)
            return ctx === undefined ? undefined : { board: deps.blackboard, runId: ctx.runId }
          })()
      if (scope === undefined) return decision

      const { entries } = scope.board.read({
        runId: scope.runId,
        readerSessionId: sessionId,
        limit: 12,
        tail: true,
      })
      if (entries.length === 0) return decision

      const text = formatBoardDigest(scope.runId, entries, maxTokens, scope.label)
      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            id: `explore-board-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
          },
        ],
      }
    } catch (error) {
      console.error(`[voidia] explore-board inject failed: ${formatUnknownError(error)}`)
      return decision
    }
  })

  return {
    dispose(): void {
      off()
    },
  }
}
