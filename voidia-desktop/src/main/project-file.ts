/**
 * Desktop-only project versions. Inputs are relative to one named project.
 * checkedPath rejects links, escapes, aliases and protected roots including
 * the data directory. Only opaque, scope-derived blob names go into the app
 * profile. Data imports read only pinned blobs. Reports and ZIP files use
 * exclusive creation under the rechecked project directory, never overwrite.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {crc32} from 'node:zlib'
import {formatReport} from './report-format.ts'
import {checkedPath,canonicalProtectedPath,validName,previewFile} from './workspace-fs.ts'

type Env={workspace:string;profile:string;scope:string;protectedRoots:string[];print?:(html:string)=>Promise<Buffer>}
type Ref={path:string;digest:string}
type Version=Ref & {title:string;version:number;note?:string;status?:string;time?:number}
type Request=Ref & {op:'probe'|'capture'|'preview'|'export'|'dataset'|'report';persona:string;project:string;size?:number;mtime?:number;versions?:Version[]
  format?:string;report?:Parameters<typeof formatReport>[0]}
const hash=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex')
const MB=1024*1024
const maxFile=100*MB

async function readStable(file:string,bytes=maxFile,keep=true) {
  const handle=await fs.promises.open(file,'r')
  try{
    const st=await handle.stat()
    if(!st.isFile() || st.nlink!==1)throw Error('仅支持独立的常规文件')
    if(st.size>Math.min(bytes,maxFile))throw Error(bytes===12*MB?'原始数据超过 12 MiB':'超出单文件 100 MiB 或整包 200 MiB 的限制')
    const data=Buffer.alloc(keep?st.size:Math.min(st.size,256*1024))
    const digest=createHash('sha256')
    let pos=0
    while(pos<st.size) {
      const offset=keep?pos:0
      const n=await handle.read(data,offset,Math.min(256*1024,st.size-pos),pos)
      if(!n.bytesRead)throw Error('文件正在变化，请重试')
      digest.update(data.subarray(offset,offset+n.bytesRead))
      pos+=n.bytesRead
    }
    const after=await handle.stat()
    if(after.size!==st.size || after.mtimeMs!==st.mtimeMs || after.ctimeMs!==st.ctimeMs)throw Error('文件正在变化，请重试')
    return {data,size:st.size,mtime:st.mtimeMs,digest:digest.digest('hex')}
  }finally{await handle.close()}
}

// Bounded, uncompressed ZIP with UTF-8 entry names and no executable flags.
// Members are constructed here, never taken as destination paths from IPC.
function zip(entries:{name:string;data:Buffer}[]) {
  const parts:Buffer[]=[],index:Buffer[]=[]
  let offset=0
  for(const {name,data} of entries){
    const label=Buffer.from(name)
    const local=Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20,4)
    local.writeUInt16LE(0x800,6)
    local.writeUInt16LE(33,12)
    local.writeUInt32LE(crc32(data),14)
    local.writeUInt32LE(data.length,18)
    local.writeUInt32LE(data.length,22)
    local.writeUInt16LE(label.length,26)
    const central=Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(20,4)
    local.copy(central,6,4)
    central.writeUInt32LE(offset,42)
    parts.push(local,label,data)
    index.push(central,label)
    offset+=local.length+label.length+data.length
  }
  const end=Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length,8)
  end.writeUInt16LE(entries.length,10)
  end.writeUInt32LE(index.reduce((n,b)=>n+b.length,0),12)
  end.writeUInt32LE(offset,16)
  return Buffer.concat([...parts,...index,end])
}

async function writeNew(dest:string,bytes:Buffer){
  const handle=await fs.promises.open(dest,'wx',0o600)
  try{await handle.writeFile(bytes);await handle.sync()}
  catch(e){await handle.close();await fs.promises.unlink(dest).catch(()=>{});throw e}
  finally{await handle.close()}
}
export async function projectFile(env:Env,req:Request) {
  try {
    const project=validName(req?.project)
    if(!['prts','priestess'].includes(req.persona))throw Error('无效的人格范围')
    const root=fs.realpathSync.native(env.workspace)
    const protectedRoots=env.protectedRoots.map(canonicalProtectedPath)
    const relative=(file:string)=>{
      if(typeof file!=='string' || file.length>4096 || !file.startsWith(project+'/'))throw Error('请选择本项目文件')
      file.split('/').forEach(validName)
      return file
    }
    const storage=(create=false)=>{
      const profile=fs.realpathSync.native(env.profile)
      const scope=hash(JSON.stringify([env.scope,req.persona,project]))
      const folder='project-versions-'+scope
      if(create && !fs.existsSync(path.join(profile,folder)))fs.mkdirSync(path.join(profile,folder))
      return checkedPath(profile,folder,[],true)
    }
    const key=(r:Ref)=>{
      if(typeof r.digest!=='string'|| !/^[a-f0-9]{64}$/.test(r.digest))throw Error('无效的版本摘要')
      return hash(JSON.stringify([relative(r.path),r.digest]))+'.bin'
    }
    const archived=async(r:Ref,budget?:number)=>{
      const file=key(r)
      const dir=storage()
      const blob=await readStable(checkedPath(dir,file,[]),budget)
      if(blob.digest!==r.digest)throw Error('归档校验失败，已停止使用该版本')
      return {dir,file,...blob}
    }
    if(req.op==='probe'||req.op==='capture'){
      const p=relative(req.path)
      const target=checkedPath(root,p,protectedRoots)
      const {data,...info}=await readStable(target,maxFile,req.op==='capture')
      if(req.op==='capture'){
        if(req.mtime!==info.mtime || req.size!==info.size || (req.digest && req.digest!==info.digest))throw Error('文件已变化，刷新后再保存')
        const dir=storage(true)
        const ref={path:p,digest:info.digest}
        try{await writeNew(path.join(dir,key(ref)),data)}
        catch(e){if(e.code!=='EEXIST')throw e;await archived(ref)}
      }
      return {ok:true,...info}
    }
    if(req.op==='dataset'){
      if(!/\.(csv|tsv|dat|txt|json|xlsx?)$/i.test(relative(req.path)))throw Error('不支持此数据文件')
      const blob=await archived(req,12*MB)
      return {ok:true,bytes:blob.data}
    }
    if(req.op==='report'){
      checkedPath(root,project,protectedRoots,true)
      const bytes=await formatReport(req.report,req.format,zip,env.print)
      const dir=checkedPath(root,project,protectedRoots,true)
      const dest='实验报告-'+new Date().toISOString().slice(0,10)+'-'+randomUUID().slice(0,8)+'.'+req.format
      await writeNew(path.join(dir,dest),bytes)
      return {ok:true,relPath:project+'/'+dest,digest:hash(bytes)}
    }
    if(req.op==='preview'){
      const blob=await archived(req)
      const name=path.posix.basename(req.path)
      const result=previewFile(blob.dir,blob.file,[],name)
      if(!result.ok)throw Error('该版本无法预览')
      const {absPath,...preview}=result as any
      return {...preview,relPath:req.path}
    }
    if(req.op!=='export'||!Array.isArray(req.versions)||!req.versions.length||req.versions.length>50)
      throw Error('每次可导出 1 至 50 个版本')
    let remaining=200*MB
    const entries:{name:string;data:Buffer}[]=[],manifest=[]
    for(const v of req.versions){
      if(!Number.isSafeInteger(v?.version)||v.version<1 || typeof v.title!=='string' || v.title.length>240)
        throw Error('版本清单有误')
      const {data}=await archived(v,remaining)
      remaining-=data.length
      const name='files/'+(entries.length+1)+'-v'+v.version+'/'+path.posix.basename(v.path)
      entries.push({name,data})
      manifest.push({name,source:v.path,title:v.title,version:v.version,sha256:v.digest,
        time:typeof v.time==='number'?v.time:undefined,status:String(v.status??'').slice(0,24),note:String(v.note??'').slice(0,2000)})
    }
    entries.push({name:'manifest.json',data:Buffer.from(JSON.stringify({project,versions:manifest},null,2))})
    const dir=checkedPath(root,project,protectedRoots,true)
    const dest='成果包-'+new Date().toISOString().slice(0,10)+'-'+randomUUID().slice(0,8)+'.zip'
    await writeNew(path.join(dir,dest),zip(entries))
    return {ok:true,relPath:project+'/'+dest}
  }catch(e){
    return {ok:false,missing:req?.op==='probe' && e.code==='ENOENT',
      error:e.code==='ENOENT'?'文件或留存的版本不存在':e.code?'无法访问项目文件，请检查权限和磁盘空间':e.message}
  }
}
