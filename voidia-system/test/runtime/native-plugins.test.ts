import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseVoidiaConfig } from '../../src/runtime/config/voidia-config.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { createOwnerMutate } from '../../src/runtime/owner/owner-mutate.ts'
import type { L3PluginView } from '../../src/runtime/guards/l3-plugin-factory.ts'
import { approveL3PluginAsset, disableL3PluginAsset, runL3PluginFactory } from '../../src/runtime/guards/l3-plugin-factory.ts'
import { cap } from '../../src/authority/index.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { makeTmp } from '../support/tmp.ts'

function fixture() {
  const t = makeTmp('voidia-plugin-')
  const workspace = join(t.dir, 'workspace')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(workspace)
  mkdirSync(join(dataRoot, 'secrets'), { recursive: true })
  writeFileSync(join(dataRoot, 'secrets', 'firecrawl.key'), 'test-key')
  const config = join(dataRoot, 'prts.config.json')
  const boot = () => startRuntime({
    dataRoot, workspace, mode: 'normal',
    aclOps: { ensureWO: async () => 'skipped', prematerializeLocal: () => 'skipped', protectLocal: async () => 'skipped' },
  })
  return { ...t, boot, config, dataRoot }
}

test('原生插件只允许关闭已登记的可选工具，坏配置在创建数据库之前报出位置和名称', async () => {
  const t = fixture()
  try {
    assert.deepEqual(parseVoidiaConfig({}).plugins.disabled, [])
    await assert.rejects(async () => {
      const app = await startRuntime({ workspace: join(t.dir, 'workspace'), dataRoot: t.dataRoot, mode: 'read-only' })
      await app.dispose()
    }, /read-only/)
    assert.equal(existsSync(join(t.dataRoot, 'core.sqlite')), false)
    for (const bad of ['ledger', 'authority', 'constructor', 'typo']) {
      writeFileSync(t.config, JSON.stringify({ plugins: { disabled: [bad] } }))
      await assert.rejects(t.boot(), new RegExp('plugins.disabled.*' + bad))
      assert.equal(existsSync(join(t.dataRoot, 'core.sqlite')), false)
    }
    assert.throws(() => parseVoidiaConfig({ plugins: { disabled: ['kb', 'kb'] } }), /duplicate.*kb/)
    assert.throws(() => parseVoidiaConfig({ plugins: { disabled: 'kb' } }), /plugins.disabled/)
  } finally { t.cleanup() }
})

test('V1-01 逐一停用内置插件，保留其他工具与核心，注册表和回执一致', async () => {
  const t = fixture()
  const warnings: string[] = []
  const warn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    const app = await t.boot()
    const names = [...app.toolNames]
    const plugins = await (async () => {
      try { return app.plugins.snapshot() } finally { await app.dispose() }
    })()
    assert.equal(names.filter(n => n.startsWith('voidia_')).length, 45)
    assert.ok(plugins.length >= 8)
    for (const plugin of plugins) {
      assert.equal(plugin.state, 'active', plugin.id)
      assert.ok(plugin.tools.length > 0)
      writeFileSync(t.config, JSON.stringify({ plugins: { disabled: [plugin.id] } }))
      const next = await t.boot()
      try {
        assert.deepEqual(next.toolNames, names.filter(n => !plugin.tools.includes(n)))
        const tools = next.ctx.get('tools') as { list(): string[] }
        assert.deepEqual(tools.list().filter(n => n.startsWith('voidia_')).sort(), [...next.toolNames].filter(n => n.startsWith('voidia_')).sort())
        assert.equal(next.plugins.snapshot().find(p => p.id === plugin.id)?.state, 'disabled')
        assert.ok(warnings.some(w => w.includes(plugin.id) && w.includes('禁用')))
      } finally { await next.dispose() }
    }
  } finally { console.warn = warn; t.cleanup() }
})

