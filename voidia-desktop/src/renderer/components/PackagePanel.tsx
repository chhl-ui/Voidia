import { useEffect, useRef, useState } from 'react'
import type { Mutate } from '../lib/workspace'
import { maxPackageBytes, readPackageSelection } from '../lib/package-import'
import { Icon } from './Icon'

const labels = {active:'已加载',disabled:'已停用',restart:'重启后加载',blocked:'未加载'}
export interface InstalledPackage {
  id:string
  name:string
  description?:string
  revision:number
  version:string
  previousVersion?:string
  digest:string
  state:keyof typeof labels
  enabled:boolean
  problem?:string
  requiresTools?:string[]
  cli:{name:string;command:string}[]
  mcp:{name:string;shared:boolean;connected:boolean;tools:string[]}[]
  skills:{name:string;triggers:string[]}[]
}

type Action = 'install'|'enable'|'disable'|'rollback'|'uninstall'
export type SharedServices = {
  servers:{serverName:string;enabled:boolean;transport:string;state:string;tools:string[];missingSecrets?:string[]}[]
  presets:{id:string;title:string;description:string;entry:{serverName:string;command?:string;args?:string[]}}[]
}
type Controls = { items?:InstalledPackage[]; busy:boolean; mutate:Mutate; mcp?:SharedServices }
type Draft = { id:string; name:string; version:string; format:string; skills?:{markdown:string}[]; files?:Record<string,string> }
const templates = {
  CLI:{cli:[{name:'version',command:'node',args:['--version'],description:'读取 Node 版本'}]},
  MCP:{mcp:[{ref:'playwright'}]},
  Skill:{skills:[{name:'guide',triggers:['检查清单'],markdown:'# 检查清单\n在此填写使用步骤。'}]},
}

function Components({item:p}:{item:InstalledPackage}) {
  return <div className="package-components">
    {p.requiresTools?.map(t=><div key={t}><b>依赖</b><span>{t}</span></div>)}
    {p.cli.map(c=><div key={c.name}><b>CLI</b><span><code>{c.name}</code> · {c.command}</span></div>)}
    {p.mcp.map(m=><div key={m.name}><b>MCP</b><span>{m.name} · {m.shared?'引用已有服务':'随包启动'} · {m.connected?'已连接':'未连接'}
      {!!m.tools.length && <pre>{m.tools.join('\n')}</pre>}</span></div>)}
    {p.skills.map(s=><div key={s.name}><b>Skill</b><span>{s.name} · {['@'+p.id,...s.triggers].join('、')}</span></div>)}
    <details><summary>版本摘要</summary><code>SHA-256 {p.digest}</code></details>
  </div>
}

