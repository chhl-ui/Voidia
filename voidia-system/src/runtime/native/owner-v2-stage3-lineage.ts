/**
 * Owner Protocol v2.2 Stage 3 · M5-3 `lineage.impact` (Ledger DAG + pinned canvas
 * artifacts + `canvas_wires` BFS) and isolated `lineage.recompute`.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { CanvasLayoutStore } from '../../canvas/index.ts'
import type { IsolatedCommandRunner, Ledger, TaskId } from '../../ledger/index.ts'
import { recomputeLineageArtifactIsolated } from '../../ledger/lineage-recompute.ts'
import type { LineageNode, ResearchLineageDag } from '../../ledger/lineage.ts'
import { computePinnedArtifactDigest } from '../execution/workspace-fingerprint.ts'
import type {
  OwnerV2LineageCanvasNodeImpact,
  OwnerV2LineageImpactRequest,
  OwnerV2LineageImpactResult,
  OwnerV2LineageRecomputeRequest,
  OwnerV2LineageRecomputeResult,
} from './owner-v2-protocol.ts'
import { normalizePosixRel, validateWorkspacePathBounds } from './owner-v2-stage3-drift.ts'

function parseArtifactBody(bodyJson: string | null | undefined): {
  artifactPath: string | null
  pinnedSha256: string | null
} {
  let artifactPath: string | null = null
  let pinnedSha256: string | null = null
  if (bodyJson) {
    try {
      const parsed = JSON.parse(bodyJson) as Record<string, unknown>
      if (typeof parsed.artifactPath === 'string' && parsed.artifactPath.trim() !== '') {
        artifactPath = parsed.artifactPath.trim()
      } else if (typeof parsed.relPath === 'string' && parsed.relPath.trim() !== '') {
        artifactPath = parsed.relPath.trim()
      }
      if (typeof parsed.pinnedSha256 === 'string' && parsed.pinnedSha256.trim() !== '') {
        pinnedSha256 = parsed.pinnedSha256.trim()
      }
    } catch { /* ignore malformed body */ }
  }
  return { artifactPath, pinnedSha256 }
}

function recomputeFail(error: string): OwnerV2LineageRecomputeResult {
  return {
    ok: false,
    branchId: '',
    isolatedDir: '',
    kept: false,
    numericDiffs: [],
    stdoutTail: '',
    stderrTail: '',
    mainWorkspaceUnchanged: true,
    error,
  }
}

