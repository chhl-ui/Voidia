/**
 * Isolated effects. resolveWorkspacePath applies isWithin(realpathBestEffort(...))
 * against the workspace and excludes all protected roots including dataRoot. Fixed marker
 * or opt-in publication.ts leaf. Re-check the domain at admission and on approval/resume.
 */
import { appendFileSync, lstatSync } from 'node:fs'
import { cap, resolveWorkspacePath, type Authority } from '../../authority/index.ts'
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import { pendingEffect } from '../../engine/actor.ts'
import type { Call, Dispatcher, Effect, Journal } from '../../engine/contracts.ts'
import type { Ledger } from '../../ledger/index.ts'
import { createStepAllocator } from '../tools/task-tools.ts'
import { checkPublication, publication, publicationPath, publish } from './publication.ts'
import { calculation, calculationLimit } from './calculation.ts'

const leaf = 'result.log'

export function createDispatcher(opts: {
  sessionId: string; workspace: string; authority: Authority; ledger: Ledger; journal: Journal; readOnly: boolean; publish: boolean
  calculate?: (code: string) => string
}) {
  const { authority, sessionId, workspace, ledger, journal, calculate } = opts
  const tool = calculate ? 'calculate' : opts.publish ? 'publish_text' : 'append_marker'
  const steps = createStepAllocator(ledger)
  const actor = { kind: 'model', sessionId } as const
  function target() {
    const dir = lstatSync(workspace)
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw Error('invalid workspace')
    const path = resolveWorkspacePath(leaf, { workspace, protectedRoots: authority.protectedRootPaths() })
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('invalid target')
    return path
  }
  function taskFor(id: string) {
    const task = ledger.taskForSession(sessionId)
    if (!task || task.id !== id || task.phase !== 'active') throw Error('inactive task')
    if (!authority.hasSessionScope(sessionId) || authority.isSubagentSession(sessionId)) throw Error('inactive session')
    return task
  }
  function admission(effect: Effect) {
    const original = pendingEffect(journal.events(), effect.turnId)
    if (calculate || !original || original.calculation || canonicalJson(effect) !== canonicalJson(original)) throw Error('effect conflict')
    const task = taskFor(original.taskId)
    if (!!original.publication !== opts.publish) throw Error('effect conflict')
    const existing = ledger.steps(task.id).find(s => s.stepNo === original.stepNo)
    const path = original.publication
      ? publicationPath(workspace, authority, original.publication, !!existing)
      : target()
    const callId = 'native-' + original.id
    let n = 0
    // A consumed approval never becomes valid again, even if registration subsequently failed.
    while (authority.auditLog.getOnce(callId + '-' + n)?.consumed) n++
    const call = { sessionId, tool, callId: callId + '-' + n, capabilities: [cap.fsWrite(path), cap.tool(tool)] }
    return { task, path, call, original, existing }
  }
  function validate(call: Call) {
    if (calculate) {
      if (call.name !== tool) throw Error('invalid tool')
      return calculation(call.args)
    }
    if (opts.publish) {
      if (call.name !== tool) throw Error('invalid tool')
      publicationPath(workspace, authority, call.args)
      return publication(call.args)
    }
    const args = call.args as { marker?: unknown; path?: unknown }
    if (call.name !== tool || !args || Object.keys(args).sort().join(',') !== 'marker,path' ||
      args.path !== leaf || typeof args.marker !== 'string' || !/^[\w.-]{1,64}$/.test(args.marker)) throw Error('invalid tool')
    target()
    return { path: leaf, marker: args.marker }
  }
  const dispatcher: Dispatcher = {
    requestBinding(call: Call) {
      validate(call)
      if (opts.publish || opts.readOnly || ledger.taskForSession(sessionId)) throw Error('invalid binding request')
      return ledger.create(actor, { title: '隔离写入申请', objective: '在试验工作区追加一行标记',
        acceptance: { kind: 'owner-confirm' } }).id
    },
    prepare(turnId: string, taskId: string, call: Call) {
      const task = taskFor(taskId)
      const args = validate(call)
      const events = journal.events()
      const proposals = events.filter(e => e.kind === 'proposed' && e.turnId === turnId)
      if (proposals.length >= (calculate ? calculationLimit : 1)) throw Error('single effect limit')
      if (proposals.some(e => e.kind === 'proposed' && e.effect.callId === call.callId)) throw Error('invalid tool')
      const stepNo = steps.next(task.id)
      const revision = task.revision
      const id = sha256hex(canonicalJson([sessionId, taskId, revision, turnId, stepNo, tool, args, call.callId]))
      const common = { id, revision, callId: call.callId, turnId, taskId, stepNo }
      if ('code' in args) return { ...common, calculation: args }
      return 'text' in args
        ? { ...common, publication: args, receipt: sha256hex(args.text) }
        : { ...common, marker: args.marker, receipt: sha256hex(args.marker + '\n') }
    },
    execute(effect: Effect) {
      if (effect.calculation) {
        const pending = pendingEffect(journal.events(), effect.turnId)
        if (!calculate || !opts.readOnly || opts.publish || !pending ||
            canonicalJson(pending) !== canonicalJson(effect)) return 'effect conflict'
        const task = taskFor(effect.taskId)
        const { code } = calculation(effect.calculation)
        // Never infer an unjournaled output from a completed step or silently rerun a lost result.
        if (ledger.steps(task.id).some(s => s.stepNo === effect.stepNo || s.status === 'started' || s.status === 'unknown')) return 'unknown'
        if (task.revision !== effect.revision) return 'stale task'
        if (authority.guard({ sessionId, tool, callId: effect.id, capabilities: [cap.tool(tool)] }) !== undefined) return 'denied'
        const begin = ledger.beginStep(actor, task.id, {
          stepNo: effect.stepNo, name: tool, idempotent: true, toolCallRef: effect.id,
        })
        if (begin.kind !== 'run') return 'unverified step'
        let result
        try {
          result = calculate(code)
          if (typeof result !== 'string' || !result.trim() || Buffer.byteLength(result) > 2048) throw Error('invalid tool result')
        } catch {
          ledger.endStep(actor, task.id, effect.stepNo, { status: 'failed' })
          return 'invalid tool result'
        }
        ledger.endStep(actor, task.id, effect.stepNo, { status: 'succeeded', outputRef: sha256hex(result) })
        return { result }
      }
      const { task, path, call, original, existing } = admission(effect)
      const { id, marker, stepNo, receipt } = original
      if (existing) {
        if (existing.toolCallRef !== id || existing.name !== tool) return 'effect conflict'
        if (existing.status === 'started' || existing.status === 'unknown') return 'unknown'
        if (original.publication) checkPublication(workspace, authority, sessionId, original.publication, receipt)
        return existing.status === 'succeeded' && existing.outputRef === receipt ? undefined : 'missing or failed receipt'
      }
      if (opts.readOnly) return 'read-only'
      if (task.revision !== original.revision) return 'stale task'
      if (ledger.steps(task.id).some(s => s.status === 'unknown' || s.status === 'started')) return 'unknown'
      // Only this synchronous segment may issue the write. No async hooks between guard and dispatch.
      const denial = authority.guard(call)
      if (denial !== undefined) return authority.decide(call).kind === 'ask' ? 'approval' : 'denied'
      const begin = ledger.beginStep(actor, task.id, { stepNo, name: tool, idempotent: false, toolCallRef: id })
      if (begin.kind !== 'run') {
        if (begin.kind === 'unknown') return 'unknown'
        if (begin.kind === 'recorded' && begin.step.taskId === task.id && begin.step.name === tool &&
          begin.step.stepNo === stepNo && begin.step.toolCallRef === id &&
          begin.step.status === 'succeeded' && begin.step.outputRef === receipt) return undefined
        return 'unverified step'
      }
      if (original.publication) publish(workspace, authority, original.publication)
      else appendFileSync(path, marker + '\n', { encoding: 'utf8', flush: true })
      ledger.endStep(actor, task.id, stepNo, { status: 'succeeded', outputRef: receipt })
      return undefined
    },
  }
  function approve(turnId: string) {
    const events = journal.events()
    const last = events.findLast(e => e.turnId === turnId)
    const effect = pendingEffect(events, turnId)
    if (!effect || opts.readOnly || last?.kind !== 'blocked' || last.reason !== 'approval') throw Error('no pending approval')
    const { call, task } = admission(effect)
    if (task.revision !== effect.revision || authority.decide(call).kind !== 'ask' ||
        ledger.steps(task.id).some(s => s.stepNo === effect.stepNo)) {
      throw Error('stale approval')
    }
    authority.recordOwnerDecision({ ...call, outcome: 'allowed-once' })
  }
  function confirmPublication(turnId: string, digest: string) {
    const effect = pendingEffect(journal.events(), turnId)
    if (opts.readOnly || !effect?.publication) throw Error('no pending publication')
    const { task, existing } = admission(effect)
    if (existing?.name !== tool || existing.status !== 'unknown' || existing.toolCallRef !== effect.id ||
        digest !== effect.receipt) throw Error('publication mismatch')
    checkPublication(workspace, authority, sessionId, effect.publication, digest)
    ledger.ownerConfirmStep(task, { stepNo: effect.stepNo, toolCallRef: effect.id, outputRef: digest })
  }
  return { dispatcher, approve, confirmPublication, next: steps.next }
}
