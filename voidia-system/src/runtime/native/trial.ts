/** Owner test harness only. No production root or environment switch. */
import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { AuditLog } from '../../audit/index.ts'
import { Authority } from '../../authority/index.ts'
import { canonicalJson, sha256hex } from '../../chain/index.ts'
import { openCoreDb } from '../../core/init.ts'
import { assertStartupSafe } from '../../core/startup-check.ts'
import { AgentActor, pendingEffect } from '../../engine/actor.ts'
import { trialContext, type Summarize } from './context.ts'
import type { Driver, ExecutionMode, Persona } from '../../engine/contracts.ts'
import { project, removals } from '../../engine/history.ts'
import { verifyIntegrity } from '../../integrity/index.ts'
import { Ledger } from '../../ledger/index.ts'
import { createDispatcher } from './dispatcher.ts'
import { DisposeRegistry, type Disposer, type DisposePhase } from '../boot/disposables.ts'
import { executionHost } from './execution.ts'
import { workers } from './budget.ts'
import { trialBranches } from './branches.ts'
import { importSnapshot } from './import.ts'
import { review } from './migration.ts'
import { SessionJournal } from './journal.ts'
import { publishSchema, strataModel } from './strata.ts'
import { deepseekModel } from './deepseek.ts'
import { calculationSchema } from './calculation.ts'

export interface Options {
  engine: string; driver: Driver; provider?: 'strata' | 'deepseek'; readOnly?: boolean; publish?: boolean
  profile?: 'guided' | 'thin'; summarize?: Summarize; calculate?: (code: string) => string
}
interface TrialLayout {
  root: string
  data: string
  workspace: string
  sessionId: string
  file: string
  dbPath: string
  installRoot: string
  manifestPath: string
}

