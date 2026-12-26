import {useEffect,useMemo,useState} from 'react'
import {lineChanges} from '../lib/projectHistory'
import type {DocumentSource,Turn} from '../lib/research'
import type {ProjectModel} from '../lib/useResearch'
import {PreviewContents} from './FilePreview'
import type {Inspect} from './ProjectSources'
export type HistoryProps={
  lab:(id?:string)=>void;m:ProjectModel;initial?:string;inspect:Inspect;archive:(s:DocumentSource)=>void
  editing:(flag:boolean)=>void;asset:(id?:string)=>void;timeline:(id?:string)=>void;impact:(path?:string)=>void
  decision:(id?:string,t?:Turn)=>void;finding:(id?:string)=>void
}
export function LineDiff({a,b}:{a:string;b:string}){
  const rows=useMemo(()=>lineChanges(a,b),[a,b])
  return rows.length?<div className="ph-lines">{rows.map((r,i)=><div data-op={r.op} key={i}>
    <span>{r.op==='old'?'−':r.op==='new'?'+':''}</span><code>{r.text||' '}</code></div>)}</div>:<small>可见文本相同</small>
}
export function VersionDiff({m,left,right,live=false}:{m:ProjectModel;left:DocumentSource;right:DocumentSource;live?:boolean}){
  const [pair,show]=useState<any[]>()
  useEffect(()=>{
    let active=true
    show(undefined)
    const read=(s:DocumentSource)=>m.fileRequest({op:'preview',path:s.path,digest:s.digest})
    void Promise.all([read(left),live?window.voidia.previewWorkspaceFile(right.path,true):read(right)])
      .then(r=>{if(active)show(r)}).catch(()=>{if(active)show([])})
    return ()=>{active=false}
  },[left.path,left.digest,right.path,right.digest,right.mtime,live])
  if(!pair)return <small>正在核对版本…</small>
  const [a,b]=pair
  if(!a?.ok||!b?.ok)return <p className="ph-warning">{a?.error||b?.error||'无法读取两个版本'}</p>
  if(live && (b.relPath!==right.path || (b.sha256 && right.digest?b.sha256!==right.digest:b.mtimeMs!==right.mtime||b.size!==right.size)))
    return <p className="ph-warning">当前文件又有变化，请刷新后重新核对。</p>
  const text=(p:any)=>p.rawText??p.text??(p.table?[p.table.headers,...p.table.rows].map(r=>r.join('\t')).join('\n'):null)
  return <div className="ph-diff">
    <div className="ph-line"><small>原版 −　{a.size} 字节</small><div className="spacer"/><small>新版 +　{b.size} 字节</small></div>
    {a.truncated||b.truncated?<p className="ph-warning">预览内容有截断，仅比较可见部分。</p>:null}
    {text(a)!=null && text(b)!=null?<LineDiff a={text(a)} b={text(b)}/>:
      <div className="ph-side">{pair.map((data,i)=><div key={i} className="ph-reader">
        <PreviewContents entry={data} data={data} find={false} closeFind={()=>{}} initialPage={(i?right:left).page}/>
      </div>)}</div>}
  </div>
}
