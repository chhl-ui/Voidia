import type { GlobalLayoutResult, GraphNode, LayoutNode, PersistedCanvasNode, PersistedCanvasWire } from './canvasLayout.ts'
import type { SessionRow } from './projects.ts'
import type { CameraState, StarMapKbEdge, StarMapKbNode } from './semanticZoom.ts'

type Neighbor = { node: StarMapKbNode; edges: StarMapKbEdge[] }
export type LocatorOrigin = {
  camera: CameraState
  selectedId: string | null
  scope?: {focusedBranchId:string|null; collapsedIds:Set<string>}
}

/** Layout reads are workspace-wide. Unassigned cards are shared, but a
 * session-specific card and its wires must stay in that session. */
export function sessionLayout(snapshot:{nodes?:PersistedCanvasNode[];wires?:PersistedCanvasWire[]}, id:string|null) {
  const hidden = new Set<string>()
  const nodes = (Array.isArray(snapshot.nodes) ? snapshot.nodes : []).filter(n=>{
    if (!n.sessionId || n.sessionId===id) return true
    hidden.add(n.nodeId)
    return false
  })
  const wires = (Array.isArray(snapshot.wires) ? snapshot.wires : []).filter(w=>!hidden.has(w.fromNodeId) && !hidden.has(w.toNodeId))
  return {nodes,wires}
}

export function restoreScope(layout:GlobalLayoutResult, target:string, focus:string|null, collapsed:ReadonlySet<string>) {
  const parents = new Map<string,string[]>()
  for (const edge of layout.edges) {
    if (edge.kind!=='trunk' && edge.kind!=='fork') continue
    const group = parents.get(edge.toNodeId) ?? []
    group.push(edge.fromNodeId)
    parents.set(edge.toNodeId, group)
  }
  const collapsedIds = new Set(collapsed)
  const seen = new Set([target])
  const stack = [target]
  while (stack.length) {
    for (const id of parents.get(stack.pop()!) ?? []) {
      if (seen.has(id)) continue
      collapsedIds.delete(id)
      seen.add(id)
      stack.push(id)
    }
  }
  return {collapsedIds,focusedBranchId:layout.byId.get(target)?.branchId===focus?focus:null}
}

export function keepNodeInView(node:LayoutNode, pos:{x:number;y:number}|undefined, camera:CameraState, stage:{width:number;height:number}) {
  const {x,y}=pos ?? node
  function axis(start:number, size:number, center:number, pixels:number) {
    const half = (pixels/2-16)/camera.zoom
    return size>2*half ? start+size/2 : Math.min(start+half,Math.max(start+size-half,center))
  }
  return {x:axis(x,node.w,camera.x,stage.width), y:axis(y,node.h,camera.y,stage.height), zoom:camera.zoom}
}

export function sessionPeers(sessions: readonly SessionRow[], projects: ReadonlyMap<string,string> | undefined, current: string) {
  const project = projects?.get(current)
  return project === undefined ? [] : sessions.filter(s => s.sessionId !== current && projects.get(s.sessionId) === project)
}

export const branchFreezeKey = (root:string, sessionId:string) => JSON.stringify(['voidia.frozenBranches.v1',root,sessionId])

export function readFrozenBranches(raw:string | null): Set<string> {
  try {
    const ids = JSON.parse(raw ?? '[]')
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === 'string' && id.length > 0))
  } catch { /* Invalid local preference. */ }
  return new Set()
}

export function completedAnswer(node: GraphNode): number | null {
  return node.kind !== 'synthesis' && node.status === 'completed' && Number.isSafeInteger(node.answerSeq) && node.answerSeq > 0
    ? node.answerSeq : null
}

