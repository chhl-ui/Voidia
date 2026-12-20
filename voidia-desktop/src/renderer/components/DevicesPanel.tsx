import type { JSX } from 'react'

const RISK_LABEL: Record<string, string> = { high: '高风险', medium: '中风险', low: '低风险' }
const STATUS_LABEL: Record<string, string> = { synced: '已同步', drifted: '已漂移', pending: '待同步', error: '异常', offline: '离线' }

function fmtAgo(ms: unknown): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const diff = Date.now() - n
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`
  return `${Math.floor(diff / 86400_000)} 天前`
}

function kvPairs(obj: unknown): Array<[string, string]> {
  if (!obj || typeof obj !== 'object') return []
  return Object.entries(obj as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)])
}

function DeviceCard({ dev }: { dev: any }): JSX.Element {
  const d = dev?.descriptor ?? {}
  const status = String(dev?.status ?? '')
  const driftFields: string[] = Array.isArray(dev?.driftFields) ? dev.driftFields : []
  const desired = kvPairs(dev?.desired)
  const observed = kvPairs(dev?.observed)
  const safe = kvPairs(d?.safeState)
  return (
    <article className={`box ${status === 'drifted' ? 'border-accent' : 'border-line'}`}>
      <div className="flex flex-wrap items-center gap-2 text-[12px] tracking-[0.06em]">
        <span className="text-ink-3">{String(d?.deviceId ?? '—')}</span>
        <span className="tag text-ink-2">{String(d?.kind ?? '—')}</span>
        <span className={`rounded-md px-1.5 py-0.5 bg-surface-2 ${d?.riskLevel === 'high' ? 'border-accent text-accent' : 'border-line-strong text-ink-2'}`}>{RISK_LABEL[String(d?.riskLevel ?? '')] ?? String(d?.riskLevel ?? '—')}</span>
        <span className={`rounded-md px-1.5 py-0.5 bg-surface-2 ${status === 'drifted' ? 'border-accent text-accent' : 'border-line-strong text-ink-2'}`}>{STATUS_LABEL[status] ?? (status || '—')}</span>
        <span className="text-ink-3">v{dev?.desiredVersion ?? '—'}</span>
        <span className="ml-auto text-ink-3">设定 {fmtAgo(dev?.desiredAtMs)} · 观测 {fmtAgo(dev?.observedAtMs)}</span>
      </div>
      <h3 className="mt-1 text-[15px] font-bold text-ink">{String(d?.name ?? d?.deviceId ?? '（未命名设备）')}</h3>

      {dev?.lastError ? <p className="mt-1 text-[14px] text-accent">{String(dev.lastError)}</p> : null}
      {driftFields.length > 0 ? (
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px]">
          <span className="text-ink-3">偏差</span>
          {driftFields.map((f) => <span key={f} className="border border-accent px-1.5 py-0.5 text-accent">{f}</span>)}
        </div>
      ) : null}

      <div className="mt-2 pairs">
        <div className="border border-line bg-surface-2 px-3 py-1.5">
          <div className="text-[12px] text-ink-3">目标状态</div>
          {desired.length === 0 ? <div className="text-[14px] text-ink-3">—</div> : (
            <dl className="mt-0.5 grid grid-cols-2 gap-x-3 text-[13px]">
              {desired.map(([k, v]) => (<div key={k} className="col-span-2 flex justify-between gap-3"><dt className="text-ink-3">{k}</dt><dd className="text-ink">{v}</dd></div>))}
            </dl>
          )}
        </div>
        <div className={`border px-3 py-1.5 ${driftFields.length > 0 ? 'border-accent bg-surface-2' : 'border-line bg-surface-2'}`}>
          <div className="text-[12px] text-ink-3">观测状态</div>
          {observed.length === 0 ? <div className="text-[14px] text-ink-3">—</div> : (
            <dl className="mt-0.5 grid grid-cols-2 gap-x-3 text-[13px]">
              {observed.map(([k, v]) => (<div key={k} className="col-span-2 flex justify-between gap-3"><dt className="text-ink-3">{k}</dt><dd className={driftFields.includes(k) ? 'text-accent' : 'text-ink'}>{v}</dd></div>))}
            </dl>
          )}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-0.5 text-[12px] text-ink-3">
        {safe.length > 0 ? <span>安全态 {safe.map(([k, v]) => `${k}=${v}`).join(' · ')}</span> : null}
        {Number.isFinite(Number(d?.reconcileTimeoutMs)) ? <span>对账超时 {Number(d.reconcileTimeoutMs)}ms</span> : null}
      </div>
    </article>
  )
}

/** 设备孪生面板（只读）：descriptor / desired / observed / driftFields / lastError。 */
export function DevicesPanel({ data }: { data: any }): JSX.Element {
  const loaded = data !== undefined && !data.__error
  const devices: any[] = loaded && Array.isArray(data?.devices) ? data.devices : []
  const drifted = devices.filter((d) => d?.status === 'drifted').length
  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-3">
        <span>共 <b className="text-ink">{loaded ? devices.length : '—'}</b> 台设备</span>
        <span>漂移 <b className={drifted > 0 ? 'text-accent' : 'text-ink'}>{loaded ? drifted : '—'}</b></span>
        <span className="ml-auto">只读视图</span>
      </div>
      {!loaded ? (
        <div className="empty">
          {data?.__error ? `设备查询失败：${String(data.__error.message ?? data.__error)}` : '正在读取设备孪生…'}
        </div>
      ) : devices.length === 0 ? (
        <div className="empty">当前没有登记设备。</div>
      ) : (
        <div className="stack">
          {devices.map((d, i) => <DeviceCard key={String(d?.descriptor?.deviceId ?? i)} dev={d} />)}
        </div>
      )}
    </div>
  )
}
