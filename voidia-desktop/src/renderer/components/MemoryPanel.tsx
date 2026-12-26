import { useEffect, useState, type JSX } from 'react'
import type { MemorySubTab, Mutate, Preset } from '../lib/workspace'
import { Icon } from './Icon'
import { ProactivePanel, type ProactiveFeatureFlags } from './ProactivePanel'

const HIT_KIND: Record<string, string> = { fact: '事实', profile: '画像', summary: '摘要' }
const INTENT_STATUS: Record<string, string> = { pending: '待触发', fired: '已触发', cancelled: '已取消', expired: '已过期' }
const KB_STATUS_LABEL: Record<string, string> = {
  active: '现行',
  conflicted: '冲突',
  superseded: '已替代',
  retracted: '已撤回',
}

function fmtDay(v: unknown): string {
  const s = String(v ?? '')
  if (!s) return '—'
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : s
}

function fmtDateTime(ms: unknown): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const d = new Date(n)
  const p = (x: number) => String(x).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function SearchBox({ placeholder, value, onChange, onSubmit }: { placeholder: string; value: string; onChange: (v: string) => void; onSubmit: () => void }): JSX.Element {
  return (
    <form className="search" onSubmit={(e) => { e.preventDefault(); onSubmit() }}>
      <Icon name="search" size={16}/><input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
      />
      <button type="submit" className="link">检索</button>
    </form>
  )
}

function MemoryHit({ hit }: { hit: any }): JSX.Element {
  const status = String(hit?.status ?? (hit?.supersededBy ? 'superseded' : hit?.retiredAtMs ? 'retired' : 'active'))
  const muted = status === 'retired' || status === 'superseded'
  return (
    <article className={`box ${muted ? 'opacity-75' : ''}`} data-memory-status={status}>
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <span className="text-ink-3">{String(hit?.id ?? '—')}</span>
        <span className="border border-line-strong px-1.5 py-0.5 text-ink-2">{HIT_KIND[String(hit?.kind ?? '')] ?? String(hit?.kind ?? '—')}</span>
        {status === 'retired' && (
          <span className="syn-kb-badge superseded">已退役</span>
        )}
        {status === 'superseded' && (
          <span className="syn-kb-badge superseded">
            已被替代{hit?.supersededBy ? ` → ${String(hit.supersededBy)}` : ''}
          </span>
        )}
        <span className="ml-auto text-ink-3">{fmtDay(hit?.time)}</span>
      </div>
      <p className={`mt-1 text-[14px] ${muted ? 'line-through text-ink-3' : 'text-ink'}`}>{String(hit?.text ?? '—')}</p>
    </article>
  )
}

function KbStatusBadge({ status, replacementUri, weight }: { status?: string; replacementUri?: string | null; weight?: number }): JSX.Element {
  const st = status === 'conflicted' || status === 'superseded' || status === 'retracted' ? status : 'active'
  return (
    <span className={`syn-kb-badge ${st}`}>
      {KB_STATUS_LABEL[st]}
      {Number.isFinite(weight) && st !== 'active' ? ` (${Number(weight).toFixed(2)})` : ''}
      {replacementUri ? ` → ${replacementUri}` : ''}
    </span>
  )
}

