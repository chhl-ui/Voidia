import type { CSSProperties, Dispatch, SetStateAction } from 'react'
import type { LayoutNode, computeActiveContextHalo } from '../lib/canvasLayout'
import { branchLabel, type LocatorOrigin } from '../lib/neuralView'
import type { SemanticTier } from '../lib/semanticZoom'
import { CanvasLocator } from './CanvasLocator'
import { Icon } from './Icon'
import { WorkspaceDriftCard } from './WorkspaceDriftCard'
import type { WhiteboardSynapseProps } from './WhiteboardPanel'

interface SynapseToolbarProps {
  workspaceKey: string
  sessionId?: string | null
  link: string
  branchId: string
  semanticTier: SemanticTier
  onSetSemanticTier: Dispatch<SetStateAction<SemanticTier>>
  enableMacroStarMap: boolean
  onSwitchToFreeboard?: () => void
  blocked: boolean
  selectedLayoutNode: LayoutNode | null
  selectedNodeId: string | null
  isStart: boolean
  branchSelected: boolean
  selectedBranch?: string
  onOpenArtifactMicro?: WhiteboardSynapseProps['onOpenArtifactMicro']
  onJumpToLinear: (branchId: string) => void
  atlas: ((opts: { tab: 'map' }) => void) | null
  visibleNodes: LayoutNode[]
  cardPositions: Record<string, { x: number; y: number }>
  camera: { x: number; y: number; zoom: number }
  locatorOrigin: LocatorOrigin | null
  onSetLocatorOrigin: (value: LocatorOrigin | null) => void
  onMoveCamera: (next: { x: number; y: number; zoom: number } | ((prev: { x: number; y: number; zoom: number }) => { x: number; y: number; zoom: number }), markTouched?: boolean) => void
  onSelectNode: (id: string | null) => void
  onRestoreLocator: (origin: LocatorOrigin) => void
  wireMode: { fromNodeId: string; kind: 'context-ref' | 'visual-only' } | null
  onSetWireMode: Dispatch<SetStateAction<{ fromNodeId: string; kind: 'context-ref' | 'visual-only' } | null>>
  onCreateNote: () => void
  draftOpen: boolean
  onToggleDraftOpen: () => void
  draftGoal: string
  onSetDraftGoal: (val: string) => void
  draftBusy: boolean
  onSubmitDraft: () => void
  onCloseDraft: () => void
  draftStatusMsg: string
  onClearDraftStatus: () => void
  activeFrozen: boolean
  focusedBranchId: string | null
  onExitFocusedBranch: () => void
  halo: ReturnType<typeof computeActiveContextHalo>
  readonlyBlocked?: string | null
  onUpgradeBranch?: WhiteboardSynapseProps['onUpgradeBranch']
  onClearReadonlyBlocked?: () => void
  driftBlock?: WhiteboardSynapseProps['driftBlock']
  frozenBranches: ReadonlySet<string>
  onResolveDrift?: WhiteboardSynapseProps['onResolveDrift']
  onDismissDrift?: WhiteboardSynapseProps['onDismissDrift']
  onRetryDrift?: WhiteboardSynapseProps['onRetryDrift']
  legacyCount: number
  onImportLegacy: () => void
  layoutError: string
  onNotify?: (msg: string) => void
  project?: string
  currentSession: any
  peerCount: number
  onOpenCompare: () => void
  branchLaneIds: string[]
  branchLanes: Map<string, { last: LayoutNode; count: number }>
  toneOf: (branchId: string) => string
  onNavigateTo: (node: LayoutNode) => void
  collapsedCount: number
  onExpandAll: () => void
  compact: boolean
  onToggleCompact: () => void
}

