import {useLayoutEffect,useRef,useState,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {Icon} from './Icon'

export function LifeDialog({title,close,dirty,busy,children}:{title:string;close:()=>void;dirty?:boolean;busy?:boolean;children:ReactNode}){
  const ref=useRef<HTMLDialogElement>(null)
  const [ask,confirm]=useState(false)
  useLayoutEffect(()=>{
    const dialog=ref.current
    dialog.showModal()
    const input=dialog.querySelector<HTMLElement>('[data-initial]')
    input?.focus()
    return ()=>dialog.close()
  },[])
  const leave=()=>{
    if(busy)return
    if(ask){confirm(false);return}
    if(dirty)confirm(true)
    else close()
  }
  return createPortal(<dialog ref={ref} aria-label={title} className="lf-dialog" onCancel={e=>{e.preventDefault();leave()}}>
    <div className="lf-row lf-heading"><h2>{title}</h2><div className="spacer"/>
      <button aria-label="关闭生活编辑" disabled={busy} className="icon-btn" onClick={leave}><Icon name="close"/></button></div>
    {ask&&<div className="lf-alert lf-row" role="alert">放弃未保存的修改？<div className="spacer"/>
      <button className="btn" onClick={()=>confirm(false)}>继续编辑</button>
      <button className="btn danger" onClick={close}>放弃修改</button></div>}
    <div inert={ask||busy}>{children}</div>
  </dialog>,document.body)
}
export function Remove({action,text='确定移除？'}:{action:()=>void;text?:string}){
  const [ask,set]=useState(false)
  return ask?<div className="lf-row lf-delete"><span>{text}</span>
    <button type="button" className="link" onClick={()=>set(false)}>保留</button>
    <button type="button" className="btn danger" data-life-confirm onClick={action}>确认移除</button></div>:
    <button type="button" className="link lf-remove" data-life-remove onClick={()=>set(true)}><Icon name="trash" size={15}/>移除</button>
}

// A small landscape drawn in the local palette. No location or weather lookup.
export function Landscape({night}:{night:boolean}){
  const pine=(x:number,y:number,h:number,fill:string)=><g key={x} transform={'translate('+x+' '+y+') scale('+h/60+')'}>
    <path d="M0 -62 L-11 -30 -7 -32 -17 -12 -12 -15 -19 -2 Q-2 2 19 -2 L11 -16 16 -13 7 -32 11 -30Z" fill={fill}/>
    <path d="M0 -32V3" stroke={fill} strokeWidth="3"/></g>
  return <svg className="lf-landscape" viewBox="0 0 440 168" preserveAspectRatio="xMaxYMax meet" aria-hidden="true">
    <defs>
      <linearGradient id="lf-hill" x1="0" y1="0" x2="1" y2=".4">
        <stop stopColor={night?'#b4c7be':'#c5d6ac'}/><stop offset="1" stopColor={night?'#648d8c':'#659a80'}/>
      </linearGradient>
      <linearGradient id="lf-edge"><stop stopColor="white" stopOpacity="0"/><stop offset=".29" stopColor="white"/></linearGradient>
      <mask id="lf-fade"><rect width="440" height="168" fill="url(#lf-edge)"/></mask>
    </defs>
    <g mask="url(#lf-fade)">
      <circle cx="273" cy="58" r="42" fill="#fff7d4" opacity=".52"/>
      <circle cx="273" cy="58" r="30" fill={night?'#fff9dc':'#f6b460'}/>
      {night?<g fill="#fffdf0">{[[154,36],[202,67],[344,20],[379,58],[232,14],[416,30],[108,69]].map(([x,y])=>
        <path key={x} d="M0 -5Q.4 0 4 0Q.4 0 0 5Q-.4 0 -4 0Q-.4 0 0 -5" transform={'translate('+x+' '+y+')'}/>)}</g>:
        <path d="M95 61q14-11 35-7 11-24 38-5 23-6 39 12z M314 39q13-11 23-8 13-20 32-3 24-2 42 11z" fill="#fffdf4" opacity=".82"/>}
      <path d="M0 138Q50 116 90 104T170 86Q212 65 252 83T333 72Q379 56 440 83V168H0Z" fill={night?'#93b2ae':'#d4d5aa'}/>
      <path d="M0 148Q105 120 143 98T220 95Q263 113 324 86T440 55V168H0Z" fill="url(#lf-hill)"/>
      <path d="M0 157Q60 104 171 117T293 110Q375 91 440 94V168H0Z" fill={night?'#497b75':'#6a9c79'}/>
      {[132,148,163,174,303,317,419,430].map((x,i)=>pine(x,x>300?110:129,24+i%3*9,night?'#335f60':'#43775c'))}
      <g transform="translate(226 88)">
        <path d="M-14 15L1 0H41L54 16V40H-14Z" fill="#fae2b1"/>
        <path d="M15 15H54V40H15Z" fill="#c69165"/>
        <path d="M29 1V-7H35V4" fill="#855641"/>
        <path d="M-20 16L0 -4H41L60 16H13L0 2 -13 16Z" fill="#954f38"/>
        <path d="M-4 24h9v16h-9z" fill="#714537"/>
        <path d="M23 21h7v8h-7z M38 21h7v8h-7z" fill="#fff3ab"/>
        <path d="M32 -11q9-6 1-10t3-11" fill="none" stroke="white" opacity=".65" strokeWidth="2"/>
      </g>
      <path d="M0 168Q110 113 225 126T440 92V168Z" fill={night?'#356864':'#508666'}/>
      <path d="M226 125Q174 139 233 146T217 168H271Q308 150 243 144T231 125Z" fill="#efd3a4"/>
      <path d="M228 168Q344 140 440 128V168Z" fill="#2c6154"/>
      {[340,358,389,407,441].map((x,i)=>pine(x,155-i*2,[54,74,56,99,70][i],'#27594e'))}
      <path d="M182 38q7-1 10 5 2-6 9-7m-42 14q5 0 7 4 2-4 7-5" fill="none" stroke="#536e60" strokeWidth="1.8" strokeLinecap="round"/>
      <g fill="#f6dc9e">{Array.from({length:23},(_,i)=><circle key={i} cx={84+i*11} cy={145+(i*13)%21} r={i%3?1.2:1.9}/>)}</g>
    </g>
  </svg>
}
