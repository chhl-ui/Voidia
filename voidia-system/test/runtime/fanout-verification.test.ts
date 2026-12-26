import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Authority } from '../../src/authority/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { createFanoutTools } from '../../src/runtime/tools/fanout-tools.ts'
import { makeTmp } from '../support/tmp.ts'

const producer = (id: string, file = 'raw.json') => ({
  id, profile: 'analyst', objective: 'compute', contextFiles: [file], resultFile: 'value.json',
})
const verify = (id: string, ...dependsOn: string[]) => ({
  id, profile: 'verifier', objective: 'sum', contextFiles: ['raw.json'], dependsOn,
})
const pass = JSON.stringify({ checks: [{ id: 'a', result: 7, reason: '3+4' }] })

async function run(tasks: unknown[], replies: Record<string, string> = {}, change = '') {
  const t = makeTmp()
  const ws = join(t.dir, 'ws')
  mkdirSync(ws)
  for (const file of ['raw.json', 'copy.json']) writeFileSync(join(ws, file), '[3,4]')
  writeFileSync(join(ws, 'draft.py'), 'print("SECRET")')
  const authority = Authority.open(t.db('audit'), { workspaceRoots: [ws], protectedRoots: [t.dir + '/data'] })
  const ledger = Ledger.open(t.db())
  const prompts: Record<string, string> = {}
  const access: Record<string, string[]> = {}
  const dirs: Record<string,string> = {}
  const agents = { async create(opts: any) {
    const sid = opts.sessionId
    const id = /fanout-(\w+)-/.exec(sid)![1]!
    const cwd = opts.meta.cwd
    dirs[id] = cwd
    if (opts.meta.context === 'verifier') {
      opts.setup({ get: () => ({ restrict: ({allow}: any) => { access[id] = allow } }) })
      if (dirs.a) {
        assert.ok(authority.checkVerifierRead(sid, join(dirs.a, 'answer.py')))
        assert.ok(authority.checkVerifierRead(sid, join(dirs.a, 'value.json')))
        if (change === 'output') writeFileSync(join(dirs.a, 'value.json'), '8')
        if (change === 'input') writeFileSync(join(ws, 'raw.json'), '[4,4]')
      }
    }
    return { agent: {
      status: 'idle', lastTurn: {status: 'completed', text: replies[id] ?? 'SUMMARY-SECRET'},
      followup(m: any) {
        prompts[id] = m.content[0].text
        if (opts.meta.context !== 'verifier') {
          writeFileSync(join(cwd, 'value.json'), '7')
          writeFileSync(join(cwd, 'answer.py'), 'print("SCRIPT-SECRET")')
        }
      },
    }, async dispose() {} }
  } }
  let tool: any
  const api = createFanoutTools({register(d) { tool = d; return () => {} }}, {
    ctx: {get: name => name === 'agents' ? agents : undefined}, authority, ledger, workspace: ws,
    dataRoot: join(t.dir, 'data'), provider: 'test', model: 'test', isLocalBackend: true, summaryWaitMs: 10,
  })
  try {
    const r = await tool.execute({tasks}, {agent:{session:{id:'primary'}}})
    assert.equal(r.failed, 0, JSON.stringify(r.results))
    return { ...r, prompts, access, states: r.verification.map((x: any) => x.status) }
  } finally {
    api.dispose()
    t.cleanup(ledger, authority)
  }
}

test('FV1 不合并不同来源、路由、独立复算和不同依赖，完全相同的输入仍可复用', async () => {
  const r = await run([producer('a'), producer('b', 'copy.json'), producer('c'), {...producer('d'),route:'local'}])
  assert.equal(r.completed, 3)
  assert.equal(r.dedupedCount, 1)
  assert.deepEqual(r.states, ['pending','pending','pending'])
  const second = await run([producer('a'), {...producer('b'), dependsOn:['a']}, verify('v','a'), verify('w','a')])
  assert.equal(second.completed, 4)
  const third = await run([producer('a'), {...producer('b'), independent:true}])
  assert.equal(third.completed, 2)
})

test('FV2 拒绝、部分覆盖、批量口头 PASS、间接依赖和冲突都保留缺口', async () => {
  const pair = [producer('a'), producer('b', 'copy.json')]
  const fail = await run([producer('a'),verify('v','a')], {v:'VERDICT: FAIL\nCounterexample'})
  assert.deepEqual(fail.states, ['failed'])
  assert.match(fail.verificationGap, /a.*FAIL/)
  const partial = await run([...pair,verify('v','a')], {v:pass})
  assert.deepEqual(partial.states, ['passed','pending'])
  assert.match(partial.verificationGap, /b/)
  assert.deepEqual((await run([...pair,verify('v','a','b')], {v:'VERDICT: PASS'})).states, ['insufficient','insufficient'])
  const conflict = await run([producer('a'), verify('v','a'), verify('w','a')], {v:pass,w:'VERDICT: FAIL'})
  assert.deepEqual(conflict.states, ['failed'])
  const indirect = await run([producer('a'), {id:'r',profile:'researcher',objective:'report',dependsOn:['a']},verify('v','r')], {v:pass})
  assert.deepEqual(indirect.states, ['pending'])
})

test('FV3 盲验隔离上游、禁用工具，宿主只给显式数值输入并逐项比较结果和指纹', async () => {
  const plan = [producer('a'), verify('v','a')]
  const ok = await run(plan, {v:pass})
  assert.deepEqual(ok.states, ['passed'])
  assert.equal(ok.verificationGap, undefined)
  assert.match(ok.verification[0].sha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(ok.access.v, [])
  assert.match(ok.prompts.v, /\[3,4\]/)
  assert.doesNotMatch(ok.prompts.v, /SECRET|answer\.py|value\.json|voidia_board_/)
  assert.deepEqual((await run(plan, {v:pass.replace('7','8')})).states, ['failed'])
  for (const what of ['input','output']) assert.deepEqual((await run(plan,{v:pass},what)).states, ['stale'])
  assert.deepEqual((await run(plan, {v:'VERDICT: PASS'})).states, ['insufficient'])
  await assert.rejects(run([{...verify('v'),contextFiles:['draft.py']}]), /盲验/)
  await assert.rejects(run([{...producer('a'),resultFile:'../value.json'}]), /resultFile/)
})
