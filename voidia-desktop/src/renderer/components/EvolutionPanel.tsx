import { useRef, useState } from 'react'
import type { Mutate } from '../lib/workspace'
import { AssetsPanel } from './AssetsPanel'
import { Icon } from './Icon'
import { PackagePanel, type InstalledPackage, type SharedServices } from './PackagePanel'
import { PolicyPanel } from './PolicyPanel'
import type { EffectivePolicyData } from '../lib/policy'

type Controls = { mutate: Mutate; busy: boolean }
type Builtin = {
  id: string
  title: string
  state: 'active' | 'disabled' | 'unavailable'
  enabledNextBoot: boolean
  tools: string[]
  reason?: string
}
const phases = { pending:'待审阅', restart:'重启后加载', loaded:'已加载', blocked:'未加载', retired:'已退役' }
type Extension = {
  assetId: string
  revision: number
  title: string
  pluginId: string
  toolName: string
  state: keyof typeof phases
  description: string
  codeSha256: string
  capabilities: string[]
  version?: string
  apiVersion?: string
  manifest?: { parameters?: unknown }
  testSource?: string
  problem?: string
  sourcePreview: string
  testOutput: string
}
type HostBridge = {
  id: string
  title: string
  toolName: string
  state: 'active' | 'disabled' | 'unavailable'
  configFile: string
  allowRun?: boolean
  reason?: string
}
type Plugins = {
  packages?: InstalledPackage[]
  builtins?: Builtin[]
  hostBridges?: HostBridge[]
  managed?: { pending: Extension[]; active: Extension[]; retired: Extension[] }
  __error?: {message: string}
}

function Builtins({ items, hostBridges = [], busy, mutate }: Controls & {items: Builtin[]; hostBridges?: HostBridge[]}) {
  const [query, search] = useState('')
  const q = query.trim().toLowerCase()
  const visible = items.filter(p => [p.id,p.title,...p.tools].join(' ').toLowerCase().includes(q))
  const visibleBridges = hostBridges.filter(b => [b.id,b.title,b.toolName,b.configFile,b.reason ?? ''].join(' ').toLowerCase().includes(q))
  const loaded = items.filter(p => p.state === 'active')
  const loadedBridges = hostBridges.filter(b => b.state === 'active')
  return <section className="stack">
    <div className="toolbar">
      <h2>已加载 {loaded.length} / {items.length} <small>· {loaded.flatMap(p=>p.tools).length} 个工具{hostBridges.length ? ` · 宿主桥接 ${loadedBridges.length} / ${hostBridges.length}` : ''}</small></h2>
      <label className="search"><Icon name="search" size={16}/><input aria-label="搜索插件或工具" placeholder="搜索插件或工具" value={query} onChange={e=>search(e.target.value)}/></label>
    </div>
    <div className="box plugin-list">
      {visible.map(p=>{
        const pending = (p.state !== 'disabled') !== p.enabledNextBoot
        const action = pending ? '撤销' : p.enabledNextBoot ? '停用' : '启用'
        return <article className="plugin-row" key={p.id}>
          <div className="min-w-0 flex-1">
            <div className="line">
              <i className={'plugin-indicator '+p.state}/>
              <h3>{p.title}</h3>
              <small>{p.state === 'active' ? '已加载' : p.state === 'disabled' ? '已停用' : '不可用'}</small>
              {pending && <span className="plugin-tag">重启后{p.enabledNextBoot?'启用':'停用'}</span>}
            </div>
            {p.tools.length ? <details>
              <summary>{p.id} · {p.tools.length} 个工具</summary>
              <pre>{p.tools.join('\n')}</pre>
            </details> : <small>{p.id}{p.reason && ' · '+p.reason}</small>}
          </div>
          <button className="btn" disabled={busy} aria-label={action+p.title+(pending?'变更':'')}
            onClick={()=>mutate('plugins.toggle',{pluginId:p.id,enabled:!p.enabledNextBoot})}>
            {pending && <Icon name="undo" size={14}/>}{action}
          </button>
        </article>
      })}
      {!visible.length && !visibleBridges.length && <div className="py-6 text-center text-ink-3">没有匹配的插件</div>}
    </div>
    {visibleBridges.length > 0 && <>
      <div className="toolbar">
        <h3>宿主桥接 <small>· 由所有者配置文件单独控制（只读状态）</small></h3>
      </div>
      <div className="box plugin-list">
        {visibleBridges.map(b => <article className="plugin-row" key={b.id}>
          <div className="min-w-0 flex-1">
            <div className="line">
              <i className={'plugin-indicator '+b.state}/>
              <h3>{b.title}</h3>
              <small>{b.state === 'active' ? '已加载' : b.state === 'disabled' ? '未启用' : '不可用'}</small>
              {b.allowRun === true && <span className="plugin-tag">allowRun</span>}
            </div>
            <small>{b.toolName} · {b.configFile}{b.reason ? ' · '+b.reason : ''}</small>
          </div>
        </article>)}
      </div>
    </>}
    <small>开关只影响模型可用的工具。重启服务后生效，重启前可以撤销。</small>
  </section>
}

