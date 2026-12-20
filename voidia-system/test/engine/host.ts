/** Test-only installation. Never create a database or re-anchor a manifest at reopen. */
import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuditLog } from '../../src/audit/index.ts'
import { Authority } from '../../src/authority/index.ts'
import { canonicalJson, sha256hex } from '../../src/chain/index.ts'
import { openCoreDb } from '../../src/core/init.ts'
import { generateManifest } from '../../src/integrity/index.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import { openIsolatedSession, type Options } from '../../src/runtime/native/trial.ts'

const installRoot = fileURLToPath(new URL('../../', import.meta.url))
const sessionId = 'native-trial'
const trees = ['core', 'chain', 'ledger', 'audit', 'authority', 'integrity', 'engine', 'platform', 'execution', 'runtime/native', 'runtime/tools',
  'runtime/context', 'persona', 'memory', 'exploration', 'kb', 'runtime/execution']
  .map(name => ({ name, path: 'src/' + name }))
trees.push({ name: 'trial-host', path: 'test/engine' })
trees.push({ name: 'provider-profiles', path: 'src/runtime/providers' })

function paths(dir: string) {
  const root = realpathSync(dir)
  if (dirname(root) !== realpathSync(tmpdir()) || !/^voidia-native-[\w-]+$/.test(basename(root)) ||
      lstatSync(dir).isSymbolicLink()) throw Error('isolated temp root required')
  const data = join(root, 'data')
  return { root, data, workspace: join(root, 'workspace'), dbPath: join(data, 'core.sqlite'),
    manifestPath: join(data, 'manifest.json'), file: join(data, 'session.sqlite') }
}

/** Explicit fresh install. A reopen never creates/re-anchors a missing database or manifest. */
export function installTrial(dir: string) {
  const { root, data, workspace, dbPath, file, manifestPath } = paths(dir)
  if (readdirSync(root).length) throw Error('expected empty root')
  mkdirSync(data)
  mkdirSync(workspace)
  const manifest = canonicalJson(generateManifest(installRoot, { entries: [], trees }))
  writeFileSync(manifestPath, manifest, { flag: 'wx' })
  new SessionJournal(file, true).close()
  const core = openCoreDb(dbPath)
  try {
    const audit = AuditLog.fromDb(core)
    audit.append({ kind: 'owner' }, { kind: 'integrity.manifest-updated', oldSha256: null,
      newSha256: sha256hex(manifest), added: trees.map(t => t.name), removed: [], changed: [] })
    Authority.fromAudit(audit, { workspaceRoots: [workspace], protectedRoots: [data] }).registerPrimarySession(sessionId)
  } finally { core.close() }
}

export function openTrial(dir: string, options: Options) {
  return openIsolatedSession({ ...paths(dir), sessionId, installRoot }, options)
}
