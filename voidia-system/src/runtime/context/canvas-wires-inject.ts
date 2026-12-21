/**
 * Zone 3 声明式上下文 Provider：`canvas-wires`（Stage 2 · Wire-as-Context）。
 *
 * 严格契约：
 * - 仅走 `channel: 'ephemeral'`（Append-Only 尾块，零破坏 Zone 0/1/2 KV Cache 前缀）；
 * - 未连线便签、`visual-only` 边、`enabled = 0` 的边零注入；
 * - 仅匹配当前活跃 `(sessionId, branch)` 的 `branch:<sid>:<branch>`、最新 `turn:<sid>:<branch>:<tipUserSeq/anchorSeq>`
 *   以及该分支关联的 `draft:*` 节点作为目标 `to_node_id`；
 * - 独立 token 预算（默认 1,500，环境变量 `VOIDIA_CANVAS_WIRES_BUDGET` 可配），按「用户置顶 > artifact > note/其他」排序，
 *   超限整条丢弃（零静默截断）并通过 `lastDroppedEntries` 显式上报 `context.xray`；
 * - 敏感级单调传播：任意被纳入的边/源节点/引用路径含 `local-only`，立即调用 `authority.markSessionLocalOnly(...)`
 *   锁当前会话不出境（必须在返回消息前执行）；
 * - 路径域收敛：解析 `bodyJson` 中引用的文件路径时复用 `isWithin(realpathBestEffort(...))`，排除 `protectedRoots`。
 */
import { isAbsolute, resolve } from 'node:path'
import { isWithin, realpathBestEffort, type Authority } from '../../authority/index.ts'
import type { ActiveContextWire, CanvasLayoutStore } from '../../canvas/index.ts'
import type { ExplorationStore } from '../../exploration/index.ts'
import type { ContextManifestEntry } from '../../memory/types.ts'
import type { NativeContextProvider, NativeProviderStepContext } from './declarative-providers.ts'
import { defaultEstimateTokens } from './token-budget.ts'
import type { SessionJournal } from '../native/journal.ts'
import { readVoidiaEnv } from '../../core/env-compat.ts'

export const DEFAULT_CANVAS_WIRES_BUDGET_TOKENS = 1500
const CANVAS_PATH_KEYS = new Set(['path', 'filePath', 'relPath', 'sourcePath', 'anchorPath', 'artifactPath'])
const NON_PATH_PREFIX = /^(?:effect|task|call|tool|file-sha256|turn|synth|kb|run|receipt|https?|data):/i

export interface CanvasWiresProviderDeps {
  store: CanvasLayoutStore
  authority: Authority
  workspace?: string
  protectedRoots?: readonly string[]
  maxTokens?: number
  estimateTokens?: (text: string) => number
  getJournal?: (sessionId: string) => SessionJournal | undefined
  explorationStore?: Pick<ExplorationStore, 'getTombstone'>
}

export function resolveCanvasWiresBudget(raw: string | undefined = readVoidiaEnv(process.env, 'VOIDIA_CANVAS_WIRES_BUDGET')): number {
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 0) return Math.floor(n)
  return DEFAULT_CANVAS_WIRES_BUDGET_TOKENS
}

function collectPathRefs(val: unknown, out: string[], depth = 0): void {
  if (depth > 4 || val === null || typeof val !== 'object') return
  if (Array.isArray(val)) {
    for (const item of val) collectPathRefs(item, out, depth + 1)
    return
  }
  const obj = val as Record<string, unknown>
  for (const [k, v] of Object.entries(obj)) {
    if (CANVAS_PATH_KEYS.has(k) && typeof v === 'string' && v.trim() !== '') {
      out.push(v.trim())
    } else if (k === 'evidenceRefs' && Array.isArray(v)) {
      for (const ref of v) {
        if (typeof ref === 'string' && ref.trim() !== '') out.push(ref.trim())
      }
    } else if (v && typeof v === 'object') {
      collectPathRefs(v, out, depth + 1)
    }
  }
}

interface ParsedSourceContent {
  text: string
  pinned: boolean
  pathRefs: string[]
  isExternalTaint?: boolean
}

