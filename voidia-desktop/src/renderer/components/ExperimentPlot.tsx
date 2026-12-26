import {useLayoutEffect,useRef,useState,type PointerEvent} from 'react'
import {format,label,modes,type Mode,type Point,type Series} from '../lib/measurements'

export const colors=['#126d62','#d47627','#4b64b5','#a44977']
type XY={x:number;y:number}
type Hit=XY & {p:Point;i:number}
type Props={series:Series[];mode:Mode;name:(id:string)=>string;delta?:string;selection?:Set<Point>;select?:(points?:Set<Point>)=>void}
const W=1200,H=540
const font='px "Segoe UI", "Microsoft YaHei", sans-serif'
const ticks=(n:number)=>Array.from({length:n+1},(_,i)=>i/n)
const heatColor=(t:number)=>'hsl('+(180-150*t)+' 60% '+(39+20*Math.sin(Math.PI*t))+'%)'
const clip=(v:string)=>v.length>32?v.slice(0,31)+'…':v
function draw(canvas:HTMLCanvasElement,{series,mode,name,delta,selection}:Props){
  const c=canvas.getContext('2d'),heat=mode==='heat',bar=mode==='bar'
  c.fillStyle='white';c.fillRect(0,0,W,H)
  const a=series[0],left=132,right=W-50,top=82,bottom=452
  const xs=[...new Set(series.flatMap(s=>s.points.map(p=>p.x)))].sort((a,b)=>a-b)
  let min=Infinity,max=-Infinity
  for(const s of series)for(const {y} of s.points){min=Math.min(min,y);max=Math.max(max,y)}
  if(bar){min=Math.min(min,0);max=Math.max(max,0)}
  const interp=(lo:number,hi:number,t:number)=>lo*(1-t)+hi*t
  const unit=(lo:number,hi:number,v:number)=>lo===hi ? .5 : Number.isFinite(hi-lo)?(v-lo)/(hi-lo):(v/2-lo/2)/(hi/2-lo/2)
  const pad=bar||heat?Math.min(56,(right-left)/(xs.length*2)):8
  const X=(x:number)=>left+pad+unit(xs[0],xs.at(-1),x)*(right-left-pad*2)
  const Y=(y:number)=>bottom-8-unit(min,max,y)*(bottom-top-16)
  const rowH=(bottom-top)/series.length
  const text=(v:string,x:number,y:number,align:CanvasTextAlign='center',color='#536961',width=280,size=19)=>{
    c.font=size+font;c.textAlign=align;c.fillStyle=color;c.fillText(v,x,y,width)
  }
  const line=(x:number,y:number,x2:number,y2:number,color:string)=>{
    c.strokeStyle=color;c.lineWidth=1.5;c.beginPath();c.moveTo(x,y);c.lineTo(x2,y2);c.stroke()
  }
  text((delta?'Δ ':'')+clip(label(a.yName,a.yUnit))+(delta?'  /  相对 '+delta:''),left,40,'left','#203e39',460,23)
  if(heat){
    text(format(min),812,40,'right',undefined,175)
    for(let i=0;i<140;i++){c.fillStyle=heatColor(i/139);c.fillRect(826+i,24,1,16)}
    text(format(max),979,40,'left',undefined,170)
  }
  c.fillStyle='#f6f9f8';c.fillRect(left,top,right-left,bottom-top)
  if(!heat)for(const t of min===max?[.5]:ticks(4)){
    const y=interp(min,max,t)
    line(left,Y(y),right,Y(y),'#dbe6e1')
    text(format(y),left-16,Y(y)+6,'right',undefined,left-25)
  }
  const labels=xs.length<=6?xs:ticks(5).map(t=>interp(xs[0],xs.at(-1),t))
  let last=-Infinity
  for(const x of labels){
    if(X(x)-last<120)continue
    last=X(x)
    if(!heat)line(last,top,last,bottom,'#e7eeeb')
    text(format(x),last,bottom+32,'center',undefined,100)
  }
  text(clip(label(a.xName,a.xUnit)),(left+right)/2,H-12,'center','#203e39',720,21)
  if(!heat&&min<=0&&max>=0)line(left,Y(0),right,Y(0),'#99b6ae')
  const hits:Hit[]=[]
  const width=xs.reduce((w,x,i)=>i?Math.min(w,X(x)-X(xs[i-1])):w,2*pad)
  const barW=Math.max(.5,width*.78/series.length)
  series.forEach((s,i)=>{
    const color=colors[i]
    if(heat)text(name(s.run),left-14,top+rowH*(i+.5)+7,'right','#27433f',left-20)
    else{
      const x=W-44-134*(series.length-i)
      c.fillStyle=color;c.fillRect(x,23,16,16)
      text(name(s.run),x+24,39,'left','#27433f',103,20)
    }
    if(mode==='line'){
      c.beginPath();c.strokeStyle=color;c.lineWidth=3.4
      c.globalAlpha=selection?.size ? .45 : 1
      s.points.forEach((p,j)=>{
        if(!j||s.points[j-1].row+1!==p.row)c.moveTo(X(p.x),Y(p.y))
        else c.lineTo(X(p.x),Y(p.y))
      })
      c.stroke()
    }
    for(const p of s.points){
      const x=X(p.x)+(bar?barW*(i-(series.length-1)/2):0),y=heat?top+rowH*(i+.5):Y(p.y)
      hits.push({x,y,p,i})
      const chosen=selection?.has(p)
      c.globalAlpha=!selection?.size||chosen?1:.26
      c.fillStyle=color
      if(bar)c.fillRect(x-barW/2,Math.min(y,Y(0)),Math.max(.5,barW-1),Math.abs(Y(0)-y))
      else if(heat){
        c.fillStyle=heatColor(unit(min,max,p.y))
        c.fillRect(x-width/2,y-rowH/2+1,Math.max(.5,width-1),rowH-2)
      }else{
        c.beginPath();c.arc(x,y,chosen?6:s.points.length>400?2.6:5.4,0,2*Math.PI);c.fill()
        if(s.points.length<400){c.lineWidth=1.6;c.strokeStyle='white';c.stroke()}
      }
    }
    c.globalAlpha=1
  })
  return hits
}
export function chartPNG(props:Props){
  const canvas=document.createElement('canvas')
  canvas.width=W;canvas.height=H
  draw(canvas,props)
  return canvas.toDataURL('image/png')
}

