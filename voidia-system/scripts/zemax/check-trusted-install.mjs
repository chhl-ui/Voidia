#!/usr/bin/env node
/**
 * R1/R3 · trusted-install check before any real-machine Zemax run.
 *
 * Verifies the byte hashes of the installed adapter + fixed probe, the
 * interpreter binary, its exact version and its dependency manifest. The venv
 * itself is not copied into the repo; only this small frozen manifest is.
 *
 * Usage: node scripts/zemax/check-trusted-install.mjs --manifest=<trusted-install.json>
 * Exit 0 only when every check passes.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve, relative, isAbsolute } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

function sha256(buf) { return createHash('sha256').update(buf).digest('hex') }

const PY_INSPECT = [
  'import sys, json, importlib.metadata as m',
  'ds = sorted(((d.metadata.get("Name") or "") + "==" + (d.version or "")).lower() for d in m.distributions())',
  'print(json.dumps({"version": sys.version.split()[0], "deps": ds}))',
].join('; ')

/** Dependency manifest hash is SHA256 of the compact JSON array of sorted lowercase name==version strings. */
export function depsManifestSha256(deps) { return sha256(Buffer.from(JSON.stringify(deps), 'utf8')) }

function pythonEnv() {
  const allow = ['SystemRoot', 'WINDIR', 'SystemDrive', 'COMSPEC', 'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'OS', 'PATHEXT']
  const out = {}
  for (const k of allow) if (process.env[k] !== undefined) out[k] = process.env[k]
  return out
}

export function inspectPython(pythonExe) {
  const r = spawnSync(pythonExe, ['-I', '-c', PY_INSPECT], { encoding: 'utf8', timeout: 20000, windowsHide: true, env: pythonEnv(), maxBuffer: 1024 * 1024 })
  if (r.error) throw new Error(`python inspect failed: ${r.error.message}`)
  if (r.status !== 0) throw new Error(`python inspect exit ${r.status}: ${String(r.stderr || '').slice(0, 300)}`)
  const parsed = JSON.parse(String(r.stdout).trim().split(/\r?\n/).pop() || '{}')
  if (typeof parsed.version !== 'string' || !Array.isArray(parsed.deps)) throw new Error('python inspect returned unexpected shape')
  return { version: parsed.version, deps: parsed.deps, depsSha256: depsManifestSha256(parsed.deps) }
}

export function checkTrustedInstall(manifest) {
  const checks = []
  const check = (id, ok, detail = '') => { checks.push({ id, ok: Boolean(ok), detail: String(detail) }) }
  if (typeof manifest !== 'object' || manifest === null || manifest.schema !== 'zemax-trusted-install-v1') {
    check('schema', false, 'manifest schema is not zemax-trusted-install-v1')
    return { passed: false, checks }
  }
  const root = manifest.root
  if (typeof root !== 'string' || !isAbsolute(root)) { check('root', false, 'manifest.root must be absolute'); return { passed: false, checks } }
  check('root', true, root)
  if (typeof manifest.files !== 'object' || manifest.files === null || Object.keys(manifest.files).length === 0) check('files', false, 'manifest.files missing')
  else {
    for (const [rel, want] of Object.entries(manifest.files)) {
      const full = resolve(root, rel)
      const relCheck = relative(resolve(root), full)
      if (relCheck.startsWith('..') || isAbsolute(relCheck)) { check(`file:${rel}`, false, 'path escapes root'); continue }
      try {
        const got = sha256(readFileSync(full))
        check(`file:${rel}`, got === want, got === want ? '' : `got=${got} want=${String(want)}`)
      } catch (e) { check(`file:${rel}`, false, e instanceof Error ? e.message : String(e)) }
    }
  }
  const py = manifest.python
  if (typeof py !== 'object' || py === null || typeof py.exe !== 'string' || !isAbsolute(py.exe)) check('python.exe', false, 'manifest.python.exe missing')
  else {
    try {
      const exeSha = sha256(readFileSync(py.exe))
      check('python.exe.sha256', exeSha === py.exeSha256, exeSha === py.exeSha256 ? '' : `got=${exeSha} want=${String(py.exeSha256)}`)
    } catch (e) { check('python.exe.sha256', false, e instanceof Error ? e.message : String(e)) }
    try {
      const got = inspectPython(py.exe)
      check('python.version', got.version === py.version, `got=${got.version} want=${String(py.version)}`)
      check('python.dependencies', got.depsSha256 === py.dependenciesSha256, `got=${got.depsSha256} want=${String(py.dependenciesSha256)} count=${got.deps.length}`)
    } catch (e) { check('python.inspect', false, e instanceof Error ? e.message : String(e)) }
  }
  return { passed: checks.every((c) => c.ok), checks }
}

function argValue(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit === undefined ? undefined : hit.slice(name.length + 3)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const manifestPath = argValue('manifest')
  if (!manifestPath) { console.error('usage: node scripts/zemax/check-trusted-install.mjs --manifest=<trusted-install.json>'); process.exit(2) }
  let out
  try { out = checkTrustedInstall(JSON.parse(readFileSync(manifestPath, 'utf8'))) }
  catch (e) { out = { passed: false, checks: [{ id: 'input', ok: false, detail: e instanceof Error ? e.message : String(e) }] } }
  console.log(JSON.stringify(out, null, 2))
  process.exit(out.passed ? 0 : 1)
}
