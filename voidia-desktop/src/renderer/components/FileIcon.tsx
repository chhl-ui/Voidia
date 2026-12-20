import { useEffect, useRef, useState } from 'react'

export type FileEntry = {
  name: string
  relPath: string
  ext: string
  kind: string
  size: number
  mtimeMs: number
  isDir: boolean
}

const glyphs = {
  slide: 'M17 11h26v14H17z M30 25v5 M24 30h12 M22 16h11 M22 20h16',
  code: 'M24 14l-6 5 6 5m12-10 6 5-6 5m-4-13-4 16',
  table: 'M18 12h24v15H18z M18 17h24 M18 22h24 M26 17v10 M34 17v10',
  photo: 'M18 26l9-9 6 6 4-4 5 5 M36 12a2 2 0 1 0 0 4 2 2 0 0 0 0-4',
  text: 'M19 13h13M19 19h22M19 25h16',
  pdf: 'M18 26c4-9 24-10 24-5s-17-3-14-12c2-6 6 9-5 18-3 3-6 2-5-1Z',
  zip: 'M28 9h4v3h-4zm4 3h4v3h-4zm-4 3h4v3h-4zm4 3h4v3h-4zm-5 4h6v6h-6z',
}
function paper(entry: FileEntry): [keyof typeof glyphs, string] {
  if (entry.kind==='pptx') return ['slide','#ce613e']
  if (entry.kind==='pdf') return ['pdf','#d25950']
  if (entry.kind==='csv' || entry.kind==='xlsx') return ['table','#298461']
  if (entry.kind==='image') return ['photo','#338a9c']
  if (entry.kind==='markdown') return ['text','#407ac0']
  if (entry.kind==='docx') return ['text','#3463ad']
  if (entry.kind==='json') return ['code','#bc7932']
  if (/^\.(zip|rar|7z|tar|gz)$/i.test(entry.ext)) return ['zip','#b87b38']
  if (/^\.(txt|log|tex|bib)$/i.test(entry.ext)) return ['text','#567886']
  if (entry.kind==='code') return ['code','#7364b1']
  return ['text','#647884']
}

// Decode one full-size image at a time even if a large folder becomes visible at once.
let thumbnailQueue = Promise.resolve()

/** Only request visible images. Keep a small raster thumbnail, never embed file markup. */
function Thumbnail({entry}: {entry: FileEntry}) {
  const host = useRef<HTMLSpanElement>(null)
  const [url,setUrl] = useState('')
  useEffect(()=>{
    let active = true
    const load = async () => {
      if (!active) return
      const preview = await window.voidia.previewWorkspaceFile(entry.relPath)
      if (!active || !preview?.dataUrl) return
      if (preview.width * preview.height > 32_000_000) return
      const image = new Image()
      image.src = preview.dataUrl
      await image.decode()
      if (!active) return
      const scale = Math.min(1, 180 / Math.max(image.width,image.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1,Math.round(image.width * scale))
      canvas.height = Math.max(1,Math.round(image.height * scale))
      canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height)
      setUrl(canvas.toDataURL())
    }
    const observer = new IntersectionObserver(entries=>{
      if (entries.some(e=>e.isIntersecting)) {
        observer.disconnect()
        thumbnailQueue = thumbnailQueue.then(load).catch(()=>{/* unreadable images keep the type icon */})
      }
    })
    observer.observe(host.current)
    return ()=>{active=false; observer.disconnect()}
  },[entry.relPath])
  return <span ref={host} className="desk-thumbnail">{url && <img alt="" src={url} draggable={false}/>}</span>
}

export function FileIcon({entry}: {entry: FileEntry}) {
  if (entry.isDir) return <span className="desk-art" aria-hidden="true">
    <span className="desk-folder"><i/></span>
  </span>
  const [glyph,color] = paper(entry)
  const label = entry.ext.slice(1).toUpperCase()
  return <span className="desk-art" aria-hidden="true">
    <svg viewBox="0 0 60 60" color={color}>
      <path d="M14 3Q10 3 10 7V53Q10 57 14 57H46Q50 57 50 53V15L38 3Z" fill="white" stroke="#223d391c"/>
      <path d="M10 43H50V53Q50 57 46 57H14Q10 57 10 53Z" opacity=".08" fill="currentColor"/>
      <path d="M38 3V12Q38 15 41 15H50" fill="currentColor" opacity=".28"/>
      <path d={glyphs[glyph]} transform="translate(-2 2)" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/>
      <rect x="6" y="34" width="36" height="17" rx="4" fill="currentColor"/>
      <text x="24" y="46.5" fill="white" fontSize={label.length>3 ? 10 : 11} fontWeight="700" textAnchor="middle">{label.length>4 || !label ? 'FILE' : label}</text>
    </svg>
    {entry.kind==='image' && entry.size<=10*1024*1024 &&
      <Thumbnail key={entry.mtimeMs} entry={entry}/>}
  </span>
}
