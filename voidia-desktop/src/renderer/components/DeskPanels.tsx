import {useLayoutEffect,useRef,useState,type CSSProperties,type ReactNode} from 'react'
import {arrange,togglePanel,type Panel,type Layout} from '../lib/workbench'
import type {DeskState} from '../lib/useDesk'
import {Icon} from './Icon'
import {useDeskWindow} from './DeskWindow'

export const labels:Record<Panel,string>={files:'文件',canvas:'画布',notes:'项目笔记',overview:'总览'}
const symbols={files:'files',canvas:'whiteboard',notes:'edit',overview:'overview'} as const

function Notes({desk}:{desk:DeskState}) {
  const {notes,next}=desk.doc
  return <div className="project-notes">
    <label><span><Icon name="edit" size={14}/>记录与假设</span>
      <textarea aria-label="项目笔记" placeholder="结论、疑问、待验证的假设…" value={notes} maxLength={50000}
        onChange={e=>{const notes=e.target.value;desk.edit(d=>({...d,notes}))}}/></label>
    <label><span><Icon name="arrow" size={14}/>下一步</span>
      <textarea aria-label="下一步" placeholder="下次从哪里继续？" value={next} maxLength={2000}
        onChange={e=>{const next=e.target.value;desk.edit(d=>({...d,next}))}}/></label>
    <footer><small className="truncate">{desk.issue || '仅保存在本机'}</small>
      <button className="link" disabled={!notes.trim() && !next.trim()} onClick={()=>desk.capture({kind:'text',title:'项目笔记',
        text:[notes,next && '下一步 · '+next].filter(Boolean).join('\n')})}><Icon name="tray" size={14}/>暂存</button>
    </footer>
  </div>
}

function Splitter({vertical,ratio,set,secondary}:{vertical:boolean;ratio:number;set:(n:number)=>void;secondary?:boolean}) {
  const range=(n:number)=>Math.min(.76,Math.max(.24,n))
  const [value,preview]=useState<number>(null)
  const token=secondary?'--cross':'--ratio'
  return <div className={'panel-divider '+(vertical?'vert':'horiz')+(secondary?' cross':'')} role="separator"
    tabIndex={0} aria-label={secondary?'调整副面板比例':'调整主面板比例'} aria-orientation={vertical?'vertical':'horizontal'}
    aria-valuenow={Math.round((value??ratio)*100)} aria-valuemin={24} aria-valuemax={76}
    onDoubleClick={()=>set(.5)} onKeyDown={e=>{
      if(e.key==='Home'||e.key==='Enter') set(.5)
      else if(e.key===(vertical?'ArrowLeft':'ArrowUp')) set(range(ratio-.04))
      else if(e.key===(vertical?'ArrowRight':'ArrowDown')) set(range(ratio+.04))
      else return
      e.preventDefault()
    }}
    onPointerDown={e=>{if(e.button===0)e.currentTarget.setPointerCapture(e.pointerId)}}
    onPointerMove={e=>{
      if(!e.currentTarget.hasPointerCapture(e.pointerId)) return
      const grid=e.currentTarget.parentElement, rect=grid.getBoundingClientRect()
      const v=range(vertical?(e.clientX-rect.left)/rect.width:(e.clientY-rect.top)/rect.height)
      preview(v)
      grid.style.setProperty(token,v*100+'%')
    }}
    onLostPointerCapture={e=>{
      if(value!=null) set(value)
      e.currentTarget.parentElement?.style.setProperty(token,ratio*100+'%')
      preview(null)
    }}/>
}

