/**
 * Owner v2 / Supervisor endpoint 读取与分级停机（纯函数解析 + 薄 IO 封装）。
 * 解析与进程探测不依赖 Electron，可在 Node 单测中直接覆盖。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as net from 'node:net'
import { randomUUID } from 'node:crypto'

export interface SupervisorEndpoint {
  ownerPipe: string
  pid: number
}

/** 解析 owner-v2.endpoint 内容里的 pid；无效/坏数据返回 undefined。 */
export function parseEndpointPid(rawText: string): number | undefined {
  try {
    const raw = JSON.parse(rawText)
    return raw && typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : undefined
  } catch {
    return undefined
  }
}

/** 解析 supervisor.endpoint 内容；缺少 ownerPipe 或 pid 非法返回 undefined。 */
export function parseSupervisorEndpoint(rawText: string): SupervisorEndpoint | undefined {
  try {
    const raw = JSON.parse(rawText)
    if (!raw || typeof raw.ownerPipe !== 'string' || raw.ownerPipe === '') return undefined
    if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return undefined
    return { ownerPipe: raw.ownerPipe, pid: raw.pid }
  } catch {
    return undefined
  }
}

/** 读 endpoint 里记录的 pid（Windows pid）；没有 / 坏了返回 undefined。 */
export function readEndpointPid(dataRoot: string): number | undefined {
  try {
    return parseEndpointPid(fs.readFileSync(path.join(dataRoot, 'owner-v2.endpoint'), 'utf8'))
  } catch {
    return undefined
  }
}

/** 读 supervisor.endpoint 里记录的守护进程信息；没有 / 坏了返回 undefined。 */
export function readSupervisorEndpoint(dataRoot: string): SupervisorEndpoint | undefined {
  try {
    return parseSupervisorEndpoint(fs.readFileSync(path.join(dataRoot, 'supervisor.endpoint'), 'utf8'))
  } catch {
    return undefined
  }
}

/** 进程存活探测（pid ≤ 0 一律当死：`kill(0, 0)` 会发给整个进程组）。 */
export function isAlive(pid: number): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 经 Supervisor 所有者控制管道请求 S2 分级停机（仅用 stop 协议）；超时或失败返回 false。 */
export function requestSupervisorStop(ownerPipe: string, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { sock.destroy() } catch { /* ignore */ }
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    const sock = net.connect(ownerPipe)
    sock.once('error', () => finish(false))
    sock.once('connect', () => {
      const id = randomUUID()
      let buf = ''
      sock.on('data', (chunk) => {
        buf += String(chunk)
        let idx: number
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (!line) continue
          try {
            const msg = JSON.parse(line)
            if (msg.type === 'stopped' && msg.id === id) finish(true)
          } catch { /* ignore */ }
        }
      })
      sock.write(JSON.stringify({ type: 'stop', id, level: 'S2' }) + '\n')
    })
  })
}
