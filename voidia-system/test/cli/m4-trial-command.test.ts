/** B3 · `voidia trial start/m4/miss` CLI 接线（owner 通道，只写起算/漏检事件，报表只读）。 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { trialCommand } from '../../src/cli/trial.ts'
import { m4TrialEventsPath } from '../../src/runtime/owner/m4-trial.ts'
import { makeTmp } from '../support/tmp.ts'

function capture<T>(fn: () => T): { value: T; out: string[]; err: string[] } {
  const oldLog = console.log
  const oldErr = console.error
  const out: string[] = []
  const err: string[] = []
  console.log = (...a: unknown[]) => { out.push(a.map((x) => String(x)).join(' ')) }
  console.error = (...a: unknown[]) => { err.push(a.map((x) => String(x)).join(' ')) }
  try { return { value: fn(), out, err } } finally { console.log = oldLog; console.error = oldErr }
}

test('B3-CLI1 trial m4 空根只读；start 幂等；miss 记录样本；m4 报表可读', () => {
  const t = makeTmp('voidia-b3-cli-')
  try {
    const root = join(t.dir, 'data')
    const scorecard = join(t.dir, 'no-scorecard.json')
    const empty = capture(() => trialCommand(['m4', '--data-root', root, '--scorecard', scorecard, '--json']))
    assert.equal(empty.value, 0)
    assert.equal(existsSync(root), false, 'm4 报表不得创建数据根')
    const emptyReport = JSON.parse(empty.out.join('\n')) as { trial: { started: boolean }; toolFrequency: { voidiaTools: unknown[] } }
    assert.equal(emptyReport.trial.started, false)
    assert.equal(emptyReport.toolFrequency.voidiaTools.length, 45)

    const started = capture(() => trialCommand(['start', '--data-root', root, '--trial-id', 'cli-b3', '--note', 'CLI测试', '--json']))
    assert.equal(started.value, 0)
    const startResult = JSON.parse(started.out.join('\n')) as { created: boolean; event: { trialId: string; kind: string } }
    assert.equal(startResult.created, true)
    assert.equal(startResult.event.trialId, 'cli-b3')
    assert.equal(startResult.event.kind, 'start')
    const file = m4TrialEventsPath(root)
    const line1 = readFileSync(file, 'utf8')
    const again = capture(() => trialCommand(['start', '--data-root', root, '--trial-id', 'other', '--json']))
    assert.equal(again.value, 0)
    assert.equal((JSON.parse(again.out.join('\n')) as { created: boolean }).created, false)
    assert.equal(readFileSync(file, 'utf8'), line1, '重复 start 不改写起算标记')

    const miss = capture(() => trialCommand([
      'miss', '--data-root', root, '--category', 'missed-preference', '--turn-id', 'turn-cli', '--memory-id', 'fact-cli',
      '--note', '漏了偏好', '--json',
    ]))
    assert.equal(miss.value, 0)
    const missResult = JSON.parse(miss.out.join('\n')) as { event: { kind: string; turnId: string; memoryId: string } }
    assert.equal(missResult.event.kind, 'memory-miss')
    assert.equal(missResult.event.turnId, 'turn-cli')
    assert.equal(missResult.event.memoryId, 'fact-cli')
    assert.equal(readFileSync(file, 'utf8').trim().split(/\r?\n/).length, 2)

    const badCategory = capture(() => trialCommand([
      'miss', '--data-root', root, '--category', 'bad', '--turn-id', 't', '--memory-id', 'm',
    ]))
    assert.equal(badCategory.value, 2)
    assert.match(badCategory.err.join('\n'), /category/i)
    assert.equal(capture(() => trialCommand(['miss', '--data-root', root])).value, 2)
    assert.equal(capture(() => trialCommand(['m4', '--data-root', root, '--as-of', 'not-a-date', '--json'])).value, 2)

    const reportCall = capture(() => trialCommand(['m4', '--data-root', root, '--scorecard', scorecard, '--json']))
    assert.equal(reportCall.value, 0)
    const report = JSON.parse(reportCall.out.join('\n')) as {
      trial: { started: boolean; trialId: string }
      memoryMissSamples: { total: number; byCategory: Record<string, number>; samples: Array<{ turnId: string }> }
    }
    assert.equal(report.trial.started, true)
    assert.equal(report.trial.trialId, 'cli-b3')
    assert.equal(report.memoryMissSamples.total, 1)
    assert.equal(report.memoryMissSamples.byCategory['missed-preference'], 1)
    assert.equal(report.memoryMissSamples.samples[0]?.turnId, 'turn-cli')

    const human = capture(() => trialCommand(['m4', '--data-root', root, '--scorecard', scorecard]))
    assert.equal(human.value, 0)
    assert.match(human.out.join('\n'), /M4 14 天试用只读报表/)
    assert.match(human.out.join('\n'), /任务质量台账/)
  } finally { t.cleanup() }
})
