/**
 * 假所有者通道：复现「管道连上即推 preamble + status」的时序（同 terminal-server.ts 接受连接时的行为），
 * 用来验证渲染页加载慢于连接时推送不丢。只用于 dev 验证。
 *
 *   node dev/fake-serve.cjs <数据根>     # 写 <数据根>/terminal.endpoint，单客户端，第二个连接回 busy
 */
'use strict'

const net = require('node:net')
const fs = require('node:fs')
const { randomUUID } = require('node:crypto')

const dataRoot = process.argv[2]
const pipe = `\\\\.\\pipe\\voidia-fake-${randomUUID().replace(/-/g, '')}`
const send = (s, m) => s.write(JSON.stringify(m) + '\n')
let current = null

net.createServer((s) => {
  if (current !== null) { send(s, { type: 'error', code: 'busy', message: '已有客户端连接，同一时刻只接受一个' }); s.end(); return }
  current = s
  s.on('close', () => { current = null })
  send(s, { type: 'event', kind: 'host', text: 'voidia — 已连接（fake）。\n' })
  send(s, { type: 'status', phase: 'idle' })
  s.on('data', (d) => { for (const l of String(d).split('\n')) if (l.includes('"status"')) send(s, { type: 'status', phase: 'idle' }) })
}).listen(pipe, () => {
  fs.mkdirSync(dataRoot, { recursive: true })
  fs.writeFileSync(`${dataRoot}/terminal.endpoint`, JSON.stringify({ pipe, pid: process.pid, startedAt: Date.now() }))
  console.log(`[fake-serve] ${pipe}`)
})
