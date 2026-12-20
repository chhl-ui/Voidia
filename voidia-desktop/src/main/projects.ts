
// Owner-only. Accept exact direct directory names, never follow project or .git links.
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
const run = promisify(execFile)
import {resolveInsideWorkspace} from './workspace-fs.ts'
import {validateProjectName} from './validate.ts'

async function projects(workspace) {
  const root = await fs.realpath(workspace)
  const entries = await fs.readdir(root,{withFileTypes:true})
  const names = entries.filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => e.name).sort((a,b)=>a.localeCompare(b,'zh-CN'))
  return {root, names}
}

async function projectGitContext(workspace,name) {
  const {root,names} = await projects(workspace)
  if (!names.includes(name)) throw Error('项目不存在或超出工作区')
  const {absPath:cwd} = resolveInsideWorkspace(root,name)
  if (path.relative(root,cwd) !== name) throw Error('项目路径已变化')
  const dir = path.join(cwd,'.git')
  const meta = await fs.lstat(dir).catch(e => { if (e.code !== 'ENOENT') throw e })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)))
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
    GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1'})
  async function git(...args) {
    const {stdout} = await run('git',['--no-pager','-C',cwd,'--git-dir='+dir,'--work-tree='+cwd,
      '-c','core.fsmonitor=false','-c','core.quotePath=false','-c','core.untrackedCache=false',...args],
      {cwd:__dirname,env,windowsHide:true,timeout:6000,maxBuffer:1024*1024})
    return stdout
  }
  return {dir,meta,git}
}

async function initProjectGit(workspace,name) {
  const {dir,meta,git} = await projectGitContext(workspace,name)
  if (meta) throw Error('已存在 .git，无法重复初始化')
  await git('--version')
  await fs.mkdir(dir)
  try {
    await git('init','--quiet','--template=','--initial-branch=main')
  } catch (error) {
    // Remove only an empty directory created by this operation.
    await fs.rmdir(dir).catch(()=>{})
    throw error
  }
}

async function createProject(workspace,name) {
  const safe = validateProjectName(name)
  if (safe === null) throw Error('非法项目名')
  const root = await fs.realpath(workspace)
  const dir = path.resolve(root,safe)
  if (path.dirname(dir) !== root || path.basename(dir) !== safe) throw Error('项目路径已变化')
  try {
    await fs.mkdir(dir)
  } catch (error) {
    if (error && error.code === 'EEXIST') throw Error('同名项目或文件已存在')
    throw error
  }
  return safe
}

async function gitSummary(workspace,name) {
  const {meta,git} = await projectGitContext(workspace,name)
  if (!meta) return {repo:false}
  if (!meta.isDirectory() || meta.isSymbolicLink()) throw Error('仅支持项目内独立的 .git 目录')
  const keys = await git('config','--local','--no-includes','--name-only','--list')
  if (/^(extensions\.worktreeconfig|filter\.|include(if)?\.|core\.alternateRefsCommand)/im.test(keys)) throw Error('仓库含外部配置或过滤器，已跳过状态读取')
  const lines = (await git('status','--porcelain=v2','--branch','--ignore-submodules=all','--no-renames','--untracked-files=all')).trimEnd().split('\n')
  const field = key => lines.find(l=>l.startsWith(key))?.slice(key.length)
  const oid = field('# branch.oid ')
  const head = field('# branch.head ')
  const branch = head === '(detached)' ? 'HEAD · '+oid.slice(0,8) : head
  const changes = lines.filter(l=>!l.startsWith('#')).map(l=>{
    if (l.startsWith('? ')) return '?'+l
    const fields = l.split(' ')
    return fields[1].replaceAll('.',' ')+' '+fields.slice(fields[0]==='u'?10:8).join(' ')
  })
  const commits = oid === '(initial)' ? [] :
    (await git('log','-5','--no-show-signature','--format=%h %s')).trimEnd().split('\n')
  return {repo:true,branch,changes,commits}
}

export { projects, gitSummary, initProjectGit, createProject }
