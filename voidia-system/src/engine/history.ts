import type { Event, Message, Removal } from './contracts.ts'

interface Node extends Message { seq: number; text: string }

function spoken(seq: number, role: 'user' | 'assistant', text: string): Node {
  return { version: 1, role, origin: role === 'user' ? 'owner' : 'model',
    persist: 'history', seq, text, parts: [{ type: 'text', text }] }
}

/** A fold belongs to one branch and one uninterrupted prefix. Reset on redaction or fork. */
export function historyState() {
  return { turns: new Set<string>(), inputs: new Map<string, string>(), answers: new Map<string, string>() }
}

/** Only a previously committed ancestor can be inherited. No grant, task or inbox is copied.
 * With state supplied, pass only new events. A fork requires its complete ancestor prefix. */
export function project(events: Event[], branch: string, state = historyState()): Node[] {
  const nodes: Node[] = []
  const { turns, inputs, answers } = state
  for (const e of events) {
    if (e.kind === 'import' && e.branch === branch) {
      for (const m of e.messages) nodes.push(spoken(e.seq, m.role, m.text))
    }
    if (e.kind === 'synthesis' && e.targetBranch === branch) {
      const refs = e.evidenceRefs.length > 0 ? `\n[证据锚点: ${e.evidenceRefs.join(', ')}]` : ''
      nodes.push(spoken(e.seq, 'user', `[支线结论回流 · 来源 ${e.sourceBranch} #${e.sourceSeqs.join(',')}]\n${e.summary}${refs}`))
    }
    if (e.kind === 'fork' && e.branch === branch) {
      if (e.parent >= e.seq || e.source === branch) throw Error('invalid parent')
      const inherited = project(events.slice(0, e.parent), e.source)
      // A forgotten answer can still be a structural fork point.
      if (events[e.parent - 1]?.kind !== 'completed') throw Error('missing ancestor')
      nodes.push(...inherited)
    }
    if ((e.kind === 'accepted' || e.kind === 'tombstone') && e.branch === branch) turns.add(e.turnId)
    if (!turns.has(e.turnId)) continue
    if (e.kind === 'accepted') inputs.set(e.turnId, e.text)
    if (e.kind === 'settling') answers.set(e.turnId, e.text)
    if (e.kind === 'claimedInput') {
      const input = inputs.get(e.turnId)
      if (input !== undefined) nodes.push(spoken(e.seq, 'user', input))
    }
    if (e.kind === 'correction') nodes.push(spoken(e.seq, 'user', e.text))
    if (e.kind === 'proposed') {
      const call = e.effect.calculation ? { name: 'calculate', args: e.effect.calculation } : e.effect.publication
        ? { name: 'publish_text', args: e.effect.publication }
        : { name: 'append_marker', args: { marker: e.effect.marker, path: 'result.log' } }
      nodes.push({ seq: e.seq, version: 1, role: 'assistant', origin: 'model', persist: 'history', text: '',
        parts: [{ type: 'toolCall', effectId: e.effect.id, ...call }] })
    }
    if (e.kind === 'invocation') {
      nodes.push({ seq: e.seq, version: 1, role: 'assistant', origin: 'model', persist: 'history', text: e.text,
        parts: [{ type: 'toolCall', effectId: e.id, name: e.call.name, args: e.call.args }] })
    }
    if (e.kind === 'result' || e.kind === 'observation') {
      nodes.push({ seq: e.seq, version: 1, role: 'tool', origin: 'tool', persist: 'history', text: '',
        parts: [{ type: 'toolResult', effectId: e.id, receipt: e.receipt }] })
    }
    if (e.kind === 'completed') {
      const answer = answers.get(e.turnId)
      if (answer !== undefined) nodes.push(spoken(e.seq, 'assistant', answer))
    }
  }
  return nodes
}

/** Trace the selected node through each branch. Later authored inputs remain independent.
 * In the absence of stronger provenance every generated suffix on those branches is derived.
 */
export function removals(events: Event[], target: number): Removal[] {
  const selected = events[target - 1]
  if (!selected || !['claimedInput', 'correction', 'completed'].includes(selected.kind)) throw Error('invalid erasure target')
  const seqs = new Set<number>()
  const branches = ['main', ...events.filter(e => e.kind === 'fork').map(e => e.branch)]
  for (const branch of branches) {
    const nodes = project(events, branch)
    const pos = nodes.findIndex(n => n.seq === target)
    if (pos < 0) continue
    for (const node of nodes.slice(pos)) {
      if (node.seq !== target && node.origin === 'owner') continue
      const event = events[node.seq - 1]
      const kind = event.kind === 'claimedInput' ? 'accepted' : event.kind === 'completed' ? 'settling' : event.kind
      const source = kind === event.kind ? event : events.find(e => e.kind === kind && e.turnId === event.turnId)
      if (source) seqs.add(source.seq)
    }
  }
  if (!seqs.size) throw Error('erased or missing target')
  // Summaries are disposable projections. Rebuild from surviving source nodes only.
  for (const e of events) if (e.kind === 'summary') seqs.add(e.seq)
  return [...seqs].map(seq => {
    const e = events[seq - 1]
    return { seq, turnId: e.turnId, ...('requestId' in e ? { requestId: e.requestId } : {}),
      ...(e.kind === 'accepted' ? { branch: e.branch } : {}) }
  })
}
