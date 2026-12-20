/** R3 · thin boot wiring: the actual model request carries only the relevant active Zemax skill. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmp } from '../support/tmp.ts'
import { SkillStore, type SkillActor, type SkillId, type SkillProposal } from '../../src/skills/index.ts'
import { startRuntime } from '../../src/runtime/start.ts'
import { runChat } from '../../src/cli/chat.ts'
import type { RuntimeContext as Context } from '../../src/runtime/boot/host-seam.ts'
import { scriptedLlmPlugin } from '../support/scripted-llm.ts'
import type { NativeLlmRequest } from '../../src/runtime/native/actor-session.ts'

const OWNER: SkillActor = { kind: 'owner' }
const ACTIVE_MARKER = 'R3-ACTIVE-ZEMAX-STEP-6f2a'
const CANDIDATE_MARKER = 'R3-CANDIDATE-ZEMAX-ONLY-91bd'
const RETIRED_MARKER = 'R3-RETIRED-ZEMAX-ONLY-4c07'
const UNRELATED_MARKER = 'R3-UNRELATED-ONLY-d8e1'

function adopt(store: SkillStore, input: SkillProposal): SkillId {
  const id = store.propose(OWNER, input)
  const first = store.get(id)!
  const evaluated = store.evaluate(OWNER, { id, revision: first.revision }, { verdict: 'adopt', basis: 'R3 boot wiring fixture' })
  store.adopt(OWNER, { id, revision: evaluated.revision })
  return id
}

test('R3 boot: thin 实际模型请求只含相关 active 技能，candidate/retired/无关技能不进入，且 zemax_readonly 可见', { timeout: 180000 }, async () => {
  const t = makeTmp('voidia-zemax-r3-boot-')
  const data = join(t.dir, 'data'), ws = join(t.dir, 'ws'), trusted = join(t.dir, 'trusted')
  for (const d of [data, ws, trusted]) mkdirSync(d, { recursive: true })
  const store = SkillStore.open(join(data, 'skills.sqlite'))
  try {
    adopt(store, {
      title: '用受限 Zemax 接口读取镜头第一阶光学量',
      trigger: '用 Zemax / OpticStudio 读取 .zmx 镜头，需要 EFL 与 F/#',
      steps: [`${ACTIVE_MARKER}: 只调用 zemax_readonly 的 status/first_order/release，不写路径、脚本或命令`],
      pitfalls: ['缺少授权或工具时停止，不回退到本地 CLI'],
    })
    const candidateId = store.propose(OWNER, {
      title: `${CANDIDATE_MARKER} 用 Zemax 读取镜头`,
      trigger: '用 Zemax / OpticStudio 读取 .zmx 镜头 EFL',
      steps: ['这是尚未采用的候选做法，不应进入 thin 请求'],
    })
    const cand = store.get(candidateId)!
    store.evaluate(OWNER, { id: candidateId, revision: cand.revision }, { verdict: 'needs-work', basis: 'candidate must stay out of thin requests' })
    const retiredId = adopt(store, {
      title: '旧版 Zemax CLI 直调',
      trigger: '用 Zemax / OpticStudio 读取 .zmx 镜头 EFL',
      steps: [`${RETIRED_MARKER}: 旧版直连命令`],
    })
    const latest = store.get(retiredId)!
    store.retire(OWNER, { id: retiredId, revision: latest.revision }, 'replaced by restricted bridge')
    adopt(store, {
      title: 'Markdown 排版检查',
      trigger: '检查文档标题层级和段落格式',
      steps: [`${UNRELATED_MARKER}: 与光学无关`],
    })
  } finally { store.close() }

  for (const f of ['python.exe', 'cli.py', 'probe.py']) writeFileSync(join(trusted, f), f, 'utf8')
  const lens = join(trusted, 'lens.zmx')
  writeFileSync(lens, 'LENS', 'utf8')
  writeFileSync(join(data, 'zemax-readonly.config.json'), JSON.stringify({
    version: 1, enabled: true, pythonExe: join(trusted, 'python.exe'), cliPath: join(trusted, 'cli.py'),
    probeScript: join(trusted, 'probe.py'), sourceLens: lens,
    cliSha256: createHash('sha256').update('cli.py').digest('hex'),
    probeSha256: createHash('sha256').update('probe.py').digest('hex'),
    lensSha256: createHash('sha256').update('LENS').digest('hex'), idleTimeoutSec: 300,
  }), 'utf8')

  const saved = {
    tier: process.env.VOIDIA_HARNESS_TIER,
    profile: process.env.VOIDIA_TOOL_PROFILE,
    skillsDb: process.env.VOIDIA_SKILLS_DB,
  }
  process.env.VOIDIA_HARNESS_TIER = 'thin'
  delete process.env.VOIDIA_TOOL_PROFILE
  delete process.env.VOIDIA_SKILLS_DB
  let app: Awaited<ReturnType<typeof startRuntime>> | undefined
  try {
    app = await startRuntime({ dataRoot: data, workspace: ws, mode: 'normal', patches: [{ id: 'llm-deepseek', disabled: true }] })
    assert.equal(app.toolNames.includes('zemax_readonly'), true)
    const requests: NativeLlmRequest[] = []
    // Under the full parallel suite a background auxiliary model call can run
    // before the main chat request. Keep a few scripted replies and select the
    // request that actually carries the user's optical task.
    scriptedLlmPlugin([{ text: 'done' }, { text: 'done' }, { text: 'done' }], 'r3', (req) => requests.push(req)).apply(app.ctx as Context)
    const printed: string[] = []
    await runChat({
      ctx: app.ctx as Context,
      lines: (async function* () { yield '请用 Zemax/OpticStudio 读取 .zmx 镜头，给出 EFL 与 F/#'; yield '/exit' })(),
      out: (s) => printed.push(s), cwd: ws, dataRoot: data, ledger: app.ledger,
      authority: app.authority, approvalBridge: app.approvalBridge,
    })
    assert.ok(requests.length > 0, '必须捕获到真实模型请求')
    const first = requests.find((r) => JSON.stringify(r.messages).includes('请用 Zemax/OpticStudio'))
    assert.ok(first !== undefined, '必须捕获到承载用户光学任务的主模型请求')
    const text = `${first.system ?? ''}\n${JSON.stringify(first.messages)}\n${JSON.stringify(first.tools ?? [])}`
    assert.ok(text.includes(ACTIVE_MARKER), `相关 active 技能正文必须进入实际请求; purposes=${requests.map((r) => r.purpose ?? '?').join(',')}`)
    assert.equal(text.includes(CANDIDATE_MARKER), false, 'candidate 不得进入 thin 实际请求')
    assert.equal(text.includes(RETIRED_MARKER), false, 'retired 不得进入 thin 实际请求')
    assert.equal(text.includes(UNRELATED_MARKER), false, '无关技能不得进入 thin 实际请求')
    assert.ok(JSON.stringify(first.tools ?? []).includes('zemax_readonly'), '受限入口必须在 thin 请求工具面中可见')
    assert.equal(JSON.stringify(first.tools ?? []).includes('voidia_skill_list'), false, 'thin 仍隐藏技能管理工具')
  } finally {
    await app?.dispose()
    if (saved.tier === undefined) delete process.env.VOIDIA_HARNESS_TIER; else process.env.VOIDIA_HARNESS_TIER = saved.tier
    if (saved.profile === undefined) delete process.env.VOIDIA_TOOL_PROFILE; else process.env.VOIDIA_TOOL_PROFILE = saved.profile
    if (saved.skillsDb === undefined) delete process.env.VOIDIA_SKILLS_DB; else process.env.VOIDIA_SKILLS_DB = saved.skillsDb
    t.cleanup()
  }
})
