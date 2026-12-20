// 探针：向真服务端发一条 {type:'query'}，打印它回什么。
// 用法：node dev/probe-query.cjs [endpoint.json 路径] [what]
// 字段名必须与 pipe-client.cjs 一致（what / args）——协议草案 §2 就是这么定的。
// 早期版本写成 query/params，服务端按草稿解码会回 bad-request，那是探针的错，不是服务端的。
const net = require('net')
const fs = require('fs')
const epPath = process.argv[2] || 'C:/voidia-data/terminal.endpoint'
const what = process.argv[3] || 'tasks'
const ep = JSON.parse(fs.readFileSync(epPath, 'utf8'))
const pipe = ep.pipe || ep
const s = net.connect(pipe)
let buf = ''
s.on('connect', () => {
  console.log('[probe] connected to', pipe)
  setTimeout(() => {
    s.write(JSON.stringify({ type: 'query', id: 'q_probe_1', what }) + '\n')
    console.log('[probe] sent query', what)
  }, 800)
})
s.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    try { console.log('[probe] RECV', JSON.stringify(JSON.parse(line))) } catch { console.log('[probe] RAW', line) }
  }
})
s.on('error', (e) => { console.log('[probe] ERR', e.message); process.exit(1) })
setTimeout(() => { console.log('[probe] done'); process.exit(0) }, 6000)
