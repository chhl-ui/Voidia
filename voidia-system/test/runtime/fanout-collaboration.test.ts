/**
 * 专才编队协作与编排回归（FC1–FC12）：
 *
 * - FC1 共享黑板作用域：fanout 成员可读写本队黑板、主会话按 teamId 只读本队、越界与盲验成员被拒、external 污点单调传染；
 * - FC2 真实 voidia_fanout 批次：落持久 team/成员/黑板，prompt 引导使用黑板，结果含 teamId/board，重开库仍可回查；
 * - FC3 dependsOn 波次：普通成员接收摘要与产物，盲验成员看不到上游自述和文件；
 * - FC4 失败语义：lastTurn 非 completed 记 failed，下游 skipped 且不创建 agent，批次状态正确；
 * - FC5 依赖输入校验：未知/自依赖/环/race+依赖/超4项/重复 id 全部在执行前拒绝；
 * - FC6 黑板注入与工具面：fanout 成员/主会话可见 board 工具但探索管理工具仍隐藏，team 黑板注入使用独立标题；
 * - FC7/FC8/FC9 启动恢复、requestId 幂等与 owner teams 视图、旧库迁移；
 * - FC10 最新 12 条注入与污点继承；FC11 interrupted 记 cancelled；FC12 dependsOn 去重别名。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { exportArchive, importArchive } from '../../src/cli/archive.ts'
import { Authority } from '../../src/authority/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import {
  ExplorationStore,
  attachExploreBoardInjection,
  createExplorationBlackboard,
  createExplorationTools,
  createTeamBoard,
  type ExplorationBlackboard,
  type ExplorationStore as ExplorationStoreType,
  type TeamBoard,
} from '../../src/exploration/index.ts'
import { createFanoutTools } from '../../src/runtime/tools/fanout-tools.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import {
  isToolVisibleInProfile,
  type SessionToolProfileState,
} from '../../src/runtime/execution/tool-profile.ts'
import { makeTmp, type TmpDir } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

function fakeToolRegistry() {
  const map = new Map<string, any>()
  return {
    map,
    register(def: any) {
      map.set(def.name, def)
      return () => { map.delete(def.name) }
    },
    get(name: string) { return map.get(name) },
  }
}

interface FanoutEnv {
  t: TmpDir
  ws: string
  dataRoot: string
  storePath: string
  authority: Authority
  ledger: Ledger
  store: ExplorationStoreType
  blackboard: ExplorationBlackboard
  teamBoard: TeamBoard
}

function makeEnv(t: TmpDir): FanoutEnv {
  const ws = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  const authority = Authority.open(t.db('audit.sqlite'), { workspaceRoots: [ws], protectedRoots: [dataRoot] })
  const ledger = Ledger.open(t.db('core.sqlite'))
  const storePath = join(dataRoot, 'exploration.sqlite')
  const store = ExplorationStore.open(storePath)
  const blackboard = createExplorationBlackboard({ store, authority })
  const teamBoard = createTeamBoard({ store, authority })
  return { t, ws, dataRoot, storePath, authority, ledger, store, blackboard, teamBoard }
}

function boardTools(env: FanoutEnv) {
  const reg = fakeToolRegistry()
  const runnerStub = { branchForSession: () => undefined } as never
  const tools = createExplorationTools(reg as never, {
    runner: runnerStub,
    blackboard: env.blackboard,
    store: env.store,
    ledger: env.ledger,
    authority: env.authority,
    workspace: env.ws,
    teamBoard: env.teamBoard,
  })
  return { reg, tools }
}

function execFor(sessionId: string) {
  return { agent: { session: { id: sessionId } } }
}

function registerTeam(env: FanoutEnv, teamId = 'team-a', parentSessionId = 'primary-1'): void {
  env.teamBoard.beginRun({ teamId, parentSessionId, mode: 'parallel', goal: 'test team' })
}

let memberCounter = 0
function member(env: FanoutEnv, input: {
  teamId?: string
  memberId: string
  profile?: 'researcher' | 'coder' | 'analyst' | 'verifier'
  sessionId?: string
  dependsOn?: string[]
}): string {
  memberCounter += 1
  const teamId = input.teamId ?? 'team-a'
  const sessionId = input.sessionId ?? `subtask-fanout-${input.memberId}-${memberCounter}`
  env.teamBoard.registerMember({
    teamId,
    memberId: input.memberId,
    sessionId,
    profile: input.profile ?? 'researcher',
    objective: `objective-${input.memberId}`,
    dependsOn: input.dependsOn ?? [],
    workDir: join(env.ws, '.voidia-subtask', `fanout-${input.memberId}-${memberCounter}`),
  })
  return sessionId
}

test('FC1 共享黑板作用域 + 盲验禁入 + external 污点单调传染', async () => {
  const t = makeTmp('voidia-fc1-')
  const env = makeEnv(t)
  try {
    registerTeam(env, 'team-a', 'primary-1')
    registerTeam(env, 'team-b', 'primary-2')
    const m1 = member(env, { memberId: 'm1', profile: 'researcher' })
    const m2 = member(env, { memberId: 'm2', profile: 'analyst' })
    const v1 = member(env, { memberId: 'v1', profile: 'verifier' })
    const other = member(env, { teamId: 'team-b', memberId: 'm1', profile: 'researcher' })
    const { reg } = boardTools(env)
    const post = reg.get('voidia_board_post')
    const read = reg.get('voidia_board_read')

    const evidence = join(env.ws, 'evidence.md')
    writeFileSync(evidence, 'shared evidence\n', 'utf8')

    const posted = await post.execute(
      { kind: 'finding', title: '共享发现', content: 'A 发现 1 号', evidenceRefs: [evidence] },
      execFor(m1),
    ) as { runId: string; branchId: string; sourceTrust: string }
    assert.equal(posted.runId, 'team-a')
    assert.equal(posted.branchId, 'm1')
    assert.equal(posted.sourceTrust, 'local')

    const m2Read = await read.execute({}, execFor(m2)) as { entries: Array<{ title: string }>; tainted: boolean }
    assert.equal(m2Read.entries.length, 1, '同队成员应能读到黑板条目')
    assert.equal(m2Read.entries[0]!.title, '共享发现')
    assert.equal(m2Read.tainted, false)

    const leadRead = await read.execute({ runId: 'team-a' }, execFor('primary-1')) as { entries: unknown[] }
    assert.equal(leadRead.entries.length, 1, '主会话应能按 teamId 回读本队黑板')
    await assert.rejects(
      () => read.execute({ runId: 'team-a' }, execFor('primary-2')),
      /FORBIDDEN/,
      '其他主会话不得读取本队黑板',
    )
    await assert.rejects(
      () => read.execute({ runId: 'team-a' }, execFor(other)),
      /FORBIDDEN/,
      '其他队成员不得跨队读取黑板',
    )
    await assert.rejects(
      () => post.execute({ runId: 'team-b', kind: 'dead_end', title: 'x', content: 'y' }, execFor(m1)),
      /FORBIDDEN/,
      '成员不得向别的队伍写入',
    )
    await assert.rejects(
      () => post.execute({ kind: 'dead_end', title: 'x', content: 'y' }, execFor(v1)),
      /FORBIDDEN/,
      '盲验成员不得写协作黑板',
    )
    await assert.rejects(
      () => read.execute({}, execFor(v1)),
      /FORBIDDEN/,
      '盲验成员不得读协作黑板',
    )

    env.authority.markSessionTainted(m1, { source: 'external-test' })
    const taintedPost = await post.execute(
      { kind: 'dead_end', title: '外部入口', content: '不可信内容' },
      execFor(m1),
    ) as { sourceTrust: string }
    assert.equal(taintedPost.sourceTrust, 'external', '污点成员的写入必须强制 external')
    const leadTainted = await read.execute({ runId: 'team-a' }, execFor('primary-1')) as { tainted: boolean }
    assert.equal(leadTainted.tainted, true)
    assert.equal(env.authority.isSessionTainted('primary-1'), true, '主会话读 external 条目应被单调污染')
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC2 voidia_fanout 批次落持久 team/黑板，成员使用 voidia_board_post，主会话收到黑板摘要', async () => {
  const t = makeTmp('voidia-fc2-')
  const env = makeEnv(t)
  try {
    const { reg: boardReg } = boardTools(env)
    const created: Array<{ sessionId: string; cwd: string }> = []
    const prompts: string[] = []
    const agents = {
      async create(opts: any) {
        created.push({ sessionId: opts.sessionId, cwd: opts.meta.cwd })
        const exec = execFor(opts.sessionId)
        return {
          agent: {
            status: 'idle',
            lastTurn: { status: 'completed', text: `完成 ${opts.sessionId}` },
            async followup(message: any) {
              prompts.push(String(message.content?.[0]?.text ?? ''))
              await boardReg.get('voidia_board_post').execute(
                { kind: 'dead_end', title: `黑板-${opts.sessionId}`, content: '这是可共享的死胡同' },
                exec,
              )
              await boardReg.get('voidia_board_read').execute({}, exec)
            },
            cancel() {},
          },
          async dispose() {},
        }
      },
    }
    const reg = fakeToolRegistry()
    const ft = createFanoutTools(reg, {
      ctx: { get: (name: string) => (name === 'agents' ? agents : undefined) },
      authority: env.authority,
      ledger: env.ledger,
      workspace: env.ws,
      dataRoot: env.dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      teamBoard: env.teamBoard,
      summaryWaitMs: 100,
    })
    try {
      const res = await reg.get('voidia_fanout').execute({
        mode: 'parallel',
        tasks: [
          { id: 'r1', profile: 'researcher', objective: '检查输入 A' },
          { id: 'a1', profile: 'analyst', objective: '计算输入 B' },
        ],
      }, execFor('primary-1')) as {
        teamId: string
        completed: number
        boardCount: number
        boardEntries: Array<{ title: string }>
        tainted: boolean
      }
      assert.match(res.teamId, /^team-/)
      assert.equal(res.completed, 2)
      assert.equal(res.boardCount, 2)
      assert.equal(res.boardEntries.length, 2)
      assert.equal(res.tainted, false)
      assert.equal(created.length, 2)
      for (const prompt of prompts) {
        assert.ok(prompt.includes(res.teamId), '子任务 prompt 应带 teamId')
        assert.match(prompt, /voidia_board_post/, '子任务 prompt 应指导写入共享黑板')
      }
      const members = env.teamBoard.listMembers(res.teamId)
      assert.deepEqual(
        members.map((m) => m.status).sort(),
        ['completed', 'completed'],
      )
      assert.equal(env.teamBoard.getRun(res.teamId)?.status, 'completed')

      env.store.close()
      const store2 = ExplorationStore.open(env.storePath)
      const tb2 = createTeamBoard({ store: store2, authority: env.authority })
      assert.equal(tb2.getRun(res.teamId)?.status, 'completed', 'team run 必须持久化')
      assert.equal(tb2.count(res.teamId), 2, 'team 黑板条目必须持久化')
      assert.equal(tb2.listMembers(res.teamId).length, 2, '成员回执必须持久化')
      assert.equal(tb2.read({ runId: res.teamId, readerSessionId: 'primary-1' }).entries.length, 2)
      store2.close()

      Ledger.open(join(env.dataRoot, 'core.sqlite')).close()
      const exported = exportArchive({ dataRoot: env.dataRoot, outDir: join(t.dir, 'archive') })
      assert.equal(exported.counts.team_runs, 1)
      assert.equal(exported.counts.team_members, 2)
      assert.equal(exported.counts.team_board_entries, 2)
      const imported = importArchive({ archiveDir: join(t.dir, 'archive'), dataRoot: join(t.dir, 'restored') })
      assert.equal(imported.counts.team_runs, 1)
      assert.equal(imported.counts.team_board_entries, 2)
    } finally {
      ft.dispose()
    }
  } finally {
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC3 dependsOn 普通波次交接，verifier 独立隔离', async () => {
  const t = makeTmp('voidia-fc3-')
  const env = makeEnv(t)
  try {
    const events: string[] = []
    const prompts: Record<string, string> = {}
    const cwdById: Record<string, string> = {}
    const agents = {
      async create(opts: any) {
        const sid = String(opts.sessionId)
        const id = /fanout-([A-Za-z0-9_-]+)-/.exec(sid)?.[1] ?? '?'
        cwdById[id] = String(opts.meta.cwd)
        events.push(`create:${id}`)
        if (id === 'v') {
          const cArtifact = join(cwdById.c!, 'c.txt')
          assert.notEqual(
            env.authority.checkVerifierRead(sid, cArtifact),
            undefined,
            'verifier 禁读上游 coder 产物',
          )
          const unrelated = join(env.ws, 'unrelated.md')
          writeFileSync(unrelated, 'not allowed', 'utf8')
          assert.notEqual(
            env.authority.checkVerifierRead(sid, unrelated),
            undefined,
            'verifier 的 Clean-Room 读隔离不得退化为全盘可读',
          )
        }
        return {
          agent: {
            status: 'idle',
            lastTurn: { status: 'completed', text: `${id.toUpperCase()}-DONE` },
            async followup(message: any) {
              events.push(`follow:${id}`)
              prompts[id] = String(message.content?.[0]?.text ?? '')
              if (id === 'c') writeFileSync(join(cwdById[id]!, 'c.txt'), 'candidate\n', 'utf8')
            },
            cancel() {},
          },
          async dispose() {},
        }
      },
    }
    const reg = fakeToolRegistry()
    const ft = createFanoutTools(reg, {
      ctx: { get: (name: string) => (name === 'agents' ? agents : undefined) },
      authority: env.authority,
      ledger: env.ledger,
      workspace: env.ws,
      dataRoot: env.dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      teamBoard: env.teamBoard,
      summaryWaitMs: 100,
    })
    try {
      const res = await reg.get('voidia_fanout').execute({
        mode: 'parallel',
        tasks: [
          { id: 'r', profile: 'researcher', objective: '先做只读调研' },
          { id: 'c', profile: 'coder', objective: '实现候选', dependsOn: ['r'] },
          { id: 'v', profile: 'verifier', objective: '盲验候选', dependsOn: ['c'] },
        ],
      }, execFor('primary-1')) as {
        completed: number
        results: Array<{ id: string; status: string; dependsOn: string[]; artifacts: string[] }>
      }
      assert.equal(res.completed, 3)
      assert.deepEqual(res.results.map((r) => r.id), ['r', 'c', 'v'])
      assert.deepEqual(res.results[1]!.dependsOn, ['r'])
      assert.deepEqual(res.results[2]!.dependsOn, ['c'])
      assert.ok(res.results[1]!.artifacts.some((p) => p.endsWith('c.txt')))
      assert.ok(prompts.c!.includes('R-DONE'), '下游 prompt 应包含上游摘要')
      assert.doesNotMatch(prompts.v!, /C-DONE|c\.txt|上游已交付|voidia_board_post/)
      assert.ok(prompts.c!.includes('上游已交付'), '下游 prompt 应标明上游交接段')
      assert.ok(
        events.indexOf('follow:r') < events.indexOf('create:c'),
        'coder 必须在 researcher 完成后才创建',
      )
      assert.ok(
        events.indexOf('follow:c') < events.indexOf('create:v'),
        'verifier 必须在 coder 完成后才创建',
      )
    } finally {
      ft.dispose()
    }
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC4 lastTurn 非 completed 记 failed，下游依赖 skipped 且不创建 agent', async () => {
  const t = makeTmp('voidia-fc4-')
  const env = makeEnv(t)
  try {
    const created: string[] = []
    const agents = {
      async create(opts: any) {
        const sid = String(opts.sessionId)
        created.push(sid)
        return {
          agent: {
            status: 'idle',
            lastTurn: { status: 'failed', reason: 'worker exploded' },
            async followup() {},
            cancel() {},
          },
          async dispose() {},
        }
      },
    }
    const reg = fakeToolRegistry()
    const ft = createFanoutTools(reg, {
      ctx: { get: (name: string) => (name === 'agents' ? agents : undefined) },
      authority: env.authority,
      ledger: env.ledger,
      workspace: env.ws,
      dataRoot: env.dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      teamBoard: env.teamBoard,
      summaryWaitMs: 50,
    })
    try {
      const res = await reg.get('voidia_fanout').execute({
        mode: 'parallel',
        tasks: [
          { id: 'a', profile: 'researcher', objective: '会失败' },
          { id: 'b', profile: 'analyst', objective: '依赖失败上游', dependsOn: ['a'] },
        ],
      }, execFor('primary-1')) as {
        teamId: string
        completed: number
        failed: number
        skipped: number
        results: Array<{ id: string; status: string; error?: string }>
      }
      assert.equal(res.completed, 0)
      assert.equal(res.failed, 1)
      assert.equal(res.skipped, 1)
      const a = res.results.find((r) => r.id === 'a')!
      const b = res.results.find((r) => r.id === 'b')!
      assert.equal(a.status, 'failed')
      assert.match(String(a.error ?? ''), /worker exploded/)
      assert.equal(b.status, 'skipped')
      assert.match(String(b.error ?? ''), /a/)
      assert.equal(created.length, 1, '被跳过任务不得创建 agent')
      assert.equal(env.teamBoard.getRun(res.teamId)?.status, 'failed')
      assert.deepEqual(
        env.teamBoard.listMembers(res.teamId).map((m) => [m.memberId, m.status]),
        [['a', 'failed'], ['b', 'skipped']],
      )
    } finally {
      ft.dispose()
    }
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC5 依赖输入非法（未知/自依赖/环/race+依赖/超4项/重复 id）在执行前拒绝', async () => {
  const t = makeTmp('voidia-fc5-')
  const env = makeEnv(t)
  try {
    let createCalls = 0
    const agents = {
      async create() {
        createCalls += 1
        throw new Error('should not create')
      },
    }
    const reg = fakeToolRegistry()
    const ft = createFanoutTools(reg, {
      ctx: { get: (name: string) => (name === 'agents' ? agents : undefined) },
      authority: env.authority,
      ledger: env.ledger,
      workspace: env.ws,
      dataRoot: env.dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      teamBoard: env.teamBoard,
    })
    const tool = reg.get('voidia_fanout')
    const run = (args: unknown) => tool.execute(args, execFor('primary-1'))
    try {
      await assert.rejects(() => run({
        tasks: [{ id: 'a', profile: 'researcher', objective: 'x', dependsOn: ['missing'] }],
      }), /依赖|dependsOn|不存在|未知/)
      await assert.rejects(() => run({
        tasks: [{ id: 'a', profile: 'researcher', objective: 'x', dependsOn: 'b' }],
      }), /dependsOn|字符串数组/)
      await assert.rejects(() => run({
        tasks: [{ id: 'a', profile: 'researcher', objective: 'x', dependsOn: [123] }],
      }), /dependsOn|字符串数组/)
      await assert.rejects(() => run({
        tasks: [{ id: 'a', profile: 'researcher', objective: 'x', dependsOn: ['a'] }],
      }), /依赖|自|环|dependsOn/)
      await assert.rejects(() => run({
        tasks: [
          { id: 'a', profile: 'researcher', objective: 'x', dependsOn: ['b'] },
          { id: 'b', profile: 'researcher', objective: 'y', dependsOn: ['a'] },
        ],
      }), /环|cycle|依赖/)
      await assert.rejects(() => run({
        mode: 'race',
        tasks: [
          { id: 'a', profile: 'researcher', objective: 'x' },
          { id: 'b', profile: 'researcher', objective: 'y', dependsOn: ['a'] },
        ],
      }), /race|dependsOn|依赖/)
      await assert.rejects(() => run({
        tasks: Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, profile: 'researcher', objective: `o${i}` })),
      }), /最多|1\.\.4|4 项|tasks/)
      await assert.rejects(() => run({
        tasks: [
          { id: 'dup', profile: 'researcher', objective: 'x' },
          { id: 'dup', profile: 'analyst', objective: 'y' },
        ],
      }), /重复|duplicate|id/i)
      assert.equal(createCalls, 0, '所有非法输入必须在派生 agent 之前拒绝')
    } finally {
      ft.dispose()
    }
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC6 黑板注入与工具面：fanout 成员/主会话仅多出 board 工具，team 黑板专用标题注入', async () => {
  const t = makeTmp('voidia-fc6-')
  const env = makeEnv(t)
  try {
    registerTeam(env, 'team-a', 'primary-1')
    const m1 = member(env, { memberId: 'm1', profile: 'researcher' })
    const m2 = member(env, { memberId: 'm2', profile: 'analyst' })
    env.teamBoard.post({
      runId: 'team-a', branchId: 'm1', sessionId: m1, kind: 'finding', title: '黑板条目',
      content: '可以先读这个', evidenceRefs: [join(env.ws, 'x')],
    })

    let handler: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const hookCtx = {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) {
        if (name === 'agent/pre-step') handler = fn
        return () => {}
      },
      get() { return undefined },
    }
    const injection = attachExploreBoardInjection(hookCtx as never, {
      maxTokens: 500,
      resolveScopeForSession: (sid) => (sid === m2 ? { board: env.teamBoard, runId: 'team-a', label: '专才协作黑板' } : undefined),
    })
    try {
      assert.ok(handler !== undefined)
      const decision = await handler!(
        { agent: { session: { id: m2 } } },
        async () => ({ kind: 'enter', messages: [] }),
      ) as { kind: string; messages: Array<{ id?: string; content?: Array<{ text?: string }> }> }
      assert.equal(decision.kind, 'enter')
      const boardMsg = decision.messages.find((m) => String(m.id ?? '').startsWith('explore-board-'))
      assert.ok(boardMsg)
      const text = (boardMsg!.content ?? []).map((c) => c.text ?? '').join('\n')
      assert.match(text, /专才协作黑板/)
      assert.match(text, /未验证分支主张/)
      assert.match(text, /黑板条目/)
    } finally {
      injection.dispose()
    }

    const sub: SessionToolProfileState = {
      hasBoundTask: false, hasExplorationRun: false, isExplorationSession: false, isSubagent: true,
    }
    assert.equal(isToolVisibleInProfile('voidia_board_post', sub), false)
    const fanoutMember = { ...sub, isBoardMemberSession: true }
    assert.equal(isToolVisibleInProfile('voidia_board_post', fanoutMember), true, 'fanout 成员应看见 voidia_board_post')
    assert.equal(isToolVisibleInProfile('voidia_board_read', fanoutMember), true, 'fanout 成员应看见 voidia_board_read')
    assert.equal(isToolVisibleInProfile('voidia_explore_status', fanoutMember), false, 'fanout 成员不得看见探索管理工具')
    assert.equal(isToolVisibleInProfile('voidia_explore_board', fanoutMember), false, 'fanout 成员不得看见探索管理工具')

    const lead: SessionToolProfileState = { ...sub, isSubagent: false, isBoardMemberSession: true }
    assert.equal(isToolVisibleInProfile('voidia_board_read', lead), true, '主会话应有队黑板读工具')
    assert.equal(isToolVisibleInProfile('voidia_explore_status', lead), false, '仅有 team run 不得激活探索管理工具')
    assert.equal(isToolVisibleInProfile('voidia_fanout', lead), true)
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC7 启动恢复把未终结的 team run/成员标记 interrupted，已完成记录保持不变', async () => {
  const t = makeTmp('voidia-fc7-')
  const env = makeEnv(t)
  try {
    registerTeam(env, 'team-running', 'primary-1')
    member(env, { teamId: 'team-running', memberId: 'm1', sessionId: 'subtask-fanout-running' })
    env.teamBoard.registerMember({
      teamId: 'team-running', memberId: 'm2', sessionId: 'subtask-fanout-running-2',
      profile: 'analyst', objective: 'o', dependsOn: [], workDir: join(env.ws, '.voidia-subtask', 'running-2'),
    })
    env.teamBoard.beginRun({ teamId: 'team-done', parentSessionId: 'primary-2', mode: 'parallel' })
    env.teamBoard.finishRun('team-done', 'completed')

    env.store.recoverInterruptedOnStartup(999)
    assert.equal(env.teamBoard.getRun('team-running')?.status, 'interrupted')
    assert.equal(env.teamBoard.listMembers('team-running').every((m) => m.status === 'interrupted'), true)
    assert.equal(env.teamBoard.getRun('team-done')?.status, 'completed')
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC8 黑板 requestId 幂等与 owner query teams 只读视图', async () => {
  const t = makeTmp('voidia-fc8-')
  const env = makeEnv(t)
  try {
    registerTeam(env, 'team-query', 'primary-9')
    const m1 = member(env, { teamId: 'team-query', memberId: 'm1', profile: 'researcher' })
    const first = env.teamBoard.post({
      runId: 'team-query', branchId: 'm1', sessionId: m1, kind: 'dead_end',
      title: '幂等条目', content: '第一次写入', requestId: 'req-1',
    })
    const second = env.teamBoard.post({
      runId: 'team-query', branchId: 'm1', sessionId: m1, kind: 'dead_end',
      title: '幂等条目', content: '第一次写入', requestId: 'req-1',
    })
    assert.equal(second.seq, first.seq)
    assert.equal(second.title, '幂等条目')
    assert.throws(() => env.teamBoard.post({
      runId: 'team-query', branchId: 'm1', sessionId: m1, kind: 'dead_end',
      title: '幂等条目', content: '第二次写入', requestId: 'req-1',
    }), /requestId conflict/)
    assert.throws(() => env.teamBoard.post({
      runId: 'team-query', branchId: 'm2', sessionId: m1, kind: 'dead_end',
      title: '幂等条目', content: '第一次写入', requestId: 'req-1',
    }), /requestId conflict/)
    assert.equal(env.teamBoard.count('team-query'), 1, '重复 requestId 不得追加条目')

    env.store.upsertRun({
      runId: 'exp-req-1', taskId: 'T-1' as never, parentSessionId: 'primary-9', goal: 'g', phase: 'deep',
      budget: { maxBranches: 4, maxConcurrent: 1, maxRoundsPerBranch: 6, maxTotalCostUsd: 1, maxWallMs: 60_000 },
      spentUsd: 0, createdAtMs: 1, updatedAtMs: 1,
    })
    const expFirst = env.blackboard.post({
      runId: 'exp-req-1', branchId: 'b1', sessionId: '', kind: 'dead_end', title: '幂等', content: 'x', requestId: 'e-req',
    })
    const expSecond = env.blackboard.post({
      runId: 'exp-req-1', branchId: 'b1', sessionId: '', kind: 'dead_end', title: '幂等', content: 'x', requestId: 'e-req',
    })
    assert.equal(expSecond.seq, expFirst.seq)
    assert.throws(() => env.blackboard.post({
      runId: 'exp-req-1', branchId: 'b1', sessionId: '', kind: 'dead_end', title: '重复', content: 'y', requestId: 'e-req',
    }), /requestId conflict/)
    assert.equal(env.blackboard.count('exp-req-1'), 1)

    const query = createOwnerQuery({
      sessionsRoot: join(env.dataRoot, 'dsh-home', 'sessions'),
      currentSessionId: () => 'primary-9',
      teamBoard: env.teamBoard,
    })
    const out = await query({ type: 'query', id: 'q-teams', what: 'teams', args: { teamId: 'team-query' } })
    assert.equal(out.ok, true)
    const data = (out as { data: { teams: Array<{ teamId: string; members: unknown[]; boardEntries: unknown[]; boardCount: number; status: string }>; hasActiveTeam: boolean } }).data
    assert.equal(data.teams.length, 1)
    assert.equal(data.teams[0]!.teamId, 'team-query')
    assert.equal(data.teams[0]!.members.length, 1)
    assert.equal(data.teams[0]!.boardEntries.length, 1)
    assert.equal(data.teams[0]!.boardCount, 1)
    assert.equal(data.teams[0]!.status, 'running')
    assert.equal(data.hasActiveTeam, true)
    assert.equal(env.authority.isSessionTainted('primary-9'), false, 'owner 只读查询不得触发污点/写入')
    const missing = await query({ type: 'query', id: 'q-none', what: 'teams', args: { teamId: 'team-missing' } })
    assert.equal(missing.ok, true)
    assert.equal((missing as { data: { teams: unknown[] } }).data.teams.length, 0)
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC9 旧 exploration.sqlite 自动补 request_id 列与幂等索引，旧黑板可读回', () => {
  const t = makeTmp('voidia-fc9-')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(dataRoot, { recursive: true })
  const dbPath = join(dataRoot, 'exploration.sqlite')
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE blackboard_entries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL,
      branch_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      evidence_refs_json TEXT NOT NULL,
      source_trust TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `)
  raw.prepare(
    `INSERT INTO blackboard_entries (entry_id, run_id, branch_id, kind, title, content, evidence_refs_json, source_trust, created_at_ms)
     VALUES ('bb-legacy', 'legacy-run', 'b0', 'dead_end', '旧条目', '旧内容', '[]', 'local', 1)`,
  ).run()
  raw.close()

  const store = ExplorationStore.open(dbPath)
  try {
    const legacy = store.listBoardEntries('legacy-run')
    assert.equal(legacy.length, 1)
    assert.equal(legacy[0]!.title, '旧条目')
    assert.equal(legacy[0]!.requestId, undefined)
    const first = store.appendBoardEntry({
      entryId: 'bb-new-1', runId: 'legacy-run', branchId: 'b1', kind: 'dead_end',
      title: '新条目', content: '新内容', evidenceRefs: [], sourceTrust: 'local', requestId: 'mig-1', createdAtMs: 2,
    })
    assert.equal(store.getBoardEntryByRequestId('legacy-run', 'mig-1')?.seq, first.seq)
    let duplicateError: unknown
    try {
      store.appendBoardEntry({
        entryId: 'bb-new-2', runId: 'legacy-run', branchId: 'b1', kind: 'dead_end',
        title: '重复', content: '重复', evidenceRefs: [], sourceTrust: 'local', requestId: 'mig-1', createdAtMs: 3,
      })
    } catch (error) {
      duplicateError = error
    }
    assert.ok(duplicateError !== undefined, '数据库唯一索引必须拦截同 run 的重复 requestId')
  } finally {
    store.close()
  }
  t.cleanup()
})

test('FC10 黑板注入/读取取最新条目并传染 external，污点继承到下游 fanout 成员', async () => {
  const t = makeTmp('voidia-fc10-')
  const env = makeEnv(t)
  try {
    registerTeam(env, 'team-latest', 'primary-1')
    const m2 = member(env, { teamId: 'team-latest', memberId: 'm2', profile: 'analyst' })
    for (let i = 1; i <= 14; i += 1) {
      env.teamBoard.post({
        runId: 'team-latest', branchId: 'writer', sessionId: '', kind: 'dead_end',
        title: `条目${String(i).padStart(2, '0')}`, content: `内容 ${i}`,
        ...(i === 13 ? { sourceTrust: 'external' as const } : {}),
      })
    }
    let handler: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const hookCtx = {
      on(name: string, fn: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) {
        if (name === 'agent/pre-step') handler = fn
        return () => {}
      },
      get() { return undefined },
    }
    const injection = attachExploreBoardInjection(hookCtx as never, {
      maxTokens: 2_000,
      resolveScopeForSession: (sid) => (sid === m2 ? { board: env.teamBoard, runId: 'team-latest', label: '专才协作黑板' } : undefined),
    })
    try {
      const decision = await handler!(
        { agent: { session: { id: m2 } } },
        async () => ({ kind: 'enter', messages: [] }),
      ) as { messages: Array<{ content?: Array<{ text?: string }> }> }
      const text = (decision.messages[0]!.content ?? []).map((c) => c.text ?? '').join('\n')
      assert.match(text, /条目14/, '必须注入最新条目')
      assert.match(text, /条目03/)
      assert.doesNotMatch(text, /条目02/, '最旧的条目不应占满注入窗口')
      assert.doesNotMatch(text, /条目01/)
      assert.match(text, /\[external\]/)
      assert.equal(env.authority.isSessionTainted(m2), true, '注入读到 external 条目必须传染')
    } finally {
      injection.dispose()
    }
    const { reg } = boardTools(env)
    const latest = await reg.get('voidia_board_read').execute(
      { runId: 'team-latest', limit: 3 },
      execFor('primary-1'),
    ) as { entries: Array<{ title: string }> }
    assert.deepEqual(latest.entries.map((e) => e.title), ['条目12', '条目13', '条目14'])

    const created: string[] = []
    const agents = {
      async create(opts: any) {
        const sid = String(opts.sessionId)
        created.push(sid)
        return {
          agent: {
            status: 'idle',
            lastTurn: { status: 'completed', text: sid.includes('fanout-a-') ? 'A-DONE' : 'B-DONE' },
            async followup() {
              if (sid.includes('fanout-a-')) {
                env.authority.markSessionTainted(sid, { source: 'external-test' })
              } else {
                await reg.get('voidia_board_post').execute(
                  { kind: 'dead_end', title: '下游承接', content: '上游污点并写入本队黑板' },
                  execFor(sid),
                )
              }
            },
            cancel() {},
          },
          async dispose() {},
        }
      },
    }
    const fReg = fakeToolRegistry()
    const ft = createFanoutTools(fReg, {
      ctx: { get: (name: string) => (name === 'agents' ? agents : undefined) },
      authority: env.authority,
      ledger: env.ledger,
      workspace: env.ws,
      dataRoot: env.dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      teamBoard: env.teamBoard,
      summaryWaitMs: 50,
    })
    try {
      const res = await fReg.get('voidia_fanout').execute({
        mode: 'parallel',
        tasks: [
          { id: 'a', profile: 'researcher', objective: '上游带污点' },
          { id: 'b', profile: 'analyst', objective: '继承污点', dependsOn: ['a'] },
        ],
      }, execFor('primary-1')) as { teamId: string; tainted: boolean; completed: number }
      assert.equal(res.completed, 2)
      assert.equal(res.tainted, true)
      const bEntry = env.teamBoard.listBoardEntries(res.teamId).find((e) => e.branchId === 'b')
      assert.equal(bEntry?.sourceTrust, 'external', '继承污点的下游写入必须标记 external')
      assert.equal(env.authority.isSessionTainted('primary-1'), true)
      assert.equal(created.length, 2)
    } finally {
      ft.dispose()
    }
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC11 lastTurn=interrupted 记 cancelled，下游 skipped，批次状态 cancelled', async () => {
  const t = makeTmp('voidia-fc11-')
  const env = makeEnv(t)
  try {
    let created = 0
    const agents = {
      async create() {
        created += 1
        return {
          agent: {
            status: 'idle',
            lastTurn: { status: 'interrupted', reason: 'owner stopped' },
            async followup() {},
            cancel() {},
          },
          async dispose() {},
        }
      },
    }
    const reg = fakeToolRegistry()
    const ft = createFanoutTools(reg, {
      ctx: { get: (name: string) => (name === 'agents' ? agents : undefined) },
      authority: env.authority,
      ledger: env.ledger,
      workspace: env.ws,
      dataRoot: env.dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      teamBoard: env.teamBoard,
      summaryWaitMs: 50,
    })
    try {
      const res = await reg.get('voidia_fanout').execute({
        mode: 'parallel',
        tasks: [
          { id: 'a', profile: 'researcher', objective: '被停止' },
          { id: 'b', profile: 'analyst', objective: '依赖被停止任务', dependsOn: ['a'] },
        ],
      }, execFor('primary-1')) as {
        teamId: string
        completed: number
        failed: number
        skipped: number
        results: Array<{ id: string; status: string }>
      }
      assert.equal(res.completed, 0)
      assert.equal(res.failed, 0)
      assert.equal(res.skipped, 1)
      assert.equal(res.results.find((r) => r.id === 'a')?.status, 'cancelled')
      assert.equal(res.results.find((r) => r.id === 'b')?.status, 'skipped')
      assert.equal(created, 1)
      assert.equal(env.teamBoard.getRun(res.teamId)?.status, 'cancelled')
    } finally {
      ft.dispose()
    }
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})

test('FC12 dependsOn 指向已去重别名时按保留任务排序执行，并保持 dedupe 计数', async () => {
  const t = makeTmp('voidia-fc12-')
  const env = makeEnv(t)
  try {
    const events: string[] = []
    let prompts: Record<string, string> = {}
    const agents = {
      async create(opts: any) {
        const sid = String(opts.sessionId)
        const id = /fanout-([A-Za-z0-9_-]+)-/.exec(sid)?.[1] ?? '?'
        events.push(`create:${id}`)
        return {
          agent: {
            status: 'idle',
            lastTurn: { status: 'completed', text: id === 'a' ? 'A-DONE' : 'B-DONE' },
            async followup(message: any) {
              events.push(`follow:${id}`)
              prompts[id] = String(message.content?.[0]?.text ?? '')
            },
            cancel() {},
          },
          async dispose() {},
        }
      },
    }
    const reg = fakeToolRegistry()
    const ft = createFanoutTools(reg, {
      ctx: { get: (name: string) => (name === 'agents' ? agents : undefined) },
      authority: env.authority,
      ledger: env.ledger,
      workspace: env.ws,
      dataRoot: env.dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      teamBoard: env.teamBoard,
      summaryWaitMs: 50,
    })
    try {
      const res = await reg.get('voidia_fanout').execute({
        mode: 'parallel',
        tasks: [
          { id: 'a', profile: 'researcher', objective: '同一个目标' },
          { id: 'dup', profile: 'researcher', objective: '同一个目标' },
          { id: 'b', profile: 'analyst', objective: '下游消费', dependsOn: ['dup'] },
        ],
      }, execFor('primary-1')) as { completed: number; dedupedCount: number; results: Array<{ id: string }> }
      assert.equal(res.dedupedCount, 1)
      assert.deepEqual(res.results.map((r) => r.id), ['a', 'b'])
      assert.equal(res.completed, 2)
      assert.deepEqual(events, ['create:a', 'follow:a', 'create:b', 'follow:b'])
      assert.ok(prompts.b!.includes('A-DONE'), '依赖别名应解析到保留的上游任务')
    } finally {
      ft.dispose()
    }
  } finally {
    env.store.close()
    t.cleanup(env.ledger, env.authority)
  }
})
