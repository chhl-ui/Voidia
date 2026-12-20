import { memo, useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import { curve, HEIGHT, WIDTH, type Note, type Scene, type Stroke } from '../lib/whiteboard'
import { Icon } from './Icon'

export function BoardEmpty({create,template}:{create:()=>void;template:()=>void}) {
  return <div className="wb-empty">
    <svg viewBox="0 0 240 130" width="212" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M28 73C0 26 82 10 112 40S214 136 222 70" stroke="#789f90" strokeWidth="1.6" strokeDasharray="3 6"/>
      <g transform="rotate(-14 66 74)">
        <rect x="34" y="44" width="67" height="62" rx="7" fill="#cde9dc" stroke="#abd6c4"/>
        <path d="m49 70 6 5 11-13m-16 23h32" stroke="#428a70" strokeWidth="3"/>
      </g>
      <g transform="rotate(13 172 70)">
        <rect x="141" y="41" width="62" height="65" rx="7" fill="#dedff9" stroke="#c5c4e8"/>
        <path d="M160 85l7-17 7 7 9-18m-9 3 10-4 2 10" stroke="#7477af" strokeWidth="3"/>
      </g>
      <g transform="rotate(-3 120 70)">
        <path d="M86 28h68q7 0 7 7v59l-20 18H86q-7 0-7-7V35q0-7 7-7" fill="#fff0b5" stroke="#e8cd7a"/>
        <path d="M140 112V99q0-6 6-6h15" fill="#f6d978" stroke="#e8cd7a"/>
        <path d="M114 78c0-7-9-9-9-19a14 14 0 1 1 28 0c0 10-9 12-9 19zm1 6h8m-6 5h4M119 76V64m-4-3 4 3 4-3" stroke="#94651c" strokeWidth="2.6"/>
      </g>
      <path d="M99 13l-4-7m24 6V3m19 12 5-8M193 22v12m-6-6h12" stroke="#398269" strokeWidth="2.4"/>
    </svg>
    <h2>从一个想法开始</h2>
    <p>双击空白处写便签，或直接粘贴文字</p>
    <div className="line">
      <button className="btn primary" onClick={create}><Icon name="plus" size={16}/>新建便签</button>
      <button className="btn" onClick={template}><Icon name="branch" size={16}/>思维导图</button>
    </div>
  </div>
}

const Ink = memo(function Ink({stroke,selected}:{stroke:Stroke;selected:boolean}) {
  const d = 'M'+stroke.points.map(p=>p.x+','+p.y).join(' ')+(stroke.points.length===1?'l.01 0':'')
  return <g data-id={stroke.id} data-color={stroke.color} data-selected={selected}>
    <path className="wb-stroke" d={d}/><path className="wb-hit" d={d}/>
  </g>
})

export const Drawing = memo(function Drawing({scene,selected,draft}:{scene:Scene;selected:string[];draft?:Stroke}) {
  const notes = new Map(scene.notes.map(n=>[n.id,n]))
  return <svg className="wb-drawing" width="1" height="1" fill="none" strokeLinecap="round" strokeLinejoin="round">
    <defs><marker id="wb-head" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
      <path d="M1 1 7 4 1 7" fill="none" stroke="context-stroke" strokeWidth="1.4"/>
    </marker></defs>
    {scene.links.map(l=>{
      const d = curve(notes.get(l.from),notes.get(l.to))
      return <g key={l.id} data-id={l.id} data-selected={selected.includes(l.id)}>
        <path d={d} className="wb-link" markerEnd="url(#wb-head)"/><path d={d} className="wb-hit"/>
      </g>
    })}
    {scene.strokes.map(s=><Ink key={s.id} stroke={s} selected={selected.includes(s.id)}/>)}
    {draft && <Ink stroke={draft} selected={false}/>}
  </svg>
})

export function Sticky({note,editing,selected,change,finish,branch}:{
  note:Note;editing:boolean;selected:boolean;change:(text:string,h:number)=>void;finish:()=>void;branch:()=>void
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  function measure() {
    const el = input.current
    if (!el) return
    const h = Math.max(HEIGHT,el.offsetHeight+40)
    if (note.h!==h || note.text!==el.value) change(el.value,h)
  }
  useLayoutEffect(()=>{
    if (!editing) return
    input.current.focus({preventScroll:true})
    input.current.select()
    measure()
  },[editing])
  function key(e:KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return
    if (e.key==='Escape' || (e.key==='Enter' && e.ctrlKey)) {
      e.preventDefault()
      finish()
    } else if (e.key==='Tab' && !e.shiftKey) {
      e.preventDefault()
      branch()
    }
  }
  return <div className="wb-note" data-id={note.id} data-color={note.color} data-selected={selected}
    style={{left:note.x,top:note.y,width:WIDTH,height:note.h}}>
    {editing ? <textarea aria-label="便签内容" ref={input} value={note.text} placeholder="写下你的想法…" spellCheck={false}
      onChange={measure} onBlur={finish} onKeyDown={key}/> :
      <div>{note.text || <span>双击编辑</span>}</div>}
  </div>
}