export function ExperimentPlot(props:Props){
  const {mode,select,selection,name}=props
  const canvas=useRef<HTMLCanvasElement>(null),hits=useRef<Hit[]>([]),start=useRef<XY>(null)
  const [box,mark]=useState<{x:number;y:number;w:number;h:number}>()
  const [hit,hover]=useState<Hit>()
  useLayoutEffect(()=>{hits.current=draw(canvas.current,props)},[props.series,mode,selection,props.delta])
  const point=(e:PointerEvent<HTMLCanvasElement>)=>{
    const r=e.currentTarget.getBoundingClientRect()
    return {x:(e.clientX-r.left)*W/r.width,y:(e.clientY-r.top)*H/r.height}
  }
  const rectangle=(p:XY,q:XY)=>({x:Math.min(p.x,q.x),y:Math.min(p.y,q.y),w:Math.abs(p.x-q.x),h:Math.abs(p.y-q.y)})
  function closest(at:XY){
    let best=mode==='heat'?Infinity:28**2,near:Hit
    for(const p of hits.current){
      const d=(p.x-at.x)**2+(p.y-at.y)**2
      if(d<best){best=d;near=p}
    }
    return near
  }
  const cancel=()=>{start.current=null;mark(undefined);hover(undefined)}
  return <div className="ex-plot">
    <canvas ref={canvas} width={W} height={H} data-brush={!!select} aria-label={modes[mode]+'图'+(select?'，拖动框选数据点':'')}
      onPointerDown={e=>{
        if(!select||!e.isPrimary||e.button!==0)return
        e.currentTarget.setPointerCapture(e.pointerId);start.current=point(e);hover(undefined)
      }}
      onPointerMove={e=>{if(start.current)mark(rectangle(start.current,point(e)));else hover(closest(point(e)))}}
      onPointerUp={e=>{
        if(!select||!start.current||!e.isPrimary)return
        const p=point(e),r=rectangle(start.current,p)
        const inside=r.w<6&&r.h<6?[closest(p)].filter(Boolean):hits.current.filter(h=>h.x>=r.x&&h.x<=r.x+r.w&&h.y>=r.y&&h.y<=r.y+r.h)
        select(new Set(inside.map(v=>v.p)));cancel()
      }} onPointerCancel={cancel} onPointerLeave={()=>hover(undefined)} />
    {box&&<i style={{left:box.x/W*100+'%',top:box.y/H*100+'%',width:box.w/W*100+'%',height:box.h/H*100+'%'}}/>}
    {hit&&props.series[hit.i]&&<output style={{left:Math.min(63,hit.x/W*100)+'%',top:Math.max(5,hit.y/H*100-24)+'%'}}>
      {name(props.series[hit.i].run)} · 第 {hit.p.row} 行{hit.p.baseRow?' − 基准第 '+hit.p.baseRow+' 行':''}<br/>
      X　{format(hit.p.x)}　Y　{format(hit.p.y)}
    </output>}
  </div>
}