test('所有者可预览、撤销并持久化重启后的变更，保留配置文件内的其他字段', async () => {
  const t = fixture()
  writeFileSync(t.config, JSON.stringify({ model: { profile: 'legacy', contextWindow: 8192 } }))
  try {
    const app = await t.boot()
    try {
      const deps = { sessionsRoot: t.dir, plugins: app.plugins, currentSessionId: () => 'owner' }
      const query = createOwnerQuery(deps)
      const mutate = createOwnerMutate(deps)
      const toggle = (pluginId: string, enabled: unknown) => mutate({
        type: 'owner/mutate', id: 'test', op: 'plugins.toggle', args: { pluginId, enabled },
      })
      assert.equal((await toggle('kb', 'false')).ok, false)
      assert.equal((await toggle('ledger', false)).ok, false)
      assert.equal((await toggle('kb', false)).ok, true)
      const response = await query({ type: 'query', id: 'test', what: 'plugins' })
      assert.ok(response.ok)
      const kb = (response.data as { builtins: ReturnType<typeof app.plugins.snapshot> }).builtins.find(p => p.id === 'kb')
      assert.equal(kb?.state, 'active')
      assert.equal(kb?.enabledNextBoot, false)
      assert.equal((await toggle('kb', true)).ok, true)
      assert.equal(app.plugins.snapshot().find(p => p.id === 'kb')?.enabledNextBoot, true)
      assert.equal((await toggle('kb', false)).ok, true)
      assert.deepEqual(JSON.parse(readFileSync(t.config, 'utf8')), {
        model: { profile: 'legacy', contextWindow: 8192 }, plugins: { disabled: ['kb'] },
      })
    } finally { await app.dispose() }
    const app2 = await t.boot()
    try {
      assert.equal(app2.toolNames.includes('voidia_kb_search'), false)
      writeFileSync(t.config, '{broken')
      assert.throws(() => app2.plugins.toggle('kb', true))
      assert.equal(readFileSync(t.config, 'utf8'), '{broken')
    } finally { await app2.dispose() }
  } finally { t.cleanup() }
})

test('无既有配置时插件开关兜底写回 voidia.config.json（不新建 prts.config.json）', async () => {
  const t = fixture()
  const app = await t.boot()
  try {
    assert.equal(existsSync(t.config), false)
    const status = app.plugins.toggle('kb', false)
    assert.equal(status.enabledNextBoot, false)
    const primary = join(t.dataRoot, 'voidia.config.json')
    assert.equal(existsSync(primary), true, '兜底路径应写入 voidia.config.json')
    assert.equal(existsSync(t.config), false, '不得回退创建 prts.config.json')
    assert.deepEqual(JSON.parse(readFileSync(primary, 'utf8')), { plugins: { disabled: ['kb'] } })
  } finally { await app.dispose(); t.cleanup() }
})

function bundle(id = 'add-one') {
  const toolName = 'voidia_ext_add_one'
  return {
    manifestJson: JSON.stringify({
      apiVersion: '1.0.0', id, name: id, version: '1.0.0', description: '加一',
      entryPoint: 'index.ts', toolName, capabilities: ['compute'],
    }),
    indexTs: `export function createPluginTool() {
      return { name: '${toolName}', description: '加一',
        parameters: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] },
        execute: ({x}) => ({ value: x + 1, pid: process.pid }) }
    }`,
    indexTestTs: `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPluginTool } from './index.ts'
test('加一', () => assert.equal(createPluginTool().execute({x: 1}).value, 2))`,
  }
}

test('插件工厂在独立临时沙箱内测试，拒绝未支持的 API、权限和错误入口', async () => {
  const t = fixture()
  const app = await t.boot()
  try {
    const secret = join(t.dataRoot, 'private.txt')
    writeFileSync(secret, 'private')
    const good = bundle()
    const bad = [
      { ...good, manifestJson: good.manifestJson.replace('1.0.0', '2.0.0') },
      { ...good, manifestJson: good.manifestJson.replace('compute', 'fs.write:workspace') },
      { ...good, indexTs: good.indexTs.replace('voidia_ext_add_one', 'voidia_ext_invalid') },
      { ...good, indexTestTs: '' },
      { ...good, indexTs: good.indexTs.replace("{ type: 'number' }", "{ type: 'invalid' }") },
    ]
    const draft = (code: typeof good) => runL3PluginFactory({
      dataRoot: t.dataRoot, metaAssets: app.metaAssets!,
      request: { pluginId: 'add-one', title: '加一', specification: '加一', maxRepairRounds: 0 },
      generator: { model: 'fixture', generateBundle: async () => code },
    })
    for (const code of bad) assert.equal((await draft(code)).ok, false, JSON.stringify(code))
    const isolated = await draft({
      ...good,
      indexTestTs: good.indexTestTs + `\nimport { readFileSync } from 'node:fs'
test('无法读取数据根', () => assert.throws(() => readFileSync(${JSON.stringify(secret)})))`,
    })
    assert.ok(isolated.ok, isolated.ok ? '' : isolated.error)
  } finally { await app.dispose(); t.cleanup() }
})

