// Deliberately small. No owner RPC, clipboard polling, chat transcript or filesystem API in the palette.
export type QuickState={
  token:string;draftKey:string;view:'prts'|'priestess';session:string;branch:string;project:string;projects:string[];status:string
  canAsk:boolean;canSave:boolean;reason:string;count:number;quiet:boolean;answer?:string
}
export type QuickMode='clip'|'ask'|'remind'
export type QuickForm={token:string;mode:QuickMode;text:string;project:string;at?:number}
export type QuickRequest=QuickForm & {paths:string[];image?:{base64:string;mimeType:string}}
export type QuickResult={ok:boolean;message:string}
export function validateQuick(state:QuickState,r:QuickRequest,now=Date.now()):QuickRequest{
  if(!state?.token || r?.token!==state.token)throw Error('工作区或会话已经切换，请核对目标')
  const {mode,text,project,paths,at,image}=r
  if(!['clip','ask','remind'].includes(mode) || typeof text!=='string' || text.length>100000 ||
    !Array.isArray(paths) || paths.length>16 || !paths.every(s=>typeof s==='string' && s.trim() && s.length<=4096))
    throw Error('请检查文字或附件，每次最多 16 个文件')
  if(image && (paths.length>=16 || typeof image.base64!=='string' || !image.base64 || image.base64.length>28000000 ||
    !['image/png','image/jpeg','image/gif','image/webp'].includes(image.mimeType)))throw Error('请检查粘贴的图片')
  if(project!==state.project && (!project || !state.projects.includes(project)))throw Error('请选择可用项目')
  if(!text.trim() && (mode!=='clip' || (!paths.length && !image)))throw Error('请先输入内容')
  if(mode==='ask'){
    if(project!==state.project || !state.canAsk)throw Error(state.reason || '当前会话不可用')
    if(text.trim().startsWith('/'))throw Error('请在工作台执行命令')
  }else if(!state.canSave)throw Error('工作区尚未就绪')
  if(mode==='remind' && (paths.length || image || !Number.isSafeInteger(at) || at<=now || text.length>500))
    throw Error('请设置未来的时间，提醒限 500 字纯文字')
  return {token:r.token,mode,text,project,paths,...(mode==='remind'?{at}:{}),
    ...(image?{image:{mimeType:image.mimeType,base64:image.base64}}:{})}
}
