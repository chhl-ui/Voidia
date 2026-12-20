import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createNativeHost } from '../../src/runtime/native/native-host.ts'
import type { NativeToolDefinition } from '../../src/runtime/native/native-tools.ts'
import { makeTmp } from '../support/tmp.ts'

async function makeHost(t: TestContext) {
  const tmp = makeTmp('voidia-nh-reg-')
  const workspace = join(tmp.dir, 'ws')
  const dataRoot = join(tmp.dir, 'data')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  const host = createNativeHost({ workspace, dataRoot, sandboxBackend: 'local' })
  t.after(async () => {
    try { await host.dispose() } finally { tmp.cleanup() }
  })
  const ctx = host.ctx as unknown as {
    tools: {
      get(name: string): NativeToolDefinition | undefined
      register(def: unknown, opts?: { when?: (ctx: unknown) => boolean | Promise<boolean> }): () => void
      guard(fn: (exec: { name?: string }) => string | undefined): () => void
      resolve(ctx: unknown): Promise<{ names: ReadonlySet<string>; dispose(): void }>
      schemas(scope?: unknown, toolSet?: unknown): Array<{ name: string; description: string }>
      executeTool(
        session: { id: string; cwd: string; activeBranch?: string; header: { cwd: string } },
        agent: unknown,
        call: { callId: string; name: string; arguments: Record<string, unknown> },
        signal?: AbortSignal,
        readGroup?: object,
      ): Promise<{ content: string; isError: boolean }>
    }
    workingDirectory: { get(session: unknown): string; set(session: unknown, cwd: string): void }
    sandboxPolicy: {
      resolve(req: { session?: unknown }): { mode: 'read-only' | 'workspace-write' | 'danger-full-access' }
      setMode(sessionId: string, mode: 'read-only' | 'workspace-write' | 'danger-full-access'): void
    }
    agents: {
      create(opts: { sessionId: string }): Promise<{ agent: { session: { id: string; cwd: string; activeBranch?: string; header: { cwd: string } } }; dispose(): Promise<void> }>
      list(): unknown[]
    }
    sessionJournal(id: string): { head(): number; commit(expectedHead: number, entries: unknown[]): number }
  }
  return { host, ctx, workspace, dataRoot }
}

test('tools.register supports handler/inputSchema/output.render, fail-closed when activator, and identity-checked disposer', async (t) => {
  const { ctx, workspace } = await makeHost(t)
  const disposeV1 = ctx.tools.register(
    {
      name: 'custom_calc',
      description: 'v1',
      inputSchema: { type: 'object', properties: { x: { type: 'number' } } },
      handler: (args: { x: number }) => ({ doubled: args.x * 2 }),
      output: { render: (_args: unknown, value: { doubled: number }) => `res=${value.doubled}` },
    },
    { when: () => true },
  )
  const disposeErr = ctx.tools.register(
    { name: 'flaky_when', description: 'hidden on throw', handler: () => 'never' },
    { when: () => { throw new Error('boom') } },
  )
  const resolved = await ctx.tools.resolve({})
  assert.ok(resolved.names.has('custom_calc'))
  assert.ok(!resolved.names.has('flaky_when'), 'when() error must fail closed')

  const session = { id: 's-reg', cwd: workspace, header: { cwd: workspace } }
  const out = await ctx.tools.executeTool(session, {}, { callId: 'c1', name: 'custom_calc', arguments: { x: 21 } })
  assert.deepEqual(out, { content: 'res=42', isError: false })

  // Replacing the tool invalidates the old disposer so it cannot delete the new version.
  const disposeV2 = ctx.tools.register({
    name: 'custom_calc',
    description: 'v2',
    execute: () => 'v2-out',
  })
  disposeV1()
  assert.equal(ctx.tools.get('custom_calc')?.description, 'v2')
  const outV2 = await ctx.tools.executeTool(session, {}, { callId: 'c2', name: 'custom_calc', arguments: {} })
  assert.deepEqual(outV2, { content: 'v2-out', isError: false })
  disposeV2()
  disposeErr()
  assert.equal(ctx.tools.get('custom_calc'), undefined)
})