test('所有者导入示例，审查源码后批准，重启加载，停用后立即注销', async () => {
  const t = fixture()
  let app = await t.boot()
  try {
    const deps = () => ({ dataRoot: t.dataRoot, sessionsRoot: t.dir, metaAssets: app.metaAssets,
      plugins: app.plugins, currentSessionId: () => 'primary' })
    const query = async () => {
      const result = await createOwnerQuery(deps())({ type: 'query', id: 'q', what: 'plugins' })
      assert.ok(result.ok)
      return (result.data as { managed: { pending: L3PluginView[]; active: L3PluginView[]; retired: L3PluginView[] } }).managed
    }
    const mutate = (op: 'plugins.stage' | 'l3.approve' | 'l3.disable', args: Record<string, unknown>) =>
      createOwnerMutate(deps())({ type: 'owner/mutate', op, args, id: 'test' })
    const sample = JSON.parse(readFileSync(new URL('../../examples/mean.plugin.json', import.meta.url), 'utf8'))
    const stage = await mutate('plugins.stage', sample)
    assert.ok(stage.ok, JSON.stringify(stage))
    const { pending: [view] } = await query()
    assert.equal(view.sourcePreview, sample.indexTs)
    assert.equal(view.apiVersion, '1.0.0')
    assert.equal(view.version, '1.0.0')
    assert.equal(view.state, 'pending')
    const bypass = await createOwnerMutate(deps())({
      type: 'owner/mutate', op: 'asset.approve', id: 'generic', args: { assetId: view.assetId },
    })
    assert.equal(bypass.ok, false, '通用资产审批不能绕过插件复核与安装')
    const approve = await mutate('l3.approve', { assetId: view.assetId, expectedRevision: view.revision })
    assert.ok(approve.ok)
    assert.equal((await query()).active[0].state, 'restart')
    const update = { ...sample, manifest: { ...sample.manifest, version: '1.1.0' } }
    assert.ok((await mutate('plugins.stage', update)).ok)
    const second = (await query()).pending[0]
    assert.equal(second.version, '1.1.0')
    assert.notEqual(second.codeSha256, view.codeSha256)
    assert.equal((await mutate('l3.approve', { assetId: second.assetId, expectedRevision: second.revision })).ok, false)
    assert.ok((await mutate('l3.disable', { assetId: second.assetId, expectedRevision: second.revision })).ok)
    assert.equal((await query()).active[0].version, '1.0.0')
    await app.dispose()
    app = await t.boot()
    const active = (await query()).active[0]
    assert.equal(active.state, 'loaded')
    const tools = app.ctx.get('tools') as { list(): string[] }
    assert.ok(tools.list().includes(view.toolName))
    const disable = await mutate('l3.disable', { assetId: view.assetId, expectedRevision: active.revision })
    assert.ok(disable.ok)
    const history = (await query()).retired
    assert.deepEqual(history.map(row => row.version), ['1.0.0', '1.1.0'])
    assert.ok(history.every(row => row.state === 'retired' && row.sourcePreview === sample.indexTs))
    assert.ok(!tools.list().includes(view.toolName))
    assert.ok(!app.toolNames.includes(view.toolName))
    assert.ok(!app.pluginToolNames.includes(view.toolName))
    const old = history[0]
    assert.equal(old.testSource, sample.indexTestTs)
    const restored = await mutate('plugins.stage', { manifest: old.manifest, indexTs: old.sourcePreview, indexTestTs: old.testSource })
    assert.ok(restored.ok)
    const next = await query()
    assert.equal(next.pending[0].codeSha256, old.codeSha256)
    assert.notEqual(next.pending[0].assetId, old.assetId)
    assert.equal(next.active.length, 0)
    const testFile = join(t.dataRoot, 'plugins-staging', old.pluginId, old.codeSha256, 'index.test.ts')
    writeFileSync(testFile, 'unexpected test change')
    const changed = (await query()).pending[0]
    assert.equal(changed.state, 'blocked')
    assert.equal(changed.testSource, undefined)
    assert.equal((await mutate('l3.approve', { assetId: changed.assetId, expectedRevision: changed.revision })).ok, false)
  } finally { await app.dispose(); t.cleanup() }
})

