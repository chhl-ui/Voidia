// Probe without consuming a client connection. A crashed serve can leave a stale file.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { readEndpoint } = require('./owner-v2-client.cjs')
function resolveDataRoot() {
  const env = process.env.VOIDIA_DATA_ROOT || process.env.PRTS_DATA_ROOT
  if (env) return env
  const sibling = path.resolve(__dirname, '..', 'voidia-data')
  if (fs.existsSync(sibling)) return sibling
  return fs.existsSync('C:\\voidia-data') ? 'C:\\voidia-data' : 'C:\\prts-data'
}
try {
  const { pid, pipe } = readEndpoint(resolveDataRoot())
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid PID')
  process.kill(pid, 0)
  const present = process.platform === 'win32'
    ? fs.readdirSync('//./pipe/').some(name => '\\\\.\\pipe\\' + name === pipe)
    : fs.statSync(pipe).isSocket()
  process.exitCode = present ? 0 : 1
} catch {
  process.exitCode = 1
}
