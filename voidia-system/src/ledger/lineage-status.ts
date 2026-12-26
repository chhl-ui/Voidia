/**
 * M5-3 · 科研血缘的实效/失效判定。
 *
 * 设计要点：
 * - `buildLineageDag` 仍是纯函数、不碰文件系统；这里才做「现场读取」：
 *   对节点 paths 中可解析到的文件重算 sha256，与账本登记的哈希比对；
 *   相对路径（如 `inputSha256s` 的 `raw.csv`、`repro.codePath`）按 workspaceRoot 解析。
 * - 参数/种子由调用方传当前快照（键可用节点 ID、路径、内容哈希或 taskId），与证据
 *   `repro.params` / `repro.seed` 比较。精确比较、不做数值容差（参数改变是溯源变更，
 *   不是数值误差）。
 * - 变更沿输入/代码边向下游传播：直接变更节点与全部可达下游标 stale。
 * - 读不到或没有可观察路径只标 unverified，不误报 stale（宁缺勿假）。
 */
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import { canonicalJson, sha256hex } from '../chain/index.ts'
import type { ReproParamValue } from './types.ts'
import type { LineageNode, ResearchLineageDag } from './lineage.ts'

export type LineageFreshness = 'fresh' | 'stale' | 'unverified'
export type LineageChangeKind = 'file-content-changed' | 'param-changed' | 'seed-changed'

export interface LineagePathObservation {
  path: string
  currentSha256: string
  matched: boolean
}

export interface LineageDirectChange {
  nodeId: string
  sha256: string
  kind: LineageChangeKind
  detail: string
}

export interface LineageNodeStatus {
  nodeId: string
  sha256: string
  freshness: LineageFreshness
  stale: boolean
  direct: boolean
  directChangeKinds: LineageChangeKind[]
  /** 导致此节点 stale 的源节点 ID。多个来源内容相同时，ID 还包含来源标识。 */
  rootCauses: string[]
  observedPaths: LineagePathObservation[]
}

/** 调用方提供的当前参数/种子快照；只比较给出的字段（缺省 params = {}，seed = null）。 */
export interface LineageCurrentParams {
  params?: Readonly<Record<string, ReproParamValue>>
  seed?: string | number | null
}

export interface LineageImpactOptions {
  /** 解析相对路径（inputSha256s 的标签、repro.codePath）的基点。 */
  workspaceRoot?: string
  /** 当前参数快照，键按节点 ID → 路径 → sha256 → taskId 顺序查找。 */
  currentParams?: Readonly<Record<string, LineageCurrentParams>>
  /** 可注入的读文件哈希；返回 null 表示读不到/不宜判断（unverified）。 */
  readFileSha256?: (absolutePath: string) => string | null
}

export interface LineageImpact {
  dag: ResearchLineageDag
  /** 以节点 ID 为键，避免同内容的不同来源相互覆盖。 */
  states: ReadonlyMap<string, LineageNodeStatus>
  directChanges: readonly LineageDirectChange[]
  stale: readonly LineageNode[]
  isStale(shaOrPath: string): boolean
  toJSON(): {
    directChanges: LineageDirectChange[]
    stale: string[]
    states: LineageNodeStatus[]
  }
}

function defaultReadFileSha256(absPath: string): string | null {
  try {
    return sha256hex(readFileSync(absPath))
  } catch {
    return null
  }
}

function paramsSignature(params: Readonly<Record<string, ReproParamValue>> | undefined): string {
  return canonicalJson(params ?? {})
}

function resolveCandidatePath(pathValue: string, workspaceRoot?: string): string | null {
  if (pathValue === '') return null
  if (isAbsolute(pathValue)) return pathValue
  if (workspaceRoot === undefined || workspaceRoot.trim() === '') return null
  return resolve(workspaceRoot, pathValue)
}

function findCurrentParams(
  options: LineageImpactOptions,
  node: LineageNode,
): LineageCurrentParams | undefined {
  const map = options.currentParams
  if (map === undefined) return undefined
  if (Object.prototype.hasOwnProperty.call(map, node.id)) return map[node.id]
  for (const p of node.paths) {
    if (Object.prototype.hasOwnProperty.call(map, p)) return map[p]
  }
  if (Object.prototype.hasOwnProperty.call(map, node.sha256)) return map[node.sha256]
  for (const taskId of node.taskIds) {
    if (Object.prototype.hasOwnProperty.call(map, taskId)) return map[taskId]
  }
  return undefined
}

