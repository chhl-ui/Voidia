import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import type { LayoutNode } from '../lib/canvasLayout'
import { branchLabel, OVERVIEW_CARD_HEIGHT } from '../lib/neuralView'
import { Icon } from './Icon'

export function parseNoteText(bodyJson: string | null): string {
  if (!bodyJson) return ''
  try {
    const parsed = JSON.parse(bodyJson) as Record<string, unknown>
    if (typeof parsed?.excerpt === 'string') return parsed.excerpt
    if (typeof parsed?.text === 'string') return parsed.text
    if (typeof parsed?.snippet === 'string') return parsed.snippet
    return bodyJson
  } catch {
    return bodyJson
  }
}

interface SynapseCardProps {
  node: LayoutNode
  x: number
  y: number
  selectionMode: 'overview' | 'detail'
  compact: boolean
  isSelected: boolean
  haloState: 'none' | 'active' | 'dim'
  hiddenCount: number
  origin?: LayoutNode
  expandable: boolean
  collapsed: boolean
  frozen: boolean
  wiredSource: boolean
  tone: string
  onPointerDown: (e: ReactPointerEvent, node: LayoutNode) => void
  onMouseEnter: (nodeId: string) => void
  onMouseLeave: (nodeId: string) => void
  onClick: (e: ReactMouseEvent, node: LayoutNode) => void
  onDoubleClick: (e: ReactMouseEvent, node: LayoutNode) => void
  onToggleCollapse: (nodeId: string) => void
}

