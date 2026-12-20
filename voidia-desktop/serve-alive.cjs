// Probe without consuming a client connection. A crashed serve can leave a stale file.
'use strict'
const fs = require('node:fs')
const { readEndpoint } = require('./owner-v2-client.cjs')
try {
  const { pid, pipe } = readEndpoint(process.env.VOIDIA_DATA_ROOT || 'C:\\voidia-data')
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid PID')
  process.kill(pid, 0)
  const present = process.platform === 'win32'
    ? fs.readdirSync('//./pipe/').some(name => '\\\\.\\pipe\\' + name === pipe)
    : fs.statSync(pipe).isSocket()
  process.exitCode = present ? 0 : 1
} catch {
  process.exitCode = 1
}
