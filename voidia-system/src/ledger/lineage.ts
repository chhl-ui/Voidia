/**
 * 科研血缘图 DAG 与最小复现胶囊完备性校验（ADR-06 / P2-b）。
 *
 * 以规范化来源区分同内容文件。唯一内容保留历史哈希 ID，歧义哈希不能用于选择重算目标。
 * - 全函数纯计算、确定性排序，供 `Ledger.lineageGraph` 与 `Ledger.claimDone` 复用。
 */
import { isAbsolute, normalize, resolve } from 'node:path'

import { sha256hex } from '../chain/index.ts'
import type { EvidenceRecord, ReproCapsule, ResearchStage, TaskId } from './types.ts'

export const REQUIRED_REPRO_FIELDS = [
  'command',
  'codeSha256',
  'inputSha256s',
  'envFingerprint',
  'seed',
  'tolerance',
] as const

export type RequiredReproField = (typeof REQUIRED_REPRO_FIELDS)[number]

export interface ReproCompletenessResult {
  ok: boolean
  missing: RequiredReproField[]
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim() !== ''
}

function isDefinedScalar(val: unknown): val is string | number {
  return isNonEmptyString(val) || (typeof val === 'number' && Number.isFinite(val))
}

/** 校验最小复现胶囊是否具备全部 6 个必填项。 */
export function checkReproCompleteness(repro?: ReproCapsule): ReproCompletenessResult {
  if (repro === undefined || repro === null || typeof repro !== 'object' || Array.isArray(repro)) {
    return { ok: false, missing: [...REQUIRED_REPRO_FIELDS] }
  }
  const missing: RequiredReproField[] = []
  if (!isNonEmptyString(repro.command)) missing.push('command')
  if (!isNonEmptyString(repro.codeSha256)) missing.push('codeSha256')

  const inputs = repro.inputSha256s
  const inputEntries = inputs !== undefined && inputs !== null && typeof inputs === 'object' && !Array.isArray(inputs)
    ? Object.entries(inputs)
    : []
  if (inputEntries.length === 0 || !inputEntries.every(([, sha]) => isNonEmptyString(sha))) {
    missing.push('inputSha256s')
  }

  if (!isNonEmptyString(repro.envFingerprint)) missing.push('envFingerprint')
  if (!isDefinedScalar(repro.seed)) missing.push('seed')
  if (!isDefinedScalar(repro.tolerance)) missing.push('tolerance')

  return { ok: missing.length === 0, missing }
}

export type LineageNodeKind = 'artifact' | 'input' | 'code'
export type LineageEdgeKind = 'input-of' | 'code-of'

export interface LineageNode {
  id: string
  /** 同一路径跨版本保持稳定。旧记录中仅有哈希的脚本没有来源 ID。 */
  sourceId?: string
  kind: LineageNodeKind
  sha256: string
  paths: string[]
  taskIds: TaskId[]
  producedBy?: string
  recordedAt?: number
  repro?: ReproCapsule
  reproComplete?: boolean
  /** M5-3：阶段化产物角色（raw / check / chart / report 等），由证据 repro.stage 声明。 */
  stage?: ResearchStage
}

export interface LineageEdge {
  from: string
  to: string
  kind: LineageEdgeKind
  label: string
  taskId: TaskId
}

export interface IncompleteEvidenceItem {
  taskId: TaskId
  artifactPath: string
  sha256: string
  missing: RequiredReproField[]
}

export interface ResearchLineageDag {
  nodes: readonly LineageNode[]
  edges: readonly LineageEdge[]
  incompleteEvidence: readonly IncompleteEvidenceItem[]
  hasCycle: boolean
  nodeBySha(sha256: string): LineageNode | undefined
  nodeByPath(artifactPath: string): LineageNode | undefined
  ancestorsOf(shaOrPath: string): LineageNode[]
  descendantsOf(shaOrPath: string): LineageNode[]
}

function pathCompareKey(raw: string): string {
  const trimmed = raw.trim()
  if (isAbsolute(trimmed)) {
    const norm = normalize(resolve(trimmed))
    return process.platform === 'win32' ? norm.toLowerCase() : norm
  }
  const normalizedSlashes = trimmed.replace(/\\/g, '/')
  return process.platform === 'win32' ? normalizedSlashes.toLowerCase() : normalizedSlashes
}

function addUniquePath(node: LineageNode, p: string): void {
  const key = pathCompareKey(p)
  if (!node.paths.some((existing) => pathCompareKey(existing) === key)) {
    node.paths.push(p)
  }
}

function addUniqueTaskId(node: LineageNode, taskId: TaskId): void {
  if (!node.taskIds.includes(taskId)) {
    node.taskIds.push(taskId)
  }
}

