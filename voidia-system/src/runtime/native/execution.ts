/**
 * Isolated primary host only. No user-selected root. resolveWorkspacePath enforces
 * isWithin(realpathBestEffort(...)), excluding dataRoot and all protected roots.
 * Single existing regular leaf, no links, aliases, ADS, devices or patch batches.
 */
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { cap, classify, resolveWorkspacePath, type Authority, type Capability } from '../../authority/index.ts'
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import * as files from '../../execution/files.ts'
import { isOffline, type Resource } from '../../execution/mcp.ts'
import { shell } from '../../execution/shell/pwsh7/index.ts'
import type { Ledger } from '../../ledger/index.ts'
import { openProcess } from '../../platform/win32/index.ts'

export function executionHost(opts: {
  ledger: Ledger; authority: Authority; sessionId: string; workspace: string; readOnly: boolean
  available(): void; next(id: string): number
}) {
  const { ledger, authority, workspace, sessionId } = opts
  const actor = { kind: 'model', sessionId } as const
  const observed = new Map<string, string>()
  const policy = { backend: 'local', mode: opts.readOnly ? 'read-only' : 'workspace-write',
    sessionId, workspace, identity: 'isolated-primary' } as const
  const sh = shell(openProcess)
  let active: Promise<unknown> | undefined
  const ctrl = new AbortController()
  function guard(tool: string, capabilities: Capability[]) {
    if (active || ctrl.signal.aborted) throw Error('busy or stopped')
    opts.available()
    const task = ledger.taskForSession(sessionId)
    if (!task || task.phase !== 'active' || !authority.hasSessionScope(sessionId) ||
        authority.isSubagentSession(sessionId)) throw Error('inactive')
    // This trial has one workspace. Rebinding after S2 must not discard a previous unresolved effect.
    if (ledger.list().some(t => ledger.steps(t.id).some(s => s.status === 'started' || s.status === 'unknown'))) {
      throw Error('unknown')
    }
    const callId = randomUUID()
    if (authority.guard({ sessionId, callId, tool, capabilities }) !== undefined) throw Error('permission required')
    return { id: task.id, callId }
  }
  function begin(name: string, caps: Capability[], args: unknown) {
    const { id, callId } = guard(name, caps)
    const stepNo = opts.next(id)
    const toolCallRef = sha256hex(canonicalJson([id, name, callId, args]))
    const status = ledger.beginStep(actor, id, { name, toolCallRef, stepNo, idempotent: false })
    if (status.kind !== 'run') throw Error(status.kind)
    return (success: boolean, output: unknown) => ledger.endStep(actor, id, stepNo,
      { status: success ? 'succeeded' : 'failed', outputRef: sha256hex(canonicalJson(output)) })
  }
  function pathOf(leaf: string) {
    if (!lstatSync(workspace).isDirectory() || typeof leaf !== 'string' || !/^[\p{L}\d_-][\p{L}\d_.-]{0,95}$/u.test(leaf) ||
        leaf.endsWith('.') || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(leaf)) throw Error('invalid leaf')
    return resolveWorkspacePath(leaf, { workspace, protectedRoots: authority.protectedRootPaths() })
  }
  function track<T>(promise: Promise<T>) {
    active = promise
    return promise.finally(() => { active = undefined })
  }
  async function drain() {
    ctrl.abort()
    observed.clear()
    const results = await Promise.allSettled([sh.stop(), active])
    if (results[0].status === 'rejected') throw results[0].reason
  }
  return {
    busy: () => !!active,
    leased: () => sh.members().length > 0,
    drain,
    api: {
      members: sh.members,
      read(leaf: string) {
        const path = pathOf(leaf)
        guard('read', [cap.fsRead(path)])
        const { version, text } = files.observe(path)
        observed.set(path, version)
        return text
      },
      replace(leaf: string, text: string) {
        if (opts.readOnly) throw Error('read-only')
        const path = pathOf(leaf)
        const expected = observed.get(path)
        if (!expected) throw Error('read required')
        guard('read', [cap.fsRead(path)])
        if (expected !== files.observe(path).version) throw Error('version conflict')
        const end = begin('replace', [cap.fsWrite(path)], [leaf, expected, text])
        observed.delete(path)
        files.replace(path, expected, text)
        end(true, text)
      },
      async search(leaf: string, pattern: string) {
        const path = pathOf(leaf)
        guard('search', [cap.fsRead(path)])
        files.observe(path)
        return track(files.search(openProcess, policy, path, pattern, AbortSignal.any([ctrl.signal, AbortSignal.timeout(3000)])))
      },
      async resource(client: Resource, digest: string, signal?: AbortSignal) {
        if (!isOffline(client)) throw Error('offline only')
        guard('mcp_read', [cap.tool('mcp_read')])
        authority.markSessionTainted(sessionId, { source: 'trial-mcp', taintId: client.digest })
        return track(client.read(digest, AbortSignal.any([ctrl.signal, AbortSignal.timeout(3000), ...(signal ? [signal] : [])])))
      },
      async command(script: string) {
        let end
        // 与 K2a 分类同源：隔离主机的 pwsh 能力构造不再手写，统一走 classify（workspace + 受限令牌沙箱生效）。
        const capabilities = classify('pwsh', { command: script }, {
          executionScope: opts.readOnly ? 'readonly' : 'workspace',
          sandboxActive: true,
        })
        try { end = begin('pwsh', capabilities, [policy, script]) }
        catch (err) { if (!active) await sh.stop(); throw err }
        observed.clear()
        return track(sh.run(policy, script, 8000, ctrl.signal).then(result => {
          // Lost acknowledgement or termination leaves the K1 step started for startup reconciliation.
          if (result.state === 'complete') end(result.code === 0, { code: result.code, bytes: result.bytes,
            stdout: result.refs.stdout ?? sha256hex(result.stdout), stderr: result.refs.stderr ?? sha256hex(result.stderr) })
          return result
        }))
      },
      async stop() {
        const task = ledger.taskForSession(sessionId)
        try { if (task) ledger.stopByOwner(task.id) } finally { await drain() }
      },
    },
  }
}