export function mergeSources(nodes: readonly GraphNode[], source: string, selected: readonly number[]) {
  const allowed = new Set(nodes.filter(n => n.branchId === source).map(completedAnswer).filter(seq => seq !== null))
  const seqs = [...new Set(selected)].sort((a,b) => a-b)
  if (!source || source === 'main' || !seqs.length || seqs.length > 20 || seqs.some(seq => !allowed.has(seq))) {
    throw Error('请从同一条支线选择 1 至 20 个已完成的回答')
  }
  return seqs
}

export function turnLinks(layout: GlobalLayoutResult, id: string) {
  const links: {label:string; node:LayoutNode}[] = []
  for (const edge of layout.edges) {
    const incoming = edge.toNodeId === id
    if (!incoming && edge.fromNodeId !== id) continue
    const node = layout.byId.get(incoming ? edge.fromNodeId : edge.toNodeId)
    if (!node || node.nodeId === id) continue
    if (edge.kind === 'trunk') links.push({label:incoming ? '上一步' : '下一步',node})
    if (edge.kind === 'fork') links.push({label:incoming ? '分自' : '分出',node})
    if (edge.kind === 'synthesis') links.push({label:incoming ? '合并自' : '合并到',node})
  }
  return links
}

export const branchLabel = (id:string) => id === 'main' ? '主干' : id
export const branchTone = (lane:number) => ['#256c59','#3868aa','#a05f25','#137881','#9a5270'][lane === 0 ? 0 : 1 + (lane - 1) % 4]
const NEIGHBORS_PER_PAGE = 4

/** Use only relationships with both endpoints in the current projection. The two-way
 * index is for navigation only. The original edge always defines the direction. */
export function knowledgeNeighborhood(
  nodes: readonly StarMapKbNode[], edges: readonly StarMapKbEdge[],
  centerId: string | null = null, requestedPage = 0,
) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const links = new Map<string, Map<string, Neighbor>>()
  const add = (from: StarMapKbNode, to: StarMapKbNode, edge: StarMapKbEdge) => {
    let group = links.get(from.id)
    if (!group) links.set(from.id, group = new Map())
    const neighbor = group.get(to.id)
    if (neighbor) neighbor.edges.push(edge)
    else group.set(to.id, { node: to, edges: [edge] })
  }
  for (const edge of edges) {
    const from = byId.get(edge.fromId)
    const to = byId.get(edge.toId)
    if (!from || !to || from === to) continue
    add(from, to, edge)
    add(to, from, edge)
  }
  let center = byId.get(centerId) ?? null
  if (!center) {
    let best = -1
    for (const node of nodes) {
      const score = (links.get(node.id)?.size ?? 0) * 2 + Number(node.status === 'active')
      if (score > best) {
        best = score
        center = node
      }
    }
  }
  const all = Array.from(links.get(center?.id)?.values() ?? [])
  const pageCount = Math.max(1, Math.ceil(all.length / NEIGHBORS_PER_PAGE))
  const page = center?.id === centerId ? Math.max(0, Math.min(requestedPage, pageCount - 1)) : 0
  const start = page * NEIGHBORS_PER_PAGE
  return { center, neighbors: all.slice(start, start + NEIGHBORS_PER_PAGE), page, pageCount }
}

const nodeTypes = {
  turn: '对话', artifact: '文件', note: '便签', draft: '方案',
  exploration_ref: '探索', priestess_note: '边注', branch_start: '分支',
}

function canvasEntry(node: LayoutNode) {
  const { graphNode: turn, explorationMeta: exploration, priestessMeta: margin } = node
  if (margin?.locked || (node.nodeKind === 'priestess_note' && !margin)) return null
  const type = nodeTypes[node.nodeKind as keyof typeof nodeTypes] ?? '节点'
  const branch = turn ? `${turn.branchId} · #${turn.userSeq}` : node.branchId
  let title = turn?.userPreview || node.title
  let preview = turn?.answerPreview || exploration?.summary || exploration?.angle || node.draftMeta?.approach || margin?.content
  if (node.nodeKind === 'artifact' || node.nodeKind === 'note') {
    try {
      const data = JSON.parse(node.bodyJson || '{}')
      if (node.nodeKind === 'artifact' && typeof data?.artifactPath === 'string') title = data.artifactPath
      preview = [data?.excerpt, data?.text, data?.snippet].find(value => typeof value === 'string')
    } catch { /* Never index an unparsed payload. */ }
  }
  const fields = [title, node.title, preview, branch].filter(Boolean)
  return { node, type, title: title || branch || type, preview: preview || branch, branch, search: fields.join('\n').toLowerCase() }
}

