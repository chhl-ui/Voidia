/** Request-only projections. No copy of the transcript or FTS index survives outside the journal. */
import { sha256hex, canonicalJson } from '../../chain/index.ts'
import { compile, pressure, PrefixCache, route, type Snapshot } from '../../engine/compiler.ts'
import type { Entry, Event, Journal, Message, Persona } from '../../engine/contracts.ts'
import { project } from '../../engine/history.ts'
import { MemoryStore } from '../../memory/index.ts'
import { PersonaStore } from '../../persona/index.ts'
import { headroomForWindow, resolveCompactionBudget } from '../context/compaction-budget.ts'
import { validateCompactionSummary } from '../context/compaction-guard.ts'
import { strataModel, strataReadOnly } from './strata.ts'

type Node = ReturnType<typeof project>[number]
type Summary = Extract<Entry, { kind: 'summary' }>
export type Summarize = (request: { source: string; messages: readonly Message[]; signal: AbortSignal }) =>
  { source: string; text: string; truncated?: boolean; hasToolCall?: boolean }

const extract: Summarize = ({ source, messages }) => {
  const lines = messages.flatMap(m => m.parts.flatMap(p => p.type === 'text'
    ? [m.role + ' ' + p.text.slice(0, 180) + (p.text.length > 180 ? ' … ' + p.text.slice(-80) : '')] : []))
  return { source, text: lines.slice(-6).join('\n') }
}

function messages(nodes: Node[]): Message[] {
  return nodes.map(({ seq, text, ...m }) => m)
}

function scoped(events: Event[], branch: string) {
  let preset: Persona = 'voidia'
  const owners = new Map<string, Persona>()
  for (const e of events) {
    if (e.kind === 'persona') preset = e.preset
    if (e.kind === 'accepted' || (e.kind === 'tombstone' && e.branch)) owners.set(e.turnId, preset)
  }
  const nodes = project(events, branch).filter(n => owners.get(events[n.seq - 1].turnId) === preset)
  return { preset, nodes }
}

// Rebuild only the compacted prefix. Filtering before indexing also isolates ranking and term statistics.
function recall(events: Event[], nodes: Node[], query: string, scope: string) {
  if (!nodes.length || !query) return ''
  const memory = MemoryStore.open(':memory:')
  try {
    const latest = new Map<string, number>()
    for (const n of nodes) if (n.origin === 'owner') latest.set(events[n.seq - 1].turnId, n.seq)
    for (const n of nodes) {
      if (!n.text || (n.origin === 'owner' && latest.get(events[n.seq - 1].turnId) !== n.seq)) continue
      memory.recordTurn({ actor: 'system', sessionId: scope, speaker: n.role, turnIndex: n.seq,
        externalId: String(n.seq), dedupeKey: canonicalJson([scope, n.seq]), text: n.text })
    }
    const hits = memory.search({ text: query, limit: 3 }).map(h => ({
      id: h.id, seq: h.turnIndex, text: h.text.slice(0, 160),
    }))
    return hits.length ? JSON.stringify(hits) : ''
  } finally { memory.close() }
}

export function trialContext(journal: Journal, summarize: Summarize = extract, modelId = 'script-v1') {
  const persona = PersonaStore.open(':memory:')
  const cache = new PrefixCache()
  const owner = { kind: 'owner' } as const
  persona.define(owner, { preset: 'voidia', core: 'VOIDIA' })
  persona.define(owner, { preset: 'priestess', core: '普瑞赛斯' })
  const model = route([{ id: modelId, local: true, available: true, tools: true, window: 32768, price: 0 }],
    { private: true })
  const budget = resolveCompactionBudget({ VOIDIA_COMPACT_MAX_TOKENS:
    model.id === strataModel ? String(strataReadOnly.max_tokens) : '1024' })
  return {
    clear() { cache.clear() },
    close() { cache.clear(); persona.close() },
    render(branch: string, signal: AbortSignal, base: Pick<Snapshot, 'profile' | 'scope' | 'authority' | 'facts' | 'toolSchemas'>) {
      const events = journal.events()
      const { preset, nodes } = scoped(events, branch)
      const scope = canonicalJson([base.scope, branch, preset])
      const end = nodes.findLastIndex(n => events[n.seq - 1].kind === 'completed') + 1
      const current = nodes.slice(end)
      const step = current.filter(n => n.role === 'tool').length
      const revision = nodes.slice(0, end).findLast(n => events[n.seq - 1].kind === 'correction')
      const tail = step ? [{ id: 'meter', text: '[运行仪表盘] step ' + (step + 1) }] : []
      const snapshot: Snapshot = {
        ...base, scope, persona: persona.renderPrefix(preset), policy: 'trial-v2',
        facts: revision ? [...base.facts, canonicalJson({ correction: revision.text, seq: revision.seq })] : base.facts,
        erasure: events.findLast(e => e.kind === 'forgotten')?.seq ?? 0,
        history: messages(nodes), tail, reserve: budget.maxTokens, margin: headroomForWindow(model.window, budget), tailLimit: 2048,
      }
      const fullPressure = pressure(snapshot, model) // validate every pair before even considering a cut
      const digest = (prefix: Node[]) => sha256hex(canonicalJson([scope, prefix]))
      const apply = (summary: Summary, cut: number) => {
        snapshot.history = [{ version: 1, role: 'assistant', origin: 'model', persist: 'history',
          parts: [{ type: 'summary', ref: summary.source, text: summary.text }] }, ...messages(nodes.slice(cut))]
      }
      let cut = 0
      const last = events.findLast(e => e.kind === 'summary' && e.branch === branch && e.preset === preset)
      if (last?.kind === 'summary') {
        cut = nodes.findIndex(n => n.seq === last.through) + 1
        if (!cut || cut > end || events[last.through - 1].kind !== 'completed' ||
            digest(nodes.slice(0, cut)) !== last.source) throw Error('invalid summary source')
        apply(last, cut)
      }
      if (end > cut && fullPressure && (!cut || pressure(snapshot, model))) {
        const prefix = nodes.slice(0, end)
        const source = digest(prefix)
        let result: ReturnType<Summarize> | undefined
        try { result = summarize({ source, messages: structuredClone(messages(prefix)), signal }) } catch { /* retain history */ }
        signal.throwIfAborted()
        if (journal.head() !== events.length) throw Error('stale head')
        if (result && result.source === source && !result.truncated && typeof result.text === 'string' &&
            result.text.trim().length >= 80 && result.text.length <= 2048 &&
            validateCompactionSummary(result.text, { hasToolCall: !!result.hasToolCall, messageCount: prefix.length }).ok) {
          const summary: Summary = { kind: 'summary', branch, preset, source, through: prefix.at(-1)!.seq,
            model: summarize === extract ? 'extract-v1' : 'script-v1', text: result.text, turnId: '' }
          const prev = snapshot.history
          apply(summary, end)
          if (Buffer.byteLength(JSON.stringify(snapshot.history)) < Buffer.byteLength(JSON.stringify(prev))) {
            journal.commit(events.length, [summary])
            cut = end
          } else snapshot.history = prev
        }
      }
      const text = recall(events, nodes.slice(0, cut), current.findLast(n => n.role === 'user')?.text ?? '', scope)
      if (text) tail.push({ id: 'memory', text })
      return compile(snapshot, model, sha256hex, cache)
    },
  }
}
