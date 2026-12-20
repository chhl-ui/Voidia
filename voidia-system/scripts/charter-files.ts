import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** Never mix a fresh offline run with older measurements or replace a previous scorecard. */
export function charterFiles(history: string, destination?: string) {
  if (destination !== undefined && !destination.trim()) throw Error('empty Charter output directory')
  const dir = destination === undefined ? undefined : resolve(destination)
  if (dir) mkdirSync(dir)
  const archived = (key: string) => join(history, key + '-2026-11-24/verify-result.json')
  const offline = (id: string, key: string) => dir ? join(dir, id + '.json') : archived(key)
  return {
    scorecard: dir ? join(dir, 'charter.json') : join(history, 'charter-scorecard-2026-11-24.json'),
    A01: join(history, 'charter-a01-pool-c-2026-11-26/charter-a01-60-report.json'),
    A02: archived('kb-a02-50'), A03: offline('A03', 'memory-a03'),
    A04: archived('research-a04'), A05: archived('daily-a05'),
    A06: offline('A06', 'recovery-a06'), A07: offline('A07', 'security-a07'),
    A09: offline('A09', 'responsiveness-a09'), A10: offline('A10', 'budget-a10'), A11: offline('A11', 'migration-a11'),
  }
}
