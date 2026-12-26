// Owner-only. Derive paths from registered data roots and validated IDs, never caller paths.
import { lstatSync, realpathSync, unlinkSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openSqliteDb, sha256hex } from '../../chain/index.ts'
import { NATIVE_SESSIONS_DIR } from '../../core/data-stores.ts'
import { probeSessions, purgeSessions } from '../../memory/session-purge.ts'
import { sanitizeFileSlug } from '../native/session-slug.ts'
import type { OwnerMutateDeps } from './owner-mutate-types.ts'

export function purgeOwnerSessions(deps: OwnerMutateDeps, args: Record<string,unknown>) {
  if (!deps.dataRoot || !deps.memory || !deps.agents?.get) throw Error('缺少会话或记忆服务')
  if (!Array.isArray(args.ids) || !args.ids.length) throw Error('缺少会话清单')
  const ids = args.ids.map((id:unknown) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(id) || id.endsWith('.')) throw Error('非法会话 ID')
    if (id === deps.currentSessionId() || deps.agents?.get?.(id)) throw Error('会话仍在使用，请重启服务后再清空：' + id)
    return id
  })
  const audit = deps.auditLog
  if (!audit) throw Error('缺少审计服务')
  if (new Set(ids.map(id=>id.toLowerCase())).size !== ids.length) throw Error('重复的会话 ID')
  const root = realpathSync.native(deps.dataRoot)
  const legacy = join(root,'dsh-home','sessions')
  const files: string[] = []
  const stamps: unknown[] = []
  let bytes = 0
  function inspect(file:string) {
    const st = lstatSync(file)
    if (st.isSymbolicLink() || relative(resolve(file),realpathSync.native(file)) !== '') throw Error('拒绝链接路径')
    stamps.push([file,st.ino,st.mtimeMs,st.size])
    if (st.isFile()) bytes += st.size
    else if (st.isDirectory()) for (const name of readdirSync(file)) inspect(join(file,name))
    else throw Error('不支持的会话文件')
  }
  for (const id of ids) {
    for (const hit of probeSessions(legacy,[id])) {
      if (!hit.exists) continue
      if (hit.state !== 'free') throw Error('旧会话仍在使用或无法加锁：'+id)
      const dir = hit.dir
      if (!readdirSync(join(dir,'..')).includes(id)) throw Error('旧会话名称不匹配')
      if (!lstatSync(join(dir,'session.v4.jsonl')).isFile()) throw Error('旧会话目录异常')
      inspect(dir)
    }
    const file = join(root,NATIVE_SESSIONS_DIR,sanitizeFileSlug(id)+'.sqlite')
    if (!lstatSync(file,{throwIfNoEntry:false})) continue
    inspect(file)
    const db = openSqliteDb(file, { readOnly: true })
    try {
      const row = db.prepare("SELECT payload FROM payloads JOIN session_events USING(seq) WHERE kind='sessionScope' ORDER BY seq DESC LIMIT 1").get()
      if (!row || JSON.parse(String(row.payload)).sessionId !== id) throw Error('会话身份不匹配')
    } finally { db.close() }
    files.push(file)
    for (const suffix of ['-journal','-shm','-wal']) {
      if (lstatSync(file+suffix,{throwIfNoEntry:false})) {
        inspect(file+suffix)
        files.push(file+suffix)
      }
    }
  }
  const plan = deps.memory.planForgetSession(ids)
  const fingerprint = sha256hex(JSON.stringify([ids,stamps,plan]))
  const result = {fingerprint,bytes,count:ids.length,turns:plan.turns.length,facts:plan.facts.length}
  if (args.confirm !== true) return {...result,deleted:false}
  if (args.fingerprint !== fingerprint) throw Error('清单已变化，请重新预览')
  // K4 first. Failed operations remain discoverable as pending deletions.
  const deletionIds = ids.map(id => {
    const deletionId = 'k4del-' + randomUUID()
    audit.append({kind:'owner'},{
      kind:'deletion.requested', deletionId, target:{kind:'session',id},
      derivatives:[{kind:'session-history',ref:id},{kind:'memory-store',ref:id}],
    })
    return deletionId
  })
  function mark(index:number) {
    for (const deletionId of deletionIds) {
      audit!.append({kind:'owner'},{kind:'deletion.derivative-done',deletionId,index})
    }
  }
  const logs = purgeSessions({sessionsRoot:legacy,sessionIds:ids,audit})
  if (!logs.ok || logs.busy.length || logs.unsupported.length) throw Error(logs.message)
  for (const file of files) unlinkSync(file)
  mark(0)
  const memory = deps.memory.forgetSessionTurns(ids,'owner')
  if (!memory.ok) throw Error(memory.reason ?? '未完成记忆删除')
  mark(1)
  return {...result,deleted:true}
}
