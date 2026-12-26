/**
 * 工作区写前快照目标提取与外部不可逆动作侦测（从 `workspace-undo.ts` 拆出，供 AB10 压线拆瘦）。
 *
 * 与 `workspace-undo.ts` 共用 `src/execution/apply-patch-ops.ts` 解析 `apply_patch` 目标路径，
 * 使 `apply_patch` 的新增/修改/删除/移动在写前快照中与 `write`/`edit` 同口径落盘。
 */
import { isAbsolute, resolve } from 'node:path'
import { cap } from '../../authority/index.ts'
import { parseApplyPatchOps, type ApplyPatchOp } from '../../execution/apply-patch-ops.ts'
import { isComputerObservation } from '../tools/computer-use.ts'

export interface IrreversibleToolDetection {
  irreversible: boolean
  actionSummary: string
  capabilities: string[]
}

export interface IrreversibleDetectionOptions {
  /** 所有者显式登记的只读 MCP 工具精确白名单；提供时取代启发式判断。 */
  isReadOnlyMcpTool?: (toolName: string) => boolean
}

export function isWritePathTool(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase()
  return norm === 'write' || norm === 'edit' || norm === 'write_file' || norm === 'edit_file' || norm === 'apply_patch'
}

export function isShellTool(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase()
  return norm === 'pwsh' || norm === 'bash' || norm === 'shell' || norm === 'exec'
}

function applyPatchTargets(args: unknown): string[] {
  if (args === null || typeof args !== 'object') return []
  const input = (args as { input?: unknown }).input
  if (typeof input !== 'string' || input.trim() === '') return []
  let ops: readonly ApplyPatchOp[]
  try {
    ops = parseApplyPatchOps(input)
  } catch {
    return []
  }
  const out: string[] = []
  for (const op of ops) {
    out.push(op.path)
    if (op.moveTo !== undefined) out.push(op.moveTo)
  }
  return out
}

export function extractTargetPathsFromArgs(args: unknown, workspace: string, toolName = ''): string[] {
  if (args === null || typeof args !== 'object') return []
  const obj = args as Record<string, unknown>
  const rawList: string[] = []
  for (const key of ['path', 'filePath', 'file_path', 'targetPath', 'destPath', 'file']) {
    if (typeof obj[key] === 'string' && obj[key].trim() !== '') {
      rawList.push(obj[key].trim())
    }
  }
  if (Array.isArray(obj.paths)) {
    for (const p of obj.paths) {
      if (typeof p === 'string' && p.trim() !== '') rawList.push(p.trim())
    }
  }
  if (toolName.trim().toLowerCase() === 'apply_patch') {
    rawList.push(...applyPatchTargets(args))
  }
  return [...new Set(rawList.map((p) => (isAbsolute(p) ? resolve(p) : resolve(workspace, p))))]
}

const IRREVERSIBLE_NET_WRITE_RE = /\b(post|put|patch|delete|send|publish|submit|upload|push|email|webhook|notify|transfer|pay)\b/i
/**
 * shell 命令体无法被 K2a 逐参数审计；对明确指向外部状态/远程写入的命令保守标为不可逆，
 * 让 `/undo` 跨过它们时物理拒绝而不是静默回滚（M3 复检 P1-4）。
 */
const IRREVERSIBLE_SHELL_CMD_RE = new RegExp([
  '\\bgit\\s+(?:push|tag\\s+-a|tag\\s+v\\d|release)\\b',
  '\\b(?:npm|pnpm|yarn)\\s+publish\\b',
  '\\bdocker\\s+push\\b',
  '\\bgh\\s+(?:pr|issue|release|repo)\\s+(?:create|edit|comment|close|merge|delete)\\b',
  '\\b(?:Send-MailMessage|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer)\\b',
  '\\b(?:curl|wget|ssh|scp|sftp|rsync)\\b',
  '\\bkubectl\\s+(?:apply|delete|create|patch|replace|scale)\\b',
  '\\bterraform\\s+(?:apply|destroy|import)\\b',
  '\\b(?:aws|gcloud|az)\\s+\\S+\\s+(?:create|put|delete|update|deploy|publish)\\b',
].join('|'), 'i')

