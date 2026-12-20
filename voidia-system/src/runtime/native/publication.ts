/**
 * Isolated trial. Only a new, bounded UTF-8 leaf. resolveWorkspacePath applies
 * isWithin(realpathBestEffort(...)) and excludes all protected roots including dataRoot.
 * No user-selected root, links, directories, overwrite, alternate streams or scripts.
 */
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { cap, resolveWorkspacePath, type Authority } from '../../authority/index.ts'
import { sha256hex } from '../../chain/index.ts'

const limit = 16 * 1024
export function publication(value: unknown) {
  const args = value as { path?: unknown; text?: unknown }
  if (!args || Object.keys(args).sort().join(',') !== 'path,text' ||
      typeof args.path !== 'string' || !/^delivery-[a-z0-9-]{1,48}\.(csv|md)$/.test(args.path) ||
      typeof args.text !== 'string' || !args.text.trim() || args.text.includes('\0') ||
      Buffer.byteLength(args.text) > limit || Buffer.from(args.text).toString() !== args.text) throw Error('invalid tool')
  return { path: args.path, text: args.text }
}

export function publicationPath(workspace: string, authority: Authority, value: unknown, existing = false) {
  const { path } = publication(value)
  if (!lstatSync(workspace).isDirectory()) throw Error('invalid workspace')
  const file = resolveWorkspacePath(path, { workspace, protectedRoots: authority.protectedRootPaths() })
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (existing ? !stat?.isFile() || stat.nlink !== 1 || stat.size > limit : !!stat) throw Error('invalid target')
  return file
}

/** Call synchronously after checking K2a and obtaining a K1 run decision. */
export function publish(workspace: string, authority: Authority, value: unknown) {
  const file = publicationPath(workspace, authority, value)
  writeFileSync(file, publication(value).text, { flag: 'wx', flush: true })
}

export function checkPublication(workspace: string, authority: Authority, sessionId: string, value: unknown, expected: string) {
  const path = publicationPath(workspace, authority, value, true)
  const denial = authority.guard({ sessionId, callId: randomUUID(), tool: 'read', capabilities: [cap.fsRead(path)] })
  if (denial !== undefined) throw Error('read denied')
  if (sha256hex(publication(value).text) !== expected || sha256hex(readFileSync(path)) !== expected) {
    throw Error('publication mismatch')
  }
}