test('新插件按哈希审批、重启注册、逐次守卫、隔离执行，冲突和篡改不能覆盖或调用', async () => {
  const t = fixture()
  let app = await t.boot()
  try {
    const draft = (id: string) => runL3PluginFactory({
      dataRoot: t.dataRoot, metaAssets: app.metaAssets!,
      request: { pluginId: id, title: id, specification: '加一', maxRepairRounds: 0 },
      generator: { model: 'fixture', generateBundle: async () => bundle(id) },
    })
    const result = await draft('add-one')
    assert.ok(result.ok, result.ok ? '' : result.error)
    const name = result.manifest.toolName
    const approval = { dataRoot: t.dataRoot, metaAssets: app.metaAssets!, assetId: result.asset.id }
    assert.throws(() => approveL3PluginAsset({ ...approval, expectedRevision: 0 }))
    assert.equal(existsSync(join(t.dataRoot, 'plugins', 'add-one')), false)
    const { managedDir } = approveL3PluginAsset(approval)
    const conflict = await draft('other-id')
    assert.ok(conflict.ok)
    assert.throws(() => approveL3PluginAsset({ ...approval, assetId: conflict.asset.id }), /conflict/)
    assert.ok(!app.toolNames.includes(name))
    await app.dispose()
    app = await t.boot()
    assert.deepEqual(app.pluginToolNames, [name])
    assert.ok(app.toolNames.includes(name))
    const tools = app.ctx.get('tools') as {
      resolve(context: unknown): Promise<{ names: Set<string> }>
      checkGuards(exec: unknown): string | undefined
      executeTool(session: unknown, agent: unknown, call: unknown, signal?: AbortSignal): Promise<{ content: string; isError: boolean }>
    }
    const id = 'primary-plugin'
    const cwd = join(t.dir, 'workspace')
    const session = { id, cwd, header: { cwd } }
    const agent = { session }
    const call = { callId: 'ext-1', name, arguments: { x: 41 } }
    app.authority.registerPrimarySession(id)
    app.authority.registerSessionRoots('worker', [cwd], id)
    assert.ok((await tools.resolve({ agent })).names.has(name))
    for (const sid of ['worker', 'voidia-clock-1', 'unregistered']) {
      assert.ok(!(await tools.resolve({ agent: { session: { id: sid } } })).names.has(name))
    }
    // Phase 1：已批准且跑在 AppContainer 的 L3 纯计算扩展在 standard 档按 R2 放行，不再逐次弹窗。
    assert.equal(tools.checkGuards({ ...call, agent }), undefined)
    app.authority.issueGrant({ subject: 'model', capability: cap.tool(name), expiresAt: null, sessionId: id })
    const run = () => tools.executeTool(session, agent, call)
    const res = await run()
    assert.equal(res.isError, false, res.content)
    const out = JSON.parse(res.content)
    assert.equal(out.value, 42)
    assert.notEqual(out.pid, process.pid)
    assert.ok(app.authority.isSessionTainted(id))
    const file = join(managedDir, 'index.ts')
    const source = readFileSync(file, 'utf8')
    writeFileSync(file, 'throw Error("never run")')
    assert.match((await run()).content, /sha256/)
    writeFileSync(file, source)
    disableL3PluginAsset({ ...approval, metaAssets: app.metaAssets! })
    const stopped = await run()
    assert.ok(stopped.isError)
    assert.match(stopped.content, /停用|disabled|unknown tool/)
  } finally { await app.dispose(); t.cleanup() }
})
