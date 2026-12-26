import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Ledger, sha256hex, type AcceptanceSpec } from '../../src/ledger/index.ts'
import { makeTmp } from '../support/tmp.ts'

const owner = { kind: 'owner' } as const

function start(db: Ledger, acceptance: AcceptanceSpec = { kind: 'owner-confirm' }) {
  return db.activate(owner, db.create(owner, { title: 'proof', objective: 'verify', acceptance }))
}

test('验收时重读每个路径的最新证据，删除与漂移不可接受，驳回重交后允许通过', () => {
  const t = makeTmp()
  const db = Ledger.open(t.db())
  const path = join(t.dir, 'report.txt')
  const record = { artifactPath: path, producedBy: 'fixture' }
  try {
    writeFileSync(path, 'v1')
    const claim = db.claimDone(owner, db.addEvidence(owner, start(db), record), { verifyArtifacts: true })
    writeFileSync(path, 'v2')
    assert.throws(() => db.ownerAccept(claim), /ARTIFACT_STALE/)
    assert.equal(db.get(claim.id).phase, 'verifying')
    unlinkSync(path)
    assert.throws(() => db.ownerAccept(claim), /missing evidence/)
    const fix = db.ownerReject(claim, 'refresh')
    writeFileSync(path, 'v2')
    const next = db.claimDone(owner, db.addEvidence(owner, fix, record))
    db.rebuildProjections()
    assert.equal(db.ownerAccept(next).phase, 'done')
    assert.equal(db.verifyChain().ok, true)
  } finally { t.cleanup(db) }
})

test('自动验收不能只看文件存在，过期引用拒绝，检查失败可返工', async () => {
  const t = makeTmp()
  const db = Ledger.open(t.db())
  try {
    const path = join(t.dir, 'x')
    writeFileSync(path, 'v1')
    const task = start(db, { kind: 'checks', checks: [{ kind: 'file-exists', path }] })
    const recorded = db.addEvidence(owner, task, { artifactPath: path, producedBy: 'fixture' })
    const claim = db.claimDone(owner, recorded, { verifyArtifacts: true })
    await assert.rejects(db.verify(recorded), /expected revision/)
    writeFileSync(path, 'v2')
    const failed = await db.verify(claim)
    assert.equal(failed.phase, 'active')
    assert.match(failed.lastRejection ?? '', /ARTIFACT_STALE/)
    const retry = db.addEvidence(owner, failed, { artifactPath: path, producedBy: 'fixture' })
    assert.equal((await db.verify(db.claimDone(owner, retry))).phase, 'done')
  } finally { t.cleanup(db) }
})

test('固定哈希拒绝送审后被改写或变成目录的文件，留下可重试的失败回执', async () => {
  const t = makeTmp()
  const db = Ledger.open(t.db())
  try {
    const path = join(t.dir, 'fixed')
    writeFileSync(path, 'v1')
    const task = start(db, {kind:'checks', checks:[{kind:'file-sha256', path, sha256:sha256hex('v1')}]})
    const claim = db.claimDone(owner, db.addEvidence(owner, task, { artifactPath:path, producedBy:'fixture' }))
    writeFileSync(path, 'v2')
    const rejected = await db.verify(claim)
    assert.equal(rejected.phase, 'active')
    assert.match(rejected.lastRejection ?? '', /哈希不匹配/)
    writeFileSync(path, 'v1')
    const retry = db.claimDone(owner, rejected, {verifyArtifacts:true})
    unlinkSync(path)
    mkdirSync(path)
    const failed = await db.verify(retry)
    assert.equal(failed.phase, 'active')
    assert.match(failed.lastRejection ?? '', /file-sha256 失败/)
  } finally { t.cleanup(db) }
})

test('声明完成后追加证据须重新提交，零证据的 Owner 任务仍可直接验收', () => {
  const t = makeTmp()
  const db = Ledger.open(t.db())
  try {
    assert.equal(db.ownerAccept(db.claimDone(owner, start(db))).phase, 'done')
    const path = join(t.dir, 'x')
    writeFileSync(path, 'v1')
    const claim = db.claimDone(owner, start(db))
    const changed = db.addEvidence(owner, claim, { artifactPath: path, producedBy: 'fixture' })
    assert.throws(() => db.ownerAccept(changed), /ARTIFACT_STALE/)
  } finally { t.cleanup(db) }
})

test('同内容不同来源和相同中间结果各自传播，按路径可追到正确祖先，重建后不串线', () => {
  const t = makeTmp()
  const db = Ledger.open(t.db())
  try {
    let task = start(db)
    for (const id of ['A', 'B']) {
      const raw = join(t.dir, id + '.raw')
      const result = join(t.dir, id + '.json')
      const report = join(t.dir, id + '.md')
      writeFileSync(raw, '1')
      writeFileSync(result, '[1]')
      writeFileSync(report, id)
      for (const [path, src, data] of [[result, raw, '1'], [report, result, '[1]']] as const) {
        task = db.addEvidence(owner, task, { artifactPath: path, producedBy: id,
          repro: { inputSha256s: { [src]: sha256hex(data) } } })
      }
    }
    const impact = () => db.lineageImpact({ taskId: task.id })
    assert.equal(impact().stale.length, 0)
    writeFileSync(join(t.dir, 'B.raw'), '2')
    db.rebuildProjections()
    const result = impact()
    assert.equal(result.dag.nodes.length, 6)
    assert.equal(result.dag.nodeBySha(sha256hex('1')), undefined, '不能挑任意一个同内容来源')
    for (const ext of ['raw', 'json', 'md']) {
      assert.equal(result.isStale(join(t.dir, 'A.' + ext)), false)
      assert.equal(result.isStale(join(t.dir, 'B.' + ext)), true)
    }
    assert.deepEqual(result.dag.ancestorsOf(join(t.dir, 'A.md')).map(n => n.paths[0]),
      [join(t.dir, 'A.json'), join(t.dir, 'A.raw')])
    assert.equal(result.toJSON().states.length, 6)
  } finally { t.cleanup(db) }
})