/** Search the already projected, visible layout, including unmounted cards. No body reads. */
export function indexCanvas(nodes: readonly LayoutNode[]) {
  return nodes.map(canvasEntry).filter(entry => entry !== null)
}

export function findCanvas(entries: ReturnType<typeof indexCanvas>, query: string) {
  const key = query.trim().toLowerCase()
  return key ? entries.filter(entry => entry.search.includes(key)) : entries
}

export function cameraForNode(node: LayoutNode, position: { x: number; y: number } | undefined, zoom: number): CameraState {
  const { x, y } = position ?? node
  return { x: x + node.w / 2, y: y + node.h / 2, zoom: Math.max(1, zoom) }
}

export function zoomAtPoint(camera: CameraState, zoom: number, dx: number, dy: number): CameraState {
  const delta = 1 / camera.zoom - 1 / zoom
  return { x: camera.x + dx * delta, y: camera.y + dy * delta, zoom }
}

export const OVERVIEW_CARD_HEIGHT = 54

/** Connect facing edges, using the same drag offsets and heights as the rendered cards. */
export function canvasEdgePath(
  from: LayoutNode, to: LayoutNode, positions: Record<string, { x: number; y: number }>, mode: 'overview' | 'detail',
  kind?: string,
) {
  const a = positions[from.nodeId] ?? from
  const b = positions[to.nodeId] ?? to
  const ah = mode === 'overview' ? OVERVIEW_CARD_HEIGHT : from.h
  const bh = mode === 'overview' ? OVERVIEW_CARD_HEIGHT : to.h
  // Route cross-lane edges through the gap above the destination. A long
  // return travels down the gutter, clear of intermediate turn cards.
  if ((kind === 'fork' || kind === 'synthesis') && b.y >= a.y + ah + 24 &&
      (a.x + from.w + 28 <= b.x || b.x + to.w + 28 <= a.x)) {
    const sign = b.x > a.x ? 1 : -1
    const x1 = sign > 0 ? a.x + from.w : a.x
    const y1 = a.y + ah / 2
    const x2 = b.x + to.w * (sign > 0 ? .26 : .74)
    const gutter = x1 + sign * 22
    const y2 = b.y - 18
    const bend = sign * 10
    return `M${x1} ${y1} H${gutter-bend} Q${gutter} ${y1} ${gutter} ${y1+10} V${y2-10} Q${gutter} ${y2} ${gutter+bend} ${y2} H${x2-bend} Q${x2} ${y2} ${x2} ${y2+10} V${b.y}`
  }
  if (a.x + from.w <= b.x || b.x + to.w <= a.x) {
    const forward = a.x < b.x
    const x1 = forward ? a.x + from.w : a.x
    const x2 = forward ? b.x : b.x + to.w
    const y1 = a.y + ah / 2
    const y2 = b.y + bh / 2
    const mid = (x1 + x2) / 2
    return `M${x1} ${y1} C${mid} ${y1},${mid} ${y2},${x2} ${y2}`
  }
  const x1 = a.x + from.w / 2
  const x2 = b.x + to.w / 2
  const y1 = a.y < b.y ? a.y + ah : a.y
  const y2 = a.y < b.y ? b.y : b.y + bh
  const mid = (y1 + y2) / 2
  return `M${x1} ${y1} C${x1} ${mid},${x2} ${mid},${x2} ${y2}`
}
