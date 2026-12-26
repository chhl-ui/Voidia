/**
 * 编队盲验。仅读取工作区内显式输入和本批已收集的产物。每次读取重新检查
 * realpath、protectedRoots、dataRoot、守卫及文件类型。盲验只交付数值快照，
 * 不交付路径、自由文本、上游答案、脚本或任何读取工具。
 */
import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { extname, join } from 'node:path'
import { cap, isWithin, realpathBestEffort, resolveWorkspacePath, type Authority } from '../../authority/index.ts'
import { canonicalJson, sha256hex } from '../../chain/index.ts'

/** 只消费已返回的逐项事实，无需依赖工具注册器和运行句柄。 */
interface MemberReceipt {
  id: string
  profile: string
  status: string
  summary: string
  dependsOn: readonly string[]
}

export interface FanoutVerification {
  id: string
  status: 'pending' | 'insufficient' | 'failed' | 'passed' | 'stale'
  reason: string
  verifierIds: string[]
  artifact?: string
  sha256?: string
  inputSha256s?: string[]
}

interface Snapshot { path: string; sha256: string; text: string }
interface ReadScope { authority: Authority; workspace: string; dataRoot: string }
const MAX_BYTES = 64 * 1024
const MAX_BLIND_CHARS = 16000

export function readFanoutSnapshot(scope: ReadScope, sid: string, path: string): Snapshot | undefined {
  const { authority, workspace, dataRoot } = scope
  try {
    const bounded = resolveWorkspacePath(path, { workspace, protectedRoots: [...authority.protectedRootPaths(), dataRoot] })
    const real = realpathBestEffort(bounded)
    if (authority.guard({ sessionId: sid, callId: randomUUID(), tool: 'read', capabilities: [cap.fsRead(real)] })) return
    if (authority.isLocalOnlyPath(real)) authority.markSessionLocalOnly(sid, { source: 'fanout-input' })
    const fd = openSync(real, 'r')
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size > MAX_BYTES || stat.nlink !== 1) return
      const buf = Buffer.alloc(stat.size + 1)
      if (readSync(fd, buf, 0, buf.length, 0) !== stat.size) return
      const bytes = buf.subarray(0, stat.size)
      return { path: real, sha256: sha256hex(bytes), text: bytes.toString('utf8') }
    } finally { closeSync(fd) }
  } catch { return undefined }
}

type Numeric = number | Numeric[]
function numeric(value: unknown, depth = 0): value is Numeric {
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
  return depth < 8 && Array.isArray(value) && value.length > 0 && value.every(x => numeric(x, depth + 1))
}

function numericData(file: Snapshot): Numeric {
  const text = file.text.trim()
  const data: unknown = extname(file.path).toLowerCase() === '.json' ? JSON.parse(text)
    : text.split(/\r?\n/).map(row => row.split(/[,\t]/).map(cell => JSON.parse(cell)))
  if (!numeric(data)) throw Error('non-numeric')
  return data
}

export function blindMaterials(scope: ReadScope, files: Snapshot[] | undefined): string {
  if (!files) throw Error('盲验输入无法安全读取或超过大小限制')
  const values = files.map(file => {
    if (file && /\.(?:json|csv|tsv|txt)$/i.test(file.path)
      && !isWithin(file.path, realpathBestEffort(join(scope.workspace, '.voidia-subtask')))) {
      try { return numericData(file) } catch { /* 不向提示泄露原始文本 */ }
    }
    throw Error('盲验仅接受工作区内可授权、独立的纯数值 JSON 或无表头 CSV/TSV/TXT')
  })
  const data = JSON.stringify(values)
  if (data.length > MAX_BLIND_CHARS) throw Error('盲验材料过长，请使用受控检查器')
  return data
}

export function blindPrompt(objective: string, deps: string[], data: string): string {
  return [
    '你是独立复算员。按题面从原始数值独立计算，不猜测其他成员的答案。不可使用工具。',
    '题面：' + objective,
    '待复算的直接依赖 ID：' + JSON.stringify(deps),
    '各输入的数值（按 contextFiles 顺序）：' + data,
    '只输出 JSON {"checks":[{"id":"对应的ID","result":数值或数值数组,"reason":"复算方法和依据"}]}。',
    '每项独立给出未舍入结果。无法计算时省略该项。明确反例可写 {"id":"对应的ID","verdict":"FAIL","reason":"反例"}。',
  ].join('\n')
}

