import type { Persona } from '../lib/companion'

// Two original line emblems share the same 40-unit orbit.
export function Seal({view,size=34,active=false}:{view:Persona;size?:number;active?:boolean}){
  const night=view==='priestess'
  return <svg className="presence-seal" data-active={active} width={size} height={size} viewBox="0 0 40 40"
      aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="20" cy="20" r="17.8" fill="currentColor" fillOpacity=".06" strokeOpacity=".32"/>
    {night?<><path d="M24 9a11.7 11.7 0 1 0 6 15.6A10.6 10.6 0 0 1 24 9Z" fill="currentColor" fillOpacity=".17"/>
      <path d="M27 11q0 6.2 5.4 6.2Q27 17.2 27 23.5q0-6.3-5.5-6.3Q27 17.2 27 11Z" fill="currentColor" strokeWidth=".7"/>
      <circle cx="14" cy="22" r="1" fill="currentColor" stroke="none"/></>:
      <><path d="M8 25 19 8l3 5-8 12zm9 0 7-10 7 10h-5l-2-3-2 3Z" strokeWidth="1.05" fill="currentColor" fillOpacity=".74"/>
      <path d="M12 29h16" opacity=".62"/></>}
    <g className="seal-orbit"><path d="M2.2 20a17.8 17.8 0 0 1 12-16.8"/><circle cx="34" cy="31" r="2.1" fill="currentColor" stroke="none"/></g>
  </svg>
}

export function Sky({view}:{view:Persona}){
  const night=view==='priestess'
  return <svg className="presence-sky" aria-hidden="true" viewBox="0 0 370 128" preserveAspectRatio="xMaxYMid slice"
    fill="none" stroke="currentColor" strokeWidth=".75">
    <g transform="translate(288 59)">
      {[27,40,59,83].map((r,i)=><circle key={r} r={r} opacity={.32-i*.05} strokeDasharray={i===2?'2 3':undefined}/>)}
      {night?<path d="M6-17a18 18 0 1 0 11 22A17 17 0 0 1 6-17Z" fill="#efd9bc" stroke="none"/>:
        <><circle r="16" fill="#cbead8" stroke="none"/><path d="M0-32v64M-32 0h64" stroke="#538475"/>
          <circle r="7" stroke="none" fill="#619d85"/></>}
      <path d="M-61 39 0 0 49-53M-105-28-62-16 0 0 88 12" opacity=".28"/>
      {[[49,-53],[-61,39],[-62,-16],[59,8],[22,-24],[-38,-10]].map(([x,y])=>
        <circle key={x} cx={x} cy={y} r={1.9} fill="currentColor" stroke="none"/>)}
    </g>
    {Array.from({length:10},(_,i)=><path key={i} opacity={.32-i*.021}
      d={'M35 '+(132+i*2)+' Q 165 '+(65+i*2)+' 235 '+(94+i*4)+' T 385 '+(66+i*7)}/>)}
  </svg>
}
