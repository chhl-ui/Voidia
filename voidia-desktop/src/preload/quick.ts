import { contextBridge,ipcRenderer,webUtils } from 'electron'
import type { QuickForm, QuickState, QuickRequest } from '../shared/quick.ts'

if(location.protocol==='file:' && location.pathname.endsWith('/quick.html'))contextBridge.exposeInMainWorld('quick',{
  onState(callback:(state:QuickState)=>void){
    const receive=(_event:unknown,state:QuickState)=>callback(state)
    ipcRenderer.on('quick:state',receive)
    return ()=>ipcRenderer.removeListener('quick:state',receive)
  },
  onFocus(callback:()=>void){
    const focus=()=>callback()
    ipcRenderer.on('quick:focus',focus)
    return ()=>ipcRenderer.removeListener('quick:focus',focus)
  },
  control(action:'hide'|'home'|'agenda'){ipcRenderer.send('quick:control',action)},
  async submit({mode,token,text,project,at}:QuickForm,files:File[]){
    const paths:string[]=[]
    let image:QuickRequest['image']
    if(!Array.isArray(files) || files.length>16)throw Error('每次最多添加 16 个文件')
    for(const file of files){
      const source=webUtils.getPathForFile(file)
      if(source){paths.push(source);continue}
      if(image || !file.type.startsWith('image/') || file.size>20*1024*1024)throw Error('每次可粘贴一张 20 MiB 以内的图片')
      const reader=new FileReader()
      const base64=await new Promise<string>((resolve,reject)=>{
        reader.onload=()=>resolve(String(reader.result).split(',')[1])
        reader.onerror=()=>reject(Error('无法读取粘贴的图片'))
        reader.readAsDataURL(file)
      })
      image={base64,mimeType:file.type}
    }
    // Ignore renderer-provided paths. Only real OS-backed files can supply them.
    return ipcRenderer.invoke('quick:submit',{mode,token,text,project,at,paths,image})
  },
})
