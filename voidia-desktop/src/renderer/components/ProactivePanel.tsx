import type { JSX } from 'react'
import type { Mutate, Preset } from '../lib/workspace'

const STATUS_LABEL: Record<string, string> = {
  hinted: '已提示',
  read: '已读',
  dismissed: '已忽略',
  resolved: '已处理',
  pending: '待触发',
  suppressed: '已抑制',
}

function fmtAgo(ms: unknown): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const diff = Date.now() - n
  if (diff < 0) return `+${Math.max(1, Math.round(-diff / 60_000))} 分钟`
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`
  return `${Math.floor(diff / 86400_000)} 天前`
}

function fmtSigned(v: unknown): string {
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  return (n > 0 ? '+' : '') + n.toFixed(2)
}

export interface ProactiveFeatureFlags {
  showPriestessNotes: boolean
  enableMacroStarMap: boolean
}

function NoteCard({
  note,
  unlockedContent,
  isPriestess,
  busy,
  onSwitchAndRead,
  onUnlock,
  onDismiss,
}: {
  note: any
  unlockedContent?: string
  isPriestess: boolean
  busy?: boolean
  onSwitchAndRead?: (noteId: string) => void
  onUnlock?: (noteId: string) => void
  onDismiss?: (noteId: string) => void
}): JSX.Element {
  const noteId = String(note?.noteId ?? '')
  const status = String(note?.status ?? '')
  const dismissed = status === 'dismissed'
  return (
    <article className="box" data-note-id={noteId} data-note-status={status}>
      <div className="flex flex-wrap items-center gap-2 text-[12px] tracking-[0.06em]">
        <span className="text-ink-3">{noteId || '—'}</span>
        <span className={`rounded-md px-1.5 py-0.5 bg-surface-2 ${status === 'hinted' ? 'border-accent text-accent' : 'border-line-strong text-ink-2'}`}>
          {STATUS_LABEL[status] ?? (status || '—')}
        </span>
        <span className="text-ink-3">{String(note?.triggerReason ?? '—')}</span>
        <span className="ml-auto tabular-nums text-ink-2">
          效价 {fmtSigned(note?.valence)} · 唤醒度 {Number.isFinite(Number(note?.arousal)) ? Number(note.arousal).toFixed(2) : '—'}
        </span>
      </div>
      {isPriestess && unlockedContent ? (
        <div className="mt-2 rounded-md border border-line bg-surface-2 px-3 py-2 text-[13px] text-ink" data-testid="priestess-note-body">
          <div className="mb-1 text-[11px] text-ink-3">表达边注 · 不改事实</div>
          <div>{unlockedContent}</div>
        </div>
      ) : !dismissed ? (
        <p className="mt-1.5 text-[12px] text-ink-3">
          {isPriestess ? '可点击「解锁阅读」查看普瑞赛斯留言正文。' : '正文已按方案 A 锁定，切换至普瑞赛斯后解锁。'}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-3">
        <span>创建 {fmtAgo(note?.createdAtMs)}</span>
        {note?.hintedAtMs ? <span>提示 {fmtAgo(note.hintedAtMs)}</span> : null}
        {note?.resolvedAtMs ? <span>处理 {fmtAgo(note.resolvedAtMs)}</span> : null}
        {!dismissed && (onSwitchAndRead || onUnlock || onDismiss) ? (
          <div className="ml-auto flex flex-wrap gap-2">
            {!isPriestess && onSwitchAndRead ? (
              <button type="button" className="btn" disabled={busy} onClick={() => onSwitchAndRead(noteId)}>
                切换至普瑞赛斯并查看
              </button>
            ) : null}
            {isPriestess && !unlockedContent && onUnlock ? (
              <button type="button" className="btn primary" disabled={busy} onClick={() => onUnlock(noteId)}>
                解锁阅读
              </button>
            ) : null}
            {onDismiss ? (
              <button type="button" className="btn" disabled={busy} onClick={() => onDismiss(noteId)}>
                忽略
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  )
}

/** 主动与边注面板（Stage 4 交互式）：静默预算开关 / 普瑞赛斯方案 A 留言处理 / 归来交接 / 独立功能开关。 */
export function ProactivePanel({
  data,
  view = 'voidia',
  mutate,
  busy = false,
  notify,
  featureFlags,
  onToggleFeatureFlag,
}: {
  data: any
  view?: Preset
  mutate?: Mutate
  busy?: boolean
  notify?: (msg: string) => void
  featureFlags?: ProactiveFeatureFlags
  onToggleFeatureFlag?: (key: keyof ProactiveFeatureFlags, next: boolean) => void
}): JSX.Element {
  const loaded = data !== undefined && !data.__error
  const budget = loaded && data?.silenceBudget && typeof data.silenceBudget === 'object' ? data.silenceBudget : null
  const hint = loaded && data?.pendingHint && typeof data.pendingHint === 'object' ? data.pendingHint : null
  const notes: any[] = loaded && Array.isArray(data?.notes) ? data.notes : []
  const handoff = loaded && data?.returnHandoff && typeof data.returnHandoff === 'object' ? data.returnHandoff : null
  const isPriestess = String(data?.activePersona ?? view).toLowerCase() === 'priestess'
  const unlockedById = new Map<string, string>()
  if (isPriestess && Array.isArray(data?.unlockedNotes)) {
    for (const u of data.unlockedNotes) {
      if (u && typeof u.noteId === 'string' && typeof u.content === 'string') {
        unlockedById.set(u.noteId, u.content)
      }
    }
  }

  const toggleFocusSilent = () => {
    if (!mutate || !budget) return
    const next = !budget.focusSilent
    mutate('silence.focus', { active: next }, (err) => {
      if (err) notify?.(err)
      else notify?.(next ? '已开启专注静默' : '已关闭专注静默')
    })
  }
  const switchAndRead = (noteId: string) => {
    if (!mutate) return
    mutate('persona.switch', { preset: 'priestess' }, (err) => {
      if (err) { notify?.(err); return }
      if (noteId) {
        mutate('note.read', { noteId }, (err2) => {
          if (err2) notify?.(err2)
          else notify?.('已切至普瑞赛斯并解锁留言')
        })
      }
    })
  }
  const unlockNote = (noteId: string) => {
    if (!mutate) return
    mutate('note.read', { noteId }, (err) => {
      if (err) notify?.(err)
      else notify?.('已解锁普瑞赛斯留言')
    })
  }
  const dismissNote = (noteId: string) => {
    if (!mutate) return
    mutate('note.dismiss', { noteId }, (err) => {
      if (err) notify?.(err)
      else notify?.('已忽略留言')
    })
  }

  return (
    <div className="flex min-h-0 flex-col gap-3.5">
      {!loaded ? (
        <div className="empty">
          {data?.__error ? `主动查询失败：${String(data.__error.message ?? data.__error)}` : '正在读取主动状态…'}
        </div>
      ) : (
        <>
          {budget && (
            <section className="box stack">
              <div className="section-head">
                <h2>提醒状态</h2>
                {mutate && (
                  <button
                    type="button"
                    className={budget.focusSilent ? 'btn primary' : 'btn'}
                    disabled={busy}
                    aria-pressed={!!budget.focusSilent}
                    onClick={toggleFocusSilent}
                  >
                    {budget.focusSilent ? '关闭专注静默' : '开启专注静默'}
                  </button>
                )}
              </div>
              <dl className="metrics">
                <div><dt>今日提醒</dt><dd>{budget.dayCount ?? '—'} / {budget.dailyCap ?? '—'}</dd></div>
                <div><dt>未回应</dt><dd>{budget.unanswered ?? '—'}</dd></div>
                <div><dt>专注静默</dt><dd>{budget.focusSilent ? '开启' : '关闭'}</dd></div>
                <div><dt>上次提醒</dt><dd>{fmtAgo(budget.lastFiredAtMs)}</dd></div>
                <div><dt>下次可提醒</dt><dd>{fmtAgo(budget.nextAllowedAtMs)}</dd></div>
              </dl>
            </section>
          )}

          {featureFlags && onToggleFeatureFlag && (
            <section className="box stack">
              <h2>画布增强开关（可独立回退）</h2>
              <div className="flex flex-wrap gap-4 text-[13px]">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={featureFlags.showPriestessNotes}
                    onChange={(e) => onToggleFeatureFlag('showPriestessNotes', e.target.checked)}
                  />
                  <span>画布普瑞赛斯边注</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={featureFlags.enableMacroStarMap}
                    onChange={(e) => onToggleFeatureFlag('enableMacroStarMap', e.target.checked)}
                  />
                  <span>远景星图模式</span>
                </label>
              </div>
            </section>
          )}

          {handoff && (
            <section className="box stack" data-testid="proactive-handoff-summary">
              <div className="section-head">
                <h2>归来交接摘要</h2>
                <span className="text-[12px] text-ink-3">
                  {handoff.isCrossDay ? '跨天归来' : '会话内'}{handoff.absenceLabel ? ` · ${handoff.absenceLabel}` : ''}
                </span>
              </div>
              <dl className="metrics">
                <div><dt>待办任务</dt><dd>{Array.isArray(handoff.openTasks) ? handoff.openTasks.length : 0}</dd></div>
                <div><dt>到期意图</dt><dd>{Array.isArray(handoff.dueIntents) ? handoff.dueIntents.length : 0}</dd></div>
                <div><dt>后台/探索</dt><dd>{Array.isArray(handoff.recentBgOrRuns) ? handoff.recentBgOrRuns.length : 0}</dd></div>
                <div><dt>知识告警</dt><dd>{(handoff.kbAlertCounts?.retracted ?? 0) + (handoff.kbAlertCounts?.conflicted ?? 0) + (handoff.kbAlertCounts?.superseded ?? 0)}</dd></div>
              </dl>
            </section>
          )}

          {hint ? (
            <section className="box" data-testid="proactive-pending-hint">
              <div className="flex flex-wrap items-center gap-2 text-[12px] text-accent">
                <span>待查看提示</span>
                <span className="text-ink-3">{String(hint.noteId ?? '—')} · {String(hint.triggerReason ?? '—')} · {fmtAgo(hint.createdAtMs)}</span>
              </div>
              <p className="mt-1 text-[13px] font-bold text-ink">{String(hint.hint ?? '—')}</p>
              {mutate && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {!isPriestess ? (
                    <button type="button" className="btn primary" disabled={busy} onClick={() => switchAndRead(String(hint.noteId ?? ''))}>
                      切换至普瑞赛斯并查看
                    </button>
                  ) : (
                    <button type="button" className="btn primary" disabled={busy} onClick={() => unlockNote(String(hint.noteId ?? ''))}>
                      解锁阅读
                    </button>
                  )}
                  <button type="button" className="btn" disabled={busy} onClick={() => dismissNote(String(hint.noteId ?? ''))}>
                    忽略
                  </button>
                </div>
              )}
            </section>
          ) : null}

          <section className="flex flex-col gap-2">
            <div className="flex items-baseline gap-2">
              <span className="text-[14px] font-bold text-ink">留言笔记</span>
              <span className="ml-auto text-[12px] tabular-nums text-ink-3">{notes.length} 条</span>
            </div>
            {notes.length === 0 ? (
              <div className="empty">当前没有留言笔记。</div>
            ) : notes.map((n, i) => (
              <NoteCard
                key={String(n?.noteId ?? i)}
                note={n}
                isPriestess={isPriestess}
                unlockedContent={unlockedById.get(String(n?.noteId ?? ''))}
                busy={busy}
                onSwitchAndRead={mutate ? switchAndRead : undefined}
                onUnlock={mutate ? unlockNote : undefined}
                onDismiss={mutate ? dismissNote : undefined}
              />
            ))}
          </section>
        </>
      )}
    </div>
  )
}
