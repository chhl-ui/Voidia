import {createContext} from 'react'
import type {AtlasAction,Library,Ref} from './atlas'
import type {HubSeed} from './research'
export const atlasTabs={discover:'跨项目关联',links:'已引用',map:'全局图谱',trail:'研究脉络'}
export type AtlasTab=keyof typeof atlasTabs
export type AtlasSeed={tab:AtlasTab;home?:string;focus?:Ref;link?:string}
export const AtlasContext=createContext<(seed:AtlasSeed)=>void>(null)
export type AtlasModel={
  lib:Library;home:string;focus?:Ref;select:(p:Ref)=>void
  tab:AtlasTab;move:(tab:AtlasTab,p?:Ref,link?:string)=>void
  link?:string;pickLink:(id:string)=>void
  inspect:(seed:HubSeed)=>void
  propose:(a:AtlasAction)=>void
}
export const detailSeed=(p:Ref):HubSeed=>p.id?{project:p.project,tab:'timeline',id:'finding:'+p.id+':'+p.rev}:{project:p.project,tab:'home'}
export function fullDate(t:number){
  const d=new Date(t)
  return d.getFullYear()+'.'+String(d.getMonth()+1).padStart(2,'0')+'.'+String(d.getDate()).padStart(2,'0')
}
