/**
 * 权限治理 Phase 1 · 运行期接线与库层契约回归：
 * 1. apply_patch 删除快照失败 fail-closed 且 K1 不遗留孤儿 started 步骤；
 * 2. K5 startupCheck 兼容无 origin 列的旧 audit_grants；
 * 3. Owner query/mutate 策略覆层（policy.effective、grants、tools.catalog 与 policy.mode、grant.issue、grant.revoke、permissions.update）；
 * 4. 原生宿主子会话只读继承与工具面裁剪；
 * 5. voidia-config permissions/tools 解析与 VOIDIA_NET_ALLOW envOverrides。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Authority, cap } from '../../src/authority/index.ts'
import { AuditLog } from '../../src/audit/index.ts'
import { startupCheck } from '../../src/core/startup-check.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { attachLedgerHooks } from '../../src/runtime/guards/ledger-wiring.ts'
import { SessionPolicyStore } from '../../src/runtime/guards/session-policy-store.ts'
import { loadVoidiaConfig, parseVoidiaConfig } from '../../src/runtime/config/voidia-config.ts'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { createStepAllocator } from '../../src/runtime/tools/task-tools.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

const OWNER = { kind: 'owner' } as const

test('P1-A apply_patch 删除快照失败 fail-closed 且 K1 无孤儿 started 步骤', async () => {
  const t = makeTmp('voidia-p1a-')
  const ws = join(t.dir, 'ws')
  const data = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(join(ws, 'dead.txt'), 'x', 'utf8')
  const ledger = Ledger.open(join(data, 'core.sqlite'))
  const authority = Authority.open(join(data, 'audit.sqlite'), { workspaceRoots: [ws], protectedRoots: [data] })
  try {
    const draft = ledger.create(OWNER, { title: 'P1A', objective: 'snapshot fail closed', acceptance: { kind: 'owner-confirm' } })
    let task = ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
    task = ledger.bindSession(OWNER, { id: task.id, revision: task.revision }, 'main-s')
    let executeMw: ((exec: unknown, next: () => unknown) => unknown) | undefined
    const fakeCtx = {
      on: (name: string, fn: (exec: unknown, next: () => unknown) => unknown) => {
        if (name === 'tools/execute') executeMw = fn
        return () => { if (name === 'tools/execute') executeMw = undefined }
      },
    }
    const emitter = new EventEmitter()
    const brokenUndo = {
      capturePreStepSnapshot: () => { throw new Error('disk full') },
      detectIrreversibleTool: () => undefined,
    }
    const hooks = attachLedgerHooks({
      ctx: fakeCtx,
      events: { on: (n: string, fn: (...args: unknown[]) => void) => { emitter.on(n, fn); return () => emitter.off(n, fn) } },
      ledger,
      stepAllocator: createStepAllocator(ledger),
      authority,
      costPrice: { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 },
      workspaceUndo: brokenUndo as never,
    })
    try {
      const patch = `*** Begin Patch\n*** Delete File: ${join(ws, 'dead.txt')}\n*** End Patch`
      let nextCalled = false
      const exec = {
        callId: 'patch-del-1',
        name: 'apply_patch',
        arguments: { input: patch },
        agent: { session: { id: 'main-s' } },
      }
      const result = await executeMw!(exec, () => { nextCalled = true; return { content: 'should not run', isError: false } }) as {
        isError?: boolean
        content?: Array<{ text?: string }> | string
      }
      assert.equal(nextCalled, false, '快照失败不得放行工具执行')
      assert.equal(result.isError, true, '必须返回 isError')
      const text = typeof result.content === 'string' ? result.content : JSON.stringify(result.content)
      assert.match(text, /snapshot-fail-closed/)
      assert.equal(ledger.steps(task.id).length, 0, 'K1 不得遗留孤儿 started 步骤')
      assert.equal(existsSync(join(ws, 'dead.txt')), true, '文件不应被删除')
    } finally {
      hooks.dispose()
    }
  } finally {
    ledger.close()
    authority.close()
    t.cleanup()
  }
})

test('P1-B K5 startupCheck 读取无 origin 列旧 audit_grants 不误拒', () => {
  const t = makeTmp('voidia-p1b-')
  try {
    const dbPath = t.db('core.sqlite')
    const ledger = Ledger.open(dbPath)
    ledger.close()
    const log = AuditLog.open(dbPath)
    log.append(OWNER, {
      kind: 'grant.issued', grantId: 'g-old', subject: 'model', capability: 'net:example.com', expiresAt: null, sessionId: 's1',
    })
    log.close()
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`CREATE TABLE audit_grants_old (
        grant_id TEXT PRIMARY KEY, subject TEXT NOT NULL, capability TEXT NOT NULL,
        expires_at INTEGER, issued_at INTEGER NOT NULL, revoked_at INTEGER, revoke_reason TEXT, session_id TEXT)`)
      raw.exec('INSERT INTO audit_grants_old SELECT grant_id, subject, capability, expires_at, issued_at, revoked_at, revoke_reason, session_id FROM audit_grants')
      raw.exec('DROP TABLE audit_grants')
      raw.exec('ALTER TABLE audit_grants_old RENAME TO audit_grants')
    } finally { raw.close() }
    const check = startupCheck(dbPath)
    assert.equal(check.mode, 'normal', JSON.stringify(check.problems))
    assert.deepEqual(check.problems, [])

    // 新事件带 origin 写入后 K5 仍一致
    const log2 = AuditLog.open(dbPath)
    try {
      log2.append(OWNER, {
        kind: 'grant.issued', grantId: 'g-new', subject: 'model', capability: 'net:other.example', expiresAt: null, origin: 'owner-manual',
      })
    } finally { log2.close() }
    const check2 = startupCheck(dbPath)
    assert.equal(check2.mode, 'normal', JSON.stringify(check2.problems))
    assert.deepEqual(check2.problems, [])
  } finally { t.cleanup() }
})

test('P1-C Owner 策略查询与直操：policy.effective / grants / tools.catalog / policy.mode / grant.* / permissions.update', async () => {
  const t = makeTmp('voidia-p1c-')
  const ws = join(t.dir, 'ws')
  const data = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(data, { recursive: true })
  const auth = Authority.open(join(data, 'audit.sqlite'), { workspaceRoots: [ws], protectedRoots: [data] })
  auth.registerPrimarySession('s1')
  try {
    const store = new SessionPolicyStore('standard')
    const permissions = parseVoidiaConfig({}).permissions
    const query = createOwnerQuery({
      sessionsRoot: join(data, 'dsh-home', 'sessions'),
      currentSessionId: () => 's1',
      authority: auth,
      policyStore: store,
      permissions,
      envOverrides: ['VOIDIA_NET_ALLOW'],
      surfaceProfile: 'auto',
      toolNames: () => ['read', 'voidia_task_create', 'voidia_ext_demo'],
    })
    const eff = await query({ type: 'query', id: 'q1', what: 'policy.effective' })
    assert.equal(eff.ok, true)
    if (eff.ok) {
      const d = eff.data as Record<string, unknown>
      assert.equal(d.mode, 'standard')
      assert.equal(d.executionScope, 'workspace')
      assert.equal(d.approvalPolicy, 'balanced')
      assert.deepEqual(d.envOverrides, ['VOIDIA_NET_ALLOW'])
      assert.equal((d.permissions as { defaultMode: string }).defaultMode, 'standard')
    }

    const gid = auth.issueGrant({ subject: 'model', capability: cap.net('example.com'), expiresAt: null, origin: 'owner-manual' })
    const grants = await query({ type: 'query', id: 'q2', what: 'grants' })
    assert.equal(grants.ok, true)
    if (grants.ok) {
      const list = (grants.data as { grants: Array<Record<string, unknown>> }).grants
      assert.equal(list.length, 1)
      assert.equal(list[0].grantId, gid)
      assert.equal(list[0].origin, 'owner-manual')
    }

    const catalog = await query({ type: 'query', id: 'q3', what: 'tools.catalog' })
    assert.equal(catalog.ok, true)
    if (catalog.ok) {
      const grouped = (catalog.data as { grouped: Record<string, Array<{ name: string }>> }).grouped
      assert.ok(grouped['L0-core'].some((x) => x.name === 'voidia_task_create'))
      assert.ok(grouped['L3-extension'].some((x) => x.name === 'voidia_ext_demo'))
    }

    const appended: Array<{ type: unknown; data: unknown }> = []
    const mutate = createOwnerMutate({
      authority: auth,
      dataRoot: data,
      currentSessionId: () => 's1',
      agents: {
        get: () => ({
          status: 'idle',
          session: { id: 's1', append: (evOrType: unknown, data?: unknown) => { appended.push({ type: evOrType, data }) } },
        }),
      },
    })
    const modeRes = await mutate({ type: 'owner/mutate', id: 'm1', op: 'policy.mode', args: { mode: 'plan' } })
    assert.equal(modeRes.ok, true, JSON.stringify(modeRes))
    assert.deepEqual(appended[0]?.type, 'policyMode')
    assert.deepEqual(appended[0]?.data, { scope: 'readonly', approval: 'balanced', persist: true })

    const hostFull = await mutate({ type: 'owner/mutate', id: 'm2', op: 'policy.mode', args: { mode: 'host-full', approval: 'balanced' } })
    assert.equal(hostFull.ok, true, JSON.stringify(hostFull))
    assert.deepEqual(appended[1]?.data, { scope: 'full-host', approval: 'balanced', persist: false })

    const badGrant = await mutate({ type: 'owner/mutate', id: 'm3', op: 'grant.issue', args: { capability: 'exec:host-shell' } })
    assert.equal(badGrant.ok, false)
    if (!badGrant.ok) assert.equal(badGrant.error.code, 'bad-request')

    const goodGrant = await mutate({ type: 'owner/mutate', id: 'm4', op: 'grant.issue', args: { capability: 'net:another.example', ttlMs: 60000 } })
    assert.equal(goodGrant.ok, true, JSON.stringify(goodGrant))
    const issuedId = (goodGrant.ok ? goodGrant.data as { grantId: string } : { grantId: '' }).grantId
    assert.ok(issuedId.startsWith('grant-'))
    const revoke = await mutate({ type: 'owner/mutate', id: 'm5', op: 'grant.revoke', args: { grantId: issuedId } })
    assert.equal(revoke.ok, true, JSON.stringify(revoke))
    assert.equal(auth.activeGrants().some((g) => g.grantId === issuedId), false)

    const permRes = await mutate({
      type: 'owner/mutate', id: 'm6', op: 'permissions.update',
      args: { permissions: { net: { allowPublicReadInAuto: true } }, tools: { surface: 'lean' } },
    })
    assert.equal(permRes.ok, true, JSON.stringify(permRes))
    if (permRes.ok) {
      const d = permRes.data as { needsRestart: boolean; configPath: string }
      assert.equal(d.needsRestart, true)
      const parsed = JSON.parse(readFileSync(d.configPath, 'utf8')) as { permissions: { net: { allowPublicReadInAuto: boolean } }; tools: { surface: string } }
      assert.equal(parsed.permissions.net.allowPublicReadInAuto, true)
      assert.equal(parsed.tools.surface, 'lean')
    }
    const badPerm = await mutate({ type: 'owner/mutate', id: 'm7', op: 'permissions.update', args: { permissions: { bogus: true } } })
    assert.equal(badPerm.ok, false)
  } finally {
    auth.close()
    t.cleanup()
  }
})

test('P1-D 原生宿主：父会话只读 → 子会话继承 readonly 且工具面裁剪为只读', { timeout: 120000 }, async () => {
  const t = makeTmp('voidia-p1d-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const app = await startRuntime({
    dataRoot, workspace: ws, mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  try {
    const agents = app.ctx.get('agents') as {
      create(o: unknown): Promise<{ agent: { session: { id: string; append(t: string, d: unknown): void } }; dispose(): Promise<void> }>
    }
    const parent = await agents.create({
      sessionId: 'p-plan',
      meta: { cwd: ws },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    })
    parent.agent.session.append('policyMode', { scope: 'readonly', approval: 'balanced', persist: true })
    assert.equal(app.policyStore.snapshot('p-plan').scope, 'readonly')
    assert.equal(app.policyStore.snapshot('p-plan').approval, 'balanced')

    const child = await agents.create({
      sessionId: 'subtask-plan-child',
      meta: { cwd: ws, origin: 'subagent', parentSession: 'p-plan', delegationDepth: 1, context: 'researcher' },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    })
    const snap = app.policyStore.snapshot('subtask-plan-child')
    assert.equal(snap.scope, 'readonly', '子会话必须继承父会话 readonly')
    const tools = app.ctx.get('tools') as { resolve(ctx: unknown): Promise<{ names: Set<string> }> }
    const resolved = await tools.resolve({ agent: { session: { id: 'subtask-plan-child' } } })
    assert.equal(resolved.names.has('write'), false, '只读子会话不得暴露 write')
    assert.equal(resolved.names.has('apply_patch'), false, '只读子会话不得暴露 apply_patch')
    assert.equal(resolved.names.has('pwsh'), false, '只读子会话不得暴露 pwsh')
    assert.equal(resolved.names.has('read'), true, '只读工具保留')
    await child.dispose()
    await parent.dispose()
  } finally {
    await app.dispose()
    t.cleanup()
  }
})

test('P1-F 草案只读/分支只读叠压进入策略快照，并随子会话继承', { timeout: 120000 }, async () => {
  const t = makeTmp('voidia-p1f-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const app = await startRuntime({
    dataRoot, workspace: ws, mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  try {
    // 草案只读锁提供方由 Owner v2 生产接线注入；这里直接验证宿主快照接线。
    app.setDraftReadonlyProvider?.((sid, branch) => sid === 'p-draft' && branch === 'main')
    const agents = app.ctx.get('agents') as {
      create(o: unknown): Promise<{ agent: { session: { id: string } }; dispose(): Promise<void> }>
    }
    const parent = await agents.create({
      sessionId: 'p-draft',
      meta: { cwd: ws },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    })
    app.authority.registerPrimarySession('p-draft')
    const parentSnap = app.policyStore.snapshot('p-draft')
    assert.ok((parentSnap.readonlyLayers ?? []).includes('draft-readonly'), '父会话快照应含 draft-readonly 叠压层')
    const writeDenied = app.authority.guard({
      sessionId: 'p-draft', callId: 'c-draft-write', tool: 'write',
      capabilities: [cap.fsWrite(join(ws, 'x.txt'))],
    })
    assert.match(String(writeDenied), /\[draft-readonly\]/, '草案锁下工作区写必须被 PolicyEngine 硬拒')
    const extDenied = app.authority.guard({
      sessionId: 'p-draft', callId: 'c-draft-ext', tool: 'voidia_ext_add_one',
      capabilities: [cap.tool('voidia_ext_add_one')],
    })
    assert.match(String(extDenied), /\[draft-readonly\]/, '草案锁下 R2 扩展也必须硬拒')
    const readAllowed = app.authority.guard({
      sessionId: 'p-draft', callId: 'c-draft-read', tool: 'read',
      capabilities: [cap.fsRead(join(ws, 'x.txt'))],
    })
    assert.equal(readAllowed, undefined, '只读叠压仍允许 R0 读取')

    const child = await agents.create({
      sessionId: 'subtask-draft-child',
      meta: { cwd: ws, origin: 'subagent', parentSession: 'p-draft', delegationDepth: 1, context: 'researcher' },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    })
    const childSnap = app.policyStore.snapshot('subtask-draft-child')
    assert.ok((childSnap.readonlyLayers ?? []).includes('draft-readonly'), '子会话必须继承父会话草案只读叠压层')
    const tools = app.ctx.get('tools') as { resolve(ctx: unknown): Promise<{ names: Set<string> }> }
    const resolved = await tools.resolve({ agent: { session: { id: 'subtask-draft-child' } } })
    assert.equal(resolved.names.has('write'), false, '草案只读子会话不得暴露 write')
    assert.equal(resolved.names.has('pwsh'), false, '草案只读子会话不得暴露 pwsh')
    assert.equal(resolved.names.has('read'), true, '只读工具保留')
    await child.dispose()
    await parent.dispose()
  } finally {
    await app.dispose()
    t.cleanup()
  }
})

test('P1-G tools.surface 配置驱动工具面档位（lean=thin / guided=adaptive）', { timeout: 180000 }, async () => {
  const prior = process.env.VOIDIA_TOOL_PROFILE
  delete process.env.VOIDIA_TOOL_PROFILE
  const runSurface = async (surface: 'lean' | 'guided'): Promise<boolean> => {
    const t = makeTmp('voidia-p1g-')
    const dataRoot = join(t.dir, 'data')
    const ws = join(t.dir, 'ws')
    mkdirSync(dataRoot, { recursive: true })
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(dataRoot, 'voidia.config.json'), JSON.stringify({ tools: { surface } }), 'utf8')
    const app = await startRuntime({
      dataRoot, workspace: ws, mode: 'normal',
      patches: [{ id: 'llm-deepseek', disabled: true }],
    })
    try {
      assert.equal(app.resolvedConfig.config.tools.surface, surface)
      const agents = app.ctx.get('agents') as {
        create(o: unknown): Promise<{ dispose(): Promise<void> }>
      }
      await agents.create({
        sessionId: 's-surface',
        meta: { cwd: ws },
        agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
      })
      const draft = app.ledger.create(OWNER, { title: 'P1G', objective: 'surface', acceptance: { kind: 'owner-confirm' } })
      const active = app.ledger.activate(OWNER, { id: draft.id, revision: draft.revision })
      app.ledger.bindSession(OWNER, { id: active.id, revision: active.revision }, 's-surface')
      const tools = app.ctx.get('tools') as { resolve(ctx: unknown): Promise<{ names: Set<string> }> }
      const resolved = await tools.resolve({ agent: { session: { id: 's-surface' } } })
      return resolved.names.has('voidia_task_note')
    } finally {
      await app.dispose()
      t.cleanup()
    }
  }
  try {
    assert.equal(await runSurface('lean'), false, 'lean 档（thin）应隐藏 voidia_task_note')
    assert.equal(await runSurface('guided'), true, 'guided 档应保留 voidia_task_note')
  } finally {
    if (prior === undefined) delete process.env.VOIDIA_TOOL_PROFILE
    else process.env.VOIDIA_TOOL_PROFILE = prior
  }
})

test('P1-E voidia-config permissions/tools 解析与 VOIDIA_NET_ALLOW envOverrides', () => {
  const cfg = parseVoidiaConfig({
    permissions: { defaultMode: 'auto', net: { allowPublicReadInAuto: true, allowHosts: ['a.example'] }, rules: [] },
    tools: { surface: 'lean', disabledGroups: ['kb'], computerUse: { enabled: true } },
  })
  assert.equal(cfg.permissions.defaultMode, 'auto')
  assert.deepEqual(cfg.permissions.net.allowHosts, ['a.example'])
  assert.equal(cfg.permissions.net.allowPublicReadInAuto, true)
  assert.equal(cfg.tools.surface, 'lean')
  assert.deepEqual(cfg.tools.disabledGroups, ['kb'])
  assert.deepEqual(cfg.plugins.disabled, ['kb'], '旧 plugins.disabled 视图与 tools.disabledGroups 同源')
  assert.equal(cfg.tools.computerUse.enabled, true)
  assert.equal(cfg.computerUse.enabled, true)

  assert.throws(() => parseVoidiaConfig({ permissions: { net: { allowHosts: 123 } } }), /permissions\.net\.allowHosts/)
  assert.throws(() => parseVoidiaConfig({ permissions: { defaultMode: 'yolo' } }), /permissions\.defaultMode/)

  const tmp = makeTmp('voidia-p1e-')
  try {
    const loaded = loadVoidiaConfig({
      env: { VOIDIA_NET_ALLOW: 'a.example, b.example' },
      dataRoot: join(tmp.dir, 'nonexistent-data'),
    })
    assert.deepEqual(loaded.config.permissions.net.allowHosts, ['a.example', 'b.example'])
    assert.ok(loaded.envOverrides.includes('VOIDIA_NET_ALLOW'))
  } finally {
    tmp.cleanup()
  }
})
