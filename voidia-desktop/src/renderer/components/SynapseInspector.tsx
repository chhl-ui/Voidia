import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import type { LayoutNode, PersistedCanvasNode, SessionGraphLike } from '../lib/canvasLayout'
import { branchLabel, type turnLinks } from '../lib/neuralView'
import { BranchActions } from './BranchActions'
import { Icon } from './Icon'
import { parseNoteText } from './SynapseCard'
import type { WhiteboardSynapseProps } from './WhiteboardPanel'

interface SynapseInspectorProps {
  node: LayoutNode
  effectiveGraph: SessionGraphLike | null | undefined
  sessionId?: string | null
  workspaceKey: string
  branchId: string
  phase: string
  view: 'prts' | 'priestess'
  blocked: boolean
  wiring: boolean
  activeFrozen: boolean
  draftFrozen: boolean
  frozenBranches: ReadonlySet<string>
  setBranchFrozen: (branchId: string, frozen: boolean) => void
  focusedBranchId: string | null
  onSetFocusedBranchId: Dispatch<SetStateAction<string | null>>
  selectedBody: any
  links: ReturnType<typeof turnLinks>
  persistedNodes: PersistedCanvasNode[]
  evidenceTurn: any
  projectActions: any
  capture: any
  mutate?: WhiteboardSynapseProps['mutate']
  onClose: () => void
  onNavigateTo: (node: LayoutNode) => void
  onJumpToLinear: (branchId: string) => void
  onSteer: WhiteboardSynapseProps['onSteer']
  onFork: WhiteboardSynapseProps['onFork']
  onSynthesize: WhiteboardSynapseProps['onSynthesize']
  onNotify?: (msg: string) => void
  onReveal: (target: { nodeId?: string; branchId?: string }) => void
  onFocusNode: (node: LayoutNode) => void
  onStartContextWire: (fromNodeId: string) => void
  onUpgradeBranch?: WhiteboardSynapseProps['onUpgradeBranch']
  onCleanupWorktree?: WhiteboardSynapseProps['onCleanupWorktree']
  onPatchCanvas: (ops: any[]) => Promise<boolean>
  onClearCardPosition: (nodeId: string) => void
  onRefreshLayout: () => Promise<void>
  onRefreshExploreData: () => void
  onRefreshStage4Data: () => void
}