export interface Candidate {
  result: Snapshot
  inputs: Snapshot[]
}

export function inputSnapshots(scope: ReadScope, sid: string, paths: string[]): Snapshot[] | undefined {
  const files: Snapshot[] = []
  for (const path of paths) {
    const file = readFanoutSnapshot(scope, sid, path)
    if (!file) return
    files.push(file)
  }
  return files
}

export function inputKey(files: Snapshot[]): string {
  return JSON.stringify(files.map(({path,sha256}) => [path,sha256]))
}

export function captureCandidate(scope: ReadScope, sid: string, dir: string, name: string, artifacts: string[],
  inputs: Snapshot[] | undefined): Candidate | undefined {
  const path = join(dir, name)
  if (!inputs || !artifacts.includes(path)) return
  const result = readFanoutSnapshot(scope, sid, path)
  if (result && isWithin(result.path, realpathBestEffort(dir))) return { result, inputs }
}

function judge(r: MemberReceipt, id: string, expected: Numeric | undefined): {status: FanoutVerification['status']; reason: string} {
  const missing = {status: 'insufficient', reason: '缺少逐项复算结果或可比数值凭据'} as const
  if (r.status !== 'completed') return {status:'insufficient', reason: '复算未完成 ' + r.status}
  if (/^\s*VERDICT\s*[:：]\s*FAIL\b/im.test(r.summary)) {
    return {status: r.dependsOn.length === 1 ? 'failed' : 'insufficient', reason: 'FAIL ' + r.summary.slice(0, 250)}
  }
  try {
    const parsed = JSON.parse(r.summary)
    if (!Array.isArray(parsed?.checks)) return missing
    const items = parsed.checks.filter((x: {id?: unknown} | null) => x?.id === id)
    const rejected = items.find((item: {verdict?: unknown}) => item.verdict === 'FAIL')
    if (rejected) return {status:'failed', reason: 'FAIL ' + String(rejected.reason ?? '').slice(0, 250)}
    if (items.length !== 1 || expected === undefined) return missing
    const item = items[0]
    if (!numeric(item.result) || typeof item.reason !== 'string' || !item.reason.trim()) return missing
    if (item.verdict !== undefined && item.verdict !== 'PASS') return missing
    if (canonicalJson(item.result) !== canonicalJson(expected)) return {status:'failed', reason:'独立复算与已提交数值不一致'}
    return {status:'passed', reason: item.reason.trim().slice(0, 250)}
  } catch { return missing }
}

export function verificationCoverage(scope: ReadScope, parent: string, results: readonly MemberReceipt[],
  candidates: Map<string, Candidate>, blindInputs: Map<string, string>): FanoutVerification[] {
  return results.filter(r => r.status === 'completed' && (r.profile === 'coder' || r.profile === 'analyst')).map(r => {
    const verifiers = results.filter(v => v.profile === 'verifier' && v.dependsOn.includes(r.id))
    const candidate = candidates.get(r.id)
    const base = { id: r.id, verifierIds: verifiers.map(v => v.id), ...(candidate ? {
      artifact: candidate.result.path, sha256: candidate.result.sha256, inputSha256s: candidate.inputs.map(f => f.sha256),
    } : {}) }
    if (!verifiers.length) return { ...base, status:'pending', reason:'没有直接复核员' }
    let expected: Numeric | undefined
    if (candidate) {
      for (const file of [...candidate.inputs, candidate.result]) {
        if (readFanoutSnapshot(scope, parent, file.path)?.sha256 !== file.sha256) {
          return { ...base, status:'stale', reason:'输入或产物已变化或不可读' }
        }
      }
      try { expected = numericData(candidate.result) } catch { /* 不能证明通过 */ }
    }
    const judgments = verifiers.map(v => {
      const matched = candidate && candidate.inputs.length > 0 && inputKey(candidate.inputs) === blindInputs.get(v.id)
      return judge(v, r.id, matched ? expected : undefined)
    })
    const verdict = judgments.find(x => x.status === 'failed') ?? judgments.find(x => x.status !== 'passed') ?? judgments[0]!
    return { ...base, ...verdict }
  })
}
