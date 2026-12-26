import { useState, type JSX } from 'react'
import type { DriftBlockState } from '../lib/useComms'

interface WorkspaceDriftCardProps {
  drift: DriftBlockState
  onResolve: (
    action: 'adopt-current' | 'spawn-worktree' | 'undo-to-base',
    opts?: { branchId?: string; reason?: string },
  ) => Promise<unknown>
  onRetry?: () => Promise<unknown> | void
  onDismiss: () => void
}

export function WorkspaceDriftCard({
  drift,
  onResolve,
  onRetry,
  onDismiss,
}: WorkspaceDriftCardProps): JSX.Element {
  const [busy, setBusy] = useState(false)
  const [statusMsg, setStatusMsg] = useState('')
  const [errMsg, setErrMsg] = useState('')
  const [resolved, setResolved] = useState(false)

  const { details } = drift
  const acts = details.availableActions

  const run = async (action: 'adopt-current' | 'spawn-worktree' | 'undo-to-base') => {
    if (busy) return
    setBusy(true)
    setErrMsg('')
    setStatusMsg('')
    try {
      const res: any = await onResolve(action, { branchId: drift.branchId })
      setResolved(true)
      setStatusMsg(typeof res?.message === 'string' ? res.message : '已处理磁盘漂移')
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="syn-drift-card"
      role="alert"
      aria-label="磁盘漂移三选一裁定"
      data-testid="workspace-drift-card"
    >
      <div className="syn-drift-head">
        <b>工作区磁盘漂移（分支：{drift.branchId}）</b>
        <button type="button" className="btn-xs" onClick={onDismiss}>关闭</button>
      </div>
      <div className="syn-drift-meta">
        <span>基线指纹：<code>{details.baseFingerprint.slice(0, 12)}</code></span>
        <span>→</span>
        <span>当前磁盘：<code>{details.currentFingerprint.slice(0, 12)}</code></span>
        {details.isGitRepo && (
          <span>· Worktree {details.activeWorktreeCount}/{details.maxWorktrees}</span>
        )}
      </div>
      <p className="syn-drift-desc">{drift.message}</p>

      {Array.isArray(drift.irreversibleActions) && drift.irreversibleActions.length > 0 && (
        <div className="syn-drift-irrev" role="alert">
          <b>以下外部不可逆动作阻止了静默回退（磁盘未改动）：</b>
          <ul>
            {drift.irreversibleActions.map((a: any, idx: number) => (
              <li key={idx}>
                step #{String(a?.stepNo ?? '?')} [{String(a?.toolName ?? 'tool')}] {String(a?.actionSummary ?? '')}
              </li>
            ))}
          </ul>
        </div>
      )}

      {!resolved ? (
        <div className="syn-drift-actions">
          <button
            type="button"
            className="btn-sm"
            disabled={busy}
            onClick={() => void run('adopt-current')}
          >
            1. 继承当前磁盘继续
          </button>
          <button
            type="button"
            className="btn-sm"
            disabled={busy || !acts.spawnWorktree.available}
            title={acts.spawnWorktree.reason || '从基线拉起独立 git worktree'}
            onClick={() => void run('spawn-worktree')}
          >
            2. 拉起独立 Git Worktree
          </button>
          <button
            type="button"
            className="btn-sm"
            disabled={busy || !acts.undoToBase.available}
            title={acts.undoToBase.reason || '经 M3-3 显式回退到基线快照'}
            onClick={() => void run('undo-to-base')}
          >
            3. M3-3 回退至基线快照
          </button>
        </div>
      ) : (
        <div className="syn-drift-actions">
          {drift.retryFromDraft && <span>研究资料仍在草稿中，请核对后从输入框发送。</span>}
          {onRetry && !drift.retryFromDraft && (
            <button
              type="button"
              className="btn-sm primary"
              onClick={() => {
                onDismiss()
                void onRetry()
              }}
            >
              重发原消息
            </button>
          )}
          <button type="button" className="btn-sm" onClick={onDismiss}>完成</button>
        </div>
      )}

      {!acts.spawnWorktree.available && acts.spawnWorktree.reason && (
        <div className="syn-drift-hint">选项 2 不可用：{acts.spawnWorktree.reason}</div>
      )}
      {!acts.undoToBase.available && acts.undoToBase.reason && (
        <div className="syn-drift-hint">选项 3 不可用：{acts.undoToBase.reason}</div>
      )}
      {statusMsg && <div className="syn-drift-ok">{statusMsg}</div>}
      {errMsg && <div className="syn-drift-err">{errMsg}</div>}
    </section>
  )
}
