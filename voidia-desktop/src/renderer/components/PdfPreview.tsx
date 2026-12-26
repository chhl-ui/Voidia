import { useEffect, useRef, useState } from 'react'
import { getDocument, PDFWorker, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { ReaderFind, type SearchProps } from './ReaderFind'
import { ReaderBar } from './ReaderBar'

const assets = new URL(import.meta.env.PDF_ASSETS, document.baseURI).href

/** Render one page at a time to a bounded canvas. No embedded document, links or scripts. */
export default function PdfPreview({bytes,find,closeFind,initialPage}:SearchProps & {bytes:Uint8Array}) {
  const [doc,setDoc] = useState<PDFDocumentProxy>()
  const [zoom,setZoom] = useState(100)
  const [page,setPage] = useState(1)
  const [error,setError] = useState(false)
  const hits = useRef<number[]>([])
  const canvas = useRef<HTMLCanvasElement>(null)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(()=>{
    let active = true
    const port = new Worker(workerUrl,{type:'module'})
    const worker = PDFWorker.create({port})
    const loading = getDocument({
      data:bytes.slice(), worker, useWasm:false, maxImageSize:32_000_000,
      cMapUrl:assets+'cmaps/', standardFontDataUrl:assets+'standard_fonts/',
    })
    port.onerror = ()=>{ if(active) setError(true) }
    loading.promise.then(result=>{
      if(active) {setPage(Math.min(result.numPages,initialPage || 1));setDoc(result)}
    }).catch(()=>{if(active) setError(true)})
    return ()=>{
      active = false
      void loading.destroy().finally(()=>{worker.destroy(); port.terminate()})
    }
  },[bytes])

  useEffect(()=>{
    if (!doc) return
    let active = true
    let task: RenderTask
    const target = canvas.current
    scroller.current.scrollTop = 0
    doc.getPage(page).then(async pdfPage=>{
      if (!active) return
      const base = pdfPage.getViewport({scale:1})
      const scale = Math.min(1800/base.width,3600/base.height)
      const viewport = pdfPage.getViewport({scale})
      target.width = Math.ceil(viewport.width)
      target.height = Math.ceil(viewport.height)
      task = pdfPage.render({canvas:target,viewport})
      await task.promise
      if (active) target.dataset.page = String(page)
      pdfPage.cleanup()
    }).catch(()=>{if(active) setError(true)})
    return ()=>{active=false; task?.cancel()}
  },[doc,page])

  if (error) return <div className="desk-empty">无法显示此 PDF，请用系统程序打开。</div>
  if (!doc) return <div className="desk-empty">正在载入 PDF…</div>
  return <div className="pdf-reader">
    {find && <ReaderFind pages close={closeFind}
      search={async (query,signal)=>{
        const normalize = (s:string)=>s.toLowerCase().replace(/\s/g,'')
        const needle = normalize(query)
        const matches:number[] = []
        for (let n=1;n<=doc.numPages && !signal.aborted;n++) {
          const pdfPage = await doc.getPage(n)
          const {items} = await pdfPage.getTextContent()
          if (normalize(items.map(item=>'str' in item ? item.str : '').join('')).includes(needle)) matches.push(n)
          if (n!==page) pdfPage.cleanup()
        }
        if (!signal.aborted) hits.current = matches
        return matches.length
      }}
      step={async back=>{
        const pages = hits.current
        setPage(back ? pages.findLast(n=>n<page) ?? pages.at(-1) : pages.find(n=>n>page) ?? pages[0])
      }}/>}
    <div className="pdf-page" ref={scroller}><canvas style={{width:zoom+'%',maxWidth:zoom*10.5}} key={page} ref={canvas} aria-label={'第 '+page+' 页'}/></div>
    <ReaderBar label="PDF" page={page} total={doc.numPages} go={setPage}
      zoom={step=>setZoom(value=>step ? Math.max(50,Math.min(300,value+25*step)) : 100)}/>
  </div>
}
