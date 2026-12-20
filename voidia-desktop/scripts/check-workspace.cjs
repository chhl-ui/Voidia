// Electron still has Chromium files open during its own exit handlers.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-ui-check-'))
try {
  const env = {...process.env, VOIDIA_UI_TEST_DIR:root}
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [path.resolve(__dirname,'../dev/check-workspace.cjs'),...process.argv.slice(2)], {
    stdio:'inherit', env, windowsHide:true, timeout:45000,
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  fs.rmSync(root, {recursive:true,force:true,maxRetries:10,retryDelay:100})
}