test('executeTool runs 5-stage pipeline and evicts failed shared readGroup entries', async (t) => {
  const { host, ctx, workspace } = await makeHost(t)
  writeFileSync(join(workspace, 'ok.txt'), 'hello', 'utf8')
  const order: string[] = []
  host.host.hooks.on('tools/pre-execute', async (_exec, next) => {
    order.push('pre')
    return await next()
  })
  const unguard = ctx.tools.guard(() => {
    order.push('guard')
    return undefined
  })
  host.host.hooks.on('tools/execute', async (_exec, next) => {
    order.push('exec')
    return await next()
  })
  host.host.hooks.on('tools/post-execute', async (_exec, result, next) => {
    order.push('post')
    return await next() ?? { kind: 'accept', content: result.content }
  })
  host.host.events!.on('tools/result', () => { order.push('result') })

  const session = { id: 's-pipe', cwd: workspace, header: { cwd: workspace } }
  const okRes = await ctx.tools.executeTool(session, {}, { callId: 'c1', name: 'read', arguments: { path: 'ok.txt' } })
  assert.equal(okRes.isError, false)
  assert.deepEqual(order, ['pre', 'guard', 'exec', 'post', 'result'])
  unguard()

  // Eviction: a failing read inside readGroup must not stay cached as a rejected promise.
  const readDef = ctx.tools.get('read')!
  const orig = readDef.execute
  let attempts = 0
  readDef.execute = async (args, context) => {
    attempts += 1
    if (attempts === 1) throw new Error('transient read fail')
    return await orig(args, context)
  }
  const group = {}
  const r1 = await ctx.tools.executeTool(session, {}, { callId: 'rg1', name: 'read', arguments: { path: 'ok.txt' } }, undefined, group)
  assert.equal(r1.isError, true)
  const r2 = await ctx.tools.executeTool(session, {}, { callId: 'rg2', name: 'read', arguments: { path: 'ok.txt' } }, undefined, group)
  assert.equal(r2.isError, false)
  assert.match(r2.content, /hello/)
  assert.equal(attempts, 2)
})

test('workingDirectory and sandboxPolicy honor branch worktree and readonly-think overrides', async (t) => {
  const { host, ctx, workspace } = await makeHost(t)
  const wtDir = join(workspace, '.wt-override')
  mkdirSync(wtDir, { recursive: true })
  const created = await ctx.agents.create({ sessionId: 's-branch-pol' })
  const journal = ctx.sessionJournal('s-branch-pol')
  journal.commit(journal.head(), [
    { kind: 'fork', turnId: '', branch: 'ro-br', parent: journal.head(), source: 'main', mode: 'readonly-think' },
    { kind: 'fork', turnId: '', branch: 'wt-br', parent: journal.head(), source: 'main', mode: 'workspace-write' },
  ])
  host.setBranchPolicyResolver((sid, branchId) => {
    if (sid !== 's-branch-pol') return null
    if (branchId === 'wt-br') {
      return { branchId, forkMode: 'workspace-write', worktreePath: wtDir, baseWorkspaceFingerprint: null }
    }
    return null
  })

  // readonly-think branch forces read-only even when session mode is workspace-write
  ctx.sandboxPolicy.setMode('s-branch-pol', 'workspace-write')
  assert.equal(ctx.sandboxPolicy.resolve({ session: { id: 's-branch-pol', activeBranch: 'ro-br' } }).mode, 'read-only')
  assert.equal(ctx.sandboxPolicy.resolve({ session: { id: 's-branch-pol', activeBranch: 'main' } }).mode, 'workspace-write')

  // worktree override pins workingDirectory.get and ignores set()
  const wtSession = { id: 's-branch-pol', activeBranch: 'wt-br' }
  assert.equal(ctx.workingDirectory.get(wtSession), wtDir)
  ctx.workingDirectory.set(wtSession, workspace)
  assert.equal(ctx.workingDirectory.get(wtSession), wtDir)

  await host.dispose()
  assert.equal(ctx.agents.list().length, 0)
  void created
})