function ExtensionCard({ item, candidate, mutate, busy }: Controls & {item: Extension; candidate?: boolean}) {
  const [open, setOpen] = useState(false)
  const ref = {assetId:item.assetId, expectedRevision:item.revision}
  const title = item.title
  return <article className="box plugin-detail">
    <div className="line">
      <h3>{title}</h3>
      {item.version && <small>v{item.version}</small>}
      <span className="plugin-tag">{phases[item.state]}</span>
    </div>
    <p className="text-ink-2">{item.description}</p>
    <code>{item.toolName}</code>
    {item.problem && <p className="danger">{item.problem}</p>}
    <div className="line mt-3">
      <button className="link" aria-label={'审阅'+title} aria-expanded={open} onClick={()=>setOpen(!open)}>
        <Icon name={open?'down':'right'} size={15}/>{open?'收起详情':'审阅源码与测试'}
      </button>
      <div className="spacer"/>
      {item.state==='retired' && item.apiVersion && item.manifest && item.testSource && <button
        className="btn" disabled={busy} aria-label={'重新送审'+title} onClick={()=>mutate('plugins.stage',{
          manifest:item.manifest,indexTs:item.sourcePreview,indexTestTs:item.testSource,
        })}><Icon name="restore" size={15}/>重新送审</button>}
      {item.state!=='retired' && <button className="btn" disabled={busy} aria-label={(candidate?'拒绝':'停用')+title}
        onClick={()=>mutate('l3.disable',ref)}>{candidate?'拒绝':'停用'}</button>}
    </div>
    {open && <div className="plugin-review">
      <div>{item.pluginId} · API {item.apiVersion || '旧版'} · {item.capabilities.join(', ')}</div>
      <code>SHA-256 {item.codeSha256}</code>
      <h3>入口源码</h3><pre>{item.sourcePreview || '无法读取'}</pre>
      <details><summary>输入参数</summary><pre>{JSON.stringify(item.manifest?.parameters,null,2)}</pre></details>
      {item.testSource && <details><summary>测试源码</summary><pre>{item.testSource}</pre></details>}
      <details><summary>隔离测试输出</summary><pre>{item.testOutput || '暂无记录'}</pre></details>
      {item.state==='pending' && <div className="toolbar">
        <small>批准后重启服务加载，调用时仍需授权。</small>
        <button className="btn primary" disabled={busy} aria-label={'批准'+title} onClick={()=>mutate('l3.approve',ref)}>
          <Icon name="check" size={15}/>批准此版本
        </button>
      </div>}
    </div>}
  </article>
}

