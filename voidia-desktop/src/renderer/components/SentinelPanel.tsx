import type { JSX } from 'react'
import { healthLabels } from '../lib/workspace'
import { Icon } from './Icon'

const METRICS: Array<{ key: string; label: string; pct?: boolean }> = [
  { key: 'cacheHitRate', label: '缓存命中率', pct: true },
  { key: 'cacheBaselineHitRate', label: '缓存命中基线', pct: true },
  { key: 'tier1Drifts', label: '一级记忆漂移' },
  { key: 'worldModelConflictRate', label: '世界模型冲突率', pct: true },
  { key: 'assemblyDropRate', label: '上下文丢弃率', pct: true },
  { key: 'proactiveIgnoreRate', label: '主动提醒忽略率', pct: true },
  { key: 'proactiveUnansweredStreak', label: '连续未回应次数' },
]


function fmtMetric(v: unknown, pct?: boolean): string {
  const n = Number(v)
  if (v === null || v === undefined || !Number.isFinite(n)) return '—'
  return pct ? `${(n * 100).toFixed(1)}%` : String(n)
}

function fmtTime(ms: unknown): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const d = new Date(n)
  const p = (x: number) => String(x).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function SentinelPanel({data}:{data:any}):JSX.Element {
  if (!data || data.__error) return <div className="empty">{data?.__error?.message || '正在读取系统健康状态…'}</div>
  const alerts = data.alerts ?? []
  return <div className="stack">
    <section className="box stack">
      <div className="section-head">
        <h2 className={'line '+(data.status==='healthy'?'text-accent':'danger')}><Icon name="sentinel"/>{healthLabels[data.status] || data.status || '未知'}</h2>
        <time>评估时间　{fmtTime(data.evaluatedAtMs)}</time>
      </div>
      <dl className="metrics">{METRICS.map(m=><div key={m.key}>
        <dt>{m.label}</dt><dd>{fmtMetric(data.metrics?.[m.key],m.pct)}</dd>
      </div>)}</dl>
    </section>
    <section className="box stack">
      <h2>告警 <small>{alerts.length}</small></h2>
      {!alerts.length && <p className="muted">当前没有告警。</p>}
      {alerts.map(a=><article key={a.id}>
        <h3 className="danger">{a.severity==='critical'?'严重':'提醒'}　{a.metric}</h3>
        <p>{a.diagnosis}</p>
        <span className="muted">当前值 {fmtMetric(a.current)}　基线 {fmtMetric(a.baseline)}　阈值 {fmtMetric(a.threshold)}</span>
      </article>)}
    </section>
  </div>
}
