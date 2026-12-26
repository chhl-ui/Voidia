import { BrowserWindow, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { validateQuick, type QuickRequest, type QuickResult, type QuickState } from '../shared/quick.ts'

// The palette has an ephemeral storage partition and a separate preload. Only the
// workbench can stage a user-selected File, commit a clip, or submit to Owner.
export function quickWindow(host:BrowserWindow,options:{
  quitting:()=>boolean;showMain:()=>void;alert:(n:number)=>void;hotkey:()=>string
}){
  let popup:BrowserWindow|null=null, state:QuickState|null=null,loaded=false
  let pending:{id:string;finish:(res:QuickResult)=>void}|null=null
  const from=(ev:IpcMainEvent|IpcMainInvokeEvent,win:BrowserWindow)=>
    !!win && !win.isDestroyed() && ev.sender===win.webContents && ev.senderFrame===ev.sender.mainFrame
  const fail=(message:string)=>({ok:false,message})
  const send=()=>{if(loaded && popup && !popup.isDestroyed())popup.webContents.send('quick:state',state)}
  function show(){
    if(!popup || !loaded || popup.isDestroyed() || options.quitting())return
    const area=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const width=Math.min(area.width,616),height=Math.min(area.height,410)
    popup.setBounds({width,height,x:area.x+Math.round((area.width-width)/2),y:area.y+Math.round((area.height-height)*.32)})
    send()
    popup.show()
    popup.focus()
    popup.webContents.send('quick:focus')
  }
  function toggle(){
    if(host.isDestroyed() || options.quitting())return
    if(popup){
      if(popup.isVisible() && popup.isFocused())popup.hide()
      else show()
      return
    }
    const w=popup=new BrowserWindow({show:false,frame:false,alwaysOnTop:true,skipTaskbar:true,fullscreenable:false,
      minimizable:false,maximizable:false,resizable:false,width:616,height:410,backgroundColor:'#f5f8f6',title:'Voidia · 随手记',
      webPreferences:{preload:path.join(__dirname,'../preload/quick.js'),contextIsolation:true,nodeIntegration:false,
        sandbox:true,partition:'voidia-quick',webSecurity:true,webviewTag:false}})
    w.removeMenu()
    w.webContents.session.setPermissionRequestHandler((_c,_p,respond)=>respond(false))
    w.webContents.session.setPermissionCheckHandler(()=>false)
    w.webContents.setWindowOpenHandler(()=>({action:'deny'}))
    w.webContents.on('will-navigate',e=>e.preventDefault())
    w.webContents.on('did-start-loading',()=>{loaded=false})
    w.webContents.on('did-finish-load',()=>{loaded=true;show()})
    w.webContents.on('render-process-gone',()=>{if(!w.isDestroyed())w.destroy()})
    w.on('close',e=>{if(!options.quitting()){e.preventDefault();w.hide()}})
    w.on('closed',()=>{popup=null;loaded=false})
    void w.loadFile(path.join(__dirname,'../renderer/quick.html')).catch(()=>{
      if(!w.isDestroyed())w.destroy()
      if(!host.isDestroyed())host.webContents.send('voidia:push',{type:'desktop-notice',message:'随手记加载失败，请重新构建桌面端'})
    })
  }
  host.webContents.on('did-start-loading',()=>{
    state=null
    popup?.hide()
    send()
    pending?.finish(fail('工作台刷新，请核对结果后再操作'))
  })
  host.on('closed',()=>{pending?.finish(fail('工作台已关闭'));popup?.destroy()})
  ipcMain.on('companion:state',(ev,next:QuickState)=>{
    if(!from(ev,host))return
    state=next
    send()
  })
  ipcMain.on('companion:toggle',ev=>{if(from(ev,host))toggle()})
  ipcMain.handle('companion:hotkey',ev=>from(ev,host)?options.hotkey():'')
  ipcMain.on('companion:alert',(ev,n)=>{
    if(!from(ev,host) || !Number.isSafeInteger(n) || n<0)return
    options.alert(popup?.isFocused()?0:n)
  })
  ipcMain.on('quick:control',(ev,action)=>{
    if(!from(ev,popup))return
    popup.hide()
    if(action==='home' || action==='agenda'){
      options.showMain()
      if(action==='agenda')host.webContents.send('voidia:push',{type:'desktop-action',action:'open-companion'})
    }
  })
  ipcMain.handle('quick:submit',(ev,input:QuickRequest)=>{
    if(!from(ev,popup) || !popup.isVisible() || host.isDestroyed())return fail('请重新打开随手记')
    if(pending)return fail('上一项还在处理')
    let req:QuickRequest
    try{req=validateQuick(state,input)}catch(e){return fail(e.message)}
    return new Promise<QuickResult>(resolve=>{
      const id=randomUUID()
      const timer=setTimeout(()=>pending?.finish(fail('未收到回执，请在工作台核对，避免重复提交')),45000)
      pending={id,finish:r=>{clearTimeout(timer);pending=null;resolve(r)}}
      try {host.webContents.send('companion:request',id,req)}
      catch {pending.finish(fail('工作台连接中断，请重新打开'))}
    })
  })
  ipcMain.on('companion:result',(ev,id,res:QuickResult)=>{
    if(from(ev,host) && pending && id===pending.id)pending.finish(res)
  })
  return {toggle}
}
