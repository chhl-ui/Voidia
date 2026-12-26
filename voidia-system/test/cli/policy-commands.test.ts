/**
 * 权限治理 Phase 2 · CLI `/mode` `/policy` `/grants` `/revoke` 与 `/sandbox` 兼容别名回归。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { runChat } from '../../src/cli/chat.ts'
import { Authority } from '../../src/authority/index.ts'
import { SessionPolicyStore } from '../../src/runtime/guards/session-policy-store.ts'
import { parseVoidiaConfig } from '../../src/runtime/config/voidia-config.ts'
import type { RuntimeContext as Context } from '../../src/runtime/boot/host-seam.ts'
import { makeTmp } from '../support/tmp.ts'
import { lines } from '../support/async-lines.ts'

interface Appended { type: string; data: unknown }

function makeAgent(id: string, appended: Appended[]) {
  return {
    status: 'idle',
    followup(): void { /* 宿主命令不触发模型 */ },
    session: {
      id,
      append(type: string, data: unknown): void { appended.push({ type, data }) },
    },
  }
}

function fakeCtx(agent: ReturnType<typeof makeAgent>, ptySessions: string[] = []) {
  const killed: string[] = []
  const agents = new Map([[agent.session.id, agent]])
  const ctx = {
    get(name: string): unknown {
      if (name === 'agents') {
        return {
          list: () => [...agents.keys()].map((id) => ({ session: { id } })),
          get: (id: string) => agents.get(id),
          async create(): Promise<unknown> { return { agent, dispose: async (): Promise<void> => {} } },
        }
      }
      if (name === 'terminals') {
        return {
          list: () => ptySessions.filter((id) => !killed.includes(id)).map((sessionId) => ({ sessionId })),
          kill: async (_owner: unknown, id: string, _reason: string): Promise<void> => { killed.push(id) },
        }
      }
      return undefined
    },
    on(): () => void { return (): void => {} },
  } as unknown as Context
  return { ctx, killed }
}

test('PC1 /mode plan 追加 policyMode（含 approval）并先终止活 PTY', async () => {
  const t = makeTmp('voidia-pc1-')
  try {
    const appended: Appended[] = []
    const agent = makeAgent('sess-1', appended)
    const { ctx, killed } = fakeCtx(agent, ['pty-1'])
    const printed: string[] = []
    await runChat({
      ctx,
      lines: lines('/mode plan', '/exit'),
      out: (s) => printed.push(s),
      cwd: t.dir,
      dataRoot: join(t.dir, 'data'),
      sessionId: 'sess-1',
      policyStore: new SessionPolicyStore('standard'),
    })
    assert.deepEqual(appended, [{ type: 'policyMode', data: { scope: 'readonly', approval: 'balanced', persist: true } }])
    assert.deepEqual(killed, ['pty-1'])
    assert.match(printed.join(''), /已切到 plan/)
  } finally { t.cleanup() }
})

test('PC2 /mode host-full balanced 仅临时（persist:false）并给出警示', async () => {
  const t = makeTmp('voidia-pc2-')
  try {
    const appended: Appended[] = []
    const agent = makeAgent('sess-1', appended)
    const { ctx } = fakeCtx(agent)
    const printed: string[] = []
    await runChat({
      ctx,
      lines: lines('/mode host-full balanced', '/exit'),
      out: (s) => printed.push(s),
      cwd: t.dir,
      dataRoot: join(t.dir, 'data'),
      sessionId: 'sess-1',
      policyStore: new SessionPolicyStore('standard'),
    })
    assert.deepEqual(appended, [{ type: 'policyMode', data: { scope: 'full-host', approval: 'balanced', persist: false } }])
    assert.match(printed.join(''), /不跨重启|警告/)
  } finally { t.cleanup() }
})

test('PC3 /policy 展示有效策略、安全锁与出网白名单', async () => {
  const t = makeTmp('voidia-pc3-')
  const auth = Authority.open(join(t.dir, 'audit.sqlite'), { workspaceRoots: [t.dir], protectedRoots: [join(t.dir, 'data')] })
  try {
    auth.registerPrimarySession('sess-1')
    auth.markSessionTainted('sess-1', { source: 'test' })
    const agent = makeAgent('sess-1', [])
    const { ctx } = fakeCtx(agent)
    const printed: string[] = []
    const permissions = parseVoidiaConfig({ permissions: { net: { allowHosts: ['example.test'], allowPublicReadInAuto: true, taintOnWebHit: false } } }).permissions
    await runChat({
      ctx,
      lines: lines('/policy', '/exit'),
      out: (s) => printed.push(s),
      cwd: t.dir,
      dataRoot: join(t.dir, 'data'),
      sessionId: 'sess-1',
      authority: auth,
      policyStore: new SessionPolicyStore('standard'),
      permissions,
      envOverrides: ['VOIDIA_NET_ALLOW'],
      surfaceProfile: 'lean',
    })
    const text = printed.join('')
    assert.match(text, /有效策略：standard/)
    assert.match(text, /taint:external=开启/)
    assert.match(text, /example\.test/)
    assert.match(text, /allowPublicReadInAuto=true/)
    assert.match(text, /工具面：lean/)
    assert.match(text, /envOverrides：VOIDIA_NET_ALLOW/)
  } finally {
    auth.close()
    t.cleanup()
  }
})

test('PC4 /grants 列出活跃授权，/revoke 吊销', async () => {
  const t = makeTmp('voidia-pc4-')
  const auth = Authority.open(join(t.dir, 'audit.sqlite'), { workspaceRoots: [t.dir], protectedRoots: [join(t.dir, 'data')] })
  try {
    auth.registerPrimarySession('sess-1')
    const grantId = auth.issueGrant({ subject: 'model', capability: 'net:example.test', expiresAt: null, origin: 'owner-manual' })
    const agent = makeAgent('sess-1', [])
    const { ctx } = fakeCtx(agent)
    const printed: string[] = []
    await runChat({
      ctx,
      lines: lines('/grants', '/revoke ' + grantId, '/grants', '/exit'),
      out: (s) => printed.push(s),
      cwd: t.dir,
      dataRoot: join(t.dir, 'data'),
      sessionId: 'sess-1',
      authority: auth,
    })
    const text = printed.join('')
    assert.match(text, new RegExp(`${grantId}.*net:example\\.test.*owner-manual`))
    assert.match(text, new RegExp(`已吊销授权 ${grantId}`))
    assert.match(text, /当前没有活跃授权/)
    assert.equal(auth.activeGrants().length, 0)
  } finally {
    auth.close()
    t.cleanup()
  }
})
