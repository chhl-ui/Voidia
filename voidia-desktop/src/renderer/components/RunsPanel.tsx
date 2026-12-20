import type { JSX } from 'react'
import { useHalftone } from '../lib/useHalftone'

function fmtAgo(ms: unknown): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const diff = Date.now() - n
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`
  return `${Math.floor(diff / 86400_000)} 天前`
}

function SessionRow({ s, current }: { s: any; current: boolean }): JSX.Element {
  const ht = useHalftone()
  return (
    <article {...ht.bind} className={`ht-zone border bg-surface px-4 py-2.5 ${current ? 'border-ink' : 'border-line'}`}>
      <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] tracking-[0.06em]">
        {s.live ? <span className="border border-accent px-1.5 py-0.5 text-accent">LIVE</span> : null}
        {current ? <span className="bg-ink px-1.5 py-0.5 text-surface">当前会话</span> : null}
        {s.synthetic ? <span className="border border-line-strong px-1.5 py-0.5 text-ink-2">子会话</span> : null}
        <span className="text-ink-3">{String(s.sessionId ?? '—')}</span>
        <span className="ml-auto text-ink-3">{Number.isFinite(Number(s.turnCount)) ? `${Number(s.turnCount)} 轮` : '—'} · {fmtAgo(s.lastModifiedMs)}</span>
      </div>
      <h3 className="mt-1 truncate text-[14px] font-bold text-ink" title={String(s.title ?? '')}>{s.title || s.sessionId || '（未命名会话）'}</h3>
      {s.preview ? <p className="mt-0.5 line-clamp-1 text-[12px] text-ink-2">{String(s.preview)}</p> : null}
    </article>
  )
}

/** 运行面板（只读）：会话列表。探索运行与后台作业在「探索」面板。 */
export function RunsPanel({ data }: { data: any }): JSX.Element {
  const loaded = data !== undefined && !data.__error
  const sessions: any[] = loaded && Array.isArray(data?.sessions) ? data.sessions : []
  const currentId = data?.currentSessionId
  return (
    <div className="flex min-h-0 flex-col gap-2.5">
      <div className="flex items-baseline gap-2 border-b border-dashed border-line pb-1.5">
        <span className="text-[14px] font-bold text-ink">会话</span>
        <span className="font-mono text-[10px] tracking-[0.1em] text-ink-3">SESSIONS</span>
        <span className="ml-auto font-mono text-[10px] tabular-nums text-ink-3">{loaded ? `${sessions.length} 条` : '…'}</span>
      </div>
      {!loaded ? (
        <div className="border border-dashed border-line-strong bg-surface px-5 py-4 text-[12px] text-ink-3">
          {data?.__error ? `会话查询失败：${String(data.__error.message ?? data.__error)}` : '正在读取会话…'}
        </div>
      ) : sessions.length === 0 ? (
        <div className="border border-dashed border-line-strong bg-surface px-5 py-4 text-[12px] text-ink-3">当前没有会话记录。</div>
      ) : (
        <div className="flex flex-col gap-2">
          {sessions.map((s, i) => <SessionRow key={String(s?.sessionId ?? i)} s={s} current={!!s?.sessionId && s.sessionId === currentId} />)}
        </div>
      )}
    </div>
  )
}
