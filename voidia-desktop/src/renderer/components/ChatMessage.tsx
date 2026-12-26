import { memo, useContext, useEffect, useRef, useState, type RefObject } from 'react'
import { CaptureContext } from '../lib/useDesk'
import { ProjectContext } from '../lib/useResearch'
import { renderMarkdownHtml } from '../lib/markdown'
import { readReply } from '../lib/chatText'
import type { ChatItem } from '../lib/useComms'
import { Icon, Mark } from './Icon'

export type Quote = { author:string; text:string }
export type ForkQuote = Quote & { atSeq:number; branchId:string }
type OnQuote = (quote:Quote)=>void
type OnFork = (quote:ForkQuote)=>void

export function DraftQuote({quote,remove}:{quote:Quote;remove:()=>void}) {
  return <div className="draft-quote">
    <details>
      <summary title="展开或收起引用">
        <Icon name="quote" size={15}/><b>{quote.author}</b>
        <span className="truncate">{quote.text}</span><Icon name="down" size={14}/>
      </summary>
      <p>{quote.text}</p>
    </details>
    <button className="icon-btn" type="button" aria-label="移除引用" title="移除引用" onClick={remove}><Icon name="close" size={15}/></button>
  </div>
}

async function copy(text:string) {
  try {
    await navigator.clipboard.writeText(text)
    return '已复制'
  } catch {
    return '复制失败'
  }
}

// Keep the sanitized DOM (including selection and search ranges) intact while typing and streaming.
const Markdown = memo(function Markdown({text}:{text:string}) {
  const html = renderMarkdownHtml(text)
  const timer = useRef<number>(undefined)
  const current = useRef<HTMLButtonElement>(null)
  useEffect(()=>()=>clearTimeout(timer.current),[])
  if (!html) return <p className="message-text whitespace-pre-wrap">{text}</p>
  return <div className="md message-text" dangerouslySetInnerHTML={{__html:html}} onClick={async e=>{
    const button = (e.target as Element).closest<HTMLButtonElement>('[data-copy-code]')
    const source = button?.closest('.md-code')?.querySelector('pre code')
    if (!source) return
    if (current.current) current.current.textContent = '复制'
    clearTimeout(timer.current)
    current.current = button
    const feedback = await copy(source.textContent)
    if (current.current!==button || !button.isConnected) return
    button.setAttribute('aria-live','polite')
    button.textContent = feedback
    timer.current = window.setTimeout(()=>{button.textContent='复制'},1800)
  }}/>
})

export const ChatMessage = memo(function ChatMessage({
  item, persona, onQuote, onFork, provenanceCount = 0, onShowProvenance, onUndoSnapshot,
}:{
  item:ChatItem
  persona:string
  onQuote:OnQuote
  onFork?:OnFork
  provenanceCount?:number
  onShowProvenance?:()=>void
  onUndoSnapshot?:(snapshotId:string)=>void
}) {
  const user = item.role==='user'
  const capture=useContext(CaptureContext)
  const project=useContext(ProjectContext)
  const author = user ? '我' : persona
  const [feedback,setFeedback] = useState('')
  const timer = useRef<number>(undefined)
  useEffect(()=>()=>clearTimeout(timer.current),[])
  const copyMessage = async () => {
    setFeedback(await copy(item.text))
    clearTimeout(timer.current)
    timer.current = window.setTimeout(()=>setFeedback(''),1800)
  }
  const reply = user ? readReply(item.text) : null
  const answerSeq = typeof item.answerSeq === 'number' ? item.answerSeq : undefined
  const branchId = item.branchId || 'main'
  return <article className={user?'user-message':'response'} data-author={author}
    data-answer-seq={answerSeq} data-branch-id={branchId}>
    {user ? <div className="user-bubble message-text">
      {reply.quote!==undefined && <blockquote>{reply.quote}</blockquote>}
      {reply.body}
    </div> : <>
      <strong><Mark size={17}/>{persona}</strong>
      {item.done===false ? <p className="message-text whitespace-pre-wrap" data-streaming>{item.text}</p> :
        <Markdown text={item.text}/>}
    </>}
    {item.done!==false && <div className="message-actions flex-wrap">
      <button className={feedback?'':'message-action'} aria-label="复制消息" title={user?'复制消息':'复制原文（含 Markdown）'} onClick={copyMessage}>
        <Icon name={feedback==='已复制'?'check':'copy'} size={15}/><span role="status">{feedback || '复制'}</span>
      </button>
      <button className="message-action" aria-label="引用消息" title="引用整条消息" onClick={()=>onQuote({author,text:item.text})}>
        <Icon name="quote" size={15}/>引用
      </button>
      {capture && !!item.text && <button className="message-action" aria-label="暂存消息" title="放入思考暂存区"
        onClick={()=>capture({kind:'message',title:author+' · '+(branchId==='main'?'主干':branchId),text:item.text})}>
        <Icon name="tray" size={15}/>暂存
      </button>}
      {!user && project && answerSeq !== undefined && <button className="message-action" aria-label="从回答记结论" title="附上这条回答的来源"
        onClick={()=>project.answer(branchId,answerSeq)}><Icon name="book" size={15}/>记结论</button>}
      {!user && onFork && answerSeq !== undefined && (
        <button className="message-action" aria-label="从此分叉" title="从该节点开只读思考分支" onClick={()=>onFork({author,text:item.text,atSeq:answerSeq,branchId})}>
          <Icon name="switch" size={14}/>分叉
        </button>
      )}
      {!user && (item.toolCount ?? 0) > 0 && (
        <span className="text-[11px] text-ink-3 px-1">工具 {item.toolCount}{(item.toolFailedCount ?? 0) > 0 ? `（失败 ${item.toolFailedCount}）` : ''}</span>
      )}
      {!user && provenanceCount > 0 && onShowProvenance && (
        <button aria-label="查看来源证据" title="查看账本来源与 SHA-256" onClick={onShowProvenance}>
          来源 {provenanceCount}
        </button>
      )}
      {!user && item.snapshotId && onUndoSnapshot && (
        <button aria-label="撤回快照" title={`撤回至快照 ${item.snapshotId}`} onClick={()=>onUndoSnapshot(item.snapshotId!)}>
          撤回快照
        </button>
      )}
    </div>}
  </article>
})

