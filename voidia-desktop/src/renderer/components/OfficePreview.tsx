import { useEffect, useRef, useState } from 'react'
import type { DocxViewer } from '@silurus/ooxml/docx'
import type { PptxViewer } from '@silurus/ooxml/pptx'
import type { XlsxViewer } from '@silurus/ooxml/xlsx'
import { ReaderFind, type SearchProps } from './ReaderFind'
import { ReaderBar } from './ReaderBar'

type Viewer = DocxViewer | PptxViewer | XlsxViewer

/** Only local file bytes reach the parser. Embedded links and media playback stay inert. */
export default function OfficePreview({kind,bytes,find,closeFind,initialPage}:SearchProps & {kind:string;bytes:Uint8Array}) {
  const host = useRef<HTMLDivElement>(null)
  const viewer = useRef<Viewer>(null)
  const [ready,setReady] = useState(false)
  const [error,setError] = useState('')
  const [page,setPage] = useState(1)
  const [total,setTotal] = useState(1)
  const sheet = kind==='xlsx'
  const slides = kind==='pptx'

  useEffect(()=>{
    const container = host.current
    let active = true
    let observer:ResizeObserver
    const fail = (err:Error)=>{if(active) setError(err.message || '读取失败')}
    const changed = (index:number,count:number)=>{
      if (!active) return
      setPage(index+1)
      setTotal(count)
    }
    const options = {
      enableHyperlinks:false, onError:fail, workerTimeoutMs:30000,
      resourceLimits:{maxArchiveEntryBytes:64*1024*1024,maxTotalInflatedBytes:192*1024*1024,maxArchiveEntries:10000},
    }
    async function load() {
      let engine:Viewer
      if (sheet) {
        const [{XlsxViewer},{legacyXls}] = await Promise.all([import('@silurus/ooxml/xlsx'),import('@silurus/ooxml-legacy-office/xls')])
        if (!active) return
        engine = new XlsxViewer(container,{...options,legacyXls,onSheetChange:changed,selectionColor:'#236957'})
      } else {
        const canvas = document.createElement('canvas')
        container.append(canvas)
        if (slides) {
          const [{PptxViewer},{legacyPpt}] = await Promise.all([import('@silurus/ooxml/pptx'),import('@silurus/ooxml-legacy-office/ppt')])
          if (!active) return
          engine = new PptxViewer(canvas,{...options,legacyPpt,onSlideChange:changed,enableMediaPlayback:false,enableTextSelection:true})
        } else {
          const [{DocxViewer},{legacyDoc}] = await Promise.all([import('@silurus/ooxml/docx'),import('@silurus/ooxml-legacy-office/doc')])
          if (!active) return
          engine = new DocxViewer(canvas,{...options,legacyDoc,onPageChange:changed,enableTextSelection:true})
        }
      }
      viewer.current = engine
      await engine.load(bytes.slice().buffer)
      if (!active) return
      if ('goToSlide' in engine || 'goToPage' in engine) {
        const fit = async ()=> slides ? engine.fitPage() : engine.fitWidth()
        await fit()
        if (!active) return
        let width = container.clientWidth, height = container.clientHeight
        observer = new ResizeObserver(()=>{
          if (!active || (width===container.clientWidth && height===container.clientHeight)) return
          width = container.clientWidth
          height = container.clientHeight
          if (width && height) void fit().catch(fail)
        })
        observer.observe(container)
      }
      if(active && initialPage>1) {
        if('goToSheet' in engine) await engine.goToSheet(initialPage-1)
        else if('goToSlide' in engine) await engine.goToSlide(initialPage-1)
        else await engine.goToPage(initialPage-1)
      }
      if (active) setReady(true)
    }
    void load().catch(fail)
    return ()=>{
      active=false
      observer?.disconnect()
      viewer.current?.destroy()
      viewer.current=null
      container.replaceChildren()
    }
  },[bytes,sheet,slides])

  const change = async (step:number,zoom=false)=>{
    const engine = viewer.current
    if (!engine) return
    try {
      if (zoom) await (step>0 ? engine.zoomIn() : step<0 ? engine.zoomOut() : slides ? engine.fitPage() : engine.fitWidth())
      else if ('goToSlide' in engine) await engine.goToSlide(step-1)
      else if ('goToPage' in engine) await engine.goToPage(step-1)
    } catch (err) { if (engine===viewer.current) setError(err.message) }
  }
  return <div className="pdf-reader">
    {find && ready && !error && <ReaderFind close={closeFind}
      search={async query=>(await viewer.current.findText(query)).length}
      step={back=>back ? viewer.current.findPrev() : viewer.current.findNext()}
      clear={()=>viewer.current?.clearFind()}/>}
    <div className={'office-view '+kind} ref={host} data-page={page} data-ready={ready || undefined}
      hidden={!!error} onKeyDown={e=>{if(sheet && e.key.startsWith('Arrow')) e.stopPropagation()}}/>
    {error ? <div className="desk-empty office-error" role="alert" title={error}>
      无法预览此文档。文件可能已加密、损坏或超出支持范围，请用系统程序打开。
    </div> : !ready ? <div className="office-loading">正在排版文档…</div> : !sheet &&
      <ReaderBar label={slides?'PPT':'Word'} page={page} total={total} go={n=>change(n)} zoom={step=>change(step,true)}/>}
  </div>
}
