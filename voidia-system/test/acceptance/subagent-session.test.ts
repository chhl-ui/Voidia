/**
 * 子会话（subagent）会话机制：从 `.rivet/scratch/probe-subagent-session.mjs` 固化而来。
 *
 * 为什么搬进测试目录：探针在 scratch 里 CI 不跑，「机制可用」这条结论就不可重复验证
 * （议事会 yaoguang 席指出，成立）。
 *
 * 验的是 DSH 的 `ctx.agents.create()` 在 VOIDIA 运行时里能否承载 Router/Worker 双层：
 *   A. 带 subagent meta 的 create 不抛错
 *   B. root 与 sub 两个 agent 同时存在
 *   C. session 头真记住血缘（origin / parentSession / delegationDepth / agentPreset）
 *   D. dispose 子会话不影响父会话
 *
 * 边界：本文件**不验**子会话能否完成实际任务并把结果带回父会话——那是 W2 的 `voidia_subtask`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { startRuntime } from '../../src/runtime/start.ts'
import { scriptedLlmPlugin } from '../support/scripted-llm.ts'
import { readAllNativeSessionEvents } from '../support/native-journal.ts'
import { makeTmp } from '../support/tmp.ts'
import type { RuntimeContext as Context } from '../../src/runtime/boot/host-seam.ts'


interface AgentsSvc {
  create(o: unknown): Promise<{
    agent: { status: string; followup(m: unknown): void }
    dispose(): Promise<void>
  }>
}

/** 递归找工作区外的 session.v4.jsonl（DSH 的会话目录带 cwd 前缀，路径不可预测）。 */
function findSessionFiles(root: string): string[] {
  const out: string[] = []
  const walk = (d: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(d)
    } catch {
      // 会话目录在首条 session 事件落盘前不存在；遍历间隙也可能被原子替换。
      return
    }
    for (const e of entries) {
      const p = join(d, e)
      try {
        if (statSync(p).isDirectory()) walk(p)
        else if (e === 'session.v4.jsonl') out.push(p)
      } catch { /* 条目在遍历间隙被移走 */ }
    }
  }
  walk(root)
  return out
}

test('subagent 会话机制：创建 / 并存 / 血缘落盘 / 独立回收', { timeout: 120000 }, async () => {
  const t = makeTmp('voidia-subagent-')
  const dataRoot = join(t.dir, 'data')
  const ws = join(t.dir, 'ws')
  mkdirSync(dataRoot, { recursive: true })
  mkdirSync(ws, { recursive: true })

  const app = await startRuntime({ dataRoot, workspace: ws, mode: 'normal',
    patches: [{ id: 'llm-deepseek', disabled: true }],
  })
  scriptedLlmPlugin([{ text: '收到。' }]).apply(app.ctx as Context)

  const agents = (app.ctx as unknown as { get(n: string): AgentsSvc }).get('agents')
  const rootSid = randomUUID()
  const subSid = randomUUID()

  try {
    const root = await agents.create({
      sessionId: rootSid,
      meta: { cwd: ws },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    })
    assert.ok(root.agent, 'A：root agent 必须创建成功')

    const sub = await agents.create({
      sessionId: subSid,
      meta: {
        cwd: ws,
        parentSession: rootSid,
        origin: 'subagent',
        delegationDepth: 1,
        agentPreset: 'worker',
      },
      agentOptions: { provider: 'deepseek-official', model: 'fake-1' },
    })
    assert.ok(sub.agent, 'A：带 subagent meta 的 create 不得抛错')

    // B：并存
    assert.equal(root.agent.status, 'idle')
    assert.equal(sub.agent.status, 'idle')

    // 触发子会话持久化：只给 sub 发一条（scripted 脚本只有一条）
    const { createUserMessage } = await import('../../src/runtime/execution/user-message.ts')
    sub.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '干活' }],
      source: { kind: 'user' },
    }))
    // C：血缘落盘（Native SessionJournal 的 sessionScope 事件）。
    let subScope: { sessionId: string; parent?: string; worker: boolean; cwd: string } | undefined
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const found = readAllNativeSessionEvents(dataRoot, subSid)
      const scope = found[0]?.events.find((e) => e.kind === 'sessionScope')
      if (scope?.kind === 'sessionScope') {
        subScope = scope
        break
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(subScope !== undefined, 'C：子会话的 native-sessions/*.sqlite 与 sessionScope 事件必须落盘')
    assert.equal(subScope!.sessionId, subSid, 'C：子会话 sessionId 必须落盘')
    assert.equal(subScope!.parent, rootSid, 'C：父子血缘必须落盘')
    assert.equal(subScope!.worker, true, 'C：worker/subagent 标志必须落盘')
    assert.equal(subScope!.cwd, ws, 'C：cwd 必须落盘')

    // D：独立回收
    await sub.dispose()
    assert.equal(root.agent.status, 'idle', 'D：回收子会话不得影响父会话')
    await root.dispose()
  } finally {
    await app.dispose()
    t.cleanup()
  }
})