function parseSourceBody(
  item: ActiveContextWire,
  getJournal?: (sid: string) => SessionJournal | undefined,
  explorationStore?: Pick<ExplorationStore, 'getTombstone'>,
): ParsedSourceContent {
  const { wire, sourceNode } = item
  const hasPersistedBody = sourceNode !== null && sourceNode.bodyJson !== null && sourceNode.bodyJson.trim() !== ''
  if (!hasPersistedBody) {
    // Resolve virtual failure tombstone wire: tomb:<runId>:<tombstoneId>
    // (must run even if a position-only canvas_nodes row exists after user drag).
    const tm = /^tomb:([^:]+):(.+)$/.exec(wire.fromNodeId)
    if (tm && explorationStore !== undefined) {
      const [, runId, tombstoneId] = tm
      const tb = explorationStore.getTombstone(runId!, tombstoneId!)
      if (tb !== undefined) {
        const crit = tb.falsificationCriterion ? ` · 证伪: ${tb.falsificationCriterion}` : ''
        return {
          text: `[画布引用·失败墓碑 ${tb.branchId} (${tb.outcome})${crit}]\n${tb.summary}`,
          pinned: false,
          pathRefs: [],
          isExternalTaint: tb.sourceTrust === 'external',
        }
      }
    }
    // Allow wiring directly from a turn node id: turn:<sid>:<branch>:<seq>
    // (must run even if a position-only canvas_nodes row exists after user drag).
    const m = /^turn:([^:]+):([^:]+):(\d+)$/.exec(wire.fromNodeId)
    if (m && getJournal !== undefined) {
      const [, sid, branch, seqStr] = m
      const seq = Number(seqStr)
      const journal = getJournal(sid!)
      const ev = journal?.events().find((e) => 'branch' in e && e.branch === branch && e.seq === seq)
      if (ev !== undefined) {
        const raw = ev.kind === 'accepted'
          ? ev.text
          : ev.kind === 'synthesis'
            ? ev.summary
            : ''
        if (raw.trim() !== '') {
          return {
            text: `[画布引用·对话锚点 ${wire.fromNodeId}${wire.label ? ` (${wire.label})` : ''}]\n${raw.trim().slice(0, 2000)}`,
            pinned: false,
            pathRefs: [],
          }
        }
      }
    }
    if (sourceNode === null) {
      return {
        text: wire.label ? `[画布引用 ${wire.fromNodeId}] ${wire.label}` : `[画布引用 ${wire.fromNodeId}]`,
        pinned: false,
        pathRefs: [],
      }
    }
  }

  let bodyText = ''
  let pinned = false
  const pathRefs: string[] = []
  if (sourceNode.bodyJson !== null && sourceNode.bodyJson !== '') {
    try {
      const parsed = JSON.parse(sourceNode.bodyJson) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        if (rec.pinned === true) pinned = true
        collectPathRefs(rec, pathRefs)
        for (const key of ['excerpt', 'text', 'snippet', 'quote', 'content', 'summary', 'note'] as const) {
          if (typeof rec[key] === 'string' && (rec[key] as string).trim() !== '') {
            bodyText = (rec[key] as string).trim()
            break
          }
        }
        if (sourceNode.nodeKind === 'artifact' && typeof rec.artifactPath === 'string' && rec.artifactPath.trim() !== '') {
          const lineRange = typeof rec.startLine === 'number'
            ? ` (L${rec.startLine}${typeof rec.endLine === 'number' && rec.endLine !== rec.startLine ? `-L${rec.endLine}` : ''})`
            : ''
          const prefix = `文件: ${rec.artifactPath.trim()}${lineRange}`
          bodyText = bodyText !== '' ? `${prefix}\n${bodyText}` : prefix
        } else if (bodyText === '' && pathRefs.length > 0) {
          bodyText = `引用路径: ${pathRefs.join(', ')}`
        }
      } else if (typeof parsed === 'string') {
        bodyText = parsed.trim()
      }
    } catch {
      bodyText = sourceNode.bodyJson.trim()
    }
  }

  const headerParts = [`[画布引用·${sourceNode.nodeKind}`]
  if (sourceNode.title) headerParts.push(`「${sourceNode.title}」`)
  if (wire.label) headerParts.push(`(${wire.label})`)
  const header = `${headerParts.join(' ')}]`
  return {
    text: bodyText !== '' ? `${header}\n${bodyText}` : header,
    pinned,
    pathRefs,
  }
}

function rankOf(item: ActiveContextWire, pinned: boolean): number {
  if (pinned) return 0
  if (item.sourceNode?.nodeKind === 'artifact') return 1
  return 2
}