/** 记忆与提醒枢纽（U4 合并：长期记忆 / 活知识库 / 意图 / 主动与边注）。 */
export function MemoryPanel({
  personal,
  data,
  initial,
  onSearch,
  tab: controlledTab,
  onTabChange,
  view = 'prts',
  mutate,
  busy = false,
  notify,
  featureFlags,
  onToggleFeatureFlag,
}: {
  personal?: React.ReactNode
  initial: Record<string, string>
  data: { memory?: any; kb?: any; intents?: any; proactive?: any }
  onSearch: (what: 'memory' | 'kb', query: string) => void
  tab?: MemorySubTab
  onTabChange?: (tab: MemorySubTab) => void
  view?: Preset
  mutate?: Mutate
  busy?: boolean
  notify?: (msg: string) => void
  featureFlags?: ProactiveFeatureFlags
  onToggleFeatureFlag?: (key: keyof ProactiveFeatureFlags, next: boolean) => void
}): JSX.Element {
  const [memQ, setMemQ] = useState(initial.memory || '')
  const [kbQ, setKbQ] = useState(initial.kb || '')
  const [localTab, setLocalTab] = useState<MemorySubTab>(controlledTab ?? 'memory')
  useEffect(() => {
    if (controlledTab) setLocalTab(controlledTab)
  }, [controlledTab])
  const tab = controlledTab ?? localTab
  const setTab = (next: MemorySubTab) => {
    setLocalTab(next)
    onTabChange?.(next)
  }

  const memory = data?.memory
  const kb = data?.kb
  const intentsData = data?.intents
  const memLoaded = memory !== undefined && !memory.__error
  const memHits: any[] = memLoaded && Array.isArray(memory.hits) ? memory.hits : []
  const kbLoaded = kb !== undefined && !kb.__error
  const kbHits: any[] = kbLoaded && Array.isArray(kb.hits) ? kb.hits : []
  const kbDocs: any[] = kbLoaded && Array.isArray(kb.docs) ? kb.docs : []
  const kbRelations: any[] = kbLoaded && Array.isArray(kb.relations) ? kb.relations : []
  const intentsLoaded = intentsData !== undefined && !intentsData.__error
  const intents: any[] = intentsLoaded && Array.isArray(intentsData.intents) ? intentsData.intents : []
  const hasProactiveDot = Boolean(data?.proactive?.pendingHint || data?.proactive?.silenceBudget?.focusSilent)

  return (
    <div className="stack">
      <div className="segments" role="tablist" aria-label="记忆与提醒子视图">
        {([
          ['memory', '长期记忆'],
          ['kb', '活知识库'],
          ['intents', '意图'],
          ['proactive', hasProactiveDot ? '主动与边注 ·' : '主动与边注'],
        ] as const).map(([key, name]) => (
          <button key={key} role="tab" aria-selected={tab === key} aria-pressed={tab === key} data-subtab={key} onClick={() => setTab(key)}>
            {name}
          </button>
        ))}
      </div>

      <section hidden={tab !== 'memory'} className="stack">
        {personal}
        <SearchBox placeholder="检索记忆" value={memQ} onChange={setMemQ} onSubmit={() => onSearch('memory', memQ)} />
        {!memLoaded ? (
          <div className="empty">
            {memory?.__error ? `记忆查询失败：${String(memory.__error.message ?? memory.__error)}` : '输入关键词，查找事实、画像和摘要。'}
          </div>
        ) : memHits.length === 0 ? (
          <div className="empty">没有记忆命中。</div>
        ) : (
          <div className="flex flex-col gap-2">{memHits.map((h, i) => <MemoryHit key={String(h?.id ?? i)} hit={h} />)}</div>
        )}
      </section>

      <section hidden={tab !== 'kb'} className="stack">
        <SearchBox placeholder="检索知识库" value={kbQ} onChange={setKbQ} onSubmit={() => onSearch('kb', kbQ)} />
        {!kbLoaded ? (
          <div className="empty">
            {kb?.__error ? `知识库查询失败：${String(kb.__error.message ?? kb.__error)}` : '正在读取知识库…'}
          </div>
        ) : kbHits.length > 0 ? (
          <div className="flex flex-col gap-2">
            {kbHits.map((h, i) => {
              const trust = String(h?.sourceTrust ?? '')
              const tags: string[] = Array.isArray(h?.tags) ? h.tags : []
              const st = String(h?.status ?? 'active')
              return (
                <article key={String(h?.chunkId ?? i)} className="border border-line bg-surface px-4 py-2.5" data-kb-status={st}>
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="text-ink-3">{String(h?.chunkId ?? '—')}</span>
                    <KbStatusBadge status={st} replacementUri={h?.replacementUri} weight={Number(h?.weight)} />
                    {trust ? <span className={`border px-1.5 py-0.5 ${trust === 'external' ? 'border-accent text-accent' : 'border-line-strong text-ink-2'}`}>{trust === 'external' ? '外部来源' : trust}</span> : null}
                    <span className="ml-auto text-ink-3">{Number.isFinite(Number(h?.score)) ? `score ${Number(h.score).toFixed(2)}` : ''}</span>
                  </div>
                  <h3 className={`mt-1 text-[14px] font-bold ${st === 'retracted' ? 'line-through text-ink-3' : 'text-ink'}`}>{String(h?.title ?? h?.docId ?? '（未命名文献）')}</h3>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[12px] text-ink-3">
                    {h?.uri ? <span>{String(h.uri)}</span> : null}
                    {h?.heading ? <span>{String(h.heading)}{h?.page !== null && h?.page !== undefined ? ` · p${String(h.page)}` : ''}</span> : null}
                    {tags.length > 0 ? <span>{tags.join(' / ')}</span> : null}
                    {Array.isArray(h?.conflictsWith) && h.conflictsWith.length > 0 ? <span className="text-[#92400e]">冲突对象：{h.conflictsWith.join(', ')}</span> : null}
                  </div>
                  {h?.snippet ? <p className="mt-1 text-[12px] text-ink-2">{String(h.snippet)}</p> : null}
                  {h?.citation ? <div className="mt-1 truncate text-[12px] text-ink-3" title={String(h.citation)}>{String(h.citation)}</div> : null}
                </article>
              )
            })}
          </div>
        ) : kb.query ? (
          <div className="empty">没有匹配的文献。</div>
        ) : (
          <div className="stack">
            <div className="text-[12px] text-ink-3">
              已收录 {kbDocs.length} 篇文献，共 {kb.totalChunks || 0} 个片段，关系边 {kbRelations.length} 条。
            </div>
            {kbDocs.length === 0 ? (
              <div className="empty">知识库暂无文献。</div>
            ) : (
              <div className="flex flex-col gap-2">
                {kbDocs.map((d, i) => {
                  const st = String(d?.status ?? 'active')
                  return (
                    <article key={String(d?.uri ?? i)} className="border border-line bg-surface px-4 py-2.5" data-kb-uri={String(d?.uri ?? '')} data-kb-status={st}>
                      <div className="flex flex-wrap items-center gap-2 text-[12px]">
                        <span className="text-ink-3">v{d?.version ?? 1}</span>
                        <KbStatusBadge status={st} replacementUri={d?.replacementUri} weight={Number(d?.weight)} />
                        <span className="ml-auto text-ink-3">{String(d?.uri ?? '')}</span>
                      </div>
                      <h3 className={`mt-1 text-[14px] font-bold ${st === 'retracted' ? 'line-through text-ink-3' : 'text-ink'}`}>{String(d?.title ?? d?.uri ?? '（未命名）')}</h3>
                      {Array.isArray(d?.conflictsWith) && d.conflictsWith.length > 0 && (
                        <div className="mt-1 text-[12px] text-[#92400e]">冲突：{d.conflictsWith.join(', ')}</div>
                      )}
                    </article>
                  )
                })}
              </div>
            )}
            {kbRelations.length > 0 && (
              <div className="box stack">
                <h3 className="text-[13px] font-bold">文献演进关系</h3>
                <div className="flex flex-col gap-1 text-[12px]">
                  {kbRelations.map((r, ri) => (
                    <div key={String(r?.relationId ?? ri)} className="flex flex-wrap items-center gap-2">
                      <span className={`syn-kb-badge ${r?.kind === 'retracts' ? 'retracted' : r?.kind === 'conflicts' ? 'conflicted' : 'superseded'}`}>
                        {String(r?.kind ?? '')}
                      </span>
                      <code>{String(r?.fromUri ?? '')}</code>
                      <span>→</span>
                      <code>{String(r?.toUri ?? '')}</code>
                      {r?.note ? <span className="text-ink-3">{String(r.note)}</span> : null}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      <section hidden={tab !== 'intents'} className="stack">
        {!intentsLoaded ? (
          <div className="empty">
            {intentsData?.__error ? `意图查询失败：${String(intentsData.__error.message ?? intentsData.__error)}` : '正在读取意图…'}
          </div>
        ) : intents.length === 0 ? (
          <div className="empty">当前没有登记意图。</div>
        ) : (
          <div className="flex flex-col gap-2">
            {intents.map((it, i) => {
              const status = String(it?.status ?? '')
              return (
                <article key={String(it?.intentId ?? i)} className="border border-line bg-surface px-4 py-2.5">
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="text-ink-3">{String(it?.intentId ?? '—')}</span>
                    <span className={`border px-1.5 py-0.5 ${status === 'pending' ? 'border-accent text-accent' : 'border-line-strong text-ink-2'}`}>{INTENT_STATUS[status] ?? (status || '—')}</span>
                    <span className="ml-auto text-ink-3">触发 {fmtDateTime(it?.fireAtMs)}</span>
                  </div>
                  <div className="mt-1 text-[13px] text-ink"><span className="text-[12px] text-ink-3">条件 </span>{String(it?.conditionRaw ?? '—')}</div>
                  <div className="mt-0.5 text-[12px] text-ink-2"><span className="text-[12px] text-ink-3">动作 </span>{String(it?.action ?? '—')}</div>
                </article>
              )
            })}
          </div>
        )}
      </section>

      <section hidden={tab !== 'proactive'} className="stack">
        <ProactivePanel
          data={data?.proactive}
          view={view}
          mutate={mutate}
          busy={busy}
          notify={notify}
          featureFlags={featureFlags}
          onToggleFeatureFlag={onToggleFeatureFlag}
        />
      </section>
    </div>
  )
}