export function openIsolatedSession(layout: TrialLayout, options: Options) {
  if (options.engine !== 'native') throw Error('invalid trial engine')
  const { driver, readOnly = false, publish = false, profile = 'guided', calculate } = options
  if (typeof driver?.stream !== 'function' || typeof readOnly !== 'boolean' || typeof publish !== 'boolean' ||
    (options.summarize !== undefined && typeof options.summarize !== 'function') || !['thin', 'guided'].includes(profile) ||
    (options.provider !== undefined && options.provider !== 'strata' && options.provider !== 'deepseek') ||
    (calculate !== undefined && (typeof calculate !== 'function' || !readOnly || publish)) ||
    Object.keys(options).some(k => !['engine', 'driver', 'provider', 'readOnly', 'publish', 'profile', 'summarize', 'calculate'].includes(k))) {
    throw Error('invalid trial config')
  }
  if (typeof Authority.prototype.guard !== 'function') throw Error('missing guard')
  const { root, data, workspace, dbPath, file, manifestPath, sessionId, installRoot } = layout
  if (!sessionId || root !== realpathSync(root) || dirname(root) !== realpathSync(tmpdir()) ||
    !/^voidia-native-[\w-]+$/.test(basename(root)) || dirname(data) !== root || dirname(workspace) !== root ||
    workspace === data || [dbPath, file, manifestPath].some(p => dirname(p) !== data)) throw Error('isolated layout required')
  for (const folder of [workspace, data]) if (!lstatSync(folder).isDirectory()) throw Error('invalid root')
  for (const name of readdirSync(data)) {
    const stat = lstatSync(join(data, name))
    if (!stat.isFile() || stat.nlink !== 1) throw Error('invalid data file')
  }
  for (const name of [dbPath, file, manifestPath]) if (!lstatSync(name).isFile()) throw Error('missing trial data')
  assertStartupSafe(dbPath)
  const integrity = verifyIntegrity({ installRoot, dbPath, manifestPath, entries: [] })
  if (!integrity.ok) throw Error('integrity ' + integrity.failures.map(f => f.code).join(','))
  const journal = new SessionJournal(file)
  let core: ReturnType<typeof openCoreDb> | undefined
  let context: ReturnType<typeof trialContext> | undefined
  function dispose() {
    context?.close()
    try { journal.close() } finally { core?.close() }
  }
  try {
    core = openCoreDb(dbPath)
    const ledger = Ledger.fromDb(core)
    const audit = AuditLog.fromDb(core)
    const authority = Authority.fromAudit(audit, {
      workspaceRoots: [workspace],
      protectedRoots: [data],
      // 隔离试验宿主保留显式授权语义：沙箱 shell 仍需 Grant（G09 回归）。
      policy: { requireGrantForSandboxExec: true },
    })
    const registration = audit.listSessions().find(s => s.sessionId === sessionId)
    if (registration?.kind !== 'primary' || registration.releasedAtMs !== null ||
        registration.roots.length !== 1 || registration.roots[0] !== authority.workspaceRootPaths()[0]) throw Error('invalid session identity')
    ledger.recoverOnStartup()
    const { approve, dispatcher, next, confirmPublication } = createDispatcher({
      authority, ledger, sessionId, journal, workspace, readOnly, publish, calculate,
    })
    const task = () => ledger.taskForSession(sessionId)
    const history = (branch = 'main') => project(journal.events(), branch)
    const revision = (id?: string) => {
      const t = task()
      if (group.pending().length || execution.busy()) throw Error('budget')
      if (!id && !t) return 0
      if (!t || t.id !== id || t.phase !== 'active') throw Error('inactive task')
      if (t.usage.rounds >= (t.budget.maxRounds ?? Infinity) || t.usage.ms >= (t.budget.maxMs ?? Infinity) ||
          t.usage.costUsd >= (t.budget.maxCostUsd ?? Infinity)) throw Error('budget')
      return t.revision
    }
    // In this isolated single-writer root the two K1 revisions are reserved for this settlement.
    // Refuse ambiguous deltas, including an intervening owner operation. No real billable requests.
    const facts = core.prepare('SELECT kind, payload_json, actor_json FROM ledger_events WHERE task_id=? AND revision=?')
    const settle: Extract<ExecutionMode, { kind: 'effect' }>['settle'] = (e, taskId) => {
      if (!taskId) return
      const t = task()
      if (!t || t.id !== taskId) throw Error('stale task')
      const delta = { rounds: 1, costUsd: 0 }
      if (t.revision === e.revision) {
        revision(taskId)
        ledger.chargeUsage(t.id, delta)
      }
      const usage = facts.get(t.id, e.revision + 1)
      if (usage?.kind !== 'usage.charged' || canonicalJson(JSON.parse(String(usage.payload_json))) !== canonicalJson({ delta })) {
        throw Error('usage conflict')
      }
      if (e.claim) {
        const actor = { kind: 'model', sessionId } as const
        const current = ledger.get(t.id)
        if (current.revision === e.revision + 1) ledger.claimDone(actor, current)
        const claim = facts.get(t.id, e.revision + 2)
        if (claim?.kind !== 'task.done-claimed' || canonicalJson(JSON.parse(String(claim.actor_json))) !== canonicalJson(actor)) {
          throw Error('claim conflict')
        }
      }
    }
    const modelId = options.provider === 'strata' ? strataModel : options.provider === 'deepseek' ? deepseekModel : undefined
    const cache = context = trialContext(journal, options.summarize, modelId)
    const actor = new AgentActor({
      journal, driver, execution: { kind: 'effect', dispatcher, settle }, uid: randomUUID, boundTask: () => task()?.id, revision,
      async compile(branch, signal) {
        const t = task()
        return cache.render(branch, signal, {
          scope: sessionId, profile,
          authority: sha256hex(canonicalJson([authority.activeGrants(), authority.isSessionTainted(sessionId), readOnly])),
          facts: t ? [t.objective, t.phase] : [],
          toolSchemas: !t ? [] : calculate ? [calculationSchema] : readOnly ? [] : publish ? [publishSchema]
            : ['append_marker(path=result.log,marker)'],
        })
      },
    })
    function previewErasure(target = 0) {
      if (target) return { head: journal.head(), target, count: removals(journal.events(), target).length }
      return { head: journal.head(), target, count: journal.events().filter(e =>
        ['accepted', 'correction', 'settling', 'proposed', 'result', 'import', 'summary'].includes(e.kind)).length }
    }
    function liveBusy() {
      return closed || actor.busy || execution.busy() || execution.leased() || group.pending().length > 0 ||
        ledger.list().some(t => ledger.steps(t.id).some(s => s.status === 'started'))
    }
    function parkedTurns() {
      const events = journal.events()
      const finished = new Set(events.filter(e => e.kind === 'completed').map(e => e.turnId))
      const ids = [...new Set(events.filter(e => e.kind === 'attempt' && !finished.has(e.turnId)).map(e => e.turnId))]
      return ids.map(turnId => ({ turnId, pendingEffect: pendingEffect(events, turnId) }))
    }
    const migration = review(root, core, journal, ledger, () => liveBusy() || foregroundBusy(), { liveBusy, parkedTurns })
    function finishErase(id: string) {
      migration.discard()
      cache.clear()
      const target = Number(audit.deletion(id).derivatives[0].ref)
      const events = journal.events()
      if (target) {
        if (!events.some(e => e.kind === 'forgotten' && e.target === target)) {
          journal.commit(events.length, [{ kind: 'forgotten', turnId: '', target, refs: removals(events, target) }])
        }
      } else {
        // Use K4 identities even when a previous attempt already cleared the journal.
        for (const child of audit.listSessions()) {
          if (child.parentSession === sessionId && child.releasedAtMs === null) authority.releaseSession(child.sessionId)
        }
        if (!events.some(e => e.kind === 'erased')) journal.commit(journal.head(), [{ kind: 'erased', turnId: '' }])
      }
      const remaining = journal.events()
      const branches = ['main', ...remaining.filter(e => e.kind === 'fork').map(e => e.branch)]
      if (branches.some(b => target ? history(b).some(m => m.seq === target) : history(b).length > 0)) {
        throw Error('erasure pending')
      }
      audit.append({ kind: 'system', component: 'deletion' }, { kind: 'deletion.derivative-done', deletionId: id, index: 0 })
    }
    for (const { event } of audit.query({ kinds: ['deletion.requested'] })) {
      if (event.kind === 'deletion.requested' && event.target.kind === 'trial-history' &&
          event.target.id === sessionId && !audit.deletion(event.deletionId).completed) finishErase(event.deletionId)
    }
    function foregroundBusy() {
      if (actor.busy) return true
      // A parked turn may have an approved effect at this exact K1 revision.
      // Settling a worker would invalidate it even if the monetary budget suffices.
      const events = journal.events()
      const finished = new Set(events.filter(e => e.kind === 'completed').map(e => e.turnId))
      return events.some(e => e.kind === 'attempt' && !finished.has(e.turnId))
    }
    const group = workers(sessionId, trialBranches(sessionId, journal, ledger, authority),
      ledger, journal, facts, () => foregroundBusy() || execution.busy())
    const execution = executionHost({ ledger, authority, sessionId, workspace, readOnly, next, available() {
      if (closed || foregroundBusy() || journal.events().some(e => e.kind === 'erased')) throw Error('closed or busy')
      revision(task()?.id)
    } })
    const registry = new DisposeRegistry()
    registry.add('schedulers', group.drain)
    registry.add('schedulers', execution.drain)
    registry.add('aux-stores', migration.discard)
    registry.add('aux-stores', cache.close)
    registry.add('core', () => core!.close())
    registry.add('core', () => journal.close())
    let closed = false
    let managed = false
    let draining: Promise<void> | undefined
    async function shutdown() {
      if (draining) return draining
      if (closed) return
      closed = true
      group.stop()
      const stopped = actor.drain()
      registry.add('hooks', () => stopped)
      draining = registry.dispose()
      try { await draining } finally { draining = undefined }
    }
    function close() {
      if (closed) return
      if (managed || group.busy() || execution.busy() || execution.leased()) throw Error('busy or managed host, await dispose')
      actor.close()
      group.stop()
      cache.clear()
      closed = true
      try { migration.discard() } finally { dispose() }
    }
    return {
      actor, authority, ledger, journal, sessionId, dispatcher, approve, history,
      confirmPublication(turnId: string, digest: string) {
        if (closed || actor.busy || execution.busy() || group.pending().length) throw Error('closed or busy')
        confirmPublication(turnId, digest)
      },
      jobs: group.jobs, execution: execution.api,
      migration: migration.api,
      dispose: shutdown,
      onDispose(phase: DisposePhase, fn: Disposer) {
        if (closed) throw Error('closed')
        managed = true
        registry.add(phase, fn)
      },
      lookup: (id: string) => actor.lookup(id),
      pending: (id: string) => pendingEffect(journal.events(), id),
      usage() {
        const totals = { input: 0, output: 0, usd: 0 }
        for (const e of journal.events()) if (e.kind === 'usage' || e.kind === 'charging') {
          totals.input += e.input
          totals.output += e.output
          if (e.kind === 'charging') totals.usd += (e.input + e.output) / 1e6
        }
        return totals
      },
      fork(branch: string, parent: number, source = 'main') {
        const events = journal.events()
        if (!branch || branch === 'main' || events.some(e => 'branch' in e && e.branch === branch)) throw Error('branch conflict')
        if (!history(source).some(m => m.seq === parent) || events[parent - 1]?.kind !== 'completed') throw Error('invalid parent')
        journal.commit(events.length, [{ kind: 'fork', turnId: '', branch, source, parent }])
      },
      importSnapshot: (branch: string) => importSnapshot(root, journal, branch),
      switchPersona(preset: Persona) {
        if (!['prts', 'priestess'].includes(preset) || actor.busy ||
            journal.events().some(e => e.kind === 'accepted' && actor.lookup(e.requestId)?.status !== 'completed')) {
          throw Error('invalid or busy persona')
        }
        journal.commit(journal.head(), [{ kind: 'persona', preset, turnId: '' }])
        cache.clear()
      },
      previewErasure,
      erase(preview: ReturnType<typeof previewErasure>) {
        const events = journal.events()
        if (actor.busy || execution.busy() || execution.leased() || group.busy() || group.pending().length || events.some(e => e.kind === 'accepted' && actor.lookup(e.requestId)?.status !== 'completed')
          || !preview.count || canonicalJson(preview) !== canonicalJson(previewErasure(preview.target))) throw Error('busy or stale preview')
        const deletionId = randomUUID()
        audit.append({ kind: 'owner' }, { kind: 'deletion.requested', deletionId,
          target: { kind: 'trial-history', id: sessionId }, derivatives: [{ kind: 'payloads', ref: String(preview.target) }] })
        try { finishErase(deletionId) } catch (e) {
          if (managed) void shutdown().catch(() => {})
          else close()
          throw e
        }
        return deletionId
      },
      close,
    }
  } catch (e) { dispose(); throw e }
}
