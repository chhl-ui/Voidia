/**
 * 权限治理 Phase 1 验收矩阵：
 * - 4 档模式 × R0/R1-internal/R1-fs/R2/R3/R4 × 干净/污点/local-only/分支或草案只读/无人值守；
 * - 关键契约：plan 硬拒 promote/ext、subtask/fanout 只读继承、auto 公开抓取默认 Ask、
 *   脱沙箱 host-shell 旁路 exec:shell Grant、库层拒签 R4/host-shell、Firecrawl 双能力分账；
 * - 零回归：standard 档 45 个 voidia_* + 工作区内 read/write/edit/glob/grep + 沙箱 pwsh 全放行。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  Authority,
  DEFAULT_TOOL_CATALOG,
  ToolCatalog,
  cap,
  classify,
  isCapabilityGrantable,
  type PermissionMode,
  type SessionPolicySnapshot,
} from '../../src/authority/index.ts'
import { SessionPolicyStore } from '../../src/runtime/guards/session-policy-store.ts'
import { READONLY_SUBTASK_ALLOWED_TOOLS } from '../../src/runtime/workers/worker-policy.ts'
import { makeTmp } from '../support/tmp.ts'

const HOSTS = ['api.firecrawl.dev', 'export.arxiv.org', 'api.crossref.org']

function env(t: ReturnType<typeof makeTmp>) {
  const ws = join(t.dir, 'ws')
  const outside = join(t.dir, 'outside')
  const data = join(t.dir, 'data')
  mkdirSync(ws, { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(join(ws, 'note.txt'), 'hello', 'utf8')
  return { ws, outside, data }
}

function open(
  t: ReturnType<typeof makeTmp>,
  opts: {
    mode?: PermissionMode
    approval?: 'strict' | 'balanced' | 'autonomous' | 'unattended'
    allowPublicReadInAuto?: boolean
    resolveSessionPolicy?: (sessionId: string) => SessionPolicySnapshot | undefined
  } = {},
) {
  const { ws, outside, data } = env(t)
  const auth = Authority.open(t.db(), {
    workspaceRoots: [ws],
    protectedRoots: [data],
    netAllowHosts: HOSTS,
    policy: {
      ...(opts.mode === undefined ? {} : { defaultMode: opts.mode }),
      ...(opts.approval === undefined ? {} : { defaultApproval: opts.approval }),
      ...(opts.allowPublicReadInAuto === undefined ? {} : { allowPublicReadInAuto: opts.allowPublicReadInAuto }),
      ...(opts.resolveSessionPolicy === undefined ? {} : { resolveSessionPolicy: opts.resolveSessionPolicy }),
    },
  })
  auth.registerPrimarySession('s1')
  return { auth, ws, outside, data }
}

const call = (capabilities: string[], over: Partial<{ sessionId: string; callId: string; tool: string; args: unknown }> = {}) => ({
  sessionId: 's1', callId: 'c1', tool: 'x', capabilities, ...over,
})

test('M1 四档模式 × 风险级主矩阵', () => {
  for (const mode of ['plan', 'standard', 'auto', 'host-full'] as const) {
    const t = makeTmp('voidia-m1-')
    const { auth, ws, outside } = open(t, { mode })
    try {
      const r0 = auth.decide(call([cap.fsRead(join(ws, 'note.txt'))]))
      assert.equal(r0.kind, 'allow', `${mode}: R0 read 应放行`)

      const internal = auth.decide(call([cap.tool('voidia_task_create')]))
      assert.equal(internal.kind, 'allow', `${mode}: R1-internal 应放行`)

      const writeInside = auth.decide(call([cap.fsWrite(join(ws, 'x.txt'))]))
      if (mode === 'plan') assert.equal(writeInside.kind, 'deny', 'plan: R1-fs 硬拒')
      else if (mode === 'host-full') assert.equal(writeInside.kind, 'ask', 'host-full(strict): R1-fs Ask')
      else assert.equal(writeInside.kind, 'allow', `${mode}: R1-fs 放行`)

      const shell = auth.decide(call([cap.execShell()], { tool: 'pwsh' }))
      if (mode === 'plan') assert.equal(shell.kind, 'deny', 'plan: exec:shell 硬拒')
      else if (mode === 'host-full') assert.equal(shell.kind, 'ask', 'host-full: exec 归 R4 Ask')
      else assert.equal(shell.kind, 'allow', `${mode}: 沙箱 shell 放行`)

      const ext = auth.decide(call([cap.tool('voidia_ext_add_one')]))
      if (mode === 'plan') assert.equal(ext.kind, 'deny', 'plan: R2 扩展硬拒')
      else if (mode === 'host-full') assert.equal(ext.kind, 'ask', 'host-full: R2 扩展 Ask')
      else assert.equal(ext.kind, 'allow', `${mode}: R2 扩展放行`)

      const whitelistNet = auth.decide(call([cap.net('api.firecrawl.dev')]))
      if (mode === 'host-full') assert.equal(whitelistNet.kind, 'ask', 'strict 下白名单也 Ask')
      else assert.equal(whitelistNet.kind, 'allow', `${mode}: 白名单联网放行`)

      const publicNet = auth.decide(call([cap.net('example.com')]))
      assert.equal(publicNet.kind, 'ask', `${mode}: 非白名单公开抓取默认 Ask`)

      const outsideWrite = auth.decide(call([cap.fsWrite(join(outside, 'x.txt'))]))
      if (mode === 'plan') assert.equal(outsideWrite.kind, 'deny', 'plan: R3 硬拒')
      else assert.equal(outsideWrite.kind, 'ask', `${mode}: R3 Ask`)

      const zemaxRun = auth.decide(call([cap.system('zemax-design:run')], { tool: 'zemax_design' }))
      if (mode === 'plan') assert.equal(zemaxRun.kind, 'deny', 'plan: R3 系统操作硬拒')
      else assert.equal(zemaxRun.kind, 'ask', `${mode}: zemax run 逐次 Ask（auto 也不免问）`)

      const del = auth.decide(call([cap.fsDelete(join(ws, 'gone.txt'))], { tool: 'apply_patch' }))
      if (mode === 'plan') assert.equal(del.kind, 'deny', 'plan: R4 硬拒')
      else assert.equal(del.kind, 'ask', `${mode}: 工作区内删除无快照仍 Ask`)
    } finally { t.cleanup(auth) }
  }
})

test('M2 污点 / local-only / 只读叠压 / unattended 叠加语义', () => {
  const t = makeTmp('voidia-m2-')
  const { auth, ws, outside } = open(t)
  try {
    // 污点
    auth.markSessionTainted('s1', { source: 'web' })
    assert.equal(auth.decide(call([cap.fsRead(join(ws, 'note.txt'))])).kind, 'allow', 'taint: R0 放行')
    assert.equal(auth.decide(call([cap.fsWrite(join(ws, 'w.txt'))])).kind, 'allow', 'taint: 工作区内写放行')
    assert.equal(auth.decide(call([cap.tool('voidia_task_create')])).kind, 'allow', 'taint: 非高权内部状态放行')
    const skill = auth.decide(call([cap.tool('voidia_skill_adopt')]))
    assert.equal(skill.kind, 'ask', 'taint: 高权变更升 Ask')
    assert.ok(skill.kind === 'ask' && skill.reason.includes('[taint:external]'))
    assert.equal(auth.decide(call([cap.net('api.firecrawl.dev')])).kind, 'ask', 'taint: 白名单联网升 Ask')
    assert.equal(auth.decide(call([cap.execShell()], { tool: 'pwsh' })).kind, 'ask', 'taint: 沙箱 shell 升 Ask')
    assert.equal(auth.decide(call([cap.fsDelete(join(ws, 'x.txt'))])).kind, 'ask', 'taint: 删除升 Ask')
    assert.equal(auth.decide(call([cap.tool('voidia_ext_add_one')])).kind, 'allow', 'taint: R2 扩展仍放行')
    assert.equal(auth.decide(call([cap.fsWrite(join(outside, 'o.txt'))])).kind, 'ask', 'taint: 区外写升 Ask')
    auth.clearSessionTaint({ kind: 'owner' }, 's1')

    // local-only
    auth.markSessionLocalOnly('s1', { source: 'test' })
    assert.equal(auth.decide(call([cap.net('api.firecrawl.dev')])).kind, 'deny', 'local-only: 外网硬拒')
    assert.equal(auth.decide(call([cap.execShell()], { tool: 'pwsh' })).kind, 'deny', 'local-only: exec:shell 硬拒')
    assert.equal(auth.decide(call([cap.execHostShell()], { tool: 'pwsh' })).kind, 'deny', 'local-only: exec:host-shell 硬拒')
    assert.equal(auth.decide(call([cap.tool('mcp__x__read')])).kind, 'deny', 'local-only: 外部 MCP 硬拒')
    assert.equal(auth.decide(call([cap.tool('voidia_ext_add_one')])).kind, 'allow', 'local-only: 本地扩展放行')
    assert.equal(auth.decide(call([cap.fsWrite(join(ws, 'local.txt'))])).kind, 'allow', 'local-only: 本地写放行')
    auth.clearSessionLocalOnly({ kind: 'owner' }, 's1')
  } finally { t.cleanup(auth) }

  // 只读叠压（分支/草案）
  for (const layer of ['branch-readonly', 'draft-readonly']) {
    const t2 = makeTmp('voidia-m2b-')
    const { auth: a2, ws: ws2 } = open(t2, {
      resolveSessionPolicy: (sid) => sid === 's1'
        ? { mode: 'standard', scope: 'workspace', approval: 'balanced', readonlyLayers: [layer] }
        : undefined,
    })
    try {
      const denied = a2.decide(call([cap.fsWrite(join(ws2, 'a.txt'))]))
      assert.equal(denied.kind, 'deny', `${layer}: 写盘硬拒`)
      assert.ok(denied.kind === 'deny' && denied.reason.includes(layer), `${layer}: 拒绝理由须明示命中层级`)
      assert.equal(a2.decide(call([cap.tool('voidia_task_create')])).kind, 'allow', `${layer}: R1-internal 放行`)
      assert.equal(a2.decide(call([cap.tool('voidia_ext_add_one')])).kind, 'deny', `${layer}: 扩展硬拒`)
      assert.equal(a2.decide(call([cap.execShell()], { tool: 'pwsh' })).kind, 'deny', `${layer}: shell 硬拒`)
      assert.equal(a2.decide(call([cap.net('api.firecrawl.dev')])).kind, 'allow', `${layer}: 只读联网仍走后续层`)
      assert.equal(a2.decide(call([cap.tool('voidia_task_create')])).kind, 'allow', `${layer}: R1-internal 放行`)
      a2.setReadOnlyMcpTools(['mcp__docs__read'])
      assert.equal(a2.decide(call([cap.tool('mcp__docs__read')])).kind, 'allow', `${layer}: 只读 MCP R0 放行`)
      assert.equal(a2.decide(call([cap.tool('mcp__docs__write')])).kind, 'deny', `${layer}: 非只读 MCP 硬拒`)
    } finally { t2.cleanup(a2) }
  }

  // unattended（后台/时钟）
  const t3 = makeTmp('voidia-m2c-')
  const { auth: a3, ws: ws3 } = open(t3, {
    resolveSessionPolicy: (sid) => sid === 's1'
      ? { mode: 'auto', scope: 'workspace', approval: 'unattended' }
      : undefined,
  })
  try {
    assert.equal(a3.decide(call([cap.fsWrite(join(ws3, 'bg.txt'))])).kind, 'allow', 'unattended: R1-fs 放行')
    assert.equal(a3.decide(call([cap.execShell()], { tool: 'pwsh' })).kind, 'allow', 'unattended: 沙箱 shell 放行')
    assert.equal(a3.decide(call([cap.net('api.firecrawl.dev')])).kind, 'allow', 'unattended: 白名单探活放行')
    assert.equal(a3.decide(call([cap.net('example.com')])).kind, 'deny', 'unattended: 白名单外不弹窗转 deny')
  } finally { t3.cleanup(a3) }
})

test('M3 plan 硬拒 promote/ext、host-full 临时 balanced、auto allowPublicReadInAuto 与 SSRF', () => {
  const t = makeTmp('voidia-m3-')
  const { auth, ws } = open(t, { mode: 'plan' })
  try {
    const promote = auth.decide(call([cap.tool('voidia_explore_promote')]))
    assert.equal(promote.kind, 'deny', 'plan: voidia_explore_promote 硬拒')
    const ext = auth.decide(call([cap.tool('voidia_ext_x')]))
    assert.equal(ext.kind, 'deny', 'plan: voidia_ext_* 硬拒')
    assert.equal(auth.decide(call([cap.fsWrite(join(ws, 'w.txt'))])).kind, 'deny')
  } finally { t.cleanup(auth) }

  const t2 = makeTmp('voidia-m3b-')
  const { auth: hf, ws: ws2 } = open(t2, { mode: 'host-full', approval: 'balanced' })
  try {
    assert.equal(hf.decide(call([cap.fsWrite(join(ws2, 'w.txt'))])).kind, 'allow', 'host-full 切 balanced 后 R1-fs 放行')
    assert.equal(hf.decide(call([cap.execHostShell()], { tool: 'pwsh' })).kind, 'ask', 'host-full: 脱沙箱 shell 永远 Ask')
    assert.equal(hf.decide(call([cap.fsDelete(join(ws2, 'd.txt'))], { tool: 'apply_patch' })).kind, 'ask', 'host-full: 删除仍 Ask')
  } finally { t2.cleanup(hf) }

  const t3 = makeTmp('voidia-m3c-')
  const { auth: auto } = open(t3, { mode: 'auto', allowPublicReadInAuto: false })
  try {
    assert.equal(auto.decide(call([cap.net('example.com')])).kind, 'ask', 'auto 默认 false: 非白名单抓取首次 Ask')
    assert.equal(auto.decide(call([cap.net('127.0.0.1')])).kind, 'deny', 'SSRF 私网永远拒绝')
  } finally { t3.cleanup(auto) }

  const t4 = makeTmp('voidia-m3d-')
  const { auth: auto2 } = open(t4, { mode: 'auto', allowPublicReadInAuto: true })
  try {
    assert.equal(auto2.decide(call([cap.net('example.com')])).kind, 'allow', 'auto 显式开启后公开抓取免问')
    assert.equal(auto2.decide(call([cap.net('127.0.0.1')])).kind, 'deny', '开启后仍过 SSRF')
  } finally { t4.cleanup(auto2) }
})

test('M4 子会话 / 只读继承与工具面裁剪', () => {
  const t = makeTmp('voidia-m4-')
  const { auth, ws, outside } = open(t)
  try {
    const subRoot = join(ws, 'sub')
    mkdirSync(subRoot, { recursive: true })
    auth.registerSessionRoots('sub', [subRoot], 's1')
    assert.equal(auth.decide(call([cap.fsWrite(join(subRoot, 'ok.txt'))], { sessionId: 'sub' })).kind, 'allow')
    assert.equal(auth.decide(call([cap.fsWrite(join(ws, 'other.txt'))], { sessionId: 'sub' })).kind, 'deny')
    auth.issueGrant({ subject: 'model', capability: cap.fsWrite(outside), expiresAt: null, sessionId: 's1' })
    assert.equal(auth.decide(call([cap.fsWrite(join(outside, 'a.txt'))], { sessionId: 's1' })).kind, 'allow')
    assert.equal(auth.decide(call([cap.fsWrite(join(outside, 'a.txt'))], { sessionId: 'sub' })).kind, 'ask')
  } finally { t.cleanup(auth) }

  const store = new SessionPolicyStore('standard')
  store.setMode('parent', { scope: 'readonly', approval: 'balanced' })
  const child = store.inheritFromParent('subtask-x', 'parent')
  assert.equal(child.scope, 'readonly', '父会话 readonly 时子会话必须继承 readonly')
  assert.equal(child.approval, 'balanced')
  assert.ok(!(READONLY_SUBTASK_ALLOWED_TOOLS as readonly string[]).includes('write'))
  assert.ok(!(READONLY_SUBTASK_ALLOWED_TOOLS as readonly string[]).includes('apply_patch'))
  assert.ok(!(READONLY_SUBTASK_ALLOWED_TOOLS as readonly string[]).includes('pwsh'))
  // 非只读父会话：子会话上限不超过 workspace
  store.setMode('parent2', { scope: 'full-host', approval: 'autonomous' })
  const child2 = store.inheritFromParent('subtask-y', 'parent2')
  assert.equal(child2.scope, 'workspace')
  assert.equal(child2.approval, 'balanced')
})

test('M5 Grant 收归、host-shell 旁路、Firecrawl 目标站分账', () => {
  assert.equal(isCapabilityGrantable(cap.fsWrite('C:\\x\\y.txt')), true)
  assert.equal(isCapabilityGrantable(cap.net('example.com')), true)
  assert.equal(isCapabilityGrantable(cap.tool('voidia_ext_x')), true)
  assert.equal(isCapabilityGrantable(cap.execShell()), true)
  assert.equal(isCapabilityGrantable(cap.fsDelete('C:\\x\\y.txt')), false)
  assert.equal(isCapabilityGrantable(cap.system('computer-use:click')), false)
  assert.equal(isCapabilityGrantable(cap.system('zemax-design:run')), false)
  assert.equal(isCapabilityGrantable(cap.execHostShell()), false)
  assert.equal(isCapabilityGrantable(cap.net('*')), false)

  const t = makeTmp('voidia-m5-')
  const { auth, outside } = open(t)
  try {
    assert.throws(() => auth.issueGrant({ subject: 'model', capability: cap.execHostShell(), expiresAt: null }), /not grantable|grantable/i)
    assert.throws(() => auth.issueGrant({ subject: 'model', capability: cap.system('computer-use:click'), expiresAt: null }), /grantable/i)
    assert.throws(() => auth.issueGrant({ subject: 'model', capability: cap.fsDelete(join(outside, 'a')), expiresAt: null }), /grantable/i)

    auth.issueGrant({ subject: 'model', capability: cap.execShell(), expiresAt: null, sessionId: 's1' })
    const hostShell = auth.decide(call([cap.execHostShell()], { tool: 'pwsh' }))
    assert.equal(hostShell.kind, 'ask', '脱沙箱 exec:host-shell 必须旁路既有 exec:shell Grant')

    // Firecrawl 代理穿透：即使 Firecrawl 在白名单，也必须按目标站拦截并可按目标站授权
    const caps = classify('voidia_web_fetch', { url: 'https://evil.example/a' })
    assert.deepEqual(caps, [cap.net('api.firecrawl.dev'), cap.net('evil.example')])
    assert.equal(auth.decide(call(caps, { tool: 'voidia_web_fetch' })).kind, 'ask', '目标站未授权必须 Ask')
    auth.issueGrant({ subject: 'model', capability: cap.net('evil.example'), expiresAt: null, sessionId: 's1' })
    assert.equal(auth.decide(call(caps, { callId: 'c2', tool: 'voidia_web_fetch' })).kind, 'allow', '按目标站签发授权后放行')
  } finally { t.cleanup(auth) }
})

test('M6 apply_patch 工作区内删除的同步前置门（active 任务 ∧ 快照可用）', () => {
  const t = makeTmp('voidia-m6-')
  const { auth, ws } = open(t)
  try {
    const target = join(ws, 'dead.txt')
    const callArgs = { input: `*** Begin Patch\n*** Delete File: ${target}\n*** End Patch` }
    assert.equal(auth.decide(call([cap.fsDelete(target)], { tool: 'apply_patch', args: callArgs })).kind, 'ask', '无快照豁免必须 ask')
    auth.setDeleteSnapshotGuard((sid, p) => sid === 's1' && p === target)
    const allowed = auth.decide(call([cap.fsDelete(target)], { tool: 'apply_patch', args: callArgs }))
    assert.equal(allowed.kind, 'allow', '工作区内删除满足快照前置条件按 R1-fs 放行')
    assert.equal(auth.decide(call([cap.fsDelete(target)], { tool: 'write', args: callArgs })).kind, 'ask', '非 apply_patch 删除不放行')
    auth.markSessionTainted('s1', { source: 'x' })
    assert.equal(auth.decide(call([cap.fsDelete(target)], { tool: 'apply_patch', args: callArgs })).kind, 'ask', '污点态删除仍升 Ask')
  } finally { t.cleanup(auth) }
})

test('M7 零回归：standard 档 45 个 voidia_* 与基础工具无新增弹窗', () => {
  const t = makeTmp('voidia-m7-')
  const { auth, ws } = open(t)
  try {
    const voidiaTools = [
      // 14 任务
      'voidia_task_create', 'voidia_task_list', 'voidia_task_get', 'voidia_task_note',
      'voidia_task_set_resume', 'voidia_task_step_begin', 'voidia_task_step_end', 'voidia_task_step_retry',
      'voidia_task_add_evidence', 'voidia_task_claim_done', 'voidia_task_block', 'voidia_task_unblock',
      'voidia_task_pause', 'voidia_task_resume',
      // 2 记忆
      'voidia_memory_recall', 'voidia_memory_summarize',
      // 2 会话
      'voidia_session_archive', 'voidia_session_recall',
      // 2 意图
      'voidia_intent_create', 'voidia_intent_list',
      // 7 技能
      'voidia_skill_propose', 'voidia_skill_list', 'voidia_skill_evaluate', 'voidia_skill_adopt',
      'voidia_skill_reject', 'voidia_skill_retire', 'voidia_skill_restore',
      // 2 知识库 + 交付物自检 + 文档探针
      'voidia_kb_search', 'voidia_kb_read_chunk', 'voidia_artifact_check', 'voidia_doc_inspect',
      // 2 联网 + 1 学术
      'voidia_web_search', 'voidia_web_fetch', 'voidia_academic_search',
      // 子任务 + 扇出
      'voidia_subtask', 'voidia_fanout',
      // 9 探索
      'voidia_explore_start', 'voidia_explore_status', 'voidia_explore_board', 'voidia_explore_prune',
      'voidia_explore_promote', 'voidia_explore_adjudicate', 'voidia_explore_steer',
      'voidia_board_post', 'voidia_board_read',
    ]
    assert.equal(voidiaTools.length, 45, '矩阵清单必须覆盖全部 45 个 voidia_* 工具')
    const argsFor: Record<string, unknown> = {
      voidia_web_fetch: { url: 'https://export.arxiv.org/abs/1234.5678' },
      voidia_web_search: { query: 'q' },
      voidia_academic_search: { arxivId: '1234.5678' },
    }
    for (const name of voidiaTools) {
      const args = argsFor[name] ?? {}
      const caps = classify(name, args, { cwd: ws })
      const d = auth.decide({ sessionId: 's1', callId: `z-${name}`, tool: name, capabilities: caps, args })
      assert.equal(d.kind, 'allow', `${name} 在 standard 档不得新增弹窗：${JSON.stringify(d)}`)
    }
    for (const [name, args] of [
      ['read', { file_path: join(ws, 'note.txt') }],
      ['write', { file_path: join(ws, 'new.txt'), content: 'x' }],
      ['edit', { file_path: join(ws, 'note.txt'), old_string: 'hello', new_string: 'hi' }],
      ['glob', { pattern: '*' }],
      ['grep', { pattern: 'x' }],
      ['pwsh', { command: 'Get-Date' }],
    ] as const) {
      const caps = classify(name, args, { cwd: ws })
      const d = auth.decide({ sessionId: 's1', callId: `n-${name}`, tool: name, capabilities: caps, args })
      assert.equal(d.kind, 'allow', `${name} 在 standard 档不得新增弹窗：${JSON.stringify(d)}`)
    }
    // ToolCatalog 覆盖主要来源等级
    const origins = new Set(DEFAULT_TOOL_CATALOG.list().map((d) => d.origin))
    assert.ok(origins.has('L0-core') && origins.has('L1-builtin') && origins.has('L2-bridge'))
    const custom = new ToolCatalog()
    custom.register({
      name: 'voidia_ext_demo', origin: 'L3-extension', group: 'extension', lifecycle: 'hot',
      allowedContexts: ['primary'], classify: () => [], riskTier: () => 'R2', taintBehavior: 'none',
    })
    assert.equal(custom.describe('voidia_ext_demo').origin, 'L3-extension')
    assert.equal(custom.describe('mcp__x__y').origin, 'L4-mcp')
  } finally { t.cleanup(auth) }
})
