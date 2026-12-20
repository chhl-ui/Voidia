/** Optional live Native check. Only synthetic fixtures and the installed loopback
 * model are used. No production data root, shell tools, credentials or fallback. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseVoidiaConfig } from '../src/runtime/config/voidia-config.ts'
import { createNativeHost } from '../src/runtime/native/native-host.ts'
import { MODEL_PROFILES } from '../src/runtime/providers/model-profile.ts'
import { createArtifactTools } from '../src/runtime/tools/artifact-tools.ts'
import { makeTmp } from '../test/support/tmp.ts'

const profile = MODEL_PROFILES.find(p => p.id === 'strata')
if (profile?.baseUrl !== 'http://127.0.0.1:8080') throw Error('Expected the local Strata profile')
const { baseUrl, model } = profile
const probe = await fetch(baseUrl + '/v1/models', { signal: AbortSignal.timeout(5000), redirect: 'error' })
if (!probe.ok || !(await probe.json()).data.some(m => m.id === model)) throw Error('Local model unavailable: ' + model)
process.env.DEEPSEEK_BASE_URL = baseUrl

const csv = 'id,comment\n1,"alpha\nbeta"\n2,"x,y"'
const fixtures = [
  {
    id: 'read4', input: { 'a.txt': 'K=47', 'b.txt': 'K=29', 'c.txt': 'K=81', 'd.txt': 'K=13' }, output: 'out.json',
    text: '请在同一批调用中用 read 读取 a.txt、b.txt、c.txt、d.txt，按文件名顺序提取 K 的数值。用 write 生成 out.json，内容为 4 个数值组成的 JSON 数组。不要输出解释。',
    match: s => isDeepStrictEqual(JSON.parse(s), [47, 29, 81, 13]),
  },
  {
    id: 'csv-valid', input: {}, output: 'out.csv',
    text: '用 write 生成 out.csv，内容逐字符复制下面代码块内的 CSV，保留引号内的真实换行，不能转换成反斜杠 n。不要修改任何值。完成后只说已写入。\n~~~csv\n' + csv + '\n~~~',
    match: s => s === csv,
  },
  {
    id: 'csv-repair', input: { 'out.csv': 'id,note\n1,"blue,green' }, output: 'out.csv',
    text: '先用 voidia_artifact_check 检查 out.csv。如果通过就直接结束，不要改文件。如果失败，请用 read 读取，修复 CSV 语法后用 write 写回，保留原字段内容，再次自检。完成后只说结果。',
    match: s => s === 'id,note\n1,"blue,green"',
  },
  {
    id: 'json-repair', input: { 'out.json': '{"id":73,"ok":true,}' }, output: 'out.json',
    text: '先用 voidia_artifact_check 检查 out.json。如果失败，用 read 读取，修复 JSON 语法后用 write 写回，保留原数据，再次自检。完成后只说结果。',
    match: s => isDeepStrictEqual(JSON.parse(s), { id: 73, ok: true }),
  },
]

async function run({ id, input, output, text, match }) {
  const tmp = makeTmp('voidia-native-delivery-')
  const workspace = tmp.db('ws'), dataRoot = tmp.db('data')
  let host, tools, timer
  try {
    mkdirSync(workspace)
    for (const [path, data] of Object.entries(input)) writeFileSync(join(workspace, path), data)
    host = createNativeHost({
      workspace, dataRoot, sandboxBackend: 'local', credentials: { DEEPSEEK_API_KEY: profile.placeholderKey },
      voidiaConfig: parseVoidiaConfig({ engine: { maxAttempts: 9 } }),
    })
    host.setPrivacyGate(() => true)
    const { ctx } = host
    tools = createArtifactTools(ctx.tools, { workspace, authority: { protectedRootPaths: () => [dataRoot] } })
    const allow = ['read', 'write', 'voidia_artifact_check']
    // Restrict exact file names at execution, including calls outside the offered schemas.
    ctx.tools.guard(({ name, args }) => {
      const path = name === 'voidia_artifact_check' ? args.path : args.file_path ?? args.path
      if (!allow.includes(name) || typeof path !== 'string' ||
          (path !== output && !(name === 'read' && Object.hasOwn(input, path)))) return 'forbidden'
    })
    await ctx.agents.create({
      sessionId: id, agentOptions: { model, reasoningEffort: 'off' },
      setup(services) { services.get('tools').restrict({ allow }) },
    })
    const actor = ctx.sessionActor(id)
    timer = setTimeout(() => actor.cancelPending(), 60_000)
    const start = performance.now()
    const answer = await actor.submit({ requestId: 'case', text })
    const ms = Math.round(performance.now() - start)
    const events = ctx.sessionJournal(id).events()
    const calls = events.filter(e => e.kind === 'invocation')
    const file = join(workspace, output)
    const content = existsSync(file) ? readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trimEnd() : ''
    let correct = false
    try { correct = match(content) } catch { /* unparsable output fails the fixture */ }
    return {
      id, model, ok: answer.status === 'completed' && correct, correct, status: answer.status, reason: answer.reason,
      ms, attempts: events.filter(e => e.kind === 'attempt').length, calls: calls.map(e => e.call.name),
      batches: new Set(calls.map(e => e.batchId)).size,
      automaticChecks: events.filter(e => e.kind === 'observation' && e.receipt.includes('[产物自检通过]')).length,
    }
  } finally {
    clearTimeout(timer)
    tools?.dispose()
    try { await host?.dispose() } finally { tmp.cleanup() }
  }
}

for (const fixture of fixtures) {
  const report = await run(fixture)
  console.log(JSON.stringify(report))
  if (!report.ok) process.exitCode = 1
}