export function SynapseInspector({
  node,
  effectiveGraph,
  sessionId,
  workspaceKey,
  branchId,
  phase,
  view,
  blocked,
  wiring,
  activeFrozen,
  draftFrozen,
  frozenBranches,
  setBranchFrozen,
  focusedBranchId,
  onSetFocusedBranchId,
  selectedBody,
  links,
  persistedNodes,
  evidenceTurn,
  projectActions,
  capture,
  mutate,
  onClose,
  onNavigateTo,
  onJumpToLinear,
  onSteer,
  onFork,
  onSynthesize,
  onNotify,
  onReveal,
  onFocusNode,
  onStartContextWire,
  onUpgradeBranch,
  onCleanupWorktree,
  onPatchCanvas,
  onClearCardPosition,
  onRefreshLayout,
  onRefreshExploreData,
  onRefreshStage4Data,
}: SynapseInspectorProps) {
  const [steerText, setSteerText] = useState('')
  const [recomputeCmd, setRecomputeCmd] = useState('')
  const [recomputeBusy, setRecomputeBusy] = useState(false)
  const [recomputeResult, setRecomputeResult] = useState<any>(null)
  const [expSteerText, setExpSteerText] = useState('')
  const [promoteSrc, setPromoteSrc] = useState('')
  const [promoteDst, setPromoteDst] = useState('')
  const [expBusy, setExpBusy] = useState(false)

  useEffect(() => {
    setRecomputeResult(null)
    setRecomputeCmd('')
    setExpSteerText('')
    if (node.explorationMeta?.artifacts?.[0]) {
      setPromoteSrc(node.explorationMeta.artifacts[0].path)
      setPromoteDst(node.explorationMeta.artifacts[0].relPath ?? '')
    } else {
      setPromoteSrc('')
      setPromoteDst('')
    }
  }, [node.nodeId])

  const selectedNodeId = node.nodeId
  const isStart = node.nodeKind === 'branch_start'
  const branchSelected = !!node.graphNode || isStart
  const selectedBranch = node.branchId
  const selectedMeta = branchSelected ? effectiveGraph?.branches?.find((b) => b.branchId === selectedBranch) : null

  return (
    <aside className="syn-inspector" aria-label="节点检查器">
      <div className="syn-inspector-head">
        {branchSelected && <Icon name={node.graphNode?.synthesisMeta ? 'merge' : 'branch'} size={16} />}
        <b>{node.graphNode ? `${branchLabel(selectedBranch)} · #${node.graphNode.userSeq}` : (node.title || node.nodeKind)}</b>
        <button type="button" onClick={onClose}>关闭</button>
      </div>
      <div className="syn-inspector-body" key={selectedNodeId}>
        {branchSelected && <>
          <div className="syn-branch-info">
            {evidenceTurn && <>
              <button type="button" className="link" aria-label="从节点记结论" onClick={() => projectActions.open({ tab: 'findings', source: evidenceTurn })}>记结论</button>
              <button type="button" className="link" aria-label="从节点对照分支" onClick={() => projectActions.open({ tab: 'decisions', source: evidenceTurn })}>对照分支</button>
              <button type="button" className="link" aria-label="从节点查看影响" onClick={() => projectActions.open({ tab: 'impact', focus: evidenceTurn })}>查看影响</button>
            </>}
            {capture && node.graphNode && <button type="button" className="link" aria-label="暂存节点"
              title="暂存节点的提问与回答预览" onClick={() => {
                const g = node.graphNode
                capture({ kind: 'node', title: branchLabel(g.branchId) + ' · #' + g.userSeq + ' 预览', text: [g.userPreview, g.answerPreview].filter(Boolean).join('\n') })
              }}><Icon name="tray" size={14} />暂存</button>}
            <span>{selectedBranch === 'main' ? '主干' : selectedMeta?.forkMode === 'workspace-write' ? '写分叉' : '只读推演'}</span>
            {selectedBranch === branchId && <span>当前对话</span>}
            {node.locked && <button type="button" className="link" onClick={() => void onPatchCanvas([{
              op: 'node.upsert', node: { nodeId: selectedNodeId, sessionId, branchId: selectedBranch, nodeKind: 'turn', locked: false },
            }]).then((ok) => {
              if (!ok) return
              onClearCardPosition(selectedNodeId)
              onReveal({ nodeId: selectedNodeId })
            })}>恢复自动布局</button>}
          </div>
          {links.length > 0 && <div className="syn-turn-links" role="group" aria-label="相邻节点">
            {links.map(({ label, node: target }) => <button type="button" key={label + target.nodeId} disabled={wiring}
              data-related={target.nodeId} onClick={() => onNavigateTo(target)} title={target.graphNode?.userPreview || target.title}>
              <span>{label}</span><b className="truncate">{branchLabel(target.branchId)}{target.graphNode && ` · #${target.graphNode.userSeq}`}</b>
              <Icon name="right" size={13} />
            </button>)}
          </div>}
          {selectedMeta && selectedBranch !== 'main' && !frozenBranches.has(selectedBranch) && (
            (selectedMeta.forkMode === 'readonly-think' && onUpgradeBranch) || (selectedMeta.worktreePath && onCleanupWorktree)
          ) && <details className="syn-branch-access">
            <summary>分支权限与工作树</summary>
            {selectedMeta.forkMode === 'readonly-think' && onUpgradeBranch &&
              <div className="syn-action-row">{[false, true].map((isolated) =>
                <button key={String(isolated)} type="button" disabled={blocked} onClick={() => {
                  void onUpgradeBranch(selectedBranch, isolated).then(() => onNotify?.(`已升级分支「${selectedBranch}」`)).catch((e) => onNotify?.(String(e)))
                }}>{isolated ? '升级并建工作树' : '升级为写分叉'}</button>
              )}</div>}
            {selectedMeta.worktreePath && onCleanupWorktree && <>
              <p>{selectedMeta.worktreePath}</p>
              <button type="button" className="link" disabled={blocked}
                onClick={() => void onCleanupWorktree(selectedBranch).then((r: any) => onNotify?.(r?.removed
                  ? `已回收工作树（改动 ${r.diff?.changedFiles?.length ?? 0} 个文件）`
                  : '无活跃工作树')).catch((e) => onNotify?.(String(e)))}>
                回收工作树
              </button>
            </>}
          </details>}
        </>}
        {isStart ? <p>已从上游回答分出，尚无消息。进入对话即可继续。</p>
          : node.graphNode?.kind === 'synthesis' ? <>
            <strong>合并结论</strong>
            <p>{selectedBody?.userText || node.graphNode.userPreview}</p>
          </> : node.graphNode ? (
          <>
            <p><strong>提问：</strong>{selectedBody?.userText ?? node.graphNode.userPreview ?? ''}</p>
            <p style={{ marginTop: 8 }}><strong>回答：</strong>{selectedBody?.answerText || node.graphNode.answerPreview || '尚无回答'}</p>
            {Array.isArray(selectedBody?.process) && selectedBody.process.length > 0 && (
              <details style={{ marginTop: 8 }}>
                <summary>工具过程（{selectedBody.process.length}）</summary>
                {selectedBody.process.map((p: any, idx: number) => (
                  <div key={idx} style={{ fontSize: 11, marginTop: 4 }}>{p.name || p.tool}: {String(p.status || '')}</div>
                ))}
              </details>
            )}
          </>
        ) : node.explorationMeta ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div><strong>类型：</strong>{node.explorationMeta.kind} · {node.explorationMeta.status || '—'}</div>
            {node.explorationMeta.angle && <div><strong>角度：</strong>{node.explorationMeta.angle}</div>}
            {node.explorationMeta.summary && <div>{node.explorationMeta.summary}</div>}
            {(node.explorationMeta.summaryLines ?? []).slice(0, 5).map((l, i) => (
              <div key={i} style={{ borderLeft: '2px solid #d47b74', paddingLeft: 6 }}>{l}</div>
            ))}
            {node.explorationMeta.falsificationCriterion && (
              <div><strong>证伪条件：</strong>{node.explorationMeta.falsificationCriterion}</div>
            )}
            {node.explorationMeta.kind === 'tombstone' && (
              <button
                type="button"
                className="btn-sm"
                onClick={() => onStartContextWire(node.nodeId)}
              >
                连入上下文（保留负结果）
              </button>
            )}
            {Array.isArray(node.explorationMeta.boardEntries) && node.explorationMeta.boardEntries.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                <strong>共享黑板（{node.explorationMeta.boardEntries.length} 条）</strong>
                {node.explorationMeta.boardEntries.map((e, bi) => (
                  <div key={e.entryId ?? bi} style={{ border: '1px solid var(--line)', borderRadius: 4, padding: '4px 6px', fontSize: 11 }}>
                    <div>
                      <span className="syn-badge">#{e.seq ?? bi + 1} {e.kind || 'entry'}</span>
                      {e.sourceTrust === 'external' && <span className="syn-badge local" style={{ marginLeft: 4 }}>external</span>}
                      {e.branchId && <span style={{ marginLeft: 4, color: 'var(--ink-3)' }}>{e.branchId}</span>}
                    </div>
                    {e.title && <div style={{ fontWeight: 600, marginTop: 2 }}>{e.title}</div>}
                    {e.content && <div style={{ marginTop: 2 }}>{e.content}</div>}
                  </div>
                ))}
              </div>
            )}
            {mutate && node.explorationMeta.kind === 'branch' && node.explorationMeta.runId && node.explorationMeta.branchId && (
              <div className="syn-recompute-box">
                {['queued', 'running', 'pending'].includes(node.explorationMeta.status ?? '') && (
                  <>
                    <input
                      value={expSteerText}
                      onChange={(e) => setExpSteerText(e.target.value)}
                      placeholder="引导指令（Steer）…"
                      style={{ border: '1px solid var(--line)', padding: '2px 6px' }}
                    />
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn-sm"
                        disabled={expBusy || !expSteerText.trim()}
                        onClick={() => {
                          setExpBusy(true)
                          mutate('run.steer', {
                            runId: node.explorationMeta!.runId,
                            branchId: node.explorationMeta!.branchId,
                            instruction: expSteerText.trim(),
                          }, (err) => {
                            setExpBusy(false)
                            if (err) onNotify?.(err)
                            else { setExpSteerText(''); onNotify?.('已发送探索引导'); onRefreshExploreData() }
                          })
                        }}
                      >
                        Steer
                      </button>
                      <button
                        type="button"
                        className="btn-sm"
                        disabled={expBusy}
                        onClick={() => {
                          setExpBusy(true)
                          mutate('run.prune', {
                            runId: node.explorationMeta!.runId,
                            branchId: node.explorationMeta!.branchId,
                            reason: 'pruned from SynapseCanvas',
                          }, (err) => {
                            setExpBusy(false)
                            if (err) onNotify?.(err)
                            else { onNotify?.('已剪枝探索分支'); onRefreshExploreData() }
                          })
                        }}
                      >
                        Prune
                      </button>
                    </div>
                  </>
                )}
                {node.explorationMeta.status === 'completed' && (node.explorationMeta.artifacts?.length ?? 0) > 0 && (
                  <>
                    <input value={promoteSrc} onChange={(e) => setPromoteSrc(e.target.value)} placeholder="sourcePath" style={{ border: '1px solid var(--line)', padding: '2px 6px' }} />
                    <input value={promoteDst} onChange={(e) => setPromoteDst(e.target.value)} placeholder="destRelPath（可选）" style={{ border: '1px solid var(--line)', padding: '2px 6px' }} />
                    <button
                      type="button"
                      className="btn-sm"
                      disabled={expBusy || !promoteSrc.trim()}
                      onClick={() => {
                        setExpBusy(true)
                        mutate('run.promote', {
                          runId: node.explorationMeta!.runId,
                          branchId: node.explorationMeta!.branchId,
                          sourcePath: promoteSrc.trim(),
                          ...(promoteDst.trim() ? { destRelPath: promoteDst.trim() } : {}),
                        }, (err) => {
                          setExpBusy(false)
                          if (err) onNotify?.(err)
                          else { onNotify?.('已晋升探索产物'); onRefreshExploreData() }
                        })
                      }}
                    >
                      Promote 晋升产物
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        ) : (
          <>
            {node.draftMeta ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="syn-draft-inspector">
                <div><strong>状态：</strong>{node.draftMeta.status}</div>
                <div><strong>风险：</strong>{node.draftMeta.risk} · <strong>模式：</strong>{node.draftMeta.forkMode}</div>
                {draftFrozen && <p>请先解冻来源分支。</p>}
                {node.draftMeta.estimatedCost && <div><strong>估算：</strong>{node.draftMeta.estimatedCost}</div>}
                <div><strong>做法：</strong>{node.draftMeta.approach}</div>
                <pre style={{ margin: 0, padding: 6, border: '1px solid var(--line)', borderRadius: 4, fontSize: 11, whiteSpace: 'pre-wrap' }}>{node.draftMeta.prompt}</pre>
                {node.draftMeta.status === 'pending' && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                    <button
                      type="button"
                      className="btn-sm"
                      disabled={draftFrozen || blocked}
                      onClick={() => {
                        void window.voidia?.draftConfirm?.({
                          sessionId: sessionId || undefined,
                          workspaceKey,
                          nodeId: node.nodeId,
                          forkMode: 'readonly-think',
                        }).then((res) => {
                          if (!res?.ok) { onNotify?.(res?.error || '展开失败'); return }
                          onNotify?.(`已展开只读分支 ${res.data?.branchId ?? ''}`)
                          void onRefreshLayout()
                        })
                      }}
                    >
                      确认展开（只读）
                    </button>
                    <button
                      type="button"
                      className="btn-sm"
                      disabled={draftFrozen || blocked}
                      onClick={() => {
                        void window.voidia?.draftConfirm?.({
                          sessionId: sessionId || undefined,
                          workspaceKey,
                          nodeId: node.nodeId,
                          forkMode: 'workspace-write',
                        }).then((res) => {
                          if (!res?.ok) { onNotify?.(res?.error || '展开失败'); return }
                          onNotify?.(`已展开写分叉 ${res.data?.branchId ?? ''}`)
                          void onRefreshLayout()
                        })
                      }}
                    >
                      确认展开（写分叉）
                    </button>
                    <button
                      type="button"
                      className="btn-sm"
                      onClick={() => {
                        void window.voidia?.draftDismiss?.({
                          workspaceKey,
                          nodeId: node.nodeId,
                          reason: 'dismissed from SynapseCanvas',
                        }).then((res) => {
                          if (!res?.ok) { onNotify?.(res?.error || '驳回失败'); return }
                          onNotify?.('已驳回草案卡（零副作用）')
                          void onRefreshLayout()
                        })
                      }}
                    >
                      驳回
                    </button>
                  </div>
                )}
              </div>
            ) : node.priestessMeta ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="syn-priestess-inspector">
                <div className="syn-badge priestess">{node.priestessMeta.locked ? '方案 A 已锁定' : '表达边注 · 不改事实'}</div>
                <p>{node.priestessMeta.locked ? node.priestessMeta.hint : node.priestessMeta.content}</p>
                <small style={{ color: 'var(--ink-3)' }}>边注受 SilenceBudget 限流，且物理禁止连入事实推理上下文。</small>
                {mutate && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {node.priestessMeta.locked && view !== 'priestess' && (
                      <button
                        type="button"
                        className="btn-sm"
                        onClick={() => {
                          mutate('persona.switch', { preset: 'priestess' }, (err) => {
                            if (err) { onNotify?.(err); return }
                            mutate('note.read', { noteId: node.priestessMeta!.noteId }, (err2) => {
                              if (err2) onNotify?.(err2)
                              else { onNotify?.('已切至普瑞赛斯并解锁边注'); onRefreshStage4Data() }
                            })
                          })
                        }}
                      >
                        切人格解锁
                      </button>
                    )}
                    {node.priestessMeta.locked && view === 'priestess' && (
                      <button
                        type="button"
                        className="btn-sm"
                        onClick={() => {
                          mutate('note.read', { noteId: node.priestessMeta!.noteId }, (err) => {
                            if (err) onNotify?.(err)
                            else { onNotify?.('已解锁边注'); onRefreshStage4Data() }
                          })
                        }}
                      >
                        解锁阅读
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-sm"
                      onClick={() => {
                        mutate('note.dismiss', { noteId: node.priestessMeta!.noteId }, (err) => {
                          if (err) onNotify?.(err)
                          else { onNotify?.('已忽略边注'); onClose(); onRefreshStage4Data() }
                        })
                      }}
                    >
                      忽略
                    </button>
                  </div>
                )}
              </div>
            ) : node.nodeKind === 'artifact' ? (
              (() => {
                let parsed: Record<string, unknown> = {}
                try { parsed = JSON.parse(node.bodyJson || '{}') } catch { parsed = {} }
                const artPath = typeof parsed.artifactPath === 'string' ? parsed.artifactPath : (node.title || '')
                const lineTag = typeof parsed.startLine === 'number'
                  ? `:${parsed.startLine}${typeof parsed.endLine === 'number' && parsed.endLine !== parsed.startLine ? `-${parsed.endLine}` : ''}`
                  : ''
                const excerpt = typeof parsed.excerpt === 'string' ? parsed.excerpt : parseNoteText(node.bodyJson)
                return (
                  <div data-testid="syn-artifact-preview" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {artPath && <div style={{ fontSize: 11 }}><strong>文件：</strong><code>{artPath}{lineTag}</code></div>}
                    <pre style={{ margin: 0, padding: 8, border: '1px solid var(--line)', borderRadius: 6, background: '#f8fafc', fontSize: 11, maxHeight: 200, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{excerpt || '（无摘录）'}</pre>
                  </div>
                )
              })()
            ) : (
              <textarea
                key={node.nodeId}
                style={{ width: '100%', minHeight: 120, border: '1px solid var(--line)', padding: 6 }}
                defaultValue={parseNoteText(node.bodyJson)}
                onBlur={(e) => {
                  const nextText = e.target.value
                  void onPatchCanvas([{
                    op: 'node.upsert',
                    node: {
                      nodeId: node.nodeId,
                      sessionId: persistedNodes.find((n) => n.nodeId === selectedNodeId)?.sessionId ?? null,
                      branchId: node.branchId,
                      nodeKind: node.nodeKind,
                      title: nextText.split(/\r?\n/, 1)[0]?.slice(0, 80) || node.title || '便签',
                      bodyJson: JSON.stringify({ text: nextText }),
                    },
                  }])
                }}
              />
            )}
            {(node.nodeKind === 'artifact' || node.lineage?.stale) && (
              <div className="syn-recompute-box" data-testid="syn-recompute-drawer">
                <div>
                  <b>血缘状态：</b>
                  <span className={`syn-badge${node.lineage?.stale ? ' stale' : ''}`}>
                    {node.lineage?.freshness ?? 'unverified'}
                  </span>
                </div>
                {node.lineage?.artifactPath && (
                  <div style={{ fontSize: 11 }}>路径：<code>{node.lineage.artifactPath}</code></div>
                )}
                {node.lineage?.recordedSha256 && (
                  <div style={{ fontSize: 11, wordBreak: 'break-all' }}>
                    哈希：<code>{node.lineage.recordedSha256.slice(0, 12)}</code> → <code>{(node.lineage.currentSha256 ?? '—').slice(0, 12)}</code>
                  </div>
                )}
                {(node.lineage?.rootCauses?.length ?? 0) > 0 && (
                  <div style={{ fontSize: 11, color: '#92400e' }}>
                    根因：{node.lineage!.rootCauses.map((c) => c.detail || c.path || c.kind).join('；')}
                  </div>
                )}
                {node.lineage?.artifactPath && window.voidia?.lineageRecompute && (
                  <form
                    style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}
                    onSubmit={(e) => {
                      e.preventDefault()
                      const target = node.lineage?.artifactPath
                      if (!target || !recomputeCmd.trim() || recomputeBusy) return
                      setRecomputeBusy(true)
                      setRecomputeResult(null)
                      void window.voidia!.lineageRecompute({
                        target,
                        command: recomputeCmd.trim(),
                        keepIsolated: true,
                        ...(node.lineage?.taskId ? { taskId: node.lineage.taskId } : {}),
                      }).then((res) => {
                        if (!res.ok) setRecomputeResult({ ok: false, error: res.error || '隔离重算失败' })
                        else setRecomputeResult(res.data)
                      }).catch((err) => {
                        setRecomputeResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
                      }).finally(() => setRecomputeBusy(false))
                    }}
                  >
                    <label style={{ fontSize: 11 }}>隔离重算命令（仅由您显式填写并确认）：</label>
                    <input
                      value={recomputeCmd}
                      onChange={(e) => setRecomputeCmd(e.target.value)}
                      placeholder="例如：node recompute.js"
                      style={{ border: '1px solid var(--line)', padding: '3px 6px', fontSize: 11 }}
                    />
                    <button type="submit" className="btn-sm" disabled={recomputeBusy || !recomputeCmd.trim()}>
                      {recomputeBusy ? '正在隔离重算…' : '隔离重算并对比 Diff'}
                    </button>
                  </form>
                )}
                {recomputeResult && (
                  <div style={{ fontSize: 11, marginTop: 4 }}>
                    <div>
                      结果：{recomputeResult.ok ? '成功' : '失败'}
                      {' · '}主工作区未改动：{recomputeResult.mainWorkspaceUnchanged ? '是' : '否'}
                    </div>
                    {recomputeResult.oldSha256 && (
                      <div>SHA：<code>{String(recomputeResult.oldSha256).slice(0, 12)}</code> → <code>{String(recomputeResult.newSha256 ?? '—').slice(0, 12)}</code></div>
                    )}
                    {recomputeResult.isolatedDir && <div style={{ wordBreak: 'break-all' }}>隔离目录：<code>{recomputeResult.isolatedDir}</code></div>}
                    {recomputeResult.error && <div style={{ color: '#b3261e' }}>{recomputeResult.error}</div>}
                    {Array.isArray(recomputeResult.numericDiffs) && recomputeResult.numericDiffs.length > 0 && (
                      <table className="syn-diff-table">
                        <thead><tr><th>路径</th><th>旧值</th><th>新值</th><th>Δ</th></tr></thead>
                        <tbody>
                          {recomputeResult.numericDiffs.map((d: any, di: number) => (
                            <tr key={di}>
                              <td>{d.path}</td>
                              <td>{d.oldValue ?? '—'}</td>
                              <td>{d.newValue ?? '—'}</td>
                              <td>{d.delta ?? '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {branchSelected && (
        <div className="syn-inspector-actions">
          <BranchActions key={selectedNodeId} graph={effectiveGraph} node={node} busy={blocked}
            frozenBranches={frozenBranches} setBranchFrozen={setBranchFrozen}
            fork={onFork} merge={onSynthesize} notify={onNotify} reveal={onReveal}
            focused={focusedBranchId === selectedBranch}
            focus={() => {
              onSetFocusedBranchId(focusedBranchId === selectedBranch ? null : selectedBranch)
              onFocusNode(node)
            }}
            chat={() => onJumpToLinear(selectedBranch)} />
          {!activeFrozen && phase === 'running' && selectedBranch === branchId && (
            <form className="syn-action-row" onSubmit={(e) => {
              e.preventDefault()
              if (steerText.trim()) void onSteer(steerText.trim()).then(() => setSteerText('')).catch((err) => onNotify?.(String(err)))
            }}>
              <input value={steerText} onChange={(e) => setSteerText(e.target.value)} placeholder="运行中纠偏…" />
              <button type="submit">纠偏</button>
            </form>
          )}
        </div>
      )}
    </aside>
  )
}
