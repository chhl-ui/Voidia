import { useCallback, useEffect, useRef, useState } from 'react'
import { newBoard, readBoard, type Board } from './whiteboard'

// Keep the active board first. A single transaction updates the order, changed boards
// and deletions together. IndexedDB serializes writes even during rapid typing.
function openLibrary(scope:string):Promise<IDBDatabase> {
  return new Promise((resolve,reject)=>{
    if (!scope) throw Error('缺少工作区标识')
    const request = indexedDB.open('voidia.whiteboards.'+scope,1)
    request.onupgradeneeded = ()=>request.result.createObjectStore('boards')
    request.onerror = ()=>reject(request.error)
    request.onsuccess = ()=>resolve(request.result)
  })
}
async function load(db:IDBDatabase):Promise<Board[]> {
  const store = db.transaction('boards').objectStore('boards')
  const order = store.get('order')
  const records = store.getAll()
  return new Promise((resolve,reject)=>{
    store.transaction.onabort = ()=>reject(store.transaction.error)
    store.transaction.oncomplete = ()=>{
      try {
        if (!records.result.length) return resolve([])
        const boards = records.result.filter(r=>!Array.isArray(r)).map(readBoard)
        const ids = order.result
        const map = new Map(boards.map(b=>[b.id,b]))
        if (!Array.isArray(ids) || !ids.length || ids.length!==records.result.length-1 ||
            new Set(ids).size!==ids.length || ids.some(id=>!map.has(id))) throw Error('白板目录损坏')
        resolve(ids.map(id=>map.get(id)!))
      } catch (error) { reject(error) }
    }
  })
}

function save(db:IDBDatabase,before:Board[],after:Board[]):Promise<void> {
  return new Promise((resolve,reject)=>{
    const tx = db.transaction('boards','readwrite')
    tx.oncomplete = ()=>resolve()
    tx.onabort = ()=>reject(tx.error)
    const store = tx.objectStore('boards')
    try {
      const ids = after.map(b=>b.id)
      store.put(ids,'order')
      for (const old of before) if (!ids.includes(old.id)) store.delete(old.id)
      for (const b of after) if (!before.includes(b)) store.put(b,b.id)
    } catch (error) {
      tx.abort()
      reject(error)
    }
  })
}

export function useBoardLibrary(active:boolean) {
  const [opened,setOpened] = useState(false)
  const [boards,setBoards] = useState<Board[]>([])
  const [status,setStatus] = useState<'loading'|'unavailable'|'saving'|'saved'|'error'>('loading')
  const database = useRef<IDBDatabase>(null)
  const saved = useRef<Board[]>([])
  const pending = useRef(Promise.resolve())
  const dirty = useRef(false)
  const [blocked,setBlocked] = useState(false)
  const [retry,tryAgain] = useState(0)
  // Keep the editor in memory on navigation. A failed save must not discard local edits.
  useEffect(()=>{ if (active) setOpened(true) },[active])
  useEffect(()=>{
    if (!opened) return
    let closed = false
    openLibrary(window.voidia?.boardScope).then(async db=>{
      if (closed) { db.close(); return }
      database.current = db
      const contents = await load(db)
      if (!closed) {
        saved.current = contents
        setBoards(contents.length ? contents : [newBoard()])
      }
    }).catch(()=>{ if (!closed) setStatus('unavailable') })
    return ()=>{ closed=true; database.current?.close() }
  },[opened])
  useEffect(()=>{
    if (!boards.length) return
    let latest = true
    dirty.current = true
    setStatus('saving')
    pending.current = pending.current.then(async ()=>{
      if (!latest) return
      if (boards!==saved.current) await save(database.current,saved.current,boards)
      saved.current = boards
      if (latest) { dirty.current=false; setStatus('saved'); setBlocked(false) }
    }).catch(()=>{ if (latest) setStatus('error') })
    return ()=>{ latest=false }
  },[boards,retry])
  useEffect(()=>{
    const protect = (e:BeforeUnloadEvent)=>{
      if (!dirty.current) return
      e.preventDefault()
      setBlocked(true)
    }
    window.addEventListener('beforeunload',protect)
    return ()=>window.removeEventListener('beforeunload',protect)
  },[])
  const id = boards[0]?.id
  const update = useCallback((patch:Partial<Pick<Board,'view'|'scene'|'name'>>)=>{
    setBoards(list=>list[0].id!==id?list:[{...list[0],...patch},...list.slice(1)])
  },[id])
  function dismiss(allowUnload=false) {
    // New edits re-arm the unload guard. Explicit permission never deletes the in-memory copy.
    if (allowUnload) dirty.current=false
    setBlocked(false)
  }
  return {boards,setBoards,status,update,retry:()=>tryAgain(i=>i+1),blocked,dismiss}
}

export type LibraryControls = ReturnType<typeof useBoardLibrary>
