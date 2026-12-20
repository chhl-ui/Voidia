/** Install an owner-supplied rc.4 Windows payload without loading a package or changing permissions. */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { verifiedBundle } from '../src/runtime/execution/cua-windows.ts'

const [, , source, root = process.env.VOIDIA_DATA_ROOT] = process.argv
if (!source || !root) throw Error('Usage: npm run install:computer-use -- <win-x64 directory> <dataRoot>')
const files = verifiedBundle(resolve(source))
const base = resolve(root, 'computer-use')
const dest = join(base, 'win-x64')
if (existsSync(dest)) {
  verifiedBundle(dest)
} else {
  mkdirSync(base, { recursive: true })
  const stage = mkdtempSync(join(base, '.install-'))
  try {
    for (const file of files) {
      mkdirSync(dirname(join(stage, file)), { recursive: true })
      copyFileSync(join(source, file), join(stage, file))
    }
    verifiedBundle(stage)
    renameSync(stage, dest)
  } finally {
    if (existsSync(stage)) rmSync(stage, { recursive: true, force: true })
  }
}
console.log('Verified CUA rc.4 for Windows x64 at', dest)
console.log('Enable computerUse.enabled in voidia.config.json and restart VOIDIA to register the tool.')