export function DeskPanels({desk,layout,regular,canvas,files,overview,setLayout,hidden}:{
  desk:DeskState;layout:Layout|null;regular:Panel;canvas:(visible:boolean)=>ReactNode
  files:ReactNode;overview:ReactNode;setLayout:(v:Layout)=>void;hidden:boolean
}) {
  const {detach,popout}=useDeskWindow(desk)
  const grid=useRef<HTMLDivElement>(null)
  const [size,measure]=useState({width:0,height:0})
  const [max,maximize]=useState<Panel>(null)
  const [drag,dragging]=useState<Panel>(null)
  const [dragTarget,setDragTarget]=useState<Panel>(null)
  useLayoutEffect(()=>{
    if(!layout) return
    const el=grid.current
    const resize=()=>measure({width:el.clientWidth,height:el.clientHeight})
    resize()
    const observer=new ResizeObserver(resize)
    observer.observe(el)
    return ()=>observer.disconnect()
  },[!!layout])
  useLayoutEffect(()=>maximize(null),[layout?.name,layout?.active,layout?.axis,desk.restore,regular])
  const order=layout?.panels??[regular]
  const count=order.length
  const small=size.width<630 || size.height<480 || (count>2 && (size.width<710 || size.height<630))
  const cols=layout?.axis==='cols'
  const tabs=!!layout && count>1 && (layout.axis==='tabs' || small)
  const full=layout && order.includes(max)?max:null
  const one=full || (tabs?layout.active:null)
  const change=(p:Partial<Layout>)=>setLayout({...layout,...p})
  const title=(panel:Panel)=>panel==='canvas'?'认知画布':labels[panel]
  const css=layout?{'--ratio':layout.ratio*100+'%','--cross':layout.cross*100+'%'} as CSSProperties:{}
  const position=(panel:Panel):CSSProperties=>{
    const i=order.indexOf(panel)
    if(one || count===1) return {gridArea:'1/1/-1/-1'}
    const side=count===4?i%2:Math.min(i,1)
    const other=count===4?Math.floor(i/2):i-1
    const a=String(1+2*side), b=count===2 || other<0?'1 / -1':String(1+2*other)
    return cols?{gridColumn:a,gridRow:b}:{gridColumn:b,gridRow:a}
  }
  return <div className={layout?'desk-surface':'desk-plain'} data-layout-preset={layout?.name}>
    {popout?.(<Notes desk={desk}/>)}
    {tabs && !full && <div className="desk-tabs-bar" aria-label="工作台面板">
      {order.map(p=><button key={p} aria-pressed={layout.active===p} onClick={()=>change({active:p})}>
        <Icon name={symbols[p]} size={15}/>{title(p)}</button>)}
      {(layout.active==='files' || layout.active==='notes') && <button className="icon-btn" aria-label="独立窗口"
        title="在单独的窗口查看" onClick={()=>detach(layout.active)}><Icon name="external" size={15}/></button>}
    </div>}
    <div ref={grid} className={layout?'panel-grid':'desk-plain'} data-axis={cols?'cols':'rows'} data-size={count}
      data-single={!!one || count===1} style={css}>
      {(['files','canvas','notes','overview'] as const).map(panel=>{
        const open=order.includes(panel)
        if(!open && panel!=='canvas') return null
        const visible=open && (!one || one===panel)
        const name=title(panel)
        return <div key={panel} data-panel={panel} data-drop-target={dragTarget===panel?'true':undefined}
          className={layout?'desk-pane':'desk-plain'} hidden={!visible} style={position(panel)}>
          {layout && open && (!tabs || full) && <div className="pane-grip" draggable={!full && count>1}
            data-dragging={drag===panel?'true':undefined}
            data-drop-target={dragTarget===panel?'true':undefined}
            title={count>1?'拖到其他面板的标题上交换位置':name}
            onDragStart={e=>{dragging(panel);setDragTarget(null);e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('application/x-voidia-pane',panel)}}
            onDragEnd={()=>{dragging(null);setDragTarget(null)}}
            onDragEnter={e=>{if(drag && panel!==drag){e.preventDefault();setDragTarget(panel)}}}
            onDragOver={e=>{if(drag && panel!==drag){e.preventDefault();if(dragTarget!==panel)setDragTarget(panel)}}}
            onDragLeave={e=>{if(dragTarget===panel && !e.currentTarget.contains(e.relatedTarget as Node))setDragTarget(null)}}
            onDrop={e=>{
              if(!drag || drag===panel)return
              e.preventDefault()
              setLayout(arrange(layout,drag,panel))
              dragging(null);setDragTarget(null)
            }}>
            {!full && count>1 && <Icon name="grip" size={14}/>}
            <Icon name={symbols[panel]} size={15}/><b>{name}</b>
            {panel==='notes' && <small className="truncate">{desk.project||'未分组'}</small>}
            <div className="spacer"/>
            {detach && (panel==='notes' || panel==='files') && <button aria-label="独立窗口" title="在单独的窗口查看" onClick={()=>detach(panel)}>
              <Icon name="external" size={14}/></button>}
            {count>1 && <><button aria-label={full?'还原面板':'最大化面板'} title={full?'还原面板':'最大化面板'}
              onClick={()=>maximize(full?null:panel)}><Icon name={full?'restore':'expand'} size={14}/></button>
            <button aria-label={'收起'+name+'面板'} title="收起面板" onClick={()=>{maximize(null);setLayout(togglePanel(layout,panel))}}>
              <Icon name="close" size={14}/></button></>}
          </div>}
          <div className={layout?'pane-body':'desk-plain'} onClickCapture={()=>{
            // Keep the pane in use on top when a split becomes a tab strip.
            if(layout && visible && !one && panel!==layout.active) change({active:panel})
          }}>
            {panel==='canvas'?canvas(visible && !hidden):panel==='files'?files:panel==='notes'?<Notes desk={desk}/>:overview}
          </div>
        </div>
      })}
      {layout && !one && count>1 && <Splitter vertical={cols} ratio={layout.ratio} set={ratio=>change({ratio})}/>}
      {layout && !one && count>2 && <Splitter vertical={!cols} ratio={layout.cross} set={cross=>change({cross})} secondary/>}
    </div>
  </div>
}