// A selection in another pane, or spanning messages, must not end up in this draft.
export function SelectionQuote({stream,onQuote,onFork}:{stream:RefObject<HTMLDivElement>;onQuote:OnQuote;onFork?:OnFork}) {
  const [action,setAction] = useState<{quote:Quote;atSeq?:number;branchId?:string;left:number;top:number}>()
  useEffect(()=>{
    const log = stream.current
    function update() {
      const selection = window.getSelection()
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null
      const parent = range?.commonAncestorContainer
      const body = (parent instanceof Element ? parent : parent?.parentElement)?.closest('.message-text')
      if (!body || !log.contains(body)) return setAction(undefined)
      const text = selection.toString().trim()
      const rect = range.getBoundingClientRect()
      const frame = log.getBoundingClientRect()
      if (!text || rect.bottom<frame.top || rect.top>frame.bottom) return setAction(undefined)
      const article = body.closest<HTMLElement>('[data-author]')
      const author = article.dataset.author
      const rawSeq = article.dataset.answerSeq ? Number(article.dataset.answerSeq) : undefined
      const atSeq = rawSeq && Number.isSafeInteger(rawSeq) ? rawSeq : undefined
      const branchId = article.dataset.branchId || 'main'
      const width = onFork && atSeq !== undefined ? 154 : 92
      const left = Math.max(6, Math.min(frame.width-width,(rect.left+rect.right)/2-frame.left-width/2))
      const top = rect.top-frame.top>40 ? rect.top-frame.top-38 : Math.min(frame.height-36,rect.bottom-frame.top+6)
      setAction({quote:{author,text},atSeq,branchId,left,top})
    }
    document.addEventListener('selectionchange',update)
    log.addEventListener('scroll',update,true)
    const observer = new ResizeObserver(update)
    observer.observe(log)
    return ()=>{
      document.removeEventListener('selectionchange',update)
      log.removeEventListener('scroll',update,true)
      observer.disconnect()
    }
  },[stream,onFork])
  if (!action) return null
  return <div className="quote-selection flex items-center gap-1" style={{left:action.left,top:action.top}}>
    <button type="button" aria-label="引用选中内容"
      onMouseDown={e=>e.preventDefault()}
      onClick={()=>{window.getSelection()?.removeAllRanges();onQuote(action.quote);setAction(undefined)}}>
      <Icon name="quote" size={15}/>引用
    </button>
    {onFork && action.atSeq !== undefined && (
      <button type="button" aria-label="划句分叉"
        onMouseDown={e=>e.preventDefault()}
        onClick={()=>{
          window.getSelection()?.removeAllRanges()
          onFork({...action.quote,atSeq:action.atSeq!,branchId:action.branchId||'main'})
          setAction(undefined)
        }}>
        <Icon name="switch" size={14}/>分叉
      </button>
    )}
  </div>
}