export function createCanvasWiresProvider(deps: CanvasWiresProviderDeps): NativeContextProvider {
  const maxTokens = deps.maxTokens ?? resolveCanvasWiresBudget()
  const estimate = deps.estimateTokens ?? defaultEstimateTokens
  const wsReal = deps.workspace ? realpathBestEffort(deps.workspace) : ''
  const protectedReal = (deps.protectedRoots ?? []).map((p) => realpathBestEffort(p))
  const lastDroppedBySession = new Map<string, ContextManifestEntry[]>()

  return {
    id: 'canvas-wires',
    channel: 'ephemeral',
    read(stepCtx: NativeProviderStepContext) {
      const sid = stepCtx.session.id
      const branch = stepCtx.branch?.trim() || 'main'
      lastDroppedBySession.set(sid, [])
      if (sid === '') return []

      const toNodeIds: string[] = [`branch:${sid}:${branch}`]
      if (stepCtx.tipUserSeq !== undefined) toNodeIds.push(`turn:${sid}:${branch}:${stepCtx.tipUserSeq}`)
      if (stepCtx.anchorSeq !== undefined) toNodeIds.push(`turn:${sid}:${branch}:${stepCtx.anchorSeq}`)
      for (const draftId of deps.store.listDraftNodeIds(sid, branch)) {
        toNodeIds.push(draftId)
      }

      const raw = deps.store.listActiveContextWires(toNodeIds)
      if (raw.length === 0) return []

      // Deduplicate by wire_id
      const byId = new Map<string, ActiveContextWire>()
      for (const entry of raw) {
        if (!byId.has(entry.wire.wireId)) byId.set(entry.wire.wireId, entry)
      }

      const dropped: ContextManifestEntry[] = []
      const candidates: Array<{
        item: ActiveContextWire
        text: string
        tokens: number
        rank: number
        isLocalOnly: boolean
        isExternalTaint: boolean
      }> = []

      for (const item of byId.values()) {
        // Red line 6: Priestess margin notes MUST NOT enter factual reasoning context.
        if (item.sourceNode?.nodeKind === 'priestess_note') {
          dropped.push({
            id: `wire:${item.wire.wireId}`,
            chain: 'canvas-wires',
            tier: 3,
            tokens: 0,
            kept: false,
            dropReason: 'priestess-fact-isolation',
            delivery: 'ephemeral-tail',
          })
          continue
        }
        const parsed = parseSourceBody(item, deps.getJournal, deps.explorationStore)
        let denied = false
        let pathLocalOnly = false
        if (wsReal !== '' && parsed.pathRefs.length > 0) {
          for (const ref of parsed.pathRefs) {
            if (NON_PATH_PREFIX.test(ref)) continue
            const abs = isAbsolute(ref) ? ref : resolve(deps.workspace!, ref)
            const absReal = realpathBestEffort(abs)
            if (!isWithin(absReal, wsReal) || protectedReal.some((pr) => isWithin(absReal, pr))) {
              denied = true
              break
            }
            if (deps.authority.isLocalOnlyPath(absReal)) {
              pathLocalOnly = true
            }
          }
        }
        const tokens = estimate(parsed.text)
        if (denied) {
          dropped.push({
            id: `wire:${item.wire.wireId}`,
            chain: 'canvas-wires',
            tier: 3,
            tokens,
            kept: false,
            dropReason: 'path-denied',
            delivery: 'ephemeral-tail',
          })
          continue
        }
        const isLocalOnly = item.wire.sensitivity === 'local-only'
          || item.sourceNode?.sensitivity === 'local-only'
          || pathLocalOnly
        candidates.push({
          item,
          text: parsed.text,
          tokens,
          rank: rankOf(item, parsed.pinned),
          isLocalOnly,
          isExternalTaint: parsed.isExternalTaint === true,
        })
      }

      candidates.sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank
        if (a.item.wire.createdAtMs !== b.item.wire.createdAtMs) {
          return a.item.wire.createdAtMs - b.item.wire.createdAtMs
        }
        return a.item.wire.wireId.localeCompare(b.item.wire.wireId)
      })

      const kept: typeof candidates = []
      let used = 0
      for (const cand of candidates) {
        if (used + cand.tokens > maxTokens) {
          dropped.push({
            id: `wire:${cand.item.wire.wireId}`,
            chain: 'canvas-wires',
            tier: 3,
            tokens: cand.tokens,
            kept: false,
            dropReason: 'wire-budget',
            delivery: 'ephemeral-tail',
          })
          continue
        }
        used += cand.tokens
        kept.push(cand)
      }

      lastDroppedBySession.set(sid, dropped)
      if (kept.length === 0) return []

      // Monotonic local-only lock & external taint propagation BEFORE returning any content.
      const localOnlyIds = kept.filter((c) => c.isLocalOnly).map((c) => c.item.wire.wireId)
      if (localOnlyIds.length > 0) {
        deps.authority.markSessionLocalOnly(sid, {
          source: `canvas-wire:${localOnlyIds.join(',')}`,
        })
      }
      const taintedIds = kept.filter((c) => c.isExternalTaint).map((c) => c.item.wire.wireId)
      if (taintedIds.length > 0) {
        deps.authority.markSessionTainted(sid, {
          source: 'canvas-wire-tombstone',
          taintId: `canvas-tomb-${taintedIds.join(',')}`,
        })
      }

      return kept.map((c) => ({
        id: `canvas-wire-${c.item.wire.wireId}`,
        role: 'user' as const,
        content: [{ type: 'text' as const, text: c.text }],
        source: { kind: 'user' as const },
      }))
    },
    lastDroppedEntries(stepCtx: NativeProviderStepContext) {
      return lastDroppedBySession.get(stepCtx.session.id) ?? []
    },
  }
}
