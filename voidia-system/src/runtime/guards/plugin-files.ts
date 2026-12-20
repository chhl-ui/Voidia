/** Only validated IDs and pinned content hashes can select files under the two owner roots. */
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { observeFile } from '../../execution/files.ts'
import type { MetaAssetSnapshot } from '../../skills/index.ts'
import {
  computeL3PluginSha256, l3ManagedRoot, l3PluginDir, l3StagingRoot,
  scanL3PluginSource, validateL3PluginManifest, pluginTestHash,
} from './l3-plugin-contract.ts'

export function pluginIdFromEntry(entry: string): string {
  const m = entry.replace(/\\/g, '/').match(/^plugins\/([a-z0-9][a-z0-9-]{2,40})\/index\.ts$/)
  if (!m) throw Error('invalid plugin entryPoint')
  return m[1]!
}

function directory(path: string, create = false): string {
  if (create && !existsSync(path)) mkdirSync(path)
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('invalid plugin directory')
  return path
}

export function managedPath(root: string, id: string, createRoot = false): string {
  return l3PluginDir(directory(l3ManagedRoot(root), createRoot), id)
}

export function stagingPath(root: string, id: string, sha: string, create = false): string {
  if (!/^[a-f0-9]{64}$/.test(sha)) throw Error('invalid plugin sha256')
  const base = directory(l3StagingRoot(root), create)
  const dir = directory(l3PluginDir(base, id), create)
  const versioned = join(dir, sha)
  return !create && !existsSync(versioned) ? dir : directory(versioned, create)
}

export function verifiedTestSource(dir: string, expected: string): string {
  const source = observeFile(join(dir, 'index.test.ts'), { maxBytes: 64 * 1024 }).text
  if (pluginTestHash(source) !== expected) throw Error('plugin test sha256 mismatch')
  return source
}

export function readPluginFiles(root: string, asset: MetaAssetSnapshot, managed: boolean) {
  const pin = asset.manifest
  if (asset.kind !== 'cordis-plugin' || asset.tier !== 'hard' || !pin?.sandboxTested) throw Error('untested plugin')
  const id = pluginIdFromEntry(pin.entryPoint)
  const dir = managed ? directory(managedPath(root, id)) : stagingPath(root, id, pin.codeSha256)
  const manifestRaw = observeFile(join(dir, 'manifest.json'), { maxBytes: 128 * 1024 }).text
  const source = observeFile(join(dir, 'index.ts'), { maxBytes: 64 * 1024 }).text
  if (computeL3PluginSha256(manifestRaw, source) !== pin.codeSha256) throw Error(`plugin sha256 mismatch: ${id}`)
  const parsed = validateL3PluginManifest(JSON.parse(manifestRaw))
  if (!parsed.ok) throw Error(parsed.error)
  const { manifest } = parsed
  if (manifest.id !== id || JSON.stringify(manifest.capabilities) !== JSON.stringify(pin.capabilities)) {
    throw Error('plugin identity or capabilities mismatch')
  }
  if (!scanL3PluginSource(source).ok) throw Error('plugin redline violation')
  const testSource = !managed && manifest.testSha256 ? verifiedTestSource(dir, manifest.testSha256) : undefined
  return { dir, source, manifest, manifestRaw, testSource }
}
