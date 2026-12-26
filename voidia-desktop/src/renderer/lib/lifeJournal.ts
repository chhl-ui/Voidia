import {validDay} from './life.ts'
export type Moment={id:string;created?:number;rev:number;day:string;text:string;title:string;people:string[];place:string;tags:string[];pinned:boolean;media:Blob[]}
export type Filters={person?:string;place?:string;tag?:string;pinned?:boolean;day?:string}
export const splitTerms=(text:string)=>[...new Set(text.split(/[,，、;；\n]/).map(s=>s.trim()).filter(Boolean))]
export const entryTitle=(v:Moment)=>v.title||v.text.split('\n')[0].slice(0,70)||'生活片段'
export const isPhoto=(b:Blob)=>b.type.startsWith('image/')
export function checkMedia(media:Blob[]){
  if(media.length>6)throw Error('每条最多放 6 份照片或语音')
  let size=0
  for(const m of media){
    if(!(m instanceof Blob)||!m.size||!(/^(?:image\/(?:png|jpeg|webp|gif)|audio\/(?:webm|ogg|mp4|mpeg|x-m4a|wav|x-wav|aac))(?:;|$)/i.test(m.type)))
      throw Error('请选择常用照片或语音文件')
    size+=m.size
  }
  if(size>32*1024*1024)throw Error('一条记录的照片和语音合计最多 32 MiB')
}
export function validateEntry(v:Moment){
  const ok=(s:string,n:number)=>typeof s==='string'&&s.length<=n
  const labels=(terms:string[])=>Array.isArray(terms)&&terms.length<=30&&terms.every(s=>ok(s,60)&&!!s.trim())
  if(!v||v.created!==undefined&&(!Number.isSafeInteger(v.created)||v.created<0)||!ok(v.id,150)||!v.id||!Number.isSafeInteger(v.rev)||v.rev<1||!validDay(v.day)||!ok(v.text,12000)||!ok(v.title,160)||
    !labels(v.people)||!labels(v.tags)||!ok(v.place,160)||typeof v.pinned!=='boolean'||!Array.isArray(v.media))
    throw Error('请核对日期与内容，人物和标签分别限 30 个，每个最多 60 字')
  if(!v.title.trim()&&!v.text.trim()&&!v.media.length)throw Error('写点什么，或添加照片、语音')
  checkMedia(v.media)
}
const recent=(a:Moment,b:Moment)=>b.day.localeCompare(a.day)||(b.created??0)-(a.created??0)||a.id.localeCompare(b.id)
const tokenise=(s:string)=>s.trim().toLowerCase().split(/\s+/).filter(Boolean)
export function findEntries(list:Moment[],query:string,today:string,f:Filters={}){
  let q=query.trim(),date=f.day??''
  const last=String(Number(today.slice(0,4))-1)+today.slice(4)
  if(/^(?:去年|一年前)的?今天/.test(q)){
    if(!validDay(last))return []
    date=last;q=q.replace(/^(?:去年|一年前)的?今天(?:发生了什么)?[？?]?/,'')
  }else if(/^(?:这个月|本月)/.test(q)){
    date=today.slice(0,7);q=q.replace(/^(?:这个月|本月)(?:发生了什么|回顾)?[？?]?/,'')
  }
  const words=tokenise(q)
  return list.filter(v=>{
    if(!v.day.startsWith(date)||f.person&&!v.people.includes(f.person)||f.place&&v.place!==f.place||f.tag&&!v.tags.includes(f.tag)||f.pinned&&!v.pinned)return false
    const content=[v.day,v.title,v.text,v.place,...v.people,...v.tags].join(' ').toLowerCase()
    return words.every(w=>content.includes(w))
  }).sort(recent)
}
export const personal=(list:Moment[],query:string)=>list.filter(v=>v.pinned&&
  tokenise(query).every(w=>[v.title,v.text,v.place,v.day,...v.people,...v.tags].join(' ').toLowerCase().includes(w))).sort(recent)

// One database per workspace and persona. Keep media in the record's transaction;
// no attachment is copied to a project, prompt, remote memory or reminder.
function open(scope:string):Promise<IDBDatabase>{
  if(!scope)throw Error('生活空间尚未就绪')
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open('voidia.moments.'+scope,1)
    req.onupgradeneeded=()=>req.result.createObjectStore('entries',{keyPath:'id'})
    req.onsuccess=()=>resolve(req.result)
    req.onerror=()=>reject(req.error)
  })
}
export async function readMoments(scope:string):Promise<Moment[]>{
  const db=await open(scope)
  try{
    return await new Promise<Moment[]>((resolve,reject)=>{
      const tx=db.transaction('entries','readonly')
      const req=tx.objectStore('entries').getAll()
      tx.oncomplete=()=>{
        try{req.result.forEach(validateEntry);resolve(req.result)}catch{reject(Error('有记录无法读取，已保留原数据'))}
      }
      tx.onabort=()=>reject(tx.error)
    })
  }finally{db.close()}
}
export async function writeMoment(scope:string,v:Moment,remove=false){
  if(!remove)validateEntry({...v,rev:v.rev+1})
  const db=await open(scope)
  try{
    await new Promise<void>((resolve,reject)=>{
      const tx=db.transaction('entries','readwrite'),store=tx.objectStore('entries')
      const req=store.get(v.id)
      let reason:Error
      req.onsuccess=()=>{
        if((req.result?.rev??0)!==v.rev||remove&&!req.result){
          reason=Error('片段已修改或移除，请重新打开');tx.abort();return
        }
        if(remove)store.delete(v.id)
        else store.put({...v,rev:v.rev+1})
      }
      tx.oncomplete=()=>resolve()
      tx.onabort=()=>reject(reason??tx.error??Error('记录未能保存'))
    })
  }finally{db.close()}
}
