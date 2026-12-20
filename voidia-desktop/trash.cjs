'use strict'
// Main process only. No arbitrary paths from IPC: match direct visible workspace
// directories, reject links and protected roots, and delete only inventoried entries.
const fs = require('node:fs/promises')
const path = require('node:path')
const {createHash,randomUUID} = require('node:crypto')
const {projects} = require('./projects.cjs')

function inside(parent,child) {
  const rel = path.relative(parent,child)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+path.sep)
}

async function inspect(root,names,protectedRoots) {
  const catalog = await projects(root)
  if (catalog.root !== root) throw Error('工作区已变化')
  const entries = [], missing = []
  const hash = createHash('sha256')
  let bytes = 0
  async function visit(file) {
    const st = await fs.lstat(file,{bigint:true})
    if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) throw Error('不支持链接或特殊文件：'+file)
    if (st.isDirectory()) {
      if (path.relative(file,await fs.realpath(file))) throw Error('目录指向其他位置')
      for (const child of (await fs.readdir(file)).sort()) await visit(path.join(file,child))
    } else bytes += Number(st.size)
    const stamp = [file,st.dev,st.ino,st.size,st.mtimeNs,st.mode].map(String)
    hash.update(JSON.stringify(stamp))
    entries.push({file,dir:st.isDirectory(),stamp})
  }
  for (const name of names) {
    if (name.startsWith('.') || /[\\/:\x00-\x1f]/.test(name) || name.trim()!==name) throw Error('无效目录名')
    const target = path.join(root,name)
    if (path.dirname(target)!==root || protectedRoots.some(p=>inside(target,p)||inside(p,target))) throw Error('拒绝删除受保护目录')
    if (!catalog.names.includes(name)) {
      const exists = await fs.lstat(target).catch(err=>{ if (err.code!=='ENOENT') throw err })
      if (exists) throw Error('目录已变化或为链接，请核对：'+name)
      missing.push(name)
      hash.update(JSON.stringify(['missing',name]))
      continue
    }
    await visit(target)
  }
  return {entries,bytes,missing,digest:hash.digest('hex')}
}

function createTrash(workspace,protectedPaths,purge,confirm) {
  let pending
  let busy = false
  async function preview({root,names,ids}) {
    if (busy) throw Error('正在清空回收站')
    pending = null
    if (!Array.isArray(names) || !Array.isArray(ids) || !(names.length+ids.length) ||
        [...names,...ids].some(v=>typeof v!=='string'||!v) ||
        new Set(names).size!==names.length || new Set(ids).size!==ids.length) throw Error('无效清单')
    if (root !== await fs.realpath(workspace)) throw Error('工作区不匹配')
    const protectedRoots = await Promise.all(protectedPaths.map(p=>fs.realpath(p)))
    const tree = await inspect(root,names,protectedRoots)
    const history = ids.length ? await purge({ids,confirm:false}) : {bytes:0}
    const token = randomUUID()
    pending = {token,root,names:[...names],ids:[...ids],protectedRoots,digest:tree.digest,history,expires:Date.now()+300000}
    return {token,missing:tree.missing,bytes:tree.bytes+history.bytes,turns:history.turns||0,facts:history.facts||0}
  }
  async function commit(token) {
    const plan = pending
    if (busy || !plan || token !== plan.token || Date.now()>plan.expires) throw Error('请重新预览')
    pending = null
    busy = true
    try {
      const {root,names,ids,protectedRoots,digest,history} = plan
      if (!await confirm({root,names,ids})) return false
      const verify = async () => {
        if (Date.now()>plan.expires || root!==await fs.realpath(workspace)) throw Error('预览已失效')
        const tree = await inspect(root,names,protectedRoots)
        if (tree.digest!==digest) throw Error('项目内容已变化，请重新预览')
        return tree
      }
      let tree = await verify()
      if (ids.length) {
        const result = await purge({ids,confirm:true,fingerprint:history.fingerprint})
        if (!result.deleted) throw Error('服务端未确认删除')
        if (names.length) tree = await verify()
      }
      for (const {file,dir,stamp} of tree.entries) {
        const st = await fs.lstat(file,{bigint:true})
        if (st.isSymbolicLink() || path.relative(file,await fs.realpath(file)) ||
            String(st.dev)!==stamp[1] || String(st.ino)!==stamp[2] ||
            (!dir && (String(st.size)!==stamp[3] || String(st.mtimeNs)!==stamp[4]))) throw Error('文件已变化：'+file)
        if (dir) await fs.rmdir(file)
        else await fs.rm(file,{force:true})
      }
      return true
    } finally { busy = false }
  }
  return {preview,commit}
}
module.exports = {createTrash}
