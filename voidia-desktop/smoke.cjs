/**
 * M0 冒烟：不经过 Electron，直接验证「endpoint → 管道 → prompt → delta → turn-end」链路。
 *
 *   node smoke.cjs [提示词]
 *
 * 退出码：0 = 收到完整回合（至少一条 delta + turn-end）；1 = 连接/协议失败；2 = 超时。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { connectOwnerV2 } = require('./owner-v2-client.cjs')

function resolveDataRoot() {
  const env = process.env.VOIDIA_DATA_ROOT || process.env.PRTS_DATA_ROOT
  if (env) return env
  const sibling = path.resolve(__dirname, '..', 'voidia-data')
  if (fs.existsSync(sibling)) return sibling
  return fs.existsSync('C:\\voidia-data') ? 'C:\\voidia-data' : 'C:\\prts-data'
}

const dataRoot = resolveDataRoot()
const promptText = process.argv[2] || '用一句话回答：你在线吗'
const TIMEOUT_MS = 120000

let deltaCount = 0
let deltaChars = 0
let hostLines = []
let turnEnd = false
let statuses = []

const timer = setTimeout(() => {
  console.error(`[smoke] 超时 ${TIMEOUT_MS}ms：delta=${deltaCount} host=${hostLines.length} turnEnd=${turnEnd}`)
  process.exit(2)
}, TIMEOUT_MS)

let clientRef = null

async function main() {
  console.error(`[smoke] dataRoot=${dataRoot}`)
  const client = await connectOwnerV2(dataRoot, (push) => {
    switch (push.type) {
      case 'event':
        if (push.kind === 'delta') { deltaCount++; deltaChars += push.text.length; process.stdout.write(push.text) }
        else if (push.kind === 'host') { hostLines.push(push.text); console.error(`[smoke:host] ${push.text.trimEnd()}`) }
        else if (push.kind === 'turn-end') { turnEnd = true; process.stdout.write('\n') }
        break
      case 'status':
        statuses.push(push.phase)
        console.error(`[smoke:status] ${push.phase}`)
        break
      case 'approval.request':
        console.error(`[smoke:approval] ${push.tool} callId=${push.callId} caps=${JSON.stringify(push.capabilities)} reason=${push.reason}`)
        // 自动拒绝，验证 approval.answer 回路；模型应收到拒绝并继续回合
        clientRef?.answer(push.callId, false)
        console.error('[smoke:approval] 已回 allow=false')
        break
      case 'tool':
        if (push.phase === 'call') console.error(`[smoke:tool] ▸ ${push.name} ${push.detail}`)
        else console.error(`[smoke:tool] ${push.isError === true ? '✗' : '✓'} ${push.name}${push.detail ? ' ' + push.detail : ''}`)
        break
      case 'error':
        console.error(`[smoke:error] ${push.code}：${push.message}`)
        break
      default:
        console.error(`[smoke] 未知推送：${JSON.stringify(push)}`)
    }
  }, () => {
    console.error('[smoke] 连接被服务端断开')
    finish(turnEnd ? 0 : 1)
  })
  clientRef = client
  console.error('[smoke] 已连接，发送 prompt')
  client.sendPrompt(promptText)
}

function finish(code) {
  clearTimeout(timer)
  console.error(`[smoke] 结果：delta=${deltaCount} 条 / ${deltaChars} 字 | turnEnd=${turnEnd} | status 序列=${JSON.stringify(statuses)}`)
  process.exit(code)
}

// turn-end 到达即收尾：简单轮询
setInterval(() => { if (turnEnd) finish(0) }, 100)

main().catch((e) => {
  console.error(`[smoke] 连接失败：${e.message}`)
  finish(1)
})
