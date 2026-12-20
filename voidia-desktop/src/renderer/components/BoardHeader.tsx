import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import type { LibraryControls } from '../lib/boardStore'
import { newBoard, readBoard, type Board } from '../lib/whiteboard'
import { Icon } from './Icon'

type Action = 'rename'|'delete'|'help'

export function BoardButton({label,icon,tip,pressed,...props}:ComponentProps<'button'> & {
  label:string; icon:ComponentProps<typeof Icon>['name']; tip?:string; pressed?:boolean
}) {
  return <button type="button" className="icon-btn" title={tip||label} aria-label={label} aria-pressed={pressed} {...props}>
    <Icon name={icon}/>
  </button>
}

function backup(board:Board) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([JSON.stringify(board)],{type:'application/json'}))
  a.download = board.name.replace(/[\\/:*?"<>|]/g,'_')+'.voidia-board.json'
  a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),30000)
}

export function BoardHeader({library,canUndo,canRedo,onUndo,onRedo,search,modeToggle}:{
  library:LibraryControls;canUndo:boolean;canRedo:boolean;onUndo:()=>void;onRedo:()=>void;search:()=>void;modeToggle?:ReactNode
}) {
  const {boards,setBoards,status,retry,update} = library
  const board = boards[0]
  const [menu,open] = useState<'switch'|'more'|''>('')
  const [action,show] = useState<Action>()
  const [error,warn] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const head = useRef<HTMLElement>(null)
  useEffect(()=>{
    if (!menu) return
    function close(e:PointerEvent) { if (!head.current?.contains(e.target as Node)) open('') }
    document.addEventListener('pointerdown',close)
    return ()=>document.removeEventListener('pointerdown',close)
  },[menu])
  async function restore(file:File) {
    if (!file) return
    try {
      const copy = readBoard(JSON.parse(await file.text()))
      copy.id = crypto.randomUUID()
      copy.name = copy.name.slice(0,75)+' · 副本'
      setBoards(list=>[copy,...list])
    } catch { warn('无法导入，请选择由白板导出的 JSON 文件。') }
  }
  function add() {
    let index=1
    while (boards.some(b=>b.name==='未命名白板 '+index)) index++
    setBoards([newBoard('未命名白板 '+index),...boards])
  }
  return <header className="wb-head" ref={head} onKeyDown={e=>{if(e.key==='Escape') open('')}} onClick={e=>{
    if (!(e.target as Element).closest('[aria-expanded]')) open('')
  }}>
    {modeToggle}
    <button className="wb-name" aria-label="切换白板" aria-expanded={menu==='switch'}
      title={board.name+' · 切换白板'} onClick={()=>open(menu==='switch'?'':'switch')}>
      <Icon name="whiteboard" size={19}/><b>{board.name}</b><Icon name="down" size={15}/>
    </button>
    <BoardButton label="新建白板" icon="plus" onClick={add}/>
    {menu==='switch' && <div className="wb-menu wb-switch">
      <small>我的白板 · {boards.length}</small>
      {boards.map(b=><button key={b.id} data-board={b.id} aria-current={b===board} title={b.name}
        onClick={()=>setBoards([b,...boards.filter(other=>other!==b)])}>
        <Icon name="whiteboard" size={16}/><span>{b.name}</span>{b===board && <Icon name="check" size={15}/>}
      </button>)}
    </div>}
    <div className="spacer"/>
    {status==='error' ? <button role="alert" className="danger" onClick={retry}>未保存 · 重试</button> :
      <small role="status" title="仅保存在本机，不会发送到对话">
        <Icon name={status==='saved'?'check':'clock'} size={14}/>{status==='saved'?'已保存到本机':'保存中'}
      </small>}
    <BoardButton label="撤销" tip="撤销 · Ctrl+Z" icon="undo" disabled={!canUndo} onClick={onUndo}/>
    <BoardButton label="重做" tip="重做 · Ctrl+Y" icon="redo" disabled={!canRedo} onClick={onRedo}/>
    <i/>
    <BoardButton label="查找便签" tip="查找便签 · Ctrl+F" icon="search" onClick={search}/>
    <BoardButton label="白板选项" icon="more" aria-expanded={menu==='more'} onClick={()=>open(menu==='more'?'':'more')}/>
    {menu==='more' && <div className="wb-menu wb-options">
      <button onClick={()=>show('rename')}><Icon name="edit" size={16}/>重命名白板</button>
      <button onClick={()=>backup(board)}><Icon name="save" size={16}/>导出白板</button>
      <button onClick={()=>file.current.click()}><Icon name="upload" size={16}/>导入为新白板</button>
      <button onClick={()=>show('help')}><Icon name="help" size={16}/>操作与快捷键</button>
      <button className="danger" onClick={()=>show('delete')}><Icon name="trash" size={16}/>删除白板</button>
    </div>}
    <input ref={file} hidden type="file" accept=".json" onChange={e=>{void restore(e.target.files[0]);e.target.value=''}}/>
    {error && <button role="alert" className="wb-error" onClick={()=>warn('')}>{error}<Icon name="close" size={16}/></button>}
    {action && <BoardDialog action={action} name={board.name} close={()=>show(undefined)} done={name=>{
      if (action==='rename') update({name})
      if (action==='delete') setBoards(boards.length>1?boards.slice(1):[newBoard()])
      show(undefined)
    }}/>}
  </header>
}

function BoardDialog({action,name,close,done}:{action:Action;name:string;close:()=>void;done:(name:string)=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [value,set] = useState(name)
  useLayoutEffect(()=>{
    const el = dialog.current
    el.showModal()
    el.querySelector('input')?.select()
    return ()=>el.close()
  },[])
  const title = {rename:'重命名白板',delete:'删除白板',help:'操作与快捷键'}[action]
  return <dialog ref={dialog} aria-label={title} className="project-create-dialog wb-dialog" onCancel={close}>
    <form onSubmit={e=>{e.preventDefault();done(value.trim())}}>
      <header><h2>{title}</h2><button type="button" className="icon-btn" aria-label="关闭" onClick={close}><Icon name="close"/></button></header>
      {action==='rename'?<input aria-label="白板名称" value={value} onChange={e=>set(e.target.value)} required maxLength={80}/> :
        action==='delete'?<p>删除「{name}」及其中所有内容？操作无法撤销。需要保留副本时，请先导出白板。</p> :
        <dl>{[
          ['新建便签','双击空白处或按 T'],['编辑便签','双击或选中后按 Enter'],['完成编辑','Ctrl+Enter 或点空白处'],
          ['添加分支','选中或编辑时按 Tab'],['移动多个对象','Shift 多选后拖动'],['移动画布','拖动空白处或按住空格拖动'],
          ['缩放 / 适应全部','滚轮 / F'],['画笔 / 连线 / 选择','P / L / V'],['查找便签','Ctrl+F'],
          ['复制便签 / 删除选中项','Ctrl+D / Delete'],['撤销 / 重做','Ctrl+Z / Ctrl+Y'],
        ].map(([what,how])=><div key={what}><dt>{what}</dt><dd>{how}</dd></div>)}</dl>}
      <footer>{action!=='help' && <button type="button" className="btn" onClick={close}>取消</button>}
        <button className={'btn '+(action==='delete'?'danger':'primary')} disabled={!value.trim()} type="submit">
          {action==='delete'?'确认删除':action==='help'?'知道了':'保存'}</button></footer>
    </form>
  </dialog>
}
