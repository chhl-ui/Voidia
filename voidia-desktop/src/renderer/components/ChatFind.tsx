import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ChatItem } from '../lib/useComms'
import { literalPattern } from '../lib/chatText'
import { Icon } from './Icon'

const limit = 1000

// Search rendered text. A literal can cross inline Markdown and syntax spans, but not two cells,
// paragraphs or messages. CSS highlights leave React's DOM and the native selection untouched.
function matches(log:HTMLElement, query:string, cache:WeakMap<Element,Range[]>) {
  const hits:Range[] = []
  if (!query.trim()) return hits
  const pattern = literalPattern(query)
  let nodes:Text[] = []
  function flush() {
    if (!nodes.length) return
    const value = nodes.map(n=>n.data).join('')
    let cursor = 0, base = 0
    for (const match of value.matchAll(pattern)) {
      if (hits.length>limit) break
      const start = match.index, end = start+match[0].length
      while (base+nodes[cursor].length<=start) base += nodes[cursor++].length
      const range = new Range()
      range.setStart(nodes[cursor],start-base)
      while (base+nodes[cursor].length<end) base += nodes[cursor++].length
      range.setEnd(nodes[cursor],end-base)
      hits.push(range)
    }
    nodes = []
  }
  function visit(node:Node) {
    if (hits.length>limit) return
    if (node instanceof Text) {nodes.push(node);return}
    if (!(node instanceof Element) || node.matches('.md-code-head,button')) return
    const block = node.matches('div,p,li,th,td,pre,blockquote,br,hr,h1,h2,h3,h4,h5,h6')
    if (block) flush()
    node.childNodes.forEach(visit)
    if (block) flush()
  }
  for (const root of log.querySelectorAll('.message-text')) {
    // The finalized message elements are memoized and immutable. Only rescan the live delta.
    const cached = cache.get(root)
    if (cached) hits.push(...cached)
    else {
      const start = hits.length
      visit(root)
      flush()
      if (!root.hasAttribute('data-streaming') && hits.length<=limit) cache.set(root,hits.slice(start))
    }
    if (hits.length>limit) break
  }
  return hits
}

function reveal(log:HTMLElement,range:Range) {
  const parent = range.startContainer.parentElement
  const quote = parent?.closest('.user-bubble blockquote')
  if (quote) quote.scrollTop += range.getBoundingClientRect().top-quote.getBoundingClientRect().top-10
  const rect = range.getBoundingClientRect()
  const frame = log.getBoundingClientRect()
  log.scrollTop += rect.top-frame.top + (rect.height-frame.height)/2
  const scroller = parent?.closest('pre,.md-table-wrap,.md-math-block')
  if (scroller) {
    const area = scroller.getBoundingClientRect()
    if (rect.left<area.left || rect.right>area.right) scroller.scrollLeft += rect.left-area.left-16
  }
}

export function ChatFind({stream,items,close}:{
  stream:RefObject<HTMLDivElement>;items:ChatItem[];close:()=>void
}) {
  const [query,setQuery] = useState('')
  const [counter,setCounter] = useState('')
  const ranges = useRef<Range[]>([])
  const index = useRef(0)
  const previous = useRef('')
  const cache = useRef(new WeakMap<Element,Range[]>())
  function select(next:number,scroll:boolean) {
    const found = ranges.current
    const count = Math.min(limit,found.length)
    CSS.highlights.delete('chat-current')
    if (!count) {
      setCounter(query.trim() ? '未找到' : '')
      return
    }
    index.current = (next+count)%count
    const current = found[index.current]
    const highlight = new Highlight(current)
    highlight.priority = 1
    CSS.highlights.set('chat-current',highlight)
    setCounter((index.current+1)+'/'+count+(found.length>limit?'+':''))
    if (scroll) reveal(stream.current,current)
  }
  useLayoutEffect(()=>{
    const first = previous.current!==query || !ranges.current.length
    if (previous.current!==query) cache.current = new WeakMap()
    previous.current = query
    const found = matches(stream.current,query,cache.current)
    ranges.current = found
    if (found.length) CSS.highlights.set('chat-results',new Highlight(...found.slice(0,limit)))
    select(first ? 0 : Math.min(index.current,found.length-1),first)
    return ()=>{
      CSS.highlights.delete('chat-results')
      CSS.highlights.delete('chat-current')
    }
  },[query,items])
  const move = (step:number)=>select(index.current+step,true)
  return <div className="chat-find search" role="search" aria-label="当前会话" onKeyDown={e=>{
    if (e.nativeEvent.isComposing || e.key!=='Enter' || !(e.target instanceof HTMLInputElement)) return
    e.preventDefault()
    move(e.shiftKey?-1:1)
  }}>
    <Icon name="search" size={15}/>
    <input autoFocus aria-label="查找对话内容" placeholder="查找已加载的消息" maxLength={200} value={query}
      onChange={e=>setQuery(e.target.value)}/>
    <output title={counter.endsWith('+')?'仅定位前 1,000 处':undefined}>{counter}</output>
    <button className="icon-btn" aria-label="上一处" title="上一处 · Shift+Enter" disabled={!ranges.current.length} onClick={()=>move(-1)}><Icon name="left" size={16}/></button>
    <button className="icon-btn" aria-label="下一处" title="下一处 · Enter" disabled={!ranges.current.length} onClick={()=>move(1)}><Icon name="right" size={16}/></button>
    <button className="icon-btn" aria-label="关闭对话查找" title="关闭 · Esc" onClick={close}><Icon name="close" size={16}/></button>
  </div>
}
