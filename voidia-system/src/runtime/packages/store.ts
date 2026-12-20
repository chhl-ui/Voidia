/** Owner-approved package snapshots. Only a verified content digest selects a file under dataRoot. */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AuditLog } from '../../audit/index.ts'
import type { PackageEvent } from '../../audit/types.ts'
import { canonicalJson } from '../../chain/index.ts'
import { observeFile } from '../../execution/files.ts'
import { PACKAGE_LIMIT, parseToolPackage, type ToolPackage } from './manifest.ts'

export type Installed = PackageEvent & { previous?: PackageEvent; enabled: boolean }
export function inventory(audit: AuditLog) {
  const states = new Map<string,Installed>()
  const revisions = new Map<string,number>()
  for (const event of audit.packageEvents()) {
    const id = event.pluginId
    revisions.set(id,event.revision)
    if (event.action === 'uninstall') { states.delete(id); continue }
    const old = states.get(id)
    const previous = event.action === 'install' || event.action === 'rollback'
      ? old && {kind:old.kind, pluginId:id, version:old.version, revision:old.revision, digest:old.digest, action:old.action}
      : old?.previous
    states.set(id,{...event, enabled:event.action === 'enable', previous})
  }
  return { states, revisions }
}

function file(root: string, digest: string, create: boolean) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('invalid package digest')
  const dir = join(root,'plugin-packages')
  if (create && !existsSync(dir)) mkdirSync(dir)
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error('无效的组合插件目录')
  return join(dir,digest + '.json')
}
function hash(text: string) { return createHash('sha256').update(text).digest('hex') }
export function readPackage(root: string, state: Pick<PackageEvent,'digest'|'pluginId'|'version'>) {
  const text = observeFile(file(root,state.digest,false),{maxBytes:PACKAGE_LIMIT}).text
  if (hash(text) !== state.digest) throw Error('组合插件摘要不符')
  const pkg = parseToolPackage(JSON.parse(text))
  if (pkg.id !== state.pluginId || pkg.version !== state.version) throw Error('组合插件版本不符')
  return pkg
}
export function savePackage(root: string,pkg: ToolPackage) {
  const text = canonicalJson(pkg)
  const digest = hash(text)
  const path = file(root,digest,true)
  if (!existsSync(path)) writeFileSync(path,text,{flag:'wx',flush:true})
  readPackage(root,{digest,pluginId:pkg.id,version:pkg.version})
  return digest
}
