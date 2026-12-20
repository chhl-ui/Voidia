// Fixed, owner-supplied snapshot under the isolated root. Never follows model paths or edits source.
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256hex } from '../../chain/index.ts'
import type { Journal } from '../../engine/contracts.ts'

const synthetic = /^(tier1|recall|mem|owner-ui|intent|mood|skill|proactive|task-reminder|task-wb|loop-hint|meta-asset|ephemeral-tail|explore-board|meter|runtime-context|compaction)-/
const metadata = new Set(['agent/inbox/spliced', 'system/message', 'developer/message',
  'request/header', 'request/context', 'session/title'])

export function importSnapshot(root: string, journal: Journal, branch: string) {
  const file = join(root, 'snapshot.jsonl')
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) throw Error('quarantine source')
  const bytes = readFileSync(file)
  const digest = sha256hex(bytes)
  const events = journal.events()
  const old = events.find(e => e.kind === 'import' && e.branch === branch)
  if (old?.kind === 'import') {
    if (old.digest !== digest) throw Error('snapshot changed')
    return 0
  }
  if (!branch || branch === 'main' || events.some(e => e.kind === 'fork' && e.branch === branch)) throw Error('branch conflict')
  const messages: { role: 'user' | 'assistant'; id: string; text: string }[] = []
  const ids = new Set<string>()
  try {
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trimEnd().split(/\r?\n/)
    const first = JSON.parse(lines[0])
    const v4 = first.type === 'session'
    if (v4 && (first.version !== 4 || first.id !== branch || first.isSeeded !== false || first.delegationDepth !== 0)) throw Error()
    let turn: number | undefined, step: number | undefined
    const expected = new Map<string, string>(), calls = new Map<number, string>()
    for (const [i, line] of lines.slice(v4 ? 1 : 0).entries()) {
      const item = JSON.parse(line)
      if (v4 ? item.seq !== i : item.seq !== undefined && item.seq !== i + 1) throw Error()
      if (v4) {
        const d = item.data
        if (!d || (item.surfaceOp && item.surfaceOp !== 'append')) throw Error()
        if (metadata.has(item.type)) continue
        if (item.type === 'turn/start') {
          if (turn !== undefined || !Number.isSafeInteger(d.turn)) throw Error()
          turn = d.turn
          continue
        }
        if (turn === undefined || (d.turn !== undefined && turn !== d.turn)) throw Error()
        if (item.type === 'turn/end') {
          if (step !== undefined || d.reason?.kind !== 'completed') throw Error()
          turn = undefined
          continue
        }
        if (item.type === 'step/start') {
          if (step !== undefined || !Number.isSafeInteger(d.step)) throw Error()
          step = d.step
          continue
        }
        if (step === undefined || (d.step !== undefined && step !== d.step)) throw Error()
        if (item.type === 'step/end') {
          if (expected.size || calls.size) throw Error()
          step = undefined
          continue
        }
        if (item.type === 'tool/call') {
          if (!expected.has(d.callId) || expected.get(d.callId) !== d.name) throw Error()
          expected.delete(d.callId)
          calls.set(i, d.callId)
          continue
        }
        if (item.type === 'tool/result') {
          const refs = item.sourceEventSeqs
          if (refs?.length !== 1 || !calls.has(refs[0]) || calls.get(refs[0]) !== d.message?.toolCallId) throw Error()
          calls.delete(refs[0])
          continue
        }
      }
      if (item.type === 'session/title' && typeof item.data?.title === 'string') continue
      if (!['user/message', 'assistant/message'].includes(item.type)) throw Error()
      const user = item.type === 'user/message'
      const m = user && v4 ? item.data : item.data.message
      if (typeof m.id !== 'string' || !m.id || ids.has(m.id)) throw Error()
      ids.add(m.id)
      if (v4 && m.role !== (user ? 'user' : 'assistant')) throw Error()
      if (synthetic.test(m.id) || m.source?.kind === 'runtime-context' || m.persist === 'request') continue
      if (user && m.source?.kind !== 'user') continue
      if (v4 && !user && m.source?.kind !== 'model') throw Error()
      const text = typeof m.content === 'string' ? m.content : m.content.map((block: { type: string; text: string; id: string; name: string }) => {
        if (!user && v4 && block.type === 'tool-call') {
          if (!block.id || !block.name || expected.has(block.id)) throw Error()
          expected.set(block.id, block.name)
          return ''
        }
        if (block.type !== 'text' || typeof block.text !== 'string') throw Error()
        return block.text
      }).join('')
      if (!user && !text.trim() && expected.size) continue
      if (!text.trim()) throw Error()
      messages.push({ id: m.id, role: user ? 'user' : 'assistant', text })
    }
    if (turn !== undefined || !messages.length) throw Error()
  } catch { throw Error('quarantine unsupported or incomplete snapshot') }
  journal.commit(events.length, [{ kind: 'import', turnId: '', branch, digest, messages }])
  return messages.length
}