export function SynapseToolbar({
  workspaceKey,
  sessionId,
  link,
  branchId,
  semanticTier,
  onSetSemanticTier,
  enableMacroStarMap,
  onSwitchToFreeboard,
  blocked,
  selectedLayoutNode,
  selectedNodeId,
  isStart,
  branchSelected,
  selectedBranch,
  onOpenArtifactMicro,
  onJumpToLinear,
  atlas,
  visibleNodes,
  cardPositions,
  camera,
  locatorOrigin,
  onSetLocatorOrigin,
  onMoveCamera,
  onSelectNode,
  onRestoreLocator,
  wireMode,
  onSetWireMode,
  onCreateNote,
  draftOpen,
  onToggleDraftOpen,
  draftGoal,
  onSetDraftGoal,
  draftBusy,
  onSubmitDraft,
  onCloseDraft,
  draftStatusMsg,
  onClearDraftStatus,
  activeFrozen,
  focusedBranchId,
  onExitFocusedBranch,
  halo,
  readonlyBlocked,
  onUpgradeBranch,
  onClearReadonlyBlocked,
  driftBlock,
  frozenBranches,
  onResolveDrift,
  onDismissDrift,
  onRetryDrift,
  legacyCount,
  onImportLegacy,
  layoutError,
  onNotify,
  project,
  currentSession,
  peerCount,
  onOpenCompare,
  branchLaneIds,
  branchLanes,
  toneOf,
  onNavigateTo,
  collapsedCount,
  onExpandAll,
  compact,
  onToggleCompact,
}: SynapseToolbarProps) {
  return (
    <>
      <div className="syn-bar">
        {onSwitchToFreeboard && (
          <div className="wb-mode-toggle" role="group" aria-label="画布模式">
            <button type="button" aria-pressed={true}>神经画布</button>
            <button type="button" aria-pressed={false} onClick={onSwitchToFreeboard}>自由白板</button>
          </div>
        )}
        <div className="syn-tier-switch" role="group" aria-label="语义缩放层级">
          {enableMacroStarMap && (
            <button type="button" data-tier="macro" aria-pressed={semanticTier === 'macro'} onClick={() => onSetSemanticTier('macro')}>
              远景星图
            </button>
          )}
          <button type="button" data-tier="meso" aria-pressed={semanticTier === 'meso'} onClick={() => onSetSemanticTier('meso')}>
            中景画布
          </button>
          <button
            type="button"
            data-tier="micro"
            disabled={blocked && selectedLayoutNode?.nodeKind !== 'artifact'}
            aria-pressed={semanticTier === 'micro'}
            onClick={() => {
              if (selectedLayoutNode?.nodeKind === 'artifact' && onOpenArtifactMicro) {
                try {
                  const p = JSON.parse(selectedLayoutNode.bodyJson || '{}')
                  if (typeof p.artifactPath === 'string' && p.artifactPath) {
                    onOpenArtifactMicro({
                      relPath: p.artifactPath,
                      nodeId: selectedLayoutNode.nodeId,
                      ...(typeof p.startLine === 'number' ? { startLine: p.startLine } : {}),
                      ...(typeof p.endLine === 'number' ? { endLine: p.endLine } : {}),
                    })
                    return
                  }
                } catch { /* fallback to branch focus */ }
              }
              onSetSemanticTier('micro')
              onJumpToLinear(branchSelected && selectedBranch ? selectedBranch : branchId)
            }}
          >
            近景专注
          </button>
          {atlas && <button type="button" data-at-canvas onClick={() => atlas({ tab: 'map' })} title="跨项目知识网络">全局图谱</button>}
        </div>
        <CanvasLocator key={JSON.stringify([workspaceKey, sessionId])} visible={semanticTier === 'meso'} wiring={!!wireMode}
          nodes={visibleNodes} positions={cardPositions} camera={camera} selectedId={selectedNodeId}
          origin={locatorOrigin} setOrigin={onSetLocatorOrigin} move={onMoveCamera} select={onSelectNode}
          restore={onRestoreLocator} />
        <div className="syn-draw-tools" role="group" aria-label="节点与连线">
          <button type="button" className="btn-sm" onClick={onCreateNote}>新建便签</button>
          <button
            type="button"
            className="btn-sm"
            aria-pressed={draftOpen}
            disabled={!sessionId || link !== 'up' || activeFrozen}
            onClick={onToggleDraftOpen}
          >
            起草方案
          </button>
          <button
            type="button"
            className="btn-sm"
            aria-pressed={wireMode?.kind === 'context-ref'}
            disabled={!selectedLayoutNode || isStart || selectedLayoutNode?.nodeKind === 'priestess_note'}
            title={selectedLayoutNode?.nodeKind === 'priestess_note' ? '普瑞赛斯边注不得连入事实推理上下文' : undefined}
            onClick={() => selectedNodeId && onSetWireMode((m) => m ? null : { fromNodeId: selectedNodeId, kind: 'context-ref' })}
          >
            {wireMode?.kind === 'context-ref' ? '点击目标卡完成引用连线' : '连入上下文'}
          </button>
          <button
            type="button"
            className="btn-sm"
            aria-pressed={wireMode?.kind === 'visual-only'}
            disabled={!selectedLayoutNode || isStart}
            onClick={() => selectedNodeId && onSetWireMode((m) => m ? null : { fromNodeId: selectedNodeId, kind: 'visual-only' })}
          >
            视觉连线
          </button>
        </div>
        {activeFrozen && <span className="syn-badge" title="对话分支已在本机冻结">已冻结 · {branchLabel(branchId)}</span>}
        {focusedBranchId && (
          <button type="button" className="btn-sm" onClick={onExitFocusedBranch}>退出聚焦 ({focusedBranchId})</button>
        )}
        <div className="syn-token-bar" data-testid="syn-token-bar">
          <span>上下文 {halo.tokenBreakdown.total} tok</span>
          <span>· 连线 {halo.tokenBreakdown.wires}</span>
          <span>· 记忆 {halo.tokenBreakdown.memory}</span>
          {halo.droppedWireIds.size > 0 && (
            <span className="dropped">· 已裁切连线: {[...halo.droppedWireIds].join(', ')}</span>
          )}
        </div>
      </div>

      {!activeFrozen && readonlyBlocked && branchId !== 'main' && onUpgradeBranch && (
        <div className="syn-import-banner" role="alert">
          <span style={{ flex: 1 }}>{readonlyBlocked}</span>
          <button type="button" className="btn-sm" onClick={() => void onUpgradeBranch(branchId).catch((e) => onNotify?.(String(e)))}>升级为写分叉</button>
          <button type="button" className="btn-sm" onClick={() => void onUpgradeBranch(branchId, true).catch((e) => onNotify?.(String(e)))}>升级并建工作树</button>
          {onClearReadonlyBlocked && <button type="button" className="btn-xs" onClick={onClearReadonlyBlocked}>关闭</button>}
        </div>
      )}
      {driftBlock && !frozenBranches.has(driftBlock.branchId) && onResolveDrift && onDismissDrift && (
        <WorkspaceDriftCard
          drift={driftBlock}
          onResolve={onResolveDrift}
          onDismiss={onDismissDrift}
          onRetry={onRetryDrift}
        />
      )}

      {legacyCount > 0 && (
        <div className="syn-import-banner">
          <span>检测到旧自由白板（{legacyCount} 张），可一次性只读导入（不删除原 IndexedDB）。</span>
          <button type="button" className="btn-sm" onClick={onImportLegacy}>立即导入</button>
        </div>
      )}
      {layoutError && (
        <div className="syn-import-banner" role="alert">
          <span>画布存储错误（原文件已保留）：{layoutError}</span>
        </div>
      )}

      {draftOpen && (
        <form
          className="syn-import-banner"
          data-testid="syn-draft-form"
          onSubmit={(e) => {
            e.preventDefault()
            onSubmitDraft()
          }}
        >
          <span style={{ fontWeight: 600 }}>只读起草方案</span>
          <input
            value={draftGoal}
            onChange={(e) => onSetDraftGoal(e.target.value)}
            placeholder="描述目标，生成 2–4 张待确认虚线草案卡（不写盘）…"
            style={{ flex: 1, border: '1px solid var(--line)', padding: '3px 8px', background: 'white', borderRadius: 4 }}
          />
          <button type="submit" className="btn-sm" disabled={draftBusy || activeFrozen || !draftGoal.trim()}>
            {draftBusy ? '起草中…' : '生成草案卡'}
          </button>
          <button type="button" className="btn-sm" onClick={onCloseDraft}>取消</button>
        </form>
      )}
      {draftStatusMsg && (
        <div className="syn-import-banner" role="status">
          <span style={{ flex: 1 }}>{draftStatusMsg}</span>
          <button type="button" className="btn-xs" onClick={onClearDraftStatus}>关闭</button>
        </div>
      )}

      {semanticTier !== 'macro' && <div className="syn-branch-bar">
        <button type="button" className="syn-compare-trigger" aria-label="项目会话"
          title={project === undefined ? '当前会话未在活跃项目中' : `${project || '未分组'} · ${currentSession?.title || currentSession?.preview || '新会话'} · 对照项目会话`}
          disabled={!currentSession || project === undefined || !!wireMode} onClick={onOpenCompare}>
          <Icon name="projects" size={16} /><b className="truncate">{project || (project === '' ? '未分组' : '项目会话')}</b>
          {currentSession && <span className="syn-session-title truncate">{currentSession.title || currentSession.preview || '新会话'}</span>}
          <span>{project === undefined ? '' : `${peerCount + 1} 会话`}</span><Icon name="split" size={14} />
        </button>
        <div className="syn-branch-list" role="group" aria-label="定位分支">
          {branchLaneIds.map((id) => {
            const info = branchLanes.get(id)
            if (!info) return null
            return <button key={id} type="button" disabled={!!wireMode}
              style={{ '--tone': toneOf(id) } as CSSProperties} aria-pressed={(branchSelected ? selectedBranch : branchId) === id}
              title={`定位到${branchLabel(id)}的末端${branchId === id ? ' · 当前对话' : ''}${frozenBranches.has(id) ? ' · 已冻结' : ''}`}
              onClick={() => onNavigateTo(info.last)}>
              {frozenBranches.has(id) ? <Icon name="freeze" size={14} /> : <i />}
              <b className="truncate">{branchLabel(id)}</b><span>{info.count || '新'}</span>
            </button>
          })}
        </div>
        {collapsedCount > 0 && <button type="button" disabled={!!wireMode} onClick={onExpandAll}>全部展开</button>}
        <button type="button" aria-label="紧凑布局" aria-pressed={compact} className="syn-density"
          title="紧凑布局只显示问题，选中可查看完整回答" onClick={onToggleCompact}>
          <Icon name="list" size={15} />紧凑
        </button>
      </div>}
    </>
  )
}