export function detectIrreversibleToolCall(
  toolName: string,
  args: unknown,
  opts?: IrreversibleDetectionOptions,
): IrreversibleToolDetection | undefined {
  const name = toolName.trim()
  if (name === '') return undefined
  const lower = name.toLowerCase()

  if (lower === 'voidia_computer_use') {
    const method = (args as { method?: unknown } | null)?.method
    if (isComputerObservation(method)) return undefined
    return {
      irreversible: true,
      actionSummary: `Windows 窗口操作（工作区快照无法撤销） ${String(method)}`,
      capabilities: [cap.system('computer-use')],
    }
  }

  if (lower === 'zemax_design') {
    const op = (args as { op?: unknown } | null)?.op
    if (op === 'run') {
      return {
        irreversible: true,
        actionSummary: 'Zemax 宿主 Python STA 脚本执行（工作区快照无法撤销）',
        capabilities: [cap.system('zemax-design:run')],
      }
    }
    return undefined
  }

  // 1) MCP 外部工具：默认除非名称明确为只读动词，否则均视为可能产生外部不可逆副作用（fail-closed）
  if (lower.startsWith('mcp__')) {
    if (opts?.isReadOnlyMcpTool !== undefined) {
      if (opts.isReadOnlyMcpTool(name)) return undefined
      return {
        irreversible: true,
        actionSummary: `外部 MCP 调用（未登记为只读）：${name}`,
        capabilities: [`tool:${name}`],
      }
    }
    // 无所有者只读白名单时一律 fail-closed：MCP 工具语义无法从名字可靠判断，
    // `read_and_delete` / `query`（可能 DROP）都不能按 GET 词根放行。
    return {
      irreversible: true,
      actionSummary: `外部 MCP 调用（未登记只读白名单）：${name}`,
      capabilities: [`tool:${name}`],
    }
  }

  // 1.5) shell 工具：命令体含远程写入/发布/发送等外部动作时保守视为不可逆。
  if (isShellTool(lower)) {
    const obj = args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {}
    const command = typeof obj.command === 'string' ? obj.command : (typeof obj.script === 'string' ? obj.script : '')
    if (command !== '' && IRREVERSIBLE_SHELL_CMD_RE.test(command)) {
      return {
        irreversible: true,
        actionSummary: `shell 外部写入/远程动作：${command.replace(/\s+/g, ' ').trim().slice(0, 160)}`,
        capabilities: [`tool:${name}`],
      }
    }
    return undefined
  }

  /*
   旧分支保留在下方：MCP 工具已在上面返回，这里仅处理设备/网络/显式发送类工具。
  */

  // 2) 设备控制写操作（非只读查询）
  if (lower.startsWith('voidia_device_') && !lower.includes('list') && !lower.includes('status') && !lower.includes('read')) {
    return {
      irreversible: true,
      actionSummary: `外部硬件/设备执行动作：${name}`,
      capabilities: [`tool:${name}`],
    }
  }

  // 3) 网络类工具若方法非 GET/HEAD（例如 POST/PUT/DELETE 提交外部状态）
  if (lower === 'web_fetch' || lower.startsWith('net_') || lower.startsWith('http_')) {
    const obj = args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {}
    const method = typeof obj.method === 'string' ? obj.method.trim().toUpperCase() : 'GET'
    const url = typeof obj.url === 'string' ? obj.url.trim() : ''
    if (method !== 'GET' && method !== 'HEAD') {
      return {
        irreversible: true,
        actionSummary: `外部网络写入请求 ${method} ${url || name}`.slice(0, 200),
        capabilities: [url ? `net:${url}` : `tool:${name}`],
      }
    }
  }

  // 4) 其他显式外部发送/提交类工具名
  if (
    !lower.startsWith('voidia_task_')
    && !lower.startsWith('voidia_memory_')
    && !lower.startsWith('voidia_kb_')
    && !lower.startsWith('voidia_board_')
    && !lower.startsWith('voidia_explore_')
    && !isWritePathTool(lower)
    && !isShellTool(lower)
    && IRREVERSIBLE_NET_WRITE_RE.test(lower)
  ) {
    return {
      irreversible: true,
      actionSummary: `外部不可逆动作：${name}`,
      capabilities: [`tool:${name}`],
    }
  }

  return undefined
}
