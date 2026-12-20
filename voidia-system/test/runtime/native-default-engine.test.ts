/**
 * First Decision Gate: Default Runtime Engine Switch (DSH -> Native).
 *
 * Verifies:
 * - ND1: Engine selection defaults to 'native', supports explicit 'dsh' fallback, fails closed on unknown values.
 * - ND2: Default startRuntime() runs 'native' with ZERO @deepseek-ai/* runtime module loads and all 45 voidia_* tools (TS1).
 * - ND3: Default Native end-to-end turn + workspace tools (write/read/edit/glob/grep) + K1 ledger + isolated native-sessions/*.sqlite.
 * - ND4: Default Native pwsh sandbox execution (workspace write allowed, outside workspace blocked).
 * - ND5: Default Native K2a guard & approval (outside deny/allow + protectedRoot hard-deny).
 * - ND6: Default Native StopController (S2 cancels active turns & stops K1 tasks) + persona systemPrompt section.
 * - ND7: Default Native compatibility with Owner v1 terminal-server + runChat over Windows named pipe.
 * - ND8: Explicit engine: 'dsh' rollback path remains operational.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startRuntime } from '../../src/runtime/start.ts'
import { DEFAULT_RUNTIME_ENGINE, resolveRuntimeEngine } from '../../src/runtime/boot/engine-select.ts'
import { createStopHooks } from '../../src/runtime/guards/stop-hooks.ts'
import { StopController } from '../../src/stop/index.ts'
import { createTerminalServer } from '../../src/runtime/owner/terminal-server.ts'
import { encode, lineParser, ownerTermPipeName, pipeConnect, type OwnerPush } from '../../src/runtime/owner-protocol.ts'
import { buildOwnerChatDeps } from '../../src/cli/owner-chat-deps.ts'
import { runChat } from '../../src/cli/chat.ts'
import { makeTmp } from '../support/tmp.ts'

const WIN = process.platform === 'win32'
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

interface ScriptedNativeTurn {
  text?: string
  toolCalls?: Array<{ id?: string; name: string; arguments: Record<string, unknown> }>
  holdUntilAbort?: boolean
  onStarted?: () => void
}

function installNativeScriptedLlm(app: Awaited<ReturnType<typeof startRuntime>>, steps: ScriptedNativeTurn[]) {
  const llm = (app.ctx as { get(name: string): unknown }).get('llm') as {
    setTestResponder?(fn: (req: unknown) => AsyncIterable<unknown>): void
  }
  assert.equal(typeof llm?.setTestResponder, 'function', 'native llm service must expose setTestResponder')
  let idx = 0
  llm.setTestResponder!(function (req: unknown) {
    const step = steps[idx++] ?? { text: 'done' }
    const signal = (req as { signal?: AbortSignal })?.signal
    return (async function* () {
      step.onStarted?.()
      if (step.holdUntilAbort) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve()
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        yield { type: 'finish', reason: 'aborted', usage: { inputTokens: 1, outputTokens: 0 } }
        return
      }
      if (step.text) {
        yield { type: 'text-delta', text: step.text }
      }
      if (step.toolCalls && step.toolCalls.length > 0) {
        for (let i = 0; i < step.toolCalls.length; i++) {
          const tc = step.toolCalls[i]!
          yield {
            type: 'tool-call',
            callId: tc.id ?? `native-call-${idx}-${i}`,
            name: tc.name,
            arguments: tc.arguments,
          }
        }
        yield { type: 'finish', reason: 'tool_calls', usage: { inputTokens: 20, outputTokens: 10 } }
        return
      }
      yield { type: 'finish', reason: 'stop', usage: { inputTokens: 15, outputTokens: 8 } }
    })()
  })
}

async function runNativeAgentTurn(
  app: Awaited<ReturnType<typeof startRuntime>>,
  sessionId: string,
  workspace: string,
  text: string,
) {
  app.authority.registerPrimarySession(sessionId)
  const agents = (app.ctx as { get(name: string): unknown }).get('agents') as {
    create(opts: { sessionId: string; meta: { cwd: string }; agentOptions: { provider: string; model: string } }): Promise<{
      agent: { status: string; followup(msg: unknown): void; cancel?(c: unknown): void }
    }>
  }
  const { agent } = await agents.create({
    sessionId,
    meta: { cwd: workspace },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  const deltas: string[] = []
  const events = (app.ctx as { events?: { on(n: string, fn: (p: unknown) => void): () => void } }).events
  const off = events?.on('agent/assistant-stream', (payload: unknown) => {
    const p = payload as { agent?: { session?: { id?: string } }; frame?: { type?: string; chunk?: { type?: string; text?: string } } }
    if (p?.agent?.session?.id !== sessionId) return
    if (p?.frame?.type === 'chunk' && p.frame.chunk?.type === 'text-delta' && typeof p.frame.chunk.text === 'string') {
      deltas.push(p.frame.chunk.text)
    }
  })
  try {
    agent.followup({ role: 'user', content: text, source: { kind: 'user' } })
    const start = Date.now()
    while (agent.status === 'running' || agent.status === 'queued') {
      if (Date.now() - start > 30_000) throw new Error('native turn timeout')
      await new Promise((r) => setTimeout(r, 20))
    }
    return { agent, reply: deltas.join('') }
  } finally {
    off?.()
  }
}

test('ND1 resolveRuntimeEngine defaults to native and rejects removed dsh or unknown values', () => {
  assert.equal(DEFAULT_RUNTIME_ENGINE, 'native')
  assert.equal(resolveRuntimeEngine(undefined, {}), 'native')
  assert.equal(resolveRuntimeEngine(undefined, { VOIDIA_ENGINE: 'native' }), 'native')
  assert.equal(resolveRuntimeEngine('native', { VOIDIA_ENGINE: 'dsh' }), 'native')
  assert.throws(() => resolveRuntimeEngine(undefined, { VOIDIA_ENGINE: 'dsh' }), /permanently removed|pre-dsh-removal/)
  assert.throws(() => resolveRuntimeEngine('dsh', { VOIDIA_ENGINE: 'native' }), /permanently removed|pre-dsh-removal/)
  assert.throws(() => resolveRuntimeEngine(undefined, { VOIDIA_ENGINE: 'invalid-engine' }), /VOIDIA_ENGINE/)
})

test('ND2 default startRuntime boots native with ZERO @deepseek-ai/* runtime loads and 45 voidia_* tools (TS1)', { skip: !WIN, timeout: 60_000 }, () => {
  const t = makeTmp('voidia-default-native-zero-')
  try {
    const dataRoot = join(t.dir, 'data')
    const workspace = join(t.dir, 'ws')
    mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'test-key', 'utf8')

    const startHref = pathToFileURL(join(REPO_ROOT, 'src/runtime/start.ts')).href
    const probe = `
      import { registerHooks } from 'node:module';
      const dsh = new Set();
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier.startsWith('@deepseek-ai/') || specifier === 'cordis' || specifier.startsWith('cordis-')) {
            dsh.add(specifier);
          }
          return nextResolve(specifier, context);
        },
        load(url, context, nextLoad) {
          if (url.includes('/@deepseek-ai/') || url.includes('\\\\@deepseek-ai\\\\')) {
            dsh.add(url);
          }
          return nextLoad(url, context);
        },
      });
      const { startRuntime } = await import(${JSON.stringify(startHref)});
      const app = await startRuntime({
        dataRoot: ${JSON.stringify(dataRoot)},
        workspace: ${JSON.stringify(workspace)},
        mode: 'normal',
      });
      const voidiaTools = app.toolNames.filter((n) => n.startsWith('voidia_'));
      const engine = app.engine;
      await app.dispose();
      console.log(JSON.stringify({ engine, voidiaToolCount: voidiaTools.length, dshLoaded: [...dsh].sort() }));
    `
    const env = { ...process.env }
    delete env.VOIDIA_ENGINE
    const res = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', probe], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 45_000,
      windowsHide: true,
      env,
    })
    assert.equal(res.status, 0, `probe failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`)
    const lastLine = res.stdout.trim().split(/\r?\n/).at(-1) ?? ''
    const out = JSON.parse(lastLine) as { engine: string; voidiaToolCount: number; dshLoaded: string[] }
    assert.equal(out.engine, 'native')
    assert.equal(out.voidiaToolCount, 45, `expected 45 voidia_* tools, got ${out.voidiaToolCount}`)
    assert.deepEqual(out.dshLoaded, [], `default native runtime loaded DSH packages: ${out.dshLoaded.join(', ')}`)
  } finally {
    t.cleanup()
  }
})

test('ND3 default native runs full workspace tool loop (write/read/edit/glob/grep) and persists isolated native-sessions sqlite', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-native-tools-')
  const dataRoot = join(t.dir, 'data')
  const workspace = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  try {
    assert.equal(app.engine, 'native')
    const filePath = join(workspace, 'notes.txt')
    installNativeScriptedLlm(app, [
      { toolCalls: [{ name: 'write', arguments: { file_path: filePath, content: 'alpha\nbeta\n' } }] },
      { toolCalls: [{ name: 'read', arguments: { file_path: filePath } }] },
      { toolCalls: [{ name: 'edit', arguments: { file_path: filePath, old_string: 'beta', new_string: 'gamma' } }] },
      { toolCalls: [{ name: 'glob', arguments: { pattern: '*.txt' } }] },
      { toolCalls: [{ name: 'grep', arguments: { pattern: 'gamma', path: workspace } }] },
      { toolCalls: [{ name: 'voidia_task_list', arguments: {} }] },
      { text: 'All native workspace tools succeeded.' },
    ])
    const { reply } = await runNativeAgentTurn(app, 'nd3-sess', workspace, 'run workspace tools')
    assert.equal(reply, 'All native workspace tools succeeded.')
    assert.equal(readFileSync(filePath, 'utf8'), 'alpha\ngamma\n')

    // Native session persisted under native-sessions/, never touching dsh-home/sessions/.
    const nativeDir = join(dataRoot, 'native-sessions')
    assert.ok(existsSync(nativeDir), 'native-sessions directory missing')
    assert.ok(readdirSync(nativeDir).some((f) => f.endsWith('.sqlite')), 'expected native session sqlite')
    assert.equal(existsSync(join(dataRoot, 'dsh-home', 'sessions')), false, 'native must not create dsh-home/sessions')
  } finally {
    await app.dispose()
    t.cleanup()
  }
})

test('ND4 default native pwsh sandbox allows workspace write and blocks outside write', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-native-pwsh-')
  const dataRoot = join(t.dir, 'data')
  const workspace = join(t.dir, 'ws')
  const outsideDir = join(t.dir, 'outside')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  const wsFile = join(workspace, 'in.txt')
  const outFile = join(outsideDir, 'blocked.txt')
  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  try {
    assert.equal(app.engine, 'native')
    installNativeScriptedLlm(app, [
      { toolCalls: [{ name: 'pwsh', arguments: { command: `Set-Content -Path '${wsFile}' -Value 'ws-ok'` } }] },
      { toolCalls: [{ name: 'pwsh', arguments: { command: `Set-Content -Path '${outFile}' -Value 'bad'` } }] },
      { text: 'pwsh done' },
    ])
    const { reply } = await runNativeAgentTurn(app, 'nd4-sess', workspace, 'test sandbox pwsh')
    assert.equal(reply, 'pwsh done')
    assert.ok(existsSync(wsFile), 'workspace write via native pwsh failed')
    assert.equal(readFileSync(wsFile, 'utf8').trim(), 'ws-ok')
    assert.equal(existsSync(outFile), false, 'outside write must be blocked by native sandbox')
  } finally {
    await app.dispose()
    t.cleanup()
  }
})

test('ND5 default native K2a enforces outside approval (deny/allow) and hard-denies protectedRoots', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-native-k2a-')
  const dataRoot = join(t.dir, 'data')
  const workspace = join(t.dir, 'ws')
  const outsideDir = join(t.dir, 'outside')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  const outDeny = join(outsideDir, 'denied.txt')
  const outAllow = join(outsideDir, 'allowed.txt')
  const protectedFile = join(dataRoot, 'evil.txt')

  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  try {
    assert.equal(app.engine, 'native')
    let nextDecision = false
    const hooks = app.ctx as { on(name: string, fn: (...args: unknown[]) => unknown): () => void }
    const offApproval = hooks.on('approval/request', (req: unknown) => {
      const r = req as { callId: string; toolName: string; agent?: { session?: { id?: string } } }
      const pending = app.approvalBridge.take(r.callId)
      if (nextDecision && pending) {
        app.authority.recordOwnerDecision({
          sessionId: pending.sessionId,
          callId: pending.callId,
          tool: pending.tool,
          capabilities: pending.capabilities,
          outcome: 'allowed-once',
        })
      }
      return { approved: nextDecision }
    })
    try {
      installNativeScriptedLlm(app, [
        { toolCalls: [{ name: 'write', arguments: { file_path: outDeny, content: 'no' } }] },
        { text: 'denied-ok' },
      ])
      nextDecision = false
      await runNativeAgentTurn(app, 'nd5-deny', workspace, 'write outside deny')
      assert.equal(existsSync(outDeny), false)

      installNativeScriptedLlm(app, [
        { toolCalls: [{ name: 'write', arguments: { file_path: outAllow, content: 'yes' } }] },
        { text: 'allowed-ok' },
      ])
      nextDecision = true
      await runNativeAgentTurn(app, 'nd5-allow', workspace, 'write outside allow')
      assert.equal(readFileSync(outAllow, 'utf8'), 'yes')

      installNativeScriptedLlm(app, [
        { toolCalls: [{ name: 'write', arguments: { file_path: protectedFile, content: 'evil' } }] },
        { text: 'protected-blocked' },
      ])
      nextDecision = true
      await runNativeAgentTurn(app, 'nd5-prot', workspace, 'write protected')
      assert.equal(existsSync(protectedFile), false, 'protectedRoot write must be hard-denied even if approval returns true')
    } finally {
      offApproval()
    }
  } finally {
    await app.dispose()
    t.cleanup()
  }
})

test('ND6 default native StopController S2 cancels active turn and stops K1 task', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-native-stop-')
  const dataRoot = join(t.dir, 'data')
  const workspace = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  try {
    assert.equal(app.engine, 'native')
    const task = app.ledger.create({ kind: 'owner' }, {
      title: 'Stop test',
      objective: 'Verify S2 stops native runtime',
      acceptance: { kind: 'owner-confirm' },
    })
    const active = app.ledger.activate({ kind: 'owner' }, task)
    app.ledger.bindSession({ kind: 'owner' }, active, 'nd6-sess')

    let started!: () => void
    const live = new Promise<void>((r) => { started = r })
    installNativeScriptedLlm(app, [{ holdUntilAbort: true, onStarted: () => started() }])
    app.authority.registerPrimarySession('nd6-sess')
    const agents = (app.ctx as { get(name: string): unknown }).get('agents') as {
      create(opts: { sessionId: string; meta: { cwd: string }; agentOptions: { provider: string; model: string } }): Promise<{
        agent: { status: string; followup(msg: unknown): void }
      }>
    }
    const { agent } = await agents.create({
      sessionId: 'nd6-sess',
      meta: { cwd: workspace },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    agent.followup({ role: 'user', content: 'hang forever', source: { kind: 'user' } })
    await live

    const controller = new StopController({
      hooks: createStopHooks(app.ctx as never),
      ledger: app.ledger,
      audit: app.authority.auditLog,
    })
    const report = await controller.stop('S2')
    assert.equal(report.level, 'S2')
    assert.deepEqual(report.failures, [])
    assert.equal(app.ledger.get(task.id).phase, 'stopped-by-owner')

    const t0 = Date.now()
    while (agent.status === 'running' && Date.now() - t0 < 3000) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.notEqual(agent.status, 'running')

    // Verify systemPrompt sections (persona + epistemic contract) are active and reflect persona switches.
    const sp = (app.ctx as { get(name: string): unknown }).get('systemPrompt') as {
      render(ctx: unknown): Promise<string>
    }
    const rendered1 = await sp.render({ agent, session: { id: 'nd6-sess' } })
    assert.ok(rendered1.length > 0, 'systemPrompt must render registered persona & epistemic sections')
    if (app.persona) {
      app.persona.define({ kind: 'owner' }, { preset: 'priestess', core: 'Priestess persona core', style: 'warm' })
      app.persona.switchTo({ kind: 'owner' }, 'priestess')
      const rendered2 = await sp.render({ agent, session: { id: 'nd6-sess' } })
      assert.ok(rendered2.includes('Priestess persona core'), 'systemPrompt must reflect switched persona core')
      assert.notEqual(rendered2, rendered1, 'persona switch must update rendered systemPrompt section')
    }
  } finally {
    await app.dispose()
    t.cleanup()
  }
})

test('ND7 default native remains compatible with Owner v1 terminal-server and runChat', { skip: !WIN, timeout: 60_000 }, async () => {
  const t = makeTmp('voidia-native-v1pipe-')
  const dataRoot = join(t.dir, 'data')
  const workspace = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const app = await startRuntime({ dataRoot, workspace, mode: 'normal' })
  const pipeName = ownerTermPipeName()
  const term = createTerminalServer(pipeName)
  try {
    installNativeScriptedLlm(app, [{ text: 'Hello from native over v1 pipe!' }])
    const sock = await pipeConnect(pipeName)
    const pushes: OwnerPush[] = []
    sock.on('data', lineParser((m) => pushes.push(m as OwnerPush), () => {}))
    const lines = await term.accept()
    assert.ok(lines !== undefined)

    const chatPromise = runChat(buildOwnerChatDeps({
      app: app as never,
      term,
      out: (text) => term.pushHostOutput(text),
      lines,
      sessionId: 'nd7-pipe-sess',
      workspace,
      dataRoot,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    }))

    sock.write(encode({ type: 'prompt', text: 'hi native' }))
    const t0 = Date.now()
    while (!pushes.some((p) => p.type === 'event' && p.kind === 'turn-end') && Date.now() - t0 < 10_000) {
      await new Promise((r) => setTimeout(r, 25))
    }
    sock.write(encode({ type: 'prompt', text: '/exit' }))
    await chatPromise
    sock.destroy()

    const deltaText = pushes
      .filter((p): p is Extract<OwnerPush, { type: 'event' }> => p.type === 'event' && p.kind === 'delta')
      .map((p) => p.text)
      .join('')
    assert.equal(deltaText, 'Hello from native over v1 pipe!')
  } finally {
    term.close()
    await app.dispose()
    t.cleanup()
  }
})

test('ND8 explicit engine=dsh fails closed after Decision 2 removal', { skip: !WIN, timeout: 30_000 }, async () => {
  const t = makeTmp('voidia-dsh-removed-')
  const dataRoot = join(t.dir, 'data')
  const workspace = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  try {
    await assert.rejects(
      () => startRuntime({
        engine: 'dsh' as never,
        dataRoot,
        workspace,
        mode: 'normal',
      }),
      /permanently removed|pre-dsh-removal/,
    )
  } finally {
    t.cleanup()
  }
})