/** 评估 DAG 的当前 freshness；纯读取，不改账本也不写任何文件。 */
export function evaluateLineageImpact(dag: ResearchLineageDag, options: LineageImpactOptions = {}): LineageImpact {
  const readSha = options.readFileSha256 ?? defaultReadFileSha256
  const changesById = new Map<string, Map<LineageChangeKind, string>>()
  const observationsById = new Map<string, LineagePathObservation[]>()
  const paramChecked = new Set<string>()

  const markChange = (id: string, kind: LineageChangeKind, detail: string): void => {
    let kinds = changesById.get(id)
    if (kinds === undefined) {
      kinds = new Map()
      changesById.set(id, kinds)
    }
    if (!kinds.has(kind)) kinds.set(kind, detail)
  }

  for (const node of dag.nodes) {
    const observations: LineagePathObservation[] = []
    for (const p of node.paths) {
      const candidate = resolveCandidatePath(p, options.workspaceRoot)
      if (candidate === null) continue
      const current = readSha(candidate)
      if (current === null) continue
      const matched = current.toLowerCase() === node.sha256.toLowerCase()
      observations.push({ path: p, currentSha256: current, matched })
      if (!matched) {
        markChange(node.id, 'file-content-changed', `file changed: ${p}`)
      }
    }
    observationsById.set(node.id, observations)

    if (node.repro !== undefined) {
      const current = findCurrentParams(options, node)
      if (current !== undefined) {
        paramChecked.add(node.id)
        if (paramsSignature(node.repro.params) !== paramsSignature(current.params)) {
          markChange(node.id, 'param-changed', 'params differ from recorded evidence')
        }
        const recordedSeed = node.repro.seed ?? null
        const currentSeed = current.seed ?? null
        if (JSON.stringify(recordedSeed) !== JSON.stringify(currentSeed)) {
          markChange(node.id, 'seed-changed', 'seed differs from recorded evidence')
        }
      }
    }
  }

  const outgoing = new Map<string, string[]>()
  for (const node of dag.nodes) outgoing.set(node.id, [])
  for (const edge of dag.edges) {
    outgoing.get(edge.from)?.push(edge.to)
  }

  const rootCauses = new Map<string, Set<string>>()
  for (const cause of changesById.keys()) {
    const visited = new Set<string>([cause])
    const queue: string[] = [cause]
    const addCause = (sha: string): void => {
      let set = rootCauses.get(sha)
      if (set === undefined) {
        set = new Set()
        rootCauses.set(sha, set)
      }
      set.add(cause)
    }
    addCause(cause)
    while (queue.length > 0) {
      const cur = queue.shift() as string
      for (const next of outgoing.get(cur) ?? []) {
        if (visited.has(next)) continue
        visited.add(next)
        addCause(next)
        queue.push(next)
      }
    }
  }

  const states = new Map<string, LineageNodeStatus>()
  const stale: LineageNode[] = []
  for (const node of dag.nodes) {
    const kinds = changesById.get(node.id)
    const causeSet = rootCauses.get(node.id)
    const isStale = (kinds !== undefined && kinds.size > 0) || (causeSet !== undefined && causeSet.size > 0)
    const observations = observationsById.get(node.id) ?? []
    const freshness: LineageFreshness = isStale
      ? 'stale'
      : (observations.length > 0 || paramChecked.has(node.id) ? 'fresh' : 'unverified')
    const status: LineageNodeStatus = {
      nodeId: node.id,
      sha256: node.sha256,
      freshness,
      stale: isStale,
      direct: kinds !== undefined && kinds.size > 0,
      directChangeKinds: kinds === undefined ? [] : [...kinds.keys()].sort(),
      rootCauses: causeSet === undefined ? [] : [...causeSet].sort(),
      observedPaths: observations,
    }
    states.set(node.id, status)
    if (isStale) stale.push(node)
  }

  const directChanges: LineageDirectChange[] = []
  for (const [nodeId, kinds] of changesById) {
    const sha256 = states.get(nodeId)!.sha256
    for (const [kind, detail] of kinds) directChanges.push({ nodeId, sha256, kind, detail })
  }
  directChanges.sort((a, b) => a.sha256.localeCompare(b.sha256) || a.kind.localeCompare(b.kind))

  return {
    dag,
    states,
    directChanges,
    stale,
    isStale(shaOrPath: string): boolean {
      const node = dag.nodeBySha(shaOrPath) ?? dag.nodeByPath(shaOrPath)
      if (node === undefined) return stale.some(n => n.sha256 === shaOrPath)
      return states.get(node.id)?.stale === true
    },
    toJSON() {
      return {
        directChanges: [...directChanges],
        stale: stale.map((n) => n.id),
        states: dag.nodes.map((n) => states.get(n.id)).filter((s): s is LineageNodeStatus => s !== undefined),
      }
    },
  }
}
