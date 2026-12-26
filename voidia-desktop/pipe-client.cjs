/**
 * voidia-desktop ↔ voidia-system 所有者通道客户端（协议层，零依赖）。
 *
 * 契约抄自 C:\prts-system\src\runtime\owner-protocol.ts——桌面 UI 不 import
 * 受保护核心的内部实现，只依赖这条管道协议（「界面与核心通过接口通信」）。
 * 服务端改了词表时来这里对齐。
 *
 * 传输：Windows 命名管道 + 按行 JSON（同 supervisor/protocol.ts）。
 *
 * ## 词表
 *
 * 客户端 → 服务端：
 *   { type:'prompt', text, attachments? }      —— 发一句话（可选多模态/文件附件）；所有 / 命令也是 prompt 文本
 *   { type:'approval.answer', callId, allow }  —— 审批应答，callId 必须逐字匹配
 *   { type:'status' }                          —— 查询当前相位
 *   { type:'abort' }                           —— 中止当前回合（P2b；不是 /cancel）
 *   { type:'query', id, what, args? }          —— 只读结构化查询（已实装，src/runtime/owner-query.ts）
 *        what: tasks|sessions|intents|memory|sandbox|proactive|assets|devices|health|persona|model|kb|cost|trial|m4-trial|background|runs|teams|continuity|transcript|evolution|skills|mcp|plugins|snapshots|context.xray|provenance|policy.effective|grants|tools.catalog
 *   { type:'owner/mutate', id, op, args? }     —— 玻璃盒工作台确定性直操（ADR-14 / P2-a，src/runtime/owner-mutate.ts）
 *        含 task.* / memory.* / bg.cancel / bg.resume / run.steer / run.prune / run.promote 等
 *        固定 owner actor、绕过模型；结果按 id 回 owner/mutate.result，并广播 state/patch
 *
 * 服务端 → 客户端（push）：
 *   { type:'event', kind:'delta'|'host'|'turn-end', text }
 *   { type:'approval.request', callId, tool, capabilities[], reason }
 *   { type:'status', phase:'idle'|'running'|'awaiting-approval' }
 *   { type:'error', code:'stale-approval'|'bad-request'|'busy'|'internal', message }
 *   { type:'tool', phase:'call'|'result', callId, name, detail, isError?, kind?, title?, summary?, durationMs?, exitCode?, preview? }
 *                                                  —— M3 工具活动流水 + 富遥测检视载荷
 *   { type:'query.result', id, what, ok, data | error }
 *   { type:'owner/mutate.result', id, op, ok, data, receipt | error{code,message} }
 *        error.code: bad-request|unavailable|conflict|forbidden|internal
 *   { type:'state/patch', seq, domain, op, patch, receipt, ts }
 *        domain: tasks|memory|kb|silence|persona|skills|security|devices|proactive|model|background|runs|mcp|plugins（seq 单调）
 *   { type:'action.card', cardId, taskId, sessionId, tool, capabilities[], reason, phase:'blocked', createdAtMs }
 *                                                  —— 后台 Actor 挂起转 blocked 的非阻塞动作卡
 *   { type:'run.progress', runId, taskId, phase, branchCount, completedCount, blockedCount, boardCount, spentUsd, updatedAtMs }
 *                                                  —— 长任务多分支探索节流进度推送
 *   { type:'voice.state', sessionId, state:'idle'|'speaking'|'interrupted', spokenOffset, turnId? }
 *
 * ## 语义要点（与 terminal-server.ts 对齐）
 *
 * - awaiting-approval 期间 prompt 会被服务端拒（bad-request），不入队
 * - approval.answer 的 callId 不匹配 → stale-approval，不结算
 * - 服务端单客户端：第二个连接直接收 error{code:'busy'}
 * - 客户端断开 = 本代会话结束，运行时活着，可重连（重读 endpoint 拿新管道名）
 */
'use strict'

const net = require('node:net')
const fs = require('node:fs')

const OWNER_ENDPOINT_FILE = 'terminal.endpoint'

/** JSON 行编码（与 supervisor/protocol.ts encode 一致）。 */
function encode(msg) {
  return JSON.stringify(msg) + '\n'
}

/** 逐行 JSON 解码器：坏行不抛出，交 onError（与 supervisor/protocol.ts lineParser 一致）。 */
function lineParser(onLine, onError) {
  let buf = ''
  return (chunk) => {
    buf += String(chunk)
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (line === '') continue
      try { onLine(JSON.parse(line)) } catch { onError(line) }
    }
  }
}

/** 读端点文件拿管道名；每次（重）连都要重读——服务端重启换名。 */
function readPipeName(dataRoot) {
  const raw = JSON.parse(fs.readFileSync(`${dataRoot}/${OWNER_ENDPOINT_FILE}`, 'utf8'))
  if (typeof raw.pipe !== 'string' || raw.pipe === '') throw new Error('endpoint 文件里没有 pipe 字段')
  return raw.pipe
}

/** 重连退避：1s 起、每次 +1s、上限 5s（同 runtime/reconnect.ts 的 RC1）。 */
function reconnectDelayMs(attempt) {
  return Math.min(attempt, 5) * 1000
}

/**
 * 连上所有者通道。
 *
 * @param {string} dataRoot 数据根（读 terminal.endpoint）
 * @param {(push: object) => void} onPush 每条服务端推送
 * @param {() => void} onClose 断开回调（由调用方决定重连）
 * @returns {Promise<{ sendPrompt(text), answer(callId, allow), close(), socket }>}
 */
function connect(dataRoot, onPush, onClose) {
  return new Promise((resolve, reject) => {
    const pipe = readPipeName(dataRoot)
    const socket = net.connect(pipe)
    const api = {
      socket,
      sendPrompt(text, attachments) {
        const payload = Array.isArray(attachments) && attachments.length > 0
          ? { type: 'prompt', text, attachments }
          : { type: 'prompt', text }
        socket.write(encode(payload))
      },
      answer(callId, allow) { socket.write(encode({ type: 'approval.answer', callId, allow })) },
      status() { socket.write(encode({ type: 'status' })) },
      query(id, what, args) { socket.write(encode({ type: 'query', id, what, args })) },
      mutate(id, op, args) { socket.write(encode({ type: 'owner/mutate', id, op, args })) },
      abort() { socket.write(encode({ type: 'abort' })) },
      close() { try { socket.destroy() } catch { /* 已断 */ } },
    }
    socket.once('connect', () => {
      socket.on('data', lineParser(
        (msg) => onPush(msg),
        () => onPush({ type: 'error', code: 'bad-request', message: '服务端发来非法 JSON 行' }),
      ))
      socket.once('close', onClose)
      socket.once('error', () => { /* close 事件随后收尾 */ })
      resolve(api)
    })
    socket.once('error', reject)
  })
}

module.exports = { OWNER_ENDPOINT_FILE, encode, lineParser, readPipeName, reconnectDelayMs, connect }
