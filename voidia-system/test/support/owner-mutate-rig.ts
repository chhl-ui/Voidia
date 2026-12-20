/**
 * owner-mutate 系列测试的共享夹具。
 *
 * 每个用到的测试文件都需要「临时数据根 + 真实 Ledger/Memory/Skill/Emotion 四库 +
 * 收集 onPatch 的 createOwnerMutate 包装」；集中在这里，避免各测试各自复制一套建库
 * 与清理代码，也保证直操调用的 actor/会话/补丁口径一致。
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { initCoreDb } from '../../src/core/init.ts'
import { EmotionStore } from '../../src/emotion/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import { MemoryStore } from '../../src/memory/index.ts'
import { SkillStore } from '../../src/skills/index.ts'
import { createOwnerMutate, type OwnerMutateDeps } from '../../src/runtime/owner/owner-mutate.ts'
import type { OwnerMutateRequest, OwnerMutateResultPush } from '../../src/runtime/owner-protocol.ts'
import { makeTmp } from './tmp.ts'

export const OWNER = { kind: 'owner' } as const
export const MODEL = { kind: 'model', sessionId: 'sess-x' } as const
export const SID = 'sess-extra'

export interface PatchRecord {
  domain: string
  op: string
  patch: unknown
  receipt: string
}

export interface OwnerMutateRig {
  t: ReturnType<typeof makeTmp>
  dataRoot: string
  corePath: string
  ledger: Ledger
  memory: MemoryStore
  skills: SkillStore
  emotion: EmotionStore
  patches: PatchRecord[]
  /** 以固定 owner 会话与已收集 onPatch 的 deps 调用一次 owner-mutate；overrides 覆盖任意依赖。 */
  mutate(op: string, args?: Record<string, unknown>, overrides?: Partial<OwnerMutateDeps>): Promise<OwnerMutateResultPush>
  dispose(): void
}

/** 建临时数据根并打开四个真实存储；所有连接在 dispose() 关闭，临时目录随后清理。 */
export function makeOwnerMutateRig(prefix: string): OwnerMutateRig {
  const t = makeTmp(prefix)
  const dataRoot = join(t.dir, 'data')
  mkdirSync(dataRoot, { recursive: true })
  const corePath = join(dataRoot, 'core.sqlite')
  initCoreDb(corePath)
  const ledger = Ledger.open(corePath)
  const memory = MemoryStore.open(join(dataRoot, 'memory.sqlite'))
  const skills = SkillStore.open(join(dataRoot, 'skills.sqlite'))
  const emotion = EmotionStore.open(join(dataRoot, 'emotion.sqlite'))
  const patches: PatchRecord[] = []

  const rig: OwnerMutateRig = {
    t,
    dataRoot,
    corePath,
    ledger,
    memory,
    skills,
    emotion,
    patches,
    mutate(op, args = {}, overrides = {}) {
      const handler = createOwnerMutate({
        ledger,
        memory,
        skills,
        emotion,
        workspace: t.dir,
        dataRoot,
        currentSessionId: () => SID,
        onPatch: (p) => patches.push({ domain: p.domain, op: p.op, patch: p.patch, receipt: p.receipt }),
        ...overrides,
      })
      const req: OwnerMutateRequest = { type: 'owner/mutate', id: 'rig-1', op: op as never, args }
      return handler(req)
    },
    dispose() {
      skills.close()
      emotion.close()
      memory.close()
      ledger.close()
      t.cleanup()
    },
  }
  return rig
}

/** 断言直操成功并取出 data（保持测试里对 data 的宽松访问）。 */
export function okData(res: OwnerMutateResultPush): Record<string, any> {
  assert.equal(res.ok, true, `预期直操成功：${JSON.stringify(res)}`)
  return (res.data ?? {}) as Record<string, any>
}

/** 取回执文本；失败响应没有 receipt 时返回空串。 */
export function receiptOf(res: OwnerMutateResultPush): string {
  return (res as { receipt?: string }).receipt ?? ''
}
