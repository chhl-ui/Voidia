/**
 * Regression tests: resuming persisted primary Native sessions after restart.
 *
 * Covers:
 * - read-only `isResumableNativeSession` / `listResumableNativeSessions` scope checks;
 * - `owner-query` `what='sessions'` marking resumable native sessions (`onDisk: true, resumable: true, live: false`);
 * - `owner-v2` `session.switch` gate: unrestricted owner + `canResume(sid)` passes through,
 *   restricted connections and unknown sessions fail closed with `session-not-visible`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmp } from '../support/tmp.ts'
import { SessionJournal } from '../../src/runtime/native/journal.ts'
import { sanitizeFileSlug } from '../../src/runtime/native/session-slug.ts'
import {
  isResumableNativeSession,
  listResumableNativeSessions,
} from '../../src/runtime/cognition/session-table.ts'
import { createOwnerQuery } from '../../src/runtime/owner/owner-query.ts'
import { OwnerV2EventBus } from '../../src/runtime/native/owner-v2-bus.ts'
import { createOwnerV2Server } from '../../src/runtime/native/owner-v2-server.ts'
import { connectOwnerV2 } from '../../src/runtime/native/owner-v2-client.ts'
import { ownerV2PipeName } from '../../src/runtime/native/owner-v2-protocol.ts'

function writeNativeScope(
  dataRoot: string,
  sessionId: string,
  scope: { cwd: string; worker?: boolean; parent?: string },
): string {
  const dir = join(dataRoot, 'native-sessions')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, sanitizeFileSlug(sessionId) + '.sqlite')
  const j = new SessionJournal(file, true)
  try {
    j.commit(j.head(), [{
      kind: 'sessionScope',
      turnId: '',
      sessionId,
      cwd: scope.cwd,
      worker: scope.worker ?? false,
      ...(scope.parent === undefined ? {} : { parent: scope.parent }),
    }])
  } finally {
    j.close()
  }
  return file
}

test('isResumableNativeSession & listResumableNativeSessions enforce primary + cwd scope strictly', () => {
  const tmp = makeTmp('voidia-resume-scope-')
  try {
    const dataRoot = join(tmp.dir, 'data')
    const ws = join(tmp.dir, 'workspace')
    mkdirSync(ws, { recursive: true })

    writeNativeScope(dataRoot, 'voidia-serve-ok', { cwd: ws })
    writeNativeScope(dataRoot, 'prts-serve-old-cwd', { cwd: join(tmp.dir, 'other-ws') })
    writeNativeScope(dataRoot, 'worker-session', { cwd: ws, worker: true })
    writeNativeScope(dataRoot, 'child-session', { cwd: ws, parent: 'voidia-serve-ok' })
    writeNativeScope(dataRoot, 'subtask-bg-1', { cwd: ws })
    writeFileSync(join(dataRoot, 'native-sessions', 'corrupt.sqlite'), 'not a sqlite db', 'utf8')

    assert.equal(isResumableNativeSession(dataRoot, 'voidia-serve-ok', ws), true)
    assert.equal(isResumableNativeSession(dataRoot, 'prts-serve-old-cwd', ws), false)
    assert.equal(isResumableNativeSession(dataRoot, 'worker-session', ws), false)
    assert.equal(isResumableNativeSession(dataRoot, 'child-session', ws), false)
    assert.equal(isResumableNativeSession(dataRoot, 'subtask-bg-1', ws), false)
    assert.equal(isResumableNativeSession(dataRoot, 'corrupt', ws), false)
    assert.equal(isResumableNativeSession(dataRoot, 'missing', ws), false)

    const listed = listResumableNativeSessions(dataRoot, ws)
    assert.deepEqual(listed.map((r) => r.sessionId), ['voidia-serve-ok'])
    assert.ok(listed[0]!.bytes > 0)
    assert.ok(listed[0]!.lastModifiedMs !== null)
  } finally {
    tmp.cleanup()
  }
})

test('owner-query sessions marks persisted primary native sessions as onDisk & resumable while keeping live=false', async () => {
  const tmp = makeTmp('voidia-resume-query-')
  try {
    const dataRoot = join(tmp.dir, 'data')
    const ws = join(tmp.dir, 'workspace')
    mkdirSync(ws, { recursive: true })
    writeNativeScope(dataRoot, 'old-resumable', { cwd: ws })
    writeNativeScope(dataRoot, 'old-wrong-cwd', { cwd: join(tmp.dir, 'old-ws') })

    const handle = createOwnerQuery({
      dataRoot,
      workspace: ws,
      sessionsRoot: join(dataRoot, 'dsh-home', 'sessions'),
      currentSessionId: () => 'live-current',
      agents: { list: () => [{ session: { id: 'live-current' } }] },
    })
    const res = await handle({ type: 'query', id: 'q-sessions', what: 'sessions' })
    assert.ok(res.ok)
    const { sessions } = res.data as {
      sessions: Array<{ sessionId: string; live: boolean; onDisk: boolean; resumable?: boolean }>
    }
    const byId = new Map(sessions.map((s) => [s.sessionId, s]))
    assert.equal(byId.get('live-current')?.live, true)
    assert.equal(byId.get('old-resumable')?.live, false)
    assert.equal(byId.get('old-resumable')?.onDisk, true)
    assert.equal(byId.get('old-resumable')?.resumable, true)
    assert.equal(byId.has('old-wrong-cwd'), false)
  } finally {
    tmp.cleanup()
  }
})

test('owner-v2 session.switch allows unrestricted owner to resume via canResume while rejecting unknown & restricted', async () => {
  const tmp = makeTmp('voidia-resume-v2-')
  try {
    const dataRoot = join(tmp.dir, 'data')
    mkdirSync(dataRoot, { recursive: true })
    const bus = new OwnerV2EventBus(join(dataRoot, 'owner-v2.sqlite'))
    const switched: string[] = []
    const pipeUnrestricted = ownerV2PipeName()
    const serverUnrestricted = createOwnerV2Server({
      pipeName: pipeUnrestricted,
      bus,
      sessions: new Map(),
      sessionControl: {
        canResume: (sid) => sid === 'old-native',
        switch: async (sid) => {
          switched.push(sid)
          if (sid === 'old-native') return { ok: true, switched: true }
          if (sid === 'not-found') return { ok: false, code: 'session-not-visible', message: 'missing' }
          return { ok: false, code: 'bad-request', message: 'unexpected' }
        },
      },
    })

    const pipeRestricted = ownerV2PipeName()
    const serverRestricted = createOwnerV2Server({
      pipeName: pipeRestricted,
      bus,
      sessions: new Map(),
      authorizeConnection: () => ({ visibleSessions: [] }),
      sessionControl: {
        canResume: (sid) => sid === 'old-native',
        switch: async (sid) => {
          switched.push(`restricted:${sid}`)
          return { ok: true, switched: true }
        },
      },
    })

    const c1 = await connectOwnerV2(pipeUnrestricted)
    const c2 = await connectOwnerV2(pipeRestricted)
    try {
      const h1 = await c1.hello({ major: 2, minor: 1 })
      const h2 = await c2.hello({ major: 2, minor: 1 })

      assert.deepEqual(
        await c1.switchSession({ expectedEpoch: h1.epoch, sessionId: 'old-native' }),
        { sessionId: 'old-native', switched: true },
      )
      await assert.rejects(
        () => c1.switchSession({ expectedEpoch: h1.epoch, sessionId: 'ghost-session' }),
        (e: Error & { code?: string }) => e.code === 'session-not-visible',
      )
      await assert.rejects(
        () => c2.switchSession({ expectedEpoch: h2.epoch, sessionId: 'old-native' }),
        (e: Error & { code?: string }) => e.code === 'session-not-visible',
      )
      assert.deepEqual(switched, ['old-native'])
    } finally {
      c1.close()
      c2.close()
      serverUnrestricted.close()
      serverRestricted.close()
      bus.close()
    }
  } finally {
    tmp.cleanup()
  }
})