function detectCycle(nodeIds: readonly string[], edges: readonly LineageEdge[]): boolean {
  const adj = new Map<string, string[]>()
  for (const id of nodeIds) adj.set(id, [])
  for (const e of edges) {
    if (e.from === e.to) return true
    adj.get(e.from)?.push(e.to)
  }

  // 三色 DFS：0 = 未访，1 = 在栈中，2 = 已完成
  const state = new Map<string, number>()
  for (const start of nodeIds) {
    if ((state.get(start) ?? 0) !== 0) continue
    const stack: Array<{ id: string; nextIdx: number }> = [{ id: start, nextIdx: 0 }]
    state.set(start, 1)
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      const neighbors = adj.get(top.id) ?? []
      if (top.nextIdx >= neighbors.length) {
        state.set(top.id, 2)
        stack.pop()
        continue
      }
      const next = neighbors[top.nextIdx]
      top.nextIdx += 1
      const nextState = state.get(next) ?? 0
      if (nextState === 1) return true
      if (nextState === 0) {
        state.set(next, 1)
        stack.push({ id: next, nextIdx: 0 })
      }
    }
  }
  return false
}

/** 从账本证据列表构筑确定性科研血缘 DAG。 */
export function buildLineageDag(records: readonly EvidenceRecord[], workspaceRoot?: string): ResearchLineageDag {
  // 先索引实际产物，避免登记顺序或同内容文件改变历史引用的归属。
  const keyOf = (p: string) => pathCompareKey(workspaceRoot ? resolve(workspaceRoot, p) : p)
  const sources = new Map<string, Set<string>>()
  const remember = (sha: string, key: string) => {
    const set = sources.get(sha) ?? new Set<string>()
    set.add(key)
    sources.set(sha, set)
  }
  for (const r of records) remember(r.sha256, keyOf(r.artifactPath))
  const producers = new Map([...sources].map(([sha, keys]) => [sha, [...keys]]))
  function sourceKey(sha: string, path: string): string {
    const key = keyOf(path)
    const candidates = producers.get(sha)
    if (!candidates || isAbsolute(path) || candidates.includes(key)) return key
    // 早期复现胶囊以任意符号名（例如 preprocessed_table）引用唯一产物。
    if (!/[.\\/]/.test(path) && candidates.length === 1) return candidates[0]!
    if (!workspaceRoot) {
      const suffix = '/' + key.replaceAll('\\', '/')
      const matches = candidates.filter(p => p.replaceAll('\\', '/').endsWith(suffix))
      if (matches.length === 1) return matches[0]!
    }
    return key
  }
  for (const { repro } of records) {
    for (const [path, sha] of Object.entries(repro?.inputSha256s ?? {})) remember(sha, sourceKey(sha, path))
    if (repro?.codeSha256) remember(repro.codeSha256, repro.codePath ? sourceKey(repro.codeSha256, repro.codePath) : '')
  }
  const nodeMap = new Map<string, LineageNode>()
  const pathIndex = new Map<string, string>()
  const edgeMap = new Map<string, LineageEdge>()
  const incompleteEvidence: IncompleteEvidenceItem[] = []

  const ensureNode = (sha256: string, defaultKind: LineageNodeKind, path?: string): LineageNode => {
    const key = path ? sourceKey(sha256, path) : ''
    const sourceId = key ? sha256hex(key) : undefined
    const id = (sources.get(sha256)?.size ?? 0) > 1 ? sha256 + '@' + (sourceId ?? 'unknown') : sha256
    let node = nodeMap.get(id)
    if (node === undefined) {
      node = { id, ...(sourceId ? { sourceId } : {}), kind: defaultKind, sha256, paths: [], taskIds: [] }
      nodeMap.set(id, node)
    } else if (defaultKind === 'artifact' && node.kind !== 'artifact') {
      // 上游产物节点已在后序记录里作为输入建过壳：升回 artifact 身份
      node.kind = 'artifact'
    }
    return node
  }

  const addEdge = (edge: LineageEdge): void => {
    const key = `${edge.from}\0${edge.to}\0${edge.kind}\0${edge.label}\0${edge.taskId}`
    if (!edgeMap.has(key)) edgeMap.set(key, edge)
  }

  for (const rec of records) {
    const comp = checkReproCompleteness(rec.repro)
    if (!comp.ok) {
      incompleteEvidence.push({
        taskId: rec.taskId,
        artifactPath: rec.artifactPath,
        sha256: rec.sha256,
        missing: comp.missing,
      })
    }

    const artNode = ensureNode(rec.sha256, 'artifact', rec.artifactPath)
    addUniquePath(artNode, rec.artifactPath)
    pathIndex.set(keyOf(rec.artifactPath), artNode.id)
    addUniqueTaskId(artNode, rec.taskId)
    artNode.producedBy = rec.producedBy
    artNode.recordedAt = rec.recordedAt
    if (rec.repro !== undefined) {
      artNode.repro = rec.repro
    }
    if (rec.repro?.stage !== undefined) {
      artNode.stage = rec.repro.stage
    }
    artNode.reproComplete = artNode.reproComplete === true || comp.ok

    if (rec.repro?.inputSha256s !== undefined) {
      const sortedInputs = Object.entries(rec.repro.inputSha256s).sort(([a], [b]) => a.localeCompare(b))
      for (const [label, inputSha] of sortedInputs) {
        const inNode = ensureNode(inputSha, 'input', label)
        const labelKey = keyOf(label)
        // 纯符号引用不作为另一个可观察文件，避免误读同名工作区文件。
        if (sourceKey(inputSha, label) === labelKey) addUniquePath(inNode, label)
        if (!producers.get(inputSha)?.includes(labelKey) || !pathIndex.has(labelKey)) pathIndex.set(labelKey, inNode.id)
        addUniqueTaskId(inNode, rec.taskId)
        addEdge({
          from: inNode.id,
          to: artNode.id,
          kind: 'input-of',
          label,
          taskId: rec.taskId,
        })
      }
    }

    if (isNonEmptyString(rec.repro?.codeSha256)) {
      const codeSha = rec.repro.codeSha256
      const codeNode = ensureNode(codeSha, 'code', rec.repro.codePath)
      if (codeNode.stage === undefined) codeNode.stage = 'script'
      if (isNonEmptyString(rec.repro.codePath)) {
        addUniquePath(codeNode, rec.repro.codePath)
        pathIndex.set(keyOf(rec.repro.codePath), codeNode.id)
      }
      addUniqueTaskId(codeNode, rec.taskId)
      addEdge({
        from: codeNode.id,
        to: artNode.id,
        kind: 'code-of',
        label: 'code',
        taskId: rec.taskId,
      })
    }
  }

  const nodes = [...nodeMap.values()].sort((a, b) => a.id.localeCompare(b.id))
  const edges = [...edgeMap.values()].sort((a, b) =>
    a.from.localeCompare(b.from)
    || a.to.localeCompare(b.to)
    || a.kind.localeCompare(b.kind)
    || a.label.localeCompare(b.label)
    || a.taskId.localeCompare(b.taskId),
  )

  const incoming = new Map<string, string[]>()
  const outgoing = new Map<string, string[]>()
  for (const n of nodes) {
    incoming.set(n.id, [])
    outgoing.set(n.id, [])
  }
  for (const e of edges) {
    outgoing.get(e.from)?.push(e.to)
    incoming.get(e.to)?.push(e.from)
  }

  const resolveStart = (shaOrPath: string): LineageNode | undefined => {
    const bySha = nodeMap.get(shaOrPath)
    if (bySha !== undefined) return bySha
    const sha = pathIndex.get(keyOf(shaOrPath))
    return sha === undefined ? undefined : nodeMap.get(sha)
  }

  const traverse = (shaOrPath: string, adj: Map<string, string[]>): LineageNode[] => {
    const start = resolveStart(shaOrPath)
    if (start === undefined) return []
    const visited = new Set<string>([start.id])
    const queue: string[] = [...(adj.get(start.id) ?? [])]
    const out: LineageNode[] = []
    while (queue.length > 0) {
      const curId = queue.shift()!
      if (visited.has(curId)) continue
      visited.add(curId)
      const node = nodeMap.get(curId)
      if (node !== undefined) out.push(node)
      for (const nextId of adj.get(curId) ?? []) {
        if (!visited.has(nextId)) queue.push(nextId)
      }
    }
    return out
  }

  const hasCycle = detectCycle(nodes.map((n) => n.id), edges)

  return {
    nodes,
    edges,
    incompleteEvidence,
    hasCycle,
    nodeBySha(sha256: string): LineageNode | undefined {
      return nodeMap.get(sha256)
    },
    nodeByPath(artifactPath: string): LineageNode | undefined {
      const sha = pathIndex.get(keyOf(artifactPath))
      return sha === undefined ? undefined : nodeMap.get(sha)
    },
    ancestorsOf(shaOrPath: string): LineageNode[] {
      return traverse(shaOrPath, incoming)
    },
    descendantsOf(shaOrPath: string): LineageNode[] {
      return traverse(shaOrPath, outgoing)
    },
  }
}