export function computeLineageCanvasImpact(input: {
  req: OwnerV2LineageImpactRequest
  ledger: Ledger
  canvasStore?: CanvasLayoutStore
  workspace: string
  workspaceKey: string
  protectedRoots: readonly string[]
}): OwnerV2LineageImpactResult {
  const { req, ledger, canvasStore, workspace, workspaceKey, protectedRoots } = input
  const ledgerImpact = ledger.lineageImpact({
    ...(req.taskId !== undefined ? { taskId: req.taskId as TaskId } : {}),
    workspaceRoot: workspace,
    ...(req.currentParams !== undefined ? { currentParams: req.currentParams } : {}),
  })

  const snap = canvasStore?.getLayout(workspaceKey)
  const nodes = snap?.nodes ?? []
  const wires = (snap?.wires ?? []).filter((w) => w.enabled && w.wireKind !== 'visual-only')

  const impactById = new Map<string, OwnerV2LineageCanvasNodeImpact>()
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]))
  const outgoing = new Map<string, string[]>()
  for (const w of wires) {
    let list = outgoing.get(w.fromNodeId)
    if (!list) {
      list = []
      outgoing.set(w.fromNodeId, list)
    }
    list.push(w.toNodeId)
  }

  for (const node of nodes) {
    if (node.nodeKind !== 'artifact') continue
    let { artifactPath, pinnedSha256 } = parseArtifactBody(node.bodyJson)

    let currentSha256: string | null = null
    let boundsOk = false
    if (artifactPath) {
      const bounds = validateWorkspacePathBounds(artifactPath, workspace, protectedRoots)
      if (bounds.ok) {
        boundsOk = true
        artifactPath = bounds.relPosix
        try {
          if (existsSync(bounds.abs) && statSync(bounds.abs).isFile()) {
            currentSha256 = computePinnedArtifactDigest(bounds.abs)
          }
        } catch {
          currentSha256 = null
        }
      }
    }

    const dagNode = (artifactPath ? ledgerImpact.dag.nodeByPath(artifactPath) : undefined)
      ?? (pinnedSha256 ? ledgerImpact.dag.nodeBySha(pinnedSha256) : undefined)

    if (dagNode) {
      const st = ledgerImpact.states.get(dagNode.id)
      const rootCauses: OwnerV2LineageCanvasNodeImpact['rootCauses'] = (st?.rootCauses ?? []).map((sha) => {
        const causeNode = ledgerImpact.dag.nodeBySha(sha)
        return {
          kind: 'ledger-stale',
          nodeId: sha,
          ...(causeNode?.paths[0] ? { path: causeNode.paths[0] } : {}),
          detail: causeNode?.paths[0] ? `上游产物已变更：${causeNode.paths[0]}` : `上游证据哈希已变更：${sha.slice(0, 12)}`,
        }
      })
      const recordedSha = dagNode.sha256
      const directFileDrift = pinnedSha256 !== null && currentSha256 !== null && currentSha256.toLowerCase() !== pinnedSha256.toLowerCase()
      if (directFileDrift && !rootCauses.some((c) => c.path === artifactPath)) {
        rootCauses.push({
          kind: 'file-modified',
          nodeId: node.nodeId,
          ...(artifactPath ? { path: artifactPath } : {}),
          detail: `文件已变更：${artifactPath ?? node.nodeId}`,
        })
      }
      const isStale = Boolean(st?.stale) || directFileDrift
      impactById.set(node.nodeId, {
        nodeId: node.nodeId,
        freshness: isStale ? 'stale' : (st?.freshness ?? (currentSha256 ? 'fresh' : 'unverified')),
        stale: isStale,
        direct: Boolean(st?.direct) || directFileDrift,
        rootCauses,
        artifactPath,
        recordedSha256: pinnedSha256 ?? recordedSha,
        currentSha256,
        canRecompute: boundsOk && artifactPath !== null && currentSha256 !== null,
        taskId: dagNode.taskIds[0] ?? null,
      })
      continue
    }

    if (pinnedSha256 && currentSha256) {
      const matched = pinnedSha256.toLowerCase() === currentSha256.toLowerCase()
      impactById.set(node.nodeId, {
        nodeId: node.nodeId,
        freshness: matched ? 'fresh' : 'stale',
        stale: !matched,
        direct: !matched,
        rootCauses: matched
          ? []
          : [{ kind: 'file-modified', nodeId: node.nodeId, ...(artifactPath ? { path: artifactPath } : {}), detail: `文件已变更：${artifactPath ?? node.nodeId}` }],
        artifactPath,
        recordedSha256: pinnedSha256,
        currentSha256,
        canRecompute: boundsOk && artifactPath !== null,
        taskId: null,
      })
    } else {
      impactById.set(node.nodeId, {
        nodeId: node.nodeId,
        freshness: 'unverified',
        stale: false,
        direct: false,
        rootCauses: [],
        artifactPath,
        recordedSha256: pinnedSha256,
        currentSha256,
        canRecompute: boundsOk && artifactPath !== null && currentSha256 !== null,
        taskId: null,
      })
    }
  }

  // Propagate `stale` downstream along enabled canvas_wires (context-ref / synthesis-source).
  const initialStale = [...impactById.values()].filter((it) => it.stale)
  for (const src of initialStale) {
    const visited = new Set<string>([src.nodeId])
    const queue: string[] = [src.nodeId]
    while (queue.length > 0) {
      const cur = queue.shift()!
      for (const nextId of outgoing.get(cur) ?? []) {
        if (visited.has(nextId)) continue
        visited.add(nextId)
        const existing = impactById.get(nextId)
        const inheritedCauses = src.rootCauses.length > 0
          ? src.rootCauses
          : [{ kind: 'upstream-stale', nodeId: src.nodeId, ...(src.artifactPath ? { path: src.artifactPath } : {}), detail: `上游节点已失效：${src.artifactPath ?? src.nodeId}` }]
        if (existing) {
          const merged = [...existing.rootCauses]
          for (const c of inheritedCauses) {
            if (!merged.some((m) => m.kind === c.kind && m.nodeId === c.nodeId && m.path === c.path)) {
              merged.push(c)
            }
          }
          existing.stale = true
          existing.freshness = 'stale'
          existing.rootCauses = merged
        } else {
          const nextNode = nodeById.get(nextId)
          if (nextNode) {
            impactById.set(nextId, {
              nodeId: nextId,
              freshness: 'stale',
              stale: true,
              direct: false,
              rootCauses: inheritedCauses,
              artifactPath: null,
              recordedSha256: null,
              currentSha256: null,
              canRecompute: false,
              taskId: null,
            })
          }
        }
        queue.push(nextId)
      }
    }
  }

  const allNodes = [...impactById.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  let fresh = 0
  let stale = 0
  let unverified = 0
  for (const n of allNodes) {
    if (n.freshness === 'stale') stale += 1
    else if (n.freshness === 'fresh') fresh += 1
    else unverified += 1
  }

  return {
    workspaceKey,
    evaluatedAtMs: Date.now(),
    summary: { fresh, stale, unverified },
    nodes: allNodes,
    ledgerImpact: ledgerImpact.toJSON(),
  }
}

