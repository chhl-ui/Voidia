import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmp } from '../support/tmp.ts'
import { installTrial, openTrial } from './host.ts'
import type { Driver, Frame, Plan } from '../../src/engine/contracts.ts'

export const input = { requestId: 'r1', text: '写一行 marker' }
export const owner = { kind: 'owner' } as const
export const call = { name: 'append_marker', callId: 'vendor-1', args: { path: 'result.log', marker: 'marker' } }
export const finish: Frame = { kind: 'finish', reason: 'stop' }
export const usage: Frame = { kind: 'usage', input: 10, output: 5 }
export const propose: Frame[] = [{ kind: 'call', ...call }, usage, { kind: 'finish', reason: 'tool' }]
export const done: Frame[] = [{ kind: 'text', text: '已按修订交付' }, usage, { kind: 'finish', reason: 'claim' }]
export function script(...responses: Frame[][]): Driver & { plans: Plan[] } {
  const plans: Plan[] = []
  return { plans, async *stream(plan) {
    plans.push(plan)
    const next = responses.shift()
    if (!next) throw Error('unexpected request')
    yield* next
  } }
}
export function lines(dir: string) {
  const path = join(dir, 'workspace', 'result.log')
  return existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split('\n') : []
}
export function setup() {
  const t = makeTmp('voidia-native-')
  installTrial(t.dir)
  return t
}
export function start(dir: string, driver: Driver = script(propose, done)) {
  const host = openTrial(dir, { engine: 'native', driver })
  if (!host.ledger.taskForSession(host.sessionId)) {
    const draft = host.ledger.create(owner, {
      title: 'trial', objective: input.text, acceptance: { kind: 'owner-confirm' }, budget: { maxRounds: 4 },
    })
    host.ledger.bindSession(owner, host.ledger.activate(owner, draft), host.sessionId)
  }
  return host
}
