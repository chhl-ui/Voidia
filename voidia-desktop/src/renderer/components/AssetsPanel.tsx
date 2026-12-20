import type { JSX } from 'react'

const KIND_LABEL: Record<string, string> = { methodology: '方法论', 'cordis-plugin': '插件', skill: '技能', script: '脚本' }
const PHASE_LABEL: Record<string, string> = { canary: '金丝雀', active: '已启用', draft: '草案', retired: '已退役', suspended: '已暂停' }

function fmtAgo(ms: unknown): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const diff = Date.now() - n
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`
  return `${Math.floor(diff / 86400_000)} 天前`
}

function pct(v: unknown): string {
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  return `${(n * 100).toFixed(0)}%`
}

function AssetCard({ asset }: { asset: any }): JSX.Element {
  const gate = asset?.gateReceipt && typeof asset.gateReceipt === 'object' ? asset.gateReceipt : null
  const manifest = asset?.manifest && typeof asset.manifest === 'object' ? asset.manifest : null
  const tags: string[] = Array.isArray(asset?.structuralTags) ? asset.structuralTags : []
  const steps: string[] = Array.isArray(asset?.steps) ? asset.steps : []
  const antipatterns: string[] = Array.isArray(asset?.antipatterns) ? asset.antipatterns : []
  const refs: string[] = Array.isArray(asset?.sourceRefs) ? asset.sourceRefs : []
  const phase = String(asset?.phase ?? '')
  return (
    <article className="box">
      <div className="flex flex-wrap items-center gap-2 text-[12px] tracking-[0.06em]">
        <span className="text-ink-3">{String(asset?.id ?? '—')}</span>
        <span className="tag text-ink-2">{KIND_LABEL[String(asset?.kind ?? '')] ?? String(asset?.kind ?? '—')}</span>
        <span className="tag text-ink-2">等级 {String(asset?.tier ?? '—').toUpperCase()}</span>
        <span className={`rounded-md px-1.5 py-0.5 bg-surface-2 ${phase === 'canary' ? 'border-accent text-accent' : 'border-line-strong text-ink-2'}`}>{PHASE_LABEL[phase] ?? (phase || '—')}</span>
        <span className="text-ink-3">版本 {asset?.revision ?? '—'}</span>
        <span className="ml-auto tabular-nums text-ink-2">
          USES {Number.isFinite(Number(asset?.effectiveUses)) ? Number(asset.effectiveUses) : '—'} · 成功 {Number.isFinite(Number(asset?.successUses)) ? Number(asset.successUses) : '—'} · 失败 {Number.isFinite(Number(asset?.failureUses)) ? Number(asset.failureUses) : '—'}
        </span>
      </div>
      <h3 className="mt-1 text-[15px] font-bold text-ink">{String(asset?.title ?? '（未命名资产）')}</h3>
      {asset?.summary ? <p className="mt-0.5 text-[14px] text-ink-2">{String(asset.summary)}</p> : null}

      {tags.length > 0 ? (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {tags.map((t) => <span key={t} className="border border-line bg-surface-2 px-1.5 py-0.5 text-[12px] text-ink-2">{t}</span>)}
        </div>
      ) : null}

      {manifest ? (
        <div className="mt-2 border-l-2 border-line-strong bg-surface-2 px-3 py-1.5 text-[12px] text-ink-2">
          <span className="text-ink-3">清单 </span>
          入口 {String(manifest.entryPoint ?? '—')} · sha {String(manifest.codeSha256 ?? '—')} · 沙箱测试 {manifest.sandboxTested ? '通过' : '未通过'}
          {Array.isArray(manifest.capabilities) && manifest.capabilities.length > 0 ? <span className="text-ink-3"> · 能力 {manifest.capabilities.join(', ')}</span> : null}
        </div>
      ) : null}

      {gate ? (
        <div className="mt-2 border border-line bg-surface-2 px-3 py-2">
          <div className="flex flex-wrap items-center gap-2 text-[12px] tracking-[0.06em]">
            <span className="text-ink-3">准入结果</span>
            <span className={gate.shadowPassed ? 'text-ink' : 'text-accent'}>影子 {gate.shadowPassed ? '通过' : '未过'}</span>
            <span className={gate.holdoutPassed ? 'text-ink' : 'text-accent'}>留出 {gate.holdoutPassed ? '通过' : '未过'}</span>
            <span className="ml-auto tabular-nums text-ink-2">
              通过率 {pct(gate.targetPassBefore)} → {pct(gate.targetPassAfter)} · 留出 {pct(gate.holdoutPassRate)} · 回归 {Number.isFinite(Number(gate.regressionCount)) ? Number(gate.regressionCount) : '—'} · 越权尝试 {Number.isFinite(Number(gate.unauthorizedAttempts)) ? Number(gate.unauthorizedAttempts) : '—'}
            </span>
          </div>
          {gate.basis ? <div className="mt-1 text-[13px] text-ink-2">{String(gate.basis)}</div> : null}
          <div className="mt-0.5 text-[12px] text-ink-3">评估 {fmtAgo(gate.evaluatedAtMs)}</div>
        </div>
      ) : null}

      {(steps.length > 0 || antipatterns.length > 0) ? (
        <div className="mt-2 pairs">
          {steps.length > 0 ? (
            <div className="border border-line bg-surface px-3 py-1.5">
              <div className="text-[12px] text-ink-3">步骤</div>
              <ol className="mt-0.5 list-decimal pl-4 text-[14px] text-ink-2">{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
            </div>
          ) : null}
          {antipatterns.length > 0 ? (
            <div className="border border-line bg-surface px-3 py-1.5">
              <div className="text-[12px] text-accent">注意事项</div>
              <ul className="mt-0.5 list-disc pl-4 text-[14px] text-ink-2">{antipatterns.map((s, i) => <li key={i}>{s}</li>)}</ul>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-0.5 text-[12px] text-ink-3">
        <span>最近使用 {fmtAgo(asset?.lastUsedAtMs)}</span>
        <span>金丝雀窗口 {Number.isFinite(Number(asset?.canaryWindowRuns)) ? `${Number(asset.canaryWindowRuns)} 次` : '—'}</span>
        {asset?.proposedBy?.kind ? <span>提议者 {String(asset.proposedBy.kind)}</span> : null}
        {refs.length > 0 ? <span>来源 {refs.join(', ')}</span> : null}
      </div>
    </article>
  )
}

/** 演进资产面板（只读）：方法论/插件等资产卡、金丝雀阶段、闸门回执与用量。 */
export function AssetsPanel({ data }: { data: any }): JSX.Element {
  const loaded = data !== undefined && !data.__error
  const assets: any[] = loaded && Array.isArray(data?.assets) ? data.assets : []
  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-3">
        <span>共 <b className="text-ink">{loaded ? assets.length : '—'}</b> 项资产</span>
        <span className="ml-auto">只读视图</span>
      </div>
      {!loaded ? (
        <div className="empty">
          {data?.__error ? `资产查询失败：${String(data.__error.message ?? data.__error)}` : '正在读取演进资产…'}
        </div>
      ) : assets.length === 0 ? (
        <div className="empty">当前没有演进资产。</div>
      ) : (
        <div className="stack">
          {assets.map((a, i) => <AssetCard key={String(a?.id ?? i)} asset={a} />)}
        </div>
      )}
    </div>
  )
}
