import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Authority, cap, realpathBestEffort } from '../../src/authority/index.ts'
import { makeTmp } from '../support/tmp.ts'

function setup() {
  const t = makeTmp('voidia-released-once-')
  const ws = join(t.dir, 'ws')
  const sub = join(ws, 'sub')
  const outside = join(t.dir, 'outside')
  const allowDir = join(t.dir, 'allow')
  const denyDir = join(ws, 'worker-src')
  for (const d of [ws, sub, outside, allowDir, denyDir]) mkdirSync(d, { recursive: true })
  const a = Authority.open(t.db('core.sqlite'), { workspaceRoots: [ws], protectedRoots: [] })
  return { a, ws, sub, outside, allowDir, denyDir, cleanup: () => { a.close(); t.cleanup() } }
}

test('released primary and subagent sessions with unconsumed once approval are denied', () => {
  const { a, ws, sub, outside, cleanup } = setup()
  try {
    a.registerPrimarySession('p1')
    a.registerSessionRoots('s1', [sub], 'p1')

    const caps = [
      { id: 'del-p1', session: 'p1', tool: 'delete', capability: cap.fsDelete(join(ws, 'a.txt')) },
      { id: 'del-s1', session: 's1', tool: 'delete', capability: cap.fsDelete(join(sub, 'b.txt')) },
      { id: 'net-p1', session: 'p1', tool: 'fetch', capability: cap.net('example.com') },
      { id: 'net-s1', session: 's1', tool: 'fetch', capability: cap.net('example.com') },
      { id: 'exec-p1', session: 'p1', tool: 'pwsh', capability: cap.execShell() },
      { id: 'exec-s1', session: 's1', tool: 'pwsh', capability: cap.execShell() },
      { id: 'write-p1', session: 'p1', tool: 'write', capability: cap.fsWrite(join(outside, 'x.txt')) },
      { id: 'write-s1', session: 's1', tool: 'write', capability: cap.fsWrite(join(outside, 'y.txt')) },
    ]
    for (const c of caps) {
      a.recordOwnerDecision({
        sessionId: c.session,
        callId: c.id,
        tool: c.tool,
        capabilities: [c.capability],
        outcome: 'allowed-once',
      })
    }

    a.releaseSession('p1')
    a.releaseSession('s1')

    for (const c of caps) {
      const call = { sessionId: c.session, callId: c.id, tool: c.tool, capabilities: [c.capability] }
      const d = a.decide(call)
      assert.equal(d.kind, 'deny', `${c.id} must be denied after session release`)
      assert.equal(typeof a.guard(call), 'string', `${c.id} guard must reject`)
      assert.equal(a.auditLog.getOnce(c.id)?.consumed, false, `${c.id} must stay unconsumed`)
    }
  } finally {
    cleanup()
  }
})

test('checkVerifierRead enforces denyReadPaths > workDir > allowReadPaths precedence', () => {
  const { a, sub, outside, allowDir, denyDir, cleanup } = setup()
  try {
    a.registerPrimarySession('lead')
    // Overlapping deny inside workDir must still be denied.
    const denyInsideWorkDir = join(sub, 'secret-draft')
    mkdirSync(denyInsideWorkDir, { recursive: true })
    a.registerVerifierSession('ver-1', {
      workDir: sub,
      allowReadPaths: [allowDir, denyDir],
      denyReadPaths: [denyDir, denyInsideWorkDir],
      parentSession: 'lead',
    })
    assert.equal(a.isVerifierSession('ver-1'), true)
    assert.equal(a.verifierWorkDir('ver-1'), realpathBestEffort(sub))

    // deny > allow
    assert.match(a.checkVerifierRead('ver-1', join(denyDir, 'impl.ts')) ?? '', /clean-room verifier barrier/)
    // deny > workDir
    assert.match(a.checkVerifierRead('ver-1', join(denyInsideWorkDir, 'draft.md')) ?? '', /clean-room verifier barrier/)
    // workDir allowed (not in deny)
    assert.equal(a.checkVerifierRead('ver-1', join(sub, 'report.md')), undefined)
    // allowReadPaths allowed (not in deny)
    assert.equal(a.checkVerifierRead('ver-1', join(allowDir, 'spec.md')), undefined)
    // outside workDir and allowReadPaths denied
    assert.match(a.checkVerifierRead('ver-1', join(outside, 'other.txt')) ?? '', /allowlist/)

    a.releaseSession('ver-1')
    assert.equal(a.isVerifierSession('ver-1'), false)
  } finally {
    cleanup()
  }
})
