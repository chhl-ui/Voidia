/**
 * 权限治理 Phase 2 · 桌面端组件契约与策略纯函数回归（PP1–PP3）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = new URL('..', import.meta.url)
const read = (rel) => readFileSync(new URL(rel, ROOT), 'utf8')

const dir = mkdtempSync(join(tmpdir(), 'voidia-policy-phase2-'))
let policy
try {
  writeFileSync(join(dir, 'policy.mts'), read('src/renderer/lib/policy.ts'))
  policy = await import(pathToFileURL(join(dir, 'policy.mts')).href)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

test('PP1 策略纯函数：四档模式、只读层、风险级与可授权判据', () => {
  assert.deepEqual(policy.POLICY_MODES.map((m) => m.id), ['plan', 'standard', 'auto', 'host-full'])
  assert.match(policy.modeLabel('plan'), /plan/)
  assert.equal(policy.readonlyLayerLabel('draft-readonly'), '草案只读')
  assert.equal(policy.readonlyLayerLabel('readonly-think'), '分支只读')
  assert.equal(policy.readonlyLayerLabel('custom-layer'), 'custom-layer')

  assert.equal(policy.riskTierOfApproval({ capabilities: ['net:example.com'] }), 'R2')
  assert.equal(policy.riskTierOfApproval({ capabilities: ['fs.write:C:\\ws\\a.txt'], reason: 'fs.write requires per-call approval (R1-fs)' }), 'R1-fs')
  assert.equal(policy.riskTierOfApproval({ capabilities: ['fs.write:C:\\out\\a.txt'], reason: 'fs.write outside workspace' }), 'R3')
  assert.equal(policy.riskTierOfApproval({ capabilities: ['exec:host-shell'] }), 'R4')
  assert.equal(policy.riskTierOfApproval({ capabilities: ['tool:write'], decisionSummary: { riskTier: 'R3' } }), 'R3')

  assert.equal(policy.canGrantApproval({ capabilities: ['net:example.com'], decisionSummary: { grantable: true } }), true)
  assert.equal(policy.canGrantApproval({ capabilities: ['exec:host-shell'] }), false)
  assert.equal(policy.canGrantApproval({ capabilities: ['net:example.com'], reason: '[taint:external] net egress requires per-call approval' }), false)
  assert.equal(policy.canGrantApproval({ capabilities: ['fs.delete:C:\\ws\\a.txt'] }), false)
  assert.equal(policy.canGrantApproval({ capabilities: ['net:example.com'], decisionSummary: { grantable: false } }), false)
  assert.equal(policy.approvalScopeHint({ capabilities: ['net:a.com'], decisionSummary: { narrowedScope: 'a.com' } }), 'a.com')
})

test('PP2 模式胶囊与审批卡源码契约：4 档热切、安全锁徽标、4 选 1 与纠偏反馈', () => {
  const capsule = read('src/renderer/components/PolicyCapsule.tsx')
  assert.match(capsule, /POLICY_MODES\.map/)
  assert.match(capsule, /mutate\('policy\.mode'/)
  assert.match(capsule, /data-lock="local-only"/)
  assert.match(capsule, /data-lock="taint:external"/)
  assert.match(capsule, /mutate\('taint\.clear'/)
  assert.match(capsule, /data-layer=\{layer\}/)
  assert.match(capsule, /data-policy-mode=\{m\.id\}/)
  assert.match(capsule, /data-host-approval/)

  const comms = read('src/renderer/components/CommsPanel.tsx')
  assert.match(comms, /riskTierOfApproval/)
  assert.match(comms, /canGrantApproval/)
  assert.match(comms, /approval-narrowed-scope/)
  assert.match(comms, /aria-label="拒绝纠偏说明"/)
  assert.match(comms, /onDecide\('allow-session'/)
  assert.match(comms, /onDecide\('allow-grant', \{ ttlMs: 30 \* 60_000/)
  assert.match(comms, /onDecide\('allow-once'/)
  assert.match(comms, /onDecide\('deny'/)
  assert.match(comms, /data-testid="draft-task-card"/)
  assert.match(comms, /aria-label="批准并开工"/)
  assert.match(comms, /mutate\('task\.approve'/)
})

test('PP3 统一「权限与工具」面板与协议词表同步', () => {
  const panel = read('src/renderer/components/PolicyPanel.tsx')
  for (const token of ['data-policy-tab="strategy"', 'data-policy-tab="catalog"', "mutate('permissions.update'", "mutate('grant.revoke'", 'allowPublicReadInAuto', 'taintOnWebHit', 'localOnlyRoots', '切换 zemax_design allowRun', 'computerUse', '共享 MCP 服务']) {
    assert.ok(panel.includes(token), `PolicyPanel 缺少 ${token}`)
  }
  const evolution = read('src/renderer/components/EvolutionPanel.tsx')
  assert.match(evolution, /policy:'权限与工具'/)
  assert.match(evolution, /<PolicyPanel/)
  const protocol = read('src/shared/protocol.types.ts')
  for (const token of ["'policy.effective'", "'grants'", "'tools.catalog'", "'policy.mode'", "'grant.issue'", "'grant.revoke'", "'permissions.update'"]) {
    assert.ok(protocol.includes(token), `protocol.types.ts 缺少 ${token}`)
  }
  const client = read('src/main/owner-v2-client.ts')
  assert.match(client, /decision,/)
  assert.match(client, /options\.feedback/)
  assert.match(client, /case '\/mode':/)
  assert.match(client, /case '\/policy':/)
  assert.match(client, /case '\/grants':/)
  assert.match(client, /case '\/revoke':/)
})
