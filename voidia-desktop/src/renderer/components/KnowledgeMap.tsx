import { useMemo, useState } from 'react'
import { knowledgeNeighborhood } from '../lib/neuralView'
import type { StarMapKbEdge, StarMapKbNode } from '../lib/semanticZoom'
import { Icon } from './Icon'

const statusText = { active: '现行', conflicted: '冲突', superseded: '已替代', retracted: '已撤回' }
const relationText = {
  supersedes: ['替代', '被替代'], retracts: ['撤回', '被撤回'], conflicts: ['冲突', '冲突'],
}

// Coordinates are percentages shared by the SVG links and keyboard-accessible HTML nodes.
const positions = [
  [],
  [[50, 83]],
  [[23, 18], [77, 82]],
  [[23, 18], [77, 18], [50, 83]],
  [[23, 18], [77, 18], [23, 82], [77, 82]],
]

function KnowledgeOrbit({ graph, select }: {
  graph: ReturnType<typeof knowledgeNeighborhood>
  select: (id: string) => void
}) {
  const { center, neighbors } = graph
  const points = positions[neighbors.length]
  return (
    <div className="syn-orbit" role="group" aria-label="知识节点与直接关系">
      <svg aria-hidden="true" viewBox="0 0 440 300" preserveAspectRatio="none">
        {neighbors.map(({ node, edges }, i) => {
          const dx = (points[i][0] - 50) * 4.4
          const dy = (points[i][1] - 50) * 3
          const length = Math.hypot(dx, dy)
          const angle = Math.atan2(dy, dx) * 180 / Math.PI
          return (
            <g key={node.id} transform={`translate(220 150) rotate(${angle})`}>
              {edges.map((edge, j) => {
                const offset = (j - (edges.length - 1) / 2) * 22
                return (
                  <g key={edge.id} data-kb-edge-kind={edge.kind}>
                    <path d={`M0 0 Q${length / 2} ${offset} ${length} 0`} fill="none" stroke="currentColor"
                      strokeWidth="1.8" strokeDasharray={edge.kind === 'conflicts' ? '5 4' : undefined} />
                    {edge.kind !== 'conflicts' && (
                      <path d="M-5 -4 L5 0 L-5 4 Z" fill="currentColor"
                        transform={`translate(${length / 2} ${offset / 2}) rotate(${edge.fromId === center.id ? 0 : 180})`} />
                    )}
                  </g>
                )
              })}
            </g>
          )
        })}
      </svg>
      {[center, ...neighbors.map(n => n.node)].map((node, i) => {
        const [x, y] = i === 0 ? [50, 50] : points[i - 1]
        return (
          <button key={node.id} type="button" className="syn-orbit-node" aria-pressed={i === 0}
            onClick={() => select(node.id)} data-kb-node-uri={node.uri} data-kb-node-status={node.status}
            style={{ left: x + '%', top: y + '%' }} title={node.title + '\n' + node.uri}>
            <span><i />{statusText[node.status]}</span>
            <b>{node.title}</b>
          </button>
        )
      })}
    </div>
  )
}

function Version({ node }: { node: StarMapKbNode }) {
  return (
    <div className="syn-kb-node-head">
      <span className={`syn-kb-badge ${node.status}`}>{statusText[node.status]}</span>
      <small>v{node.version} · 权重 {node.weight.toFixed(2)}</small>
    </div>
  )
}

export function KnowledgeMap({ nodes, edges }: { nodes: StarMapKbNode[]; edges: StarMapKbEdge[] }) {
  const [centerId, setCenterId] = useState<string | null>(null)
  const [pageIndex, setPageIndex] = useState(0)
  const [showList, setShowList] = useState(false)
  const graph = useMemo(() => knowledgeNeighborhood(nodes, edges, centerId, pageIndex), [nodes, edges, centerId, pageIndex])
  const { center, neighbors, page, pageCount } = graph
  const list = showList || (!edges.length && centerId === null)
  const select = (id: string) => {
    setCenterId(id)
    setPageIndex(0)
    setShowList(false)
  }
  return (
    <section className="syn-starmap-col syn-knowledge" aria-label="活知识库关系图">
      <header className="syn-knowledge-head">
        <h3><Icon name="nodes" size={16} />知识关系</h3>
        <small>{nodes.length} 篇 · {edges.length} 条关系</small>
        {center && (
          <div className="syn-tier-switch" role="group" aria-label="知识视图">
            <button type="button" aria-label="知识关系图" aria-pressed={!list} onClick={() => select(center.id)}>关系图</button>
            <button type="button" aria-label="知识列表" aria-pressed={list} onClick={() => setShowList(true)}>列表</button>
          </div>
        )}
      </header>
      {!center ? <div className="empty">当前筛选下没有知识条目</div> : list ? (
        <div className="syn-kb-grid">
          {nodes.map(node => (
            <button type="button" key={node.id} className={`syn-kb-node ${node.status}`}
              onClick={() => select(node.id)} data-kb-node-uri={node.uri} data-kb-node-status={node.status}>
              <Version node={node} />
              <b className={node.status === 'retracted' ? 'strike' : ''}>{node.title}</b>
              <code>{node.uri}</code>
            </button>
          ))}
        </div>
      ) : (
        <>
          {neighbors.length > 0 && <KnowledgeOrbit graph={graph} select={select} />}
          <div className="syn-kb-focus" aria-live="polite">
            <Version node={center} />
            <b>{center.title}</b>
            <code>{center.uri}</code>
            {center.replacementUri && <span>最终来源　{center.replacementUri}</span>}
            {center.conflictsWith.length > 0 && <span>冲突来源　{center.conflictsWith.join('、')}</span>}
          </div>
          <div className="syn-relation-list" data-testid="syn-kb-edges">
            <div className="syn-relation-heading">
              <b>直接关系</b>
              {pageCount > 1 && (
                <div>
                  <button type="button" disabled={page === 0} aria-label="上一组关系" onClick={() => setPageIndex(page - 1)}><Icon name="left" size={14}/></button>
                  {page + 1} / {pageCount}
                  <button type="button" disabled={page + 1 === pageCount} aria-label="下一组关系" onClick={() => setPageIndex(page + 1)}><Icon name="right" size={14}/></button>
                </div>
              )}
            </div>
            {!neighbors.length && <span>当前筛选下没有直接关系，可从列表切换条目。</span>}
            {neighbors.map(({ node, edges: links }) => links.map(edge => {
              const incoming = edge.toId === center.id
              const label = relationText[edge.kind][incoming ? 1 : 0]
              return (
                <button type="button" className="syn-relation" key={edge.id} data-kb-edge-kind={edge.kind}
                  onClick={() => select(node.id)} title={node.uri}>
                  <span>{label} {edge.kind === 'conflicts' ? '↔' : incoming ? '←' : '→'}</span>
                  <div><b>{node.title}</b>{edge.note && <small>{edge.note}</small>}</div>
                  <Icon name="right" size={15} />
                </button>
              )
            }))}
          </div>
        </>
      )}
    </section>
  )
}
