/**
 * M5-3 · 科研血缘的 owner CLI（模型工具面不新增入口，保持 45 工具契约）。
 *
 * 用法：
 *   prts lineage show --db <core.sqlite> [--task <taskId>] [--workspace <dir>] [--params <json-file>] [--json]
 *   prts lineage recompute --db <core.sqlite> [--task <taskId>] --workspace <dir> --target <sha|path>
 *                          --command "<cmd>" [--timeout-ms 120000] [--discard] [--json]
 *
 * show 只读评估文件/参数变更后的 stale 传播；recompute 在隔离副本分支重算并打印新旧数值 diff。
 * recompute 的 --command 由 owner 明确给出，绝不自动采用模型写入 evidence 的 repro.command。
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { formatUnknownError } from '../core/error-text.ts'
import {
  Ledger,
  evaluateLineageImpact,
  recomputeLineageArtifactIsolated,
  type LineageCurrentParams,
  type LineageImpact,
  type TaskId,
} from '../ledger/index.ts'

interface Flags {
  db?: string
  task?: string
  workspace?: string
  params?: string
  target?: string
  command?: string
  timeoutMs?: number
  discard: boolean
  json: boolean
}

function parseArgs(argv: string[]): { rest: string[]; flags: Flags } {
  const rest: string[] = []
  const flags: Flags = { discard: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    const next = (): string => argv[++i] ?? ''
    if (a === '--db') { flags.db = next(); continue }
    if (a.startsWith('--db=')) { flags.db = a.slice(5); continue }
    if (a === '--task') { flags.task = next(); continue }
    if (a.startsWith('--task=')) { flags.task = a.slice(7); continue }
    if (a === '--workspace') { flags.workspace = next(); continue }
    if (a.startsWith('--workspace=')) { flags.workspace = a.slice(12); continue }
    if (a === '--params') { flags.params = next(); continue }
    if (a.startsWith('--params=')) { flags.params = a.slice(9); continue }
    if (a === '--target') { flags.target = next(); continue }
    if (a.startsWith('--target=')) { flags.target = a.slice(9); continue }
    if (a === '--command') { flags.command = next(); continue }
    if (a.startsWith('--command=')) { flags.command = a.slice(10); continue }
    if (a === '--timeout-ms') { flags.timeoutMs = Number(next()); continue }
    if (a.startsWith('--timeout-ms=')) { flags.timeoutMs = Number(a.slice(13)); continue }
    if (a === '--discard') { flags.discard = true; continue }
    if (a === '--json') { flags.json = true; continue }
    rest.push(a)
  }
  return { rest, flags }
}

function requireDb(flags: Flags, command: string): string | undefined {
  if (flags.db === undefined || flags.db === '') {
    console.error(`usage: voidia lineage ${command} --db <core.sqlite> ...`)
    return undefined
  }
  const db = resolve(flags.db)
  if (!existsSync(db)) {
    console.error(`voidia lineage ${command}: ledger not found: ${db}`)
    return undefined
  }
  return db
}

function readCurrentParams(path: string | undefined): Record<string, LineageCurrentParams> | undefined {
  if (path === undefined || path === '') return undefined
  const raw = JSON.parse(readFileSync(resolve(path), 'utf8')) as unknown
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('--params must be a JSON object keyed by artifact sha / path / taskId')
  }
  return raw as Record<string, LineageCurrentParams>
}

function showLineage(flags: Flags): number {
  const db = requireDb(flags, 'show')
  if (db === undefined) return 2
  let ledger: Ledger | undefined
  try {
    ledger = Ledger.open(db, { readOnly: true })
    const dag = ledger.lineageGraph(flags.task !== undefined && flags.task !== '' ? flags.task as TaskId : undefined, flags.workspace)
    const impact: LineageImpact = evaluateLineageImpact(dag, {
      ...(flags.workspace === undefined || flags.workspace === '' ? {} : { workspaceRoot: resolve(flags.workspace) }),
      ...(flags.params === undefined ? {} : { currentParams: readCurrentParams(flags.params) }),
    })
    if (flags.json) {
      console.log(JSON.stringify({
        nodes: dag.nodes,
        edges: dag.edges,
        incompleteEvidence: dag.incompleteEvidence,
        hasCycle: dag.hasCycle,
        impact: impact.toJSON(),
      }, null, 2))
      return 0
    }
    console.log(`科研血缘：${dag.nodes.length} 节点 / ${dag.edges.length} 边；stale=${impact.stale.length}；cycle=${String(dag.hasCycle)}；incomplete=${dag.incompleteEvidence.length}`)
    for (const node of dag.nodes) {
      const state = impact.states.get(node.id)
      const mark = state?.stale === true ? 'STALE' : (state?.freshness ?? 'unverified').toUpperCase()
      const role = node.stage ?? node.kind
      const p = node.paths.slice(0, 2).join(' | ')
      console.log(`${mark.padEnd(10)} ${role.padEnd(8)} ${node.sha256.slice(0, 12)} ${p}${node.taskIds.length > 0 ? ` [task=${node.taskIds.join(',')}]` : ''}`)
      if (state?.rootCauses.length) console.log(`            rootCauses=${state.rootCauses.map((s) => s.slice(0, 12)).join(',')}`)
    }
    return 0
  } finally {
    ledger?.close()
  }
}

async function recomputeLineage(flags: Flags): Promise<number> {
  const db = requireDb(flags, 'recompute')
  if (db === undefined) return 2
  if (flags.workspace === undefined || flags.target === undefined || flags.target === '' || flags.command === undefined || flags.command === '') {
    console.error('usage: voidia lineage recompute --db <core.sqlite> --workspace <dir> --target <sha|path> --command "<cmd>" [--task <id>] [--timeout-ms 120000] [--discard] [--json]')
    return 2
  }
  const workspace = resolve(flags.workspace)
  let ledger: Ledger | undefined
  try {
    ledger = Ledger.open(db, { readOnly: true })
    const dag = ledger.lineageGraph(flags.task !== undefined && flags.task !== '' ? flags.task as TaskId : undefined, flags.workspace)
    const result = await recomputeLineageArtifactIsolated({
      workspaceRoot: workspace,
      dag,
      target: flags.target,
      command: flags.command,
      timeoutMs: flags.timeoutMs !== undefined && Number.isFinite(flags.timeoutMs) ? flags.timeoutMs : undefined,
      keepIsolated: !flags.discard,
    })
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      console.log(`隔离分支：${result.isolatedDir}${result.kept ? '（保留）' : '（已清理）'}`)
      console.log(`重算 ${result.ok ? 'OK' : 'FAIL'} exit=${String(result.exitCode)} changed=${String(result.changed)} old=${result.oldSha256.slice(0, 12)} new=${result.newSha256 === null ? 'null' : result.newSha256.slice(0, 12)}`)
      for (const d of result.numericDiffs) {
        console.log(`  ${d.path}: ${String(d.oldValue)} → ${String(d.newValue)} (delta=${String(d.delta)}, relative=${String(d.relativeDelta)})`)
      }
      if (result.error !== null) console.error(`error: ${result.error}`)
    }
    return result.ok ? 0 : 1
  } finally {
    ledger?.close()
  }
}

export async function lineageCommand(argv: string[]): Promise<number> {
  const sub = argv[0]
  const { flags } = parseArgs(argv.slice(1))
  try {
    if (sub === 'show') return showLineage(flags)
    if (sub === 'recompute') return await recomputeLineage(flags)
    console.error('usage: voidia lineage <show|recompute> ...（见 docs/guides/m5-3-research-lineage-and-living-kb-2026-12-16.md）')
    return 2
  } catch (err) {
    console.error(`voidia lineage ${String(sub)}: ${formatUnknownError(err)}`)
    return 2
  }
}
