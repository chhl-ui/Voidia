/**
 * M5-3 · 活知识库：版本演进、冲突标注、撤回/替代传播链与检索降权。
 *
 * 覆盖 M53-K1..K5：
 * - K1: 每次更新产生新版本，旧版本原文/哈希可回查；旧库自动补 version 与版本存根；
 * - K2: 冲突双向标注、显式降权、命中携带 conflictsWith/status；
 * - K3: 新结论替代旧条目 → 旧条目降权并关联替代来源；撤回沿链传播（A ← B ← C ⇒ A 也 retracted）；
 * - K4: 模型只读工具/引用块把降权状态与替代来源显式告知；
 * - K5: 所有者 CLI 的 history/supersede/retract/conflict 子命令。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { KB_STATUS_WEIGHT, KbStore, formatKbCitationsBlock } from '../../src/kb/index.ts'
import { kbCommand } from '../../src/cli/kb.ts'
import { createKbTools } from '../../src/runtime/tools/kb-tools.ts'
import { makeTmp } from '../support/tmp.ts'

function captureTools() {
  const defs: Array<{ name: string; execute(args: unknown, exec: unknown): Promise<unknown> }> = []
  return {
    defs,
    registry: { register(definition: unknown): () => void { defs.push(definition as never); return () => {} } },
  }
}

function execFor(sessionId: string) { return { callId: 'c', agent: { session: { id: sessionId } } } }

test('M53-K1 版本演进：内容/元数据更新推进 version，旧版本原文与哈希可回查，旧词不再命中', () => {
  const t = makeTmp('voidia-m53-k1-')
  let now = 1_700_000_000_000
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'), { now: () => now })
  const uri = 'kb://notes/solver.md'
  try {
    const r1 = kb.ingest({ uri, title: 'Solver v1', sourceTrust: 'local', content: '# v1\n\nold alpha conclusion.' })
    assert.equal(r1.status, 'inserted')
    assert.equal(r1.doc.version, 1)
    const v1Sha = r1.doc.contentSha256

    now += 1000
    const same = kb.ingest({ uri, title: 'Solver v1', sourceTrust: 'local', content: '# v1\n\nold alpha conclusion.' })
    assert.equal(same.status, 'unchanged')
    assert.equal(same.doc.version, 1)

    now += 1000
    const r2 = kb.ingest({ uri, title: 'Solver v2', sourceTrust: 'local', content: '# v2\n\nnew beta conclusion.' })
    assert.equal(r2.status, 'updated')
    assert.equal(r2.doc.version, 2)
    const versions = kb.listVersions(uri)
    assert.deepEqual(versions.map((v) => v.version), [1, 2])
    assert.equal(versions[0]?.contentSha256, v1Sha)
    assert.equal(versions[0]?.isCurrent, false)
    assert.equal(versions[1]?.isCurrent, true)
    assert.equal(versions[1]?.contentSha256, r2.doc.contentSha256)
    const old = kb.getVersion(uri, 1)
    assert.ok(old)
    assert.equal(old?.contentAvailable, true)
    assert.match(old?.content ?? '', /old alpha conclusion/)
    assert.equal(kb.getVersion(uri, 99), null)
    assert.equal(kb.listVersions('kb://no-such/doc.md').length, 0)

    assert.equal(kb.search({ query: 'old alpha' }).length, 0)
    assert.equal(kb.search({ query: 'new beta' }).length, 1)

    // 仅元数据变化也留新版本（内容哈希可以相同，版本记录不覆盖）
    now += 1000
    const r3 = kb.ingest({ uri, title: 'Solver v2 renamed', sourceTrust: 'local', content: '# v2\n\nnew beta conclusion.' })
    assert.equal(r3.status, 'updated')
    assert.equal(r3.doc.version, 3)
    assert.equal(r3.doc.title, 'Solver v2 renamed')
    assert.equal(kb.listVersions(uri).length, 3)
    assert.equal(kb.getVersion(uri, 3)?.contentAvailable, true)
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('M53-K1b 旧库（kb_documents 无 version 列/无版本表）打开自动补列并回填版本存根，后续更新可读原文', () => {
  const t = makeTmp('voidia-m53-k1b-')
  const dbPath = join(t.dir, 'kb.sqlite')
  const uri = 'kb://legacy/note.md'
  const s1 = KbStore.open(dbPath)
  s1.ingest({ uri, title: 'Legacy', sourceTrust: 'local', content: '# Legacy\n\nlegacy content survives.' })
  s1.close()
  const raw = new DatabaseSync(dbPath)
  raw.exec('ALTER TABLE kb_documents DROP COLUMN version')
  raw.exec('DROP TABLE kb_document_versions')
  raw.exec('DROP TABLE kb_relations')
  raw.close()

  const kb = KbStore.open(dbPath)
  try {
    assert.equal(kb.getByUri(uri)?.version, 1)
    assert.equal(kb.search({ query: 'legacy content' }).length, 1)
    const versions = kb.listVersions(uri)
    assert.equal(versions.length, 1)
    assert.equal(versions[0]?.version, 1)
    assert.equal(versions[0]?.contentAvailable, false, '旧库迁移无法凭空恢复旧原文，必须如实标记')
    assert.equal(kb.getVersion(uri, 1)?.content, null)
    kb.ingest({ uri, title: 'Legacy v2', sourceTrust: 'local', content: '# v2\n\nfresh content after migration.' })
    assert.equal(kb.getByUri(uri)?.version, 2)
    assert.equal(kb.listVersions(uri).length, 2)
    assert.equal(kb.listVersions(uri)[1]?.contentAvailable, true)
    assert.match(kb.getVersion(uri, 2)?.content ?? '', /fresh content/)
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('M53-K2 冲突标注：双向可见、显式降权、检索命中携带 conflictsWith 并让干净 doc 排前', () => {
  const t = makeTmp('voidia-m53-k2-')
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  const uriA = 'kb://notes/a.md'
  const uriB = 'kb://notes/b.md'
  const uriC = 'kb://notes/c.md'
  try {
    const content = '# Shared Topic\n\nquantum flux calibration reads 42.0 units.'
    kb.ingest({ uri: uriA, title: 'A', sourceTrust: 'local', content })
    kb.ingest({ uri: uriB, title: 'B', sourceTrust: 'local', content })
    kb.ingest({ uri: uriC, title: 'C', sourceTrust: 'local', content })
    const before = kb.search({ query: 'quantum flux' })
    assert.equal(before.length, 3)
    assert.equal(before.every((h) => h.status === 'active' && h.weight === 1), true)
    const baseline = before.find((h) => h.uri === uriC)!.score

    const rel = kb.annotateConflict(uriA, uriB, 'calibration labs disagree')
    assert.equal(rel.kind, 'conflicts')
    assert.equal(rel.note, 'calibration labs disagree')
    assert.equal(kb.listRelations().filter((r) => r.kind === 'conflicts').length, 1)
    // 重复标注幂等
    assert.equal(kb.annotateConflict(uriA, uriB, 'again').relationId, rel.relationId)

    const a = kb.getStatus(uriA)!
    const b = kb.getStatus(uriB)!
    assert.equal(a.status, 'conflicted')
    assert.equal(b.status, 'conflicted')
    assert.equal(a.weight, KB_STATUS_WEIGHT.conflicted)
    assert.ok(a.weight < 1)
    assert.deepEqual(a.conflictsWith, [uriB])
    assert.deepEqual(b.conflictsWith, [uriA])
    const c = kb.getStatus(uriC)!
    assert.equal(c.status, 'active')
    assert.equal(c.weight, 1)

    const hits = kb.search({ query: 'quantum flux' })
    const ha = hits.find((h) => h.uri === uriA)!
    const hb = hits.find((h) => h.uri === uriB)!
    const hc = hits.find((h) => h.uri === uriC)!
    assert.equal(ha.status, 'conflicted')
    assert.equal(ha.weight, KB_STATUS_WEIGHT.conflicted)
    assert.deepEqual(ha.conflictsWith, [uriB])
    assert.ok(ha.score < baseline)
    assert.equal(hb.status, 'conflicted')
    assert.equal(hc.status, 'active')
    assert.equal(hits[0]?.uri, uriC, '干净文档应排在冲突降权文档之前')
    assert.match(formatKbCitationsBlock([ha]), /status=conflicted/)
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('M53-K3 新结论替代旧条目 + 撤回传播链：显式降权、关联最终替代来源、杜绝循环', () => {
  const t = makeTmp('voidia-m53-k3-')
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  const oldUri = 'kb://notes/old.md'
  const newUri = 'kb://notes/new.md'
  const latestUri = 'kb://notes/erratum.md'
  try {
    kb.ingest({ uri: oldUri, title: 'Old', sourceTrust: 'local', content: '# Old\n\ncatalyst efficiency is 0.91 in run A.' })
    kb.ingest({ uri: newUri, title: 'New', sourceTrust: 'local', content: '# New\n\ncatalyst efficiency is 0.84 in run A.' })
    kb.ingest({ uri: latestUri, title: 'Erratum', sourceTrust: 'local', content: '# Erratum\n\nReanalysis invalidates the catalyst efficiency claim of 0.84.' })
    assert.equal(kb.search({ query: 'catalyst efficiency' }).length, 3)

    const sup = kb.supersede(oldUri, newUri, 'new run supersedes old')
    assert.equal(sup.kind, 'supersedes')
    assert.equal(sup.fromUri, newUri)
    assert.equal(sup.toUri, oldUri)
    let sOld = kb.getStatus(oldUri)!
    assert.equal(sOld.status, 'superseded')
    assert.equal(sOld.replacementUri, newUri)
    assert.deepEqual(sOld.statusChain, [oldUri, newUri])
    assert.equal(sOld.weight, KB_STATUS_WEIGHT.superseded)
    let oldHit = kb.search({ query: 'catalyst efficiency' }).find((h) => h.uri === oldUri)!
    assert.equal(oldHit.status, 'superseded')
    assert.equal(oldHit.replacementUri, newUri)
    assert.equal(oldHit.weight, KB_STATUS_WEIGHT.superseded)
    assert.match(formatKbCitationsBlock([oldHit]), /status=superseded/)
    assert.ok(formatKbCitationsBlock([oldHit]).includes(newUri))

    const ret = kb.retract(newUri, latestUri, 'reanalysis falsifies 0.84')
    assert.equal(ret.kind, 'retracts')
    assert.equal(ret.fromUri, latestUri)
    assert.equal(ret.toUri, newUri)
    const sNew = kb.getStatus(newUri)!
    assert.equal(sNew.status, 'retracted')
    assert.equal(sNew.replacementUri, latestUri)
    assert.deepEqual(sNew.statusChain, [newUri, latestUri])
    sOld = kb.getStatus(oldUri)!
    assert.equal(sOld.status, 'retracted', '撤回沿替代链传播：B 被撤回后，A 不能再算有效 superseded')
    assert.equal(sOld.replacementUri, latestUri)
    assert.deepEqual(sOld.statusChain, [oldUri, newUri, latestUri])
    assert.equal(sOld.weight, KB_STATUS_WEIGHT.retracted)
    assert.ok(sOld.weight < KB_STATUS_WEIGHT.superseded)

    const hits = kb.search({ query: 'catalyst efficiency' })
    oldHit = hits.find((h) => h.uri === oldUri)!
    const latestHit = hits.find((h) => h.uri === latestUri)!
    assert.equal(oldHit.status, 'retracted')
    assert.equal(oldHit.replacementUri, latestUri)
    assert.equal(latestHit.status, 'active')
    assert.equal(latestHit.weight, 1)
    assert.ok(latestHit.score > oldHit.score)
    assert.ok(hits.findIndex((h) => h.uri === latestUri) < hits.findIndex((h) => h.uri === oldUri))

    assert.throws(() => kb.supersede(latestUri, oldUri, 'cycle'), /cycle|循环/i)
    assert.equal(kb.listRelations().length, 2)
    assert.throws(() => kb.supersede('kb://notes/missing.md', oldUri), /not found|不存在/i)
    assert.throws(() => kb.annotateConflict(oldUri, oldUri), /same|自己|same uri/i)
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('M53-K4 模型只读工具显式展示降权与替代来源（search 与 read_chunk）', async () => {
  const t = makeTmp('voidia-m53-k4-')
  const kb = KbStore.open(join(t.dir, 'kb.sqlite'))
  const oldUri = 'kb://notes/old-tool.md'
  const newUri = 'kb://notes/new-tool.md'
  try {
    kb.ingest({ uri: oldUri, title: 'Old Tool Note', sourceTrust: 'local', content: '# Old\n\ncaution: the old aberration constant is 0.05.' })
    kb.ingest({ uri: newUri, title: 'New Tool Note', sourceTrust: 'local', content: '# New\n\nthe corrected aberration constant is 0.03.' })
    kb.supersede(oldUri, newUri, 'corrected value')
    const { defs, registry } = captureTools()
    createKbTools(registry, { store: kb })
    const search = defs.find((d) => d.name === 'voidia_kb_search')!
    const read = defs.find((d) => d.name === 'voidia_kb_read_chunk')!
    const searched = (await search.execute({ query: 'aberration constant' }, execFor('s-m53'))) as { message: string; count: number }
    assert.equal(searched.count, 2)
    assert.match(searched.message, /status=superseded/)
    assert.ok(searched.message.includes(newUri))
    assert.match(searched.message, /降权|替代来源/)

    const oldDoc = kb.getByUri(oldUri)!
    const chunk = kb.chunksForDoc(oldDoc.docId)[0]!
    const got = (await read.execute({ chunkId: chunk.chunkId }, execFor('s-m53'))) as { message: string; status?: string }
    assert.match(got.message, /文献状态/)
    assert.ok(got.message.includes(newUri))
    assert.equal(got.status, 'superseded')
  } finally {
    kb.close()
    t.cleanup()
  }
})

test('M53-K5 所有者 CLI：history / supersede / retract --by / conflict 可落地', () => {
  const t = makeTmp('voidia-m53-k5-')
  const db = join(t.dir, 'kb.sqlite')
  const oldUri = 'kb://notes/cli-old.md'
  const newUri = 'kb://notes/cli-new.md'
  const latestUri = 'kb://notes/cli-erratum.md'
  const kb0 = KbStore.open(db)
  try {
    kb0.ingest({ uri: oldUri, title: 'Old', sourceTrust: 'local', content: 'cli v1 old result 1' })
    kb0.ingest({ uri: newUri, title: 'New', sourceTrust: 'local', content: 'cli v2 new result 2' })
    kb0.ingest({ uri: latestUri, title: 'Erratum', sourceTrust: 'local', content: 'cli erratum result 3' })
  } finally { kb0.close() }
  try {
    assert.equal(kbCommand(['supersede', oldUri, newUri, '--db', db, '--note', 'new value']), 0)
    let kb = KbStore.open(db)
    try { assert.equal(kb.getStatus(oldUri)?.status, 'superseded') } finally { kb.close() }
    assert.equal(kbCommand(['retract', newUri, '--by', latestUri, '--db', db, '--note', 'falsified']), 0)
    assert.equal(kbCommand(['conflict', oldUri, latestUri, '--db', db, '--note', 'disagree']), 0)
    kb = KbStore.open(db)
    try {
      assert.equal(kb.getStatus(oldUri)?.status, 'retracted')
      assert.equal(kb.getStatus(oldUri)?.replacementUri, latestUri)
      assert.ok(kb.getStatus(oldUri)?.conflictsWith.includes(latestUri))
      assert.equal(kb.getVersion(oldUri, 1)?.contentAvailable, true)
    } finally { kb.close() }
    assert.equal(kbCommand(['history', oldUri, '--db', db]), 0)
    assert.equal(kbCommand(['supersede', oldUri, '--db', db]), 2)
    assert.equal(kbCommand(['retract', newUri, '--db', db]), 2)
  } finally {
    t.cleanup()
  }
})
