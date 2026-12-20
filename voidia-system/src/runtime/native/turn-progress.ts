import { isAbsolute, relative, resolve } from 'node:path'
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import { isStructuredDeliverablePath } from '../../artifacts/index.ts'
import { BudgetExceeded, type Call, type Event, type PendingDelivery, type Plan, type ToolResult } from '../../engine/contracts.ts'
import type { Budget, Usage } from '../../ledger/index.ts'
import { isPermissionOrApprovalDenial, isSandboxDenial } from '../execution/tool-denial.ts'
import { isContinuation } from './checkpoint.ts'

export interface TaskProgress {
  budget: Budget
  usage: Usage
  targets: string[]
}

const fixes = {
  permission: '权限或审批被拒。停止此操作，禁止换工具绕过，如实说明需要的授权。',
  observation: '先用 read 读取目标的当前版本，比较内容后重新生成最小改动，不要重放旧写入。',
  missing: '核对工作目录和路径，必要时用 glob 定位文件，不要猜测内容。',
  arguments: '对照工具参数定义修正字段和类型，提交完整的 JSON 对象。',
  truncated: '拆小这批调用，缩短参数。上一批未执行。',
  unavailable: '该工具当前不可用。只使用本次提供的工具，缺少能力时说明限制。',
  transient: '暂时性故障。只读操作可缩小范围再试一次，写操作先核对实际结果。',
  verification: '按校验错误修正产物并复核。若已登记证据，重新登记后再提交验收。',
  loop: '停止重复尝试。利用已有结果收尾，缺少必要条件时明确卡点。',
  execution: '根据首条错误核对输入和前置条件，核实已有副作用后再决定下一步。',
}

function classify(result: ToolResult, malformed: boolean): keyof typeof fixes {
  const text = result.content
  if (malformed) return text.includes('truncated at max_tokens') ? 'truncated' : 'arguments'
  if (isPermissionOrApprovalDenial(result) || isSandboxDenial(result) ||
      /approval denied|denied by pre-execute|forbidden|EACCES|EPERM|权限被拒|受保护目录/i.test(text)) return 'permission'
  if (/^LOOP_GUARD_/.test(text)) return 'loop'
  if (/^unknown tool:/.test(text)) return 'unavailable'
  if (/FS_NOT_OBSERVED|FS_STALE_VERSION|old_string not found/.test(text)) return 'observation'
  if (/ARTIFACT_|structured deliverable failed|claimDone: missing evidence|^\[FAIL\]/.test(text)) return 'verification'
  if (/ENOENT|ENOTDIR|does not exist|文件不存在/i.test(text)) return 'missing'
  if (/is required|must be|invalid (?:pattern|glob|argument|json)|必须是/i.test(text)) return 'arguments'
  if (/ETIMEDOUT|ECONNRESET|time(?:d ?)?out|HTTP (?:429|5\d\d)/i.test(text)) return 'transient'
  return 'execution'
}

/** The checkpoint is a projection of durable tool boundaries. Never copy receipts,
 * model reasoning, arguments or grants into a second persistence store. */
export function checkpoint(events: Event[]): string {
  const calls = new Map<string, string>()
  const ok: string[] = [], errors: string[] = [], unknown: string[] = []
  for (const e of events) {
    if (e.kind === 'invocation') calls.set(e.id, e.call.name.replace(/[^\w.-]/g, '').slice(0, 64))
    if (e.kind !== 'observation' || !calls.has(e.id)) continue
    const bucket = e.outcome === 'ok' ? ok : e.outcome === 'error' ? errors : unknown
    bucket.push(calls.get(e.id)! + '#' + e.seq)
  }
  if (!ok.length && !errors.length && !unknown.length) return ''
  return '[恢复检查点] 上次中断，若当前请求延续该任务，请从已有回执继续。'
    + '已执行 ' + (ok.slice(-4).join('、') || '无')
    + '，失败 ' + (errors.slice(-2).join('、') || '无')
    + '，结果未知 ' + (unknown.slice(-4).join('、') || '无')
    + '。先核对未知操作的实际效果，禁止直接重放。覆盖旧文件前先用 read 重读当前版本。'
}

export interface Guidance { note: string; finalOnly?: Plan['finalOnly'] }

