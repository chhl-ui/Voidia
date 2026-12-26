import type { Dispatch, SetStateAction } from 'react'
import type { StarMapFilter, computeStarMapLayout } from '../lib/semanticZoom'
import { KnowledgeMap } from './KnowledgeMap'

interface SynapseStarMapProps {
  starMap: ReturnType<typeof computeStarMapLayout>
  kbDocCount: number
  macroFilter: StarMapFilter
  onSetMacroFilter: Dispatch<SetStateAction<StarMapFilter>>
  handoff: any
  handoffOpen: boolean
  onToggleHandoff: () => void
  sessionId?: string | null
  onSelectClusterSession?: (sessionId: string) => void
  onEnterMeso: () => void
}

export function SynapseStarMap({
  starMap,
  kbDocCount,
  macroFilter,
  onSetMacroFilter,
  handoff,
  handoffOpen,
  onToggleHandoff,
  sessionId,
  onSelectClusterSession,
  onEnterMeso,
}: SynapseStarMapProps) {
  return (
    <div className="syn-starmap" data-testid="syn-macro-starmap">
      <div className="syn-starmap-head">
        <b>远景星图</b>
        <div className="syn-tier-switch" role="group" aria-label="知识库过滤">
          {([
            ['all', `全部 (${kbDocCount})`],
            ['alerts', `告警 (${starMap.alertCount})`],
            ['active', '仅现行'],
          ] as const).map(([key, label]) => (
            <button key={key} type="button" aria-pressed={macroFilter === key} onClick={() => onSetMacroFilter(key)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="syn-starmap-grid">
        <section className="syn-starmap-col" aria-label="课题群落">
          {handoff && (
            <section className="syn-handoff-island" data-testid="syn-handoff-island">
              <button type="button" className="syn-handoff-toggle" aria-expanded={handoffOpen}
                onClick={onToggleHandoff}>
                {handoff.isCrossDay ? '跨天归来交接' : '工作动态'}
                {handoff.absenceLabel ? ` · ${handoff.absenceLabel}` : ''}
                <span>{handoffOpen ? '−' : '+'}</span>
              </button>
              {handoffOpen && (
                <div className="syn-handoff-body">
                  <div>待办 {handoff.openTasks?.length ?? 0}　提醒 {handoff.dueIntents?.length ?? 0}　后台与探索 {handoff.recentBgOrRuns?.length ?? 0}</div>
                  {handoff.openTasks?.map((t: any) => <div key={t.id}>{t.title}</div>)}
                  {handoff.dueIntents?.map((i: any) => <div key={i.intentId}>
                    <time>{new Date(i.fireAtMs).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>　{i.action}
                  </div>)}
                  <small>撤回 {handoff.kbAlertCounts?.retracted ?? 0} / 冲突 {handoff.kbAlertCounts?.conflicted ?? 0} / 替代 {handoff.kbAlertCounts?.superseded ?? 0}</small>
                  {handoff.pendingPriestessHint && <div>{handoff.pendingPriestessHint.hint}</div>}
                </div>
              )}
            </section>
          )}
          <h3>最近会话 · {starMap.clusters.length}</h3>
          {starMap.clusters.length === 0 ? (
            <div className="empty">暂无会话群落</div>
          ) : starMap.clusters.map((cl) => (
            <button
              key={cl.id}
              type="button"
              className="syn-cluster-card"
              data-cluster-session={cl.sessionId}
              aria-current={cl.sessionId === sessionId || undefined}
              disabled={cl.sessionId !== sessionId && !onSelectClusterSession}
              onClick={() => {
                if (cl.sessionId !== sessionId) onSelectClusterSession?.(cl.sessionId)
                else onEnterMeso()
              }}
            >
              <b>{cl.label}</b>
              <div className="syn-cluster-meta">
                {cl.sessionId === sessionId && <span>当前会话</span>}
                {cl.openTaskCount > 0 && <span>待办 {cl.openTaskCount}</span>}
                {cl.blockedCount > 0 && <span className="syn-badge tomb">阻塞 {cl.blockedCount}</span>}
                {cl.activeRunCount > 0 && <span className="syn-badge wired">探索 {cl.activeRunCount}</span>}
              </div>
            </button>
          ))}
        </section>
        <KnowledgeMap key={macroFilter} nodes={starMap.kbNodes} edges={starMap.kbEdges} />
      </div>
    </div>
  )
}