export function SynapseCard({
  node,
  x,
  y,
  selectionMode,
  compact,
  isSelected,
  haloState,
  hiddenCount,
  origin,
  expandable,
  collapsed,
  frozen,
  wiredSource,
  tone,
  onPointerDown,
  onMouseEnter,
  onMouseLeave,
  onClick,
  onDoubleClick,
  onToggleCollapse,
}: SynapseCardProps) {
  const gn = node.graphNode
  const start = node.nodeKind === 'branch_start'
  const synthesis = gn?.synthesisMeta
  const label = gn ? `${branchLabel(gn.branchId)} · #${gn.userSeq}` : (node.title || node.nodeKind)

  return (
    <div
      className="syn-card"
      data-node-id={node.nodeId}
      data-node-kind={node.nodeKind}
      data-exp-kind={node.explorationMeta?.kind}
      data-draft-status={node.draftMeta?.status}
      data-priestess-locked={node.priestessMeta ? (node.priestessMeta.locked ? 'true' : 'false') : undefined}
      data-stale={node.lineage?.stale ? 'true' : 'false'}
      data-selected={isSelected ? 'true' : 'false'}
      data-frozen={frozen || undefined}
      data-synthesis={synthesis ? 'true' : undefined}
      data-lane={gn || start ? node.branchId : undefined}
      data-halo={haloState}
      style={{
        '--tone': synthesis ? '#80549f' : tone,
        left: x,
        top: y,
        width: node.w,
        height: selectionMode === 'overview' ? OVERVIEW_CARD_HEIGHT : node.h,
      } as CSSProperties}
      onPointerDown={(e) => onPointerDown(e, node)}
      onMouseEnter={() => onMouseEnter(node.nodeId)}
      onMouseLeave={() => onMouseLeave(node.nodeId)}
      onClick={(e) => onClick(e, node)}
      onDoubleClick={(e) => onDoubleClick(e, node)}
    >
      {selectionMode === 'overview' ? (
        <div className="syn-card-overview">
          {node.lineage?.stale ? '⚠ ' : ''}{frozen && '已冻结 · '}{synthesis && '合并 · '}{gn ? `#${gn.userSeq} ${gn.userPreview || gn.branchId}` : label}
        </div>
      ) : (
        <>
          <div className="syn-card-head">
            <Icon name={frozen ? 'freeze' : synthesis ? 'merge' : origin || start ? 'branch' : gn ? 'chat' : node.nodeKind === 'artifact' ? 'files' : node.explorationMeta ? 'branch' : node.priestessMeta ? 'book' : 'sticky'} size={15} />
            <b title={label}>{label}</b>
            {frozen && <span className="syn-badge">已冻结</span>}
            {(origin || synthesis) && <span className="syn-from truncate"
              title={synthesis ? `合并自 ${synthesis.sourceBranch}` : `分自 ${branchLabel(origin.branchId)} #${origin.graphNode?.userSeq}`}>
              {synthesis ? `合并自 ${branchLabel(synthesis.sourceBranch)}` : `分自 ${branchLabel(origin.branchId)} #${origin.graphNode?.userSeq}`}
            </span>}
            {node.lineage?.stale && (
              <span
                className="syn-badge stale"
                title={node.lineage.rootCauses.map((c) => c.detail || c.path || c.kind).join('；') || '上游证据已变更'}
              >
                STALE
              </span>
            )}
            {node.explorationMeta?.kind === 'tombstone' && <span className="syn-badge tomb">墓碑</span>}
            {node.draftMeta && (
              <span className={`syn-badge draft ${node.draftMeta.status}`}>
                {node.draftMeta.status === 'pending' ? 'DRAFT 待确认'
                  : node.draftMeta.status === 'expanded' ? '已展开'
                    : node.draftMeta.status === 'dismissed' ? '已驳回' : '已确认'}
              </span>
            )}
            {node.priestessMeta && (
              <span className="syn-badge priestess">
                {node.priestessMeta.locked ? '边注·已锁' : '边注·不改事实'}
              </span>
            )}
            {node.explorationMeta?.kind === 'branch' && node.explorationMeta.status && (
              <span className="syn-badge">{node.explorationMeta.status}</span>
            )}
            {gn && (gn.toolCount ?? 0) > 0 && (
              <span
                className={`syn-badge${(gn.toolFailedCount ?? 0) > 0 ? ' err' : ''}`}
                title={(gn.toolFailedCount ?? 0) > 0 ? `共调用 ${gn.toolCount} 次工具，其中 ${gn.toolFailedCount} 次失败` : `共调用 ${gn.toolCount} 次工具`}
              >
                工具 {gn.toolCount}{(gn.toolFailedCount ?? 0) > 0 ? ` · 失败 ${gn.toolFailedCount}` : ''}
              </span>
            )}
            {gn?.snapshotId && <span className="syn-badge">快照</span>}
            {node.sensitivity === 'local-only' && <span className="syn-badge local">仅本地</span>}
            {node.nodeKind === 'note' && (
              <span className={`syn-badge${wiredSource ? ' wired' : ''}`}>
                {wiredSource ? '已接入' : '仅私人'}
              </span>
            )}
            {gn && expandable && (
              <button
                type="button"
                className="syn-badge"
                title="折叠/展开子树"
                aria-expanded={!collapsed}
                onClick={(e) => {
                  e.stopPropagation()
                  onToggleCollapse(node.nodeId)
                }}
              >
                {hiddenCount > 0 ? `+${hiddenCount}` : '−'}
              </button>
            )}
          </div>
          <div className="syn-card-body">
            {start ? <div className="q">尚无消息，双击进入对话</div> : gn ? (
              <>
                <div className="q">{gn.userPreview || ''}</div>
                {!compact && !synthesis && <div className="a">{gn.answerPreview || (gn.status === 'running' || gn.status === 'active' ? '生成中…' : '')}</div>}
              </>
            ) : node.explorationMeta?.kind === 'tombstone' ? (
              <>
                {(node.explorationMeta.summaryLines ?? []).slice(0, 5).map((line, li) => (
                  <div key={li}>{line}</div>
                ))}
                {node.explorationMeta.falsificationCriterion && (
                  <div className="a" style={{ marginTop: 4 }}>证伪：{node.explorationMeta.falsificationCriterion}</div>
                )}
              </>
            ) : node.explorationMeta?.kind === 'branch' ? (
              <>
                <div className="q">{node.explorationMeta.angle || '—'}</div>
                {node.explorationMeta.summary && <div className="a">{node.explorationMeta.summary}</div>}
              </>
            ) : node.explorationMeta?.kind === 'team' ? (
              <div className="a">{node.explorationMeta.summary || node.explorationMeta.status}</div>
            ) : node.explorationMeta?.kind === 'blackboard' ? (
              <>
                {(node.explorationMeta.boardEntries ?? []).slice(-4).map((e, ei) => (
                  <div key={e.entryId ?? ei} style={{ fontSize: 11, marginBottom: 2 }}>
                    <span className="syn-badge" style={{ marginRight: 4 }}>{e.kind || 'entry'}</span>
                    {e.sourceTrust === 'external' && <span className="syn-badge local" style={{ marginRight: 4 }}>external</span>}
                    {e.title || e.content || '—'}
                  </div>
                ))}
              </>
            ) : node.draftMeta ? (
              <>
                <div className="q">{node.draftMeta.approach}</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, fontSize: 10, marginTop: 4 }}>
                  <span className={`syn-badge${node.draftMeta.risk === 'high' ? ' err' : ''}`}>风险 {node.draftMeta.risk}</span>
                  <span className="syn-badge">{node.draftMeta.forkMode === 'workspace-write' ? '写分叉' : '只读'}</span>
                  {node.draftMeta.estimatedCost && <span className="syn-badge">{node.draftMeta.estimatedCost}</span>}
                </div>
              </>
            ) : node.priestessMeta ? (
              node.priestessMeta.locked ? (
                <div className="a">{node.priestessMeta.hint}</div>
              ) : (
                <div className="a">{node.priestessMeta.content}</div>
              )
            ) : node.nodeKind === 'artifact' ? (
              <>
                {(() => {
                  try {
                    const p = JSON.parse(node.bodyJson || '{}')
                    return (
                      <>
                        <div className="q">{String(p.artifactPath ?? node.title ?? '')}{p.startLine ? `:${p.startLine}${p.endLine && p.endLine !== p.startLine ? `-${p.endLine}` : ''}` : ''}</div>
                        <div className="a">{String(p.excerpt ?? '').slice(0, 260)}</div>
                      </>
                    )
                  } catch {
                    return parseNoteText(node.bodyJson)
                  }
                })()}
              </>
            ) : (
              parseNoteText(node.bodyJson)
            )}
          </div>
        </>
      )}
    </div>
  )
}
