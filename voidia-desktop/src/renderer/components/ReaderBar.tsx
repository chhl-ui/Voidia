import { Icon } from './Icon'

type Props = {
  page:number
  total:number
  label:string
  go:(n:number)=>void
  zoom:(step:number)=>void
}

export function ReaderBar({page,total,label,go,zoom}:Props) {
  return <form className="pdf-pager" onSubmit={e=>{
    e.preventDefault()
    const input = e.currentTarget.elements.namedItem('page') as HTMLInputElement
    go(input.valueAsNumber)
    input.blur()
  }}>
    <button type="button" className="icon-btn" aria-label="上一页" disabled={page===1} onClick={()=>go(page-1)}><Icon name="left" size={15}/></button>
    <input key={page} type="number" name="page" aria-label={label+' 页码'} title="输入页码，按回车跳转"
      min={1} max={total} required defaultValue={page} onFocus={e=>e.target.select()} onBlur={e=>{e.target.value=String(page)}}/>
    <span>/ {total}</span>
    <button type="button" className="icon-btn" aria-label="下一页" disabled={page>=total} onClick={()=>go(page+1)}><Icon name="right" size={15}/></button>
    <button type="button" className="icon-btn" title="缩小" aria-label="缩小" onClick={()=>zoom(-1)}><Icon name="minus" size={16}/></button>
    <button type="button" className="link" onClick={()=>zoom(0)}>适应</button>
    <button type="button" className="icon-btn" title="放大" aria-label="放大" onClick={()=>zoom(1)}><Icon name="plus" size={16}/></button>
  </form>
}
