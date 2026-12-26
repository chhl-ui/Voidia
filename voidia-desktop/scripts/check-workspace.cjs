// Electron still has Chromium files open during its own exit handlers.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

// Each scenario exits Electron, so run the default flow and both owner checks separately.
const args = process.argv.slice(2).filter(arg=>arg!=='--suite')
const suite = process.argv.includes('--suite') && args.every(arg=>arg==='--screens')
for (const scenario of suite ? [[],['--policy'],['--tasks'],['--drill']] : [[]]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-ui-check-'))
  try {
    const env = {...process.env, VOIDIA_UI_TEST_DIR:root}
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(require('electron'), [path.resolve(__dirname,'../dev/check-workspace.cjs'),...scenario,...args], {
      stdio:'inherit', env, windowsHide:true, timeout:45000,
    })
    if (result.error) throw result.error
    if (result.status!==0) { process.exitCode = result.status ?? 1; break }
  } finally {
    fs.rmSync(root, {recursive:true,force:true,maxRetries:10,retryDelay:100})
  }
}