export async function runOwnerLineageRecompute(input: {
  req: OwnerV2LineageRecomputeRequest
  ledger: Ledger
  workspace: string
  protectedRoots: readonly string[]
  /** 沙箱命令执行器；缺省走异步子进程。 */
  runCommand?: IsolatedCommandRunner
}): Promise<OwnerV2LineageRecomputeResult> {
  const { req, ledger, workspace, protectedRoots } = input
  const cmd = req.command.trim()
  if (cmd === '') return recomputeFail('lineage.recompute requires an explicit non-empty owner command')

  let dag: ResearchLineageDag = ledger.lineageGraph(
    req.taskId !== undefined ? (req.taskId as TaskId) : undefined,
    workspace,
  )
  let targetArg = req.target.trim()

  const inDag = dag.nodeBySha(targetArg) ?? dag.nodeByPath(targetArg)
  if (!inDag) {
    if (dag.nodes.some(n => n.sha256 === targetArg)) return recomputeFail('同一内容有多个来源，请指定具体路径')
    const bounds = validateWorkspacePathBounds(targetArg, workspace, protectedRoots)
    if (!bounds.ok) return recomputeFail(bounds.message)
    if (!existsSync(bounds.abs) || !statSync(bounds.abs).isFile()) {
      return recomputeFail(`target file not found inside workspace: ${bounds.relPosix}`)
    }
    const sha = createHash('sha256').update(readFileSync(bounds.abs)).digest('hex')
    const baseDag = dag
    const synthNode: LineageNode = {
      id: sha,
      kind: 'artifact',
      sha256: sha,
      paths: [bounds.relPosix],
      taskIds: [],
      recordedAt: Date.now(),
    }
    dag = {
      nodes: [...baseDag.nodes, synthNode],
      edges: baseDag.edges,
      incompleteEvidence: baseDag.incompleteEvidence,
      hasCycle: baseDag.hasCycle,
      nodeBySha: (s) => (s.toLowerCase() === sha.toLowerCase() ? synthNode : baseDag.nodeBySha(s)),
      nodeByPath: (p) => (normalizePosixRel(p) === bounds.relPosix ? synthNode : baseDag.nodeByPath(p)),
      ancestorsOf: (s) => baseDag.ancestorsOf(s),
      descendantsOf: (s) => baseDag.descendantsOf(s),
    }
    targetArg = bounds.relPosix
  } else {
    const firstPath = inDag.paths[0]
    if (firstPath) {
      const bounds = validateWorkspacePathBounds(firstPath, workspace, protectedRoots)
      if (!bounds.ok) return recomputeFail(bounds.message)
    }
  }

  const res = await recomputeLineageArtifactIsolated({
    dag,
    workspaceRoot: workspace,
    target: targetArg,
    command: cmd,
    keepIsolated: req.keepIsolated ?? true,
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    ...(input.runCommand !== undefined ? { runCommand: input.runCommand } : {}),
  })
  return {
    ok: res.ok,
    branchId: res.branchId,
    isolatedDir: res.isolatedDir,
    kept: res.kept,
    relativeTargetPath: res.relativeTargetPath,
    oldSha256: res.oldSha256,
    ...(res.newSha256 !== null ? { newSha256: res.newSha256 } : {}),
    changed: res.changed,
    numericDiffs: res.numericDiffs,
    stdoutTail: res.stdoutTail,
    stderrTail: res.stderrTail,
    mainWorkspaceUnchanged: res.mainWorkspaceUnchanged,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    durationMs: res.durationMs,
    ...(res.error !== null ? { error: res.error } : {}),
  }
}