export function PackagePanel({items,busy,mutate,mcp}:Controls) {
  const file = useRef<HTMLInputElement>(null)
  const folder = useRef<HTMLInputElement>(null)
  const [text,edit] = useState<string>()
  const [draft,review] = useState<Draft>()
  const [error,report] = useState('')
  const [confirm,ask] = useState('')
  const [reading,setReading] = useState(false)
  const [pending,setPending] = useState<{id:string;revision:number}>()
  const updating = !!pending && (items?.find(p=>p.id===pending.id)?.revision ?? 0) === pending.revision
  useEffect(()=>{
    if (!pending) return
    if (!updating) { setPending(undefined); return }
    const timeout = setTimeout(()=>{
      setPending(undefined)
      report('未收到最新状态，请刷新后核对。')
    },8000)
    return ()=>clearTimeout(timeout)
  },[pending,updating])
  const locked = busy || reading || updating
  if (!items) return <div className="empty">当前服务未提供组合插件管理，请更新并重启服务。</div>
  function reset() { edit(undefined); review(undefined); report(''); ask('') }
  function preview(raw: unknown) {
    const d = raw as Draft
    if (d?.format !== 'voidia-package/1' || !d.id || !d.name || !d.version) throw Error('需要 voidia-package/1 格式、标识、名称和版本')
    if (new TextEncoder().encode(JSON.stringify(d)).length>maxPackageBytes) throw Error('组合插件超过 256 KiB')
    reset()
    review(d)
  }
  async function pick(input:HTMLInputElement, directory:boolean) {
    const files = Array.from(input.files||[])
    input.value=''
    if (!files.length) return
    setReading(true)
    reset()
    try { preview(await readPackageSelection(files,directory)) }
    catch(e) { report(e instanceof Error ? e.message : '读取失败') }
    finally { setReading(false) }
  }
  function change(action:Action,id:string,manifest?:Draft) {
    report('')
    const expectedRevision = items?.find(i=>i.id===id)?.revision ?? 0
    mutate('plugins.package',{action,pluginId:id,expectedRevision,...(manifest?{manifest}:{})},msg=>{
      if (msg) report(msg)
      else { setPending({id,revision:expectedRevision}); reset() }
    })
  }
  function link(name:string) {
    try {
      const raw = text===undefined ? {format:'voidia-package/1',id:'my-tools',name:'我的工具',version:'1.0.0'} : JSON.parse(text)
      const servers = raw.mcp ?? []
      if (servers.some((s:{ref?:string})=>s.ref===name)) throw Error('已引用 '+name)
      reset()
      edit(JSON.stringify({...raw,mcp:[...servers,{ref:name}]},null,2))
    } catch(e) { report(String(e)) }
  }
  const prior = items.find(p=>p.id===draft?.id)
  return <section className="stack">
    <div className="toolbar">
      <h2>组合插件 <small>{items.filter(p=>p.state==='active').length} / {items.length} 已加载</small></h2>
      <div className="line">
        <input type="file" hidden aria-label="导入组合插件" ref={file} accept=".json,.md" onChange={e=>void pick(e.currentTarget,false)}/>
        <input type="file" hidden aria-label="导入插件文件夹" ref={folder} multiple {...{webkitdirectory:''}} onChange={e=>void pick(e.currentTarget,true)}/>
        <button className="btn" disabled={locked} onClick={()=>{reset();edit(JSON.stringify({format:'voidia-package/1',id:'my-tools',name:'我的工具',version:'1.0.0',...templates.CLI},null,2))}}>
          <Icon name="plus" size={15}/>新建</button>
        <button className="btn" disabled={locked} onClick={()=>folder.current?.click()}>导入文件夹</button>
        <button className="btn primary" disabled={locked} onClick={()=>file.current?.click()}><Icon name="upload" size={15}/>导入 JSON 或 SKILL.md</button>
      </div>
    </div>
    <small>一个插件可组合多个 CLI 命令、MCP 服务和 Skill。安装后默认停用，启用需重启服务，停用立即生效。</small>
    {mcp?.servers && <details data-services className="box plugin-detail">
      <summary>共享 MCP 服务 · {mcp.servers.filter(s=>s.state==='connected').length} 已连接</summary>
      <p>引用已有服务，或先添加预置。共享服务单独管理，启停在服务重启后生效，会影响所有引用方。</p>
      {mcp.servers.map(s=><div className="plugin-row" key={s.serverName}>
        <div className="flex-1 min-w-0">
          <h3>{s.serverName}</h3><small>{s.transport} · {s.state==='connected'?'已连接':s.enabled?'等待重启或连接失败':'已停用'} · {s.tools.length} 个工具</small>
          {!!s.missingSecrets?.length && <p className="danger">缺少凭证 {s.missingSecrets.join('、')}</p>}
          {!!s.tools.length && <details><summary>工具清单</summary><pre>{s.tools.join('\n')}</pre></details>}
        </div>
        <button className="btn" disabled={locked || !!draft} aria-label={'引用'+s.serverName} onClick={()=>link(s.serverName)}>引用</button>
        <button className="link" disabled={locked} onClick={()=>mutate('mcp.toggle',{serverName:s.serverName,enabled:!s.enabled})}>
          {s.enabled?'停用服务':'启用服务'}</button>
      </div>)}
      {mcp.presets.filter(p=>!mcp.servers.some(s=>s.serverName===p.entry.serverName)).map(p=><div className="plugin-row" key={p.id}>
        <div className="flex-1 min-w-0"><h3>{p.title}</h3>
          <details><summary>查看预置</summary><p>{p.description}</p><code>{[p.entry.command,...(p.entry.args||[])].join(' ')}</code></details>
        </div>
        <button className="btn" disabled={locked} onClick={()=>mutate('mcp.add-preset',{presetId:p.id,enabled:false})}>添加预置</button>
      </div>)}
    </details>}
    {error && <pre role="alert" className="danger-box">{error}</pre>}
    {updating && <small role="status">正在同步插件状态…</small>}
    {reading && <small role="status">正在读取文件…</small>}
    {text!==undefined && <div className="box stack">
      <div className="toolbar"><h3>编辑插件清单</h3>
        <div className="line">{Object.entries(templates).map(([name,part])=><button key={name} className="btn"
          onClick={()=>{
            try {
              const raw=JSON.parse(text), key=Object.keys(part)[0]
              if (raw[key]) throw Error('清单已有 '+name+'，请直接编辑相应的数组。')
              report(''); edit(JSON.stringify({...raw,...part},null,2))
            } catch(e) { report(String(e)) }
          }}>加入 {name}</button>)}</div>
      </div>
      <textarea rows={14} className="package-editor" spellCheck={false} aria-label="插件清单" value={text} onChange={e=>edit(e.target.value)}/>
      <small>CLI 选择 node 或本地 exe 绝对路径。MCP 的 ref 填写已登记服务名。Skill 的 triggers 填写触发词。请勿在清单内保存密钥。</small>
      <div className="line"><button className="btn primary" onClick={()=>{try{preview(JSON.parse(text))}catch(e){report(String(e))}}}>预览</button>
        <button className="btn" onClick={reset}>取消</button></div>
    </div>}
    {draft && <article className="box plugin-detail">
      <div className="line"><h3>审阅安装内容</h3><span className="plugin-tag">{String(draft.name)} · v{String(draft.version)}</span></div>
      <p>启用后随包服务可以启动，Skill 内容可能随对话发给当前模型。请核对程序路径、固定参数、脚本与说明。</p>
      <div className="plugin-review">
        <pre>{JSON.stringify(draft,null,2)}</pre>
        {Array.isArray(draft.skills) && draft.skills.map((s,i)=><pre key={i}>{String(s?.markdown || '')}</pre>)}
        {draft.files && Object.entries(draft.files).map(([name,code])=><details key={name}><summary>{name}</summary><pre>{String(code)}</pre></details>)}
        {prior && <small>{prior.enabled?'更新前请先停用现有版本。':'将更新 v'+prior.version+'，请使用新版本号。'}</small>}
        <div className="line">
          <button className="btn primary" aria-label="批准安装组合插件" disabled={locked || prior?.enabled}
            onClick={()=>change('install',draft.id,draft)}>{prior?'批准更新':'批准安装'}</button>
          <button className="btn" disabled={locked} onClick={()=>{edit(JSON.stringify(draft,null,2));review(undefined);report('')}}>编辑清单</button>
          <button className="btn" disabled={locked} onClick={reset}>取消</button>
        </div>
      </div>
    </article>}
    {!draft && text===undefined && !items.length && <div className="empty">暂无组合插件。可以直接选择已有的 SKILL.md，或导入含 manifest.json 的文件夹。</div>}
    {items.map(p=><article key={p.id} className="box plugin-detail">
      <div className="toolbar">
        <div className="line"><h3>{p.name}</h3><code>{p.id} · v{p.version}</code><span className="plugin-tag">{labels[p.state]}</span></div>
        <div className="line">
          <button className="btn" disabled={locked || (!p.enabled && !!p.problem)} aria-label={(p.enabled?'停用':'启用')+p.name}
            onClick={()=>change(p.enabled?'disable':'enable',p.id)}>{p.enabled?'停用':'启用'}</button>
          {!p.enabled && p.previousVersion && <button className="btn" disabled={locked} onClick={()=>change('rollback',p.id)}>回退至 v{p.previousVersion}</button>}
          <button className="link danger" disabled={locked} aria-label={'卸载'+p.name} onClick={()=>ask(p.id)}>卸载</button>
        </div>
      </div>
      {p.description && <p>{p.description}</p>}
      {p.problem && <p className="danger">{p.problem}</p>}
      <Components item={p}/>
      {confirm===p.id && <div className="toolbar danger-box">
        <span>将停用并移除整个组合插件。保留原始文件、历史快照和外部引用的服务。</span>
        <div className="line"><button className="btn danger" aria-label={'确认卸载'+p.name} disabled={locked} onClick={()=>change('uninstall',p.id)}>确认卸载</button>
          <button className="btn" onClick={()=>ask('')}>取消</button></div>
      </div>}
    </article>)}
  </section>
}