function targetsFrom(text: string) {
  return [...text.matchAll(/(?<![\p{L}\p{N}_.-])[\p{L}\p{N}_.-]{1,255}\.(?:json|csv|md|markdown|docx|xlsx|pdf|png|txt|ts|py)\b/giu)]
    .map(m => m[0].replace(/^.*(?:生成|保存到|输出到|写入|更新|修改|创建|交付|修复)(?=.+\.)/u, ''))
}

/** Lightweight lexical signal only. A legitimate sub-query can use different terminology. */
function terms(text: string): Set<string> {
  const tokens = text.slice(0, 4096).toLowerCase().match(/[a-z0-9_]{3,}|[\p{Script=Han}]{2,}/gu) ?? []
  const result = new Set<string>()
  for (const token of tokens) {
    if (/^[a-z0-9_]/.test(token)) result.add(token)
    else for (let i = 1; i < token.length; i++) result.add(token.slice(i - 1, i + 1))
  }
  return result
}

function targetOf(call: Call): string | undefined {
  const args = call.args as { file_path?: unknown; path?: unknown } | null
  const p = args?.file_path ?? args?.path
  return typeof p === 'string' ? p : undefined
}

/** One instance per claimed input. Only verified file writes and actual observations
 * influence progress. No extra inference calls for planning or grading. */
export class TurnProgress {
  #root: string
  #targets: string[]
  #seen = new Set<string>()
  #advanced = false
  #stale = 0
  #drift = false
  #checkpoint: string
  #invalid = new Map<string, PendingDelivery['cause']>()
  #goal: Set<string>
  #unrelated = 0
  #repairUsed = false
  #repairRequested = false

