import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ChatItem } from './useComms'

// Keep following the tail through textarea growth, panel resizing and reopen. A reader
// who scrolls up stays in place, except for an incoming approval requiring attention.
export function useChatScroll(sessionId:string,items:ChatItem[]) {
  const streamRef = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [away,setAway] = useState(false)
  const [unread,setUnread] = useState(false)
  const jump = useCallback(()=>{
    const log = streamRef.current
    follow.current = true
    setAway(false)
    setUnread(false)
    if (log) log.scrollTop = log.scrollHeight
  },[])
  const onScroll = useCallback(()=>{
    const log = streamRef.current
    if (!log?.clientHeight) return
    const near = log.scrollHeight-log.clientHeight-log.scrollTop<24
    follow.current = near
    setAway(!near)
    if (near) setUnread(false)
  },[])
  useLayoutEffect(jump,[sessionId,jump])
  useLayoutEffect(()=>{
    const observer = new ResizeObserver(()=>follow.current ? jump() : onScroll())
    observer.observe(streamRef.current)
    return ()=>observer.disconnect()
  },[jump,onScroll])
  const tail = items.at(-1)
  useLayoutEffect(()=>{
    if (follow.current || tail?.approval) jump()
    else if (tail) setUnread(true)
  },[tail,jump])
  return {streamRef,jump,onScroll,away,unread}
}