function Extensions({ managed, ...controls }: Controls & {managed: NonNullable<Plugins['managed']>}) {
  const {mutate,busy} = controls
  const file = useRef<HTMLInputElement>(null)
  const [draft, showDraft] = useState(false)
  const [error, setError] = useState('')
  async function stage(input: File) {
    setError('')
    try {
      if (input.size > 256*1024) throw Error('插件包超过 256 KiB')
      const bundle = JSON.parse(await input.text())
      if (!bundle?.manifest || typeof bundle.indexTs!=='string' || typeof bundle.indexTestTs!=='string') {
        throw Error('请选择包含 manifest、indexTs 和 indexTestTs 的 JSON 插件包')
      }
      mutate('plugins.stage', {manifest:bundle.manifest,indexTs:bundle.indexTs,indexTestTs:bundle.indexTestTs}, msg=>setError(msg || ''))
    } catch (e) { setError(e instanceof Error ? e.message : '无法读取插件包') }
  }
  return <section className="stack">
    <div className="toolbar">
      <h2>纯计算扩展</h2>
      <div className="line">
        <input type="file" accept=".json" hidden ref={file} onChange={e=>{
          const input = e.target.files?.[0]
          e.target.value = ''
          if (input) void stage(input)
        }}/>
        <button className="btn" disabled={busy} onClick={()=>file.current?.click()}><Icon name="upload" size={15}/>导入并测试</button>
        <button className="btn primary" disabled={busy} aria-expanded={draft} onClick={()=>showDraft(!draft)}><Icon name="plus" size={15}/>生成草案</button>
      </div>
    </div>
    <small>JSON 插件包在独立沙箱中测试，无法读取工作区或联网。通过后需逐个审批。</small>
    {draft && <form className="box stack" onSubmit={e=>{
      e.preventDefault()
      setError('')
      const values = Object.fromEntries(new FormData(e.currentTarget))
      mutate('l3.draft',{...values, capabilities:['compute']}, msg=>{
        setError(msg || '')
        if (!msg) showDraft(false)
      })
    }}>
      <label className="stack gap-1">插件标识<input name="pluginId" required pattern="[a-z0-9][a-z0-9\-]{2,40}" placeholder="sample-mean"/></label>
      <label className="stack gap-1">名称<input name="title" required maxLength={80} placeholder="样本均值"/></label>
      <label className="stack gap-1">计算需求<textarea name="specification" rows={3} required maxLength={3000} placeholder="描述输入、计算规则、输出和边界情况"/></label>
      <small>生成会调用已配置的模型，可能将上述需求发送到云端并产生费用。请勿填写敏感数据。</small>
      <div className="line"><button type="submit" className="btn primary" disabled={busy}>生成并测试</button>
        <button type="button" className="btn" disabled={busy} onClick={()=>showDraft(false)}>取消</button>
      </div>
    </form>}
    {busy && <small role="status">正在处理，请稍候…</small>}
    {error && <pre className="danger-box" role="alert">{error}</pre>}
    {managed.pending.map(item=><ExtensionCard key={item.assetId} item={item} candidate {...controls}/>)}
    {managed.active.map(item=><ExtensionCard key={item.assetId} item={item} {...controls}/>)}
    {!managed.pending.length && !managed.active.length && <div className="empty">暂无待审阅或已批准的扩展</div>}
    {!!managed.retired.length && <details><summary>已退役 · {managed.retired.length}</summary>
      {managed.retired.map(item=><ExtensionCard key={item.assetId} item={item} {...controls}/>)}
    </details>}
  </section>
}

export function EvolutionPanel({ plugins, assets, mcp, policy, grants, catalog, notify, ...controls }: Controls & {plugins?: Plugins; assets: unknown; mcp?:SharedServices; policy?: EffectivePolicyData; grants?: { grants?: Array<Record<string, unknown>> }; catalog?: { grouped?: Record<string, Array<Record<string, unknown>>>; total?: number; mode?: string }; notify?: (message: string) => void}) {
  const [panel, select] = useState('builtins')
  const count = plugins?.managed?.pending.length
  return <div className="stack">
    <div className="segments" aria-label="演进与插件">
      {Object.entries({policy:'权限与工具', builtins:'内置插件', packages:'组合插件', extensions:'扩展插件'+(count?' · '+count:''), assets:'演进资产'}).map(([key,label])=>
        <button data-panel={key} key={key} aria-pressed={key===panel} onClick={()=>select(key)}>{label}</button>)}
    </div>
    {panel==='policy' ? <PolicyPanel policy={policy} grants={grants as never} catalog={catalog as never} plugins={plugins as never} mcp={mcp} notify={notify} {...controls}/> :
      panel==='assets' ? <AssetsPanel data={assets}/> :
      !plugins?.builtins ? <div className="empty">{plugins?.__error?.message || '正在读取插件…'}</div> :
      panel==='packages' ? <PackagePanel items={plugins.packages} mcp={mcp} {...controls}/> :
      panel==='builtins' ? <Builtins items={plugins.builtins} hostBridges={plugins.hostBridges} {...controls}/> :
      plugins.managed ? <Extensions managed={plugins.managed} {...controls}/> : <div className="empty">演进资产库不可用</div>}
  </div>
}