  constructor(text: string, prior: Event[], targets: string[], root: string) {
    this.#root = root
    this.#goal = terms(text)
    this.#targets = (targets.length ? targets : targetsFrom(text)).map(p => this.#pathKey(p))
    this.#checkpoint = checkpoint(prior)
    if (this.#checkpoint && isContinuation(text)) {
      const last = prior.findLast(e => e.kind === 'correction' || e.kind === 'accepted')
      if (!this.#targets.length && last) this.#targets = targetsFrom(last.text).map(p => this.#pathKey(p))
      const latest = prior.findLast(e => e.kind === 'observation' && e.outcome !== 'unknown')
      if (latest?.kind === 'observation') for (const { name, cause } of latest.pendingDelivery ?? []) {
        this.#invalid.set(name, cause)
        if (!this.#matches(name)) this.#targets.push(name)
      }
    }
  }

  /** 工作区相对路径作键：同名不同目录的交付物不能互相覆盖或互相洗白。 */
  #pathKey(value: string, base = this.#root) {
    const absolute = isAbsolute(value) ? value : resolve(base, value)
    const rel = relative(this.#root, absolute)
    const key = (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel : absolute).replace(/\\/g, '/')
    return process.platform === 'win32' ? key.toLowerCase() : key
  }

  /** A bare file name only targets any same-named file; a path target matches exactly. */
  #matches(key: string) {
    return this.#targets.some(t => t === key || (!t.includes('/') && key.endsWith('/' + t)))
  }

  written(path: string, inspect: (path: string) => { warning: string; blocking: boolean }): string {
    const key = this.#pathKey(path)
    if (!this.#targets.length) return ''
    if (!this.#matches(key)) {
      this.#drift = true
      return ''
    }
    this.#drift = false
    this.#invalid.delete(key)
    if (!isStructuredDeliverablePath(path)) return ''
    const { warning, blocking } = inspect(path)
    if (warning && blocking) this.#invalid.set(key, 'verification')
    return warning ? warning.slice(0, 600) : '\n[产物自检通过] ' + key
  }

  observe(call: Call, result: ToolResult, read: boolean, malformed: boolean, cwd?: string): ToolResult {
    if (call.name === 'voidia_kb_search' || call.name === 'web_search' || call.name === 'grep') {
      const args = call.args as { query?: unknown; pattern?: unknown } | null
      const query = args?.query ?? args?.pattern
      if (typeof query === 'string' && this.#goal.size >= 2) {
        const words = terms(query)
        if (words.size) this.#unrelated = [...words].some(w => this.#goal.has(w)) ? 0 : this.#unrelated + 1
      }
    } else this.#unrelated = 0
    const badCheck = call.name === 'voidia_artifact_check' && result.content.startsWith('[FAIL]')
    const failure = result.isError || badCheck ? classify({ ...result, isError: true }, malformed) : undefined
    if (call.name === 'voidia_task_claim_done') {
      if (failure === 'verification') this.#invalid.set('voidia_task_claim_done', failure)
      if (!failure) this.#invalid.delete('voidia_task_claim_done')
    }
    const target = targetOf(call)
    if (target !== undefined) {
      const key = this.#pathKey(target, cwd)
      if (this.#matches(key)) {
        if (failure === 'observation' && (call.name === 'write' || call.name === 'edit')) this.#invalid.set(key, failure)
        if (badCheck) this.#invalid.set(key, 'verification')
        if (call.name === 'voidia_artifact_check' && !failure && result.content.startsWith('[PASS]')) this.#invalid.delete(key)
      }
    }
    if (failure || read) {
      const key = sha256hex(canonicalJson([call.name, call.args, failure ?? sha256hex(result.content)]))
      if (!this.#seen.has(key)) this.#advanced = true
      this.#seen.add(key)
    } else {
      this.#advanced = true
      this.#seen.clear()
    }
    const receipt = failure ? { content: result.content + '\n[纠错/' + failure + '] ' + fixes[failure], isError: true } : result
    return this.needsRepair
      ? { ...receipt, pendingDelivery: [...this.#invalid].map(([name, cause]) => ({ name, cause })) }
      : receipt
  }

  endStep() {
    this.#stale = this.#advanced ? 0 : this.#stale + 1
    this.#advanced = false
    this.#checkpoint = ''
    this.#repairRequested = false
  }

  get needsRepair() { return this.#invalid.size > 0 }

  handoff() {
    return '交付物未通过核验。' + [...this.#invalid].slice(0, 3)
      .map(([name, cause]) => name.slice(0, 128) + ' ' + fixes[cause]).join('\n')
  }

  requestRepair(remaining: number): boolean {
    if (!this.needsRepair || this.#repairUsed || remaining < 2) return false
    this.#repairUsed = this.#repairRequested = true
    return true
  }

  guide(remaining: number, task?: TaskProgress): Guidance {
    const lines = [this.#checkpoint]
    let finalOnly: Plan['finalOnly']
    if (this.#unrelated >= 3) lines.push('[可能的目标偏移] 连续检索未命中任务关键词，请核对检索与原目标的关系，优先补齐直接证据。')
    if (this.#drift) {
      lines.push('[可能的目标偏移] 请对照原始要求，核对目标 ' + this.#targets.slice(0, 4).join('、').slice(0, 200) + '。中间文件不代表交付。')
    }
    if (this.needsRepair) lines.push((this.#repairRequested ? '[定向修正] ' : '') + this.handoff())
    if (this.#stale >= 2) lines.push('[停滞] 重复读取或同一失败没有带来新信息，请换方法或据实收尾。')
    if (this.#stale >= 3) finalOnly = 'stalled'
    if (remaining <= 2) lines.push('[推理预算] 含本次还剩 ' + remaining + ' 次，优先核验和收尾。')
    if (remaining === 1) finalOnly = 'attempt limit'
    if (task) {
      const { budget: b, usage: u } = task
      if ((b.maxCostUsd !== undefined && (u.costUsd > 0 || b.maxCostUsd > 0) && u.costUsd >= b.maxCostUsd)
        || (b.maxMs !== undefined && u.ms >= b.maxMs)
        || (b.maxRounds !== undefined && u.rounds >= b.maxRounds)) throw new BudgetExceeded()
      const near = (used: number, cap?: number) => cap !== undefined && cap > 0 && used >= cap * 0.9
      if (near(u.costUsd, b.maxCostUsd) || near(u.ms, b.maxMs)) {
        lines.push('[任务预算] 时间或费用已用到九成，立即收尾。')
        finalOnly = 'budget'
      } else if (b.maxRounds !== undefined && u.rounds + 1 >= b.maxRounds) {
        lines.push('[任务预算] 已到最后一个任务回合，集中完成必要核验，明确剩余事项。')
      }
    }
    if (finalOnly) lines.push('本次只输出最终答复。列明已核实的结果、未完成项和可继续的下一步，不得调用工具。')
    return { note: lines.filter(Boolean).join('\n'), finalOnly }
  }
}
