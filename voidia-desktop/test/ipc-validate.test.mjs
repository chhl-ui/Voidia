/**
 * IV1–IV5：IPC 入参校验器单测。
 *
 * 本包 package.json 无 "type":"module"（旧 .cjs 模块依赖），Node 对 .ts 按 CJS 处理，
 * 不能直接 import ESM 风格的 src/main/*.ts；因此把 validate.ts 与 protocol.types.ts
 * 原样拷到临时目录的 .mts 副本（仅改写一行相对导入）再动态 import。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-iv-'))
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ } })
fs.copyFileSync(path.join(ROOT, 'src', 'shared', 'protocol.types.ts'), path.join(TMP, 'protocol.types.mts'))
const validateSource = fs.readFileSync(path.join(ROOT, 'src', 'main', 'validate.ts'), 'utf8')
fs.writeFileSync(
  path.join(TMP, 'validate.mts'),
  validateSource.replace('../shared/protocol.types.ts', './protocol.types.mts'),
)
fs.copyFileSync(path.join(ROOT, 'src', 'main', 'workspace-fs.ts'), path.join(TMP, 'workspace-fs.mts'))
const projectsSource = fs.readFileSync(path.join(ROOT, 'src', 'main', 'projects.ts'), 'utf8')
fs.writeFileSync(path.join(TMP, 'projects.mts'), projectsSource
  .replace('./workspace-fs.ts', './workspace-fs.mts')
  .replace('./validate.ts', './validate.mts'))
const {
  validateQueryRequest,
  validateMutateRequest,
  validateChromePayload,
  validateProjectName,
  normalizeAttachments,
  validateStringList,
  validateKbTargetMode,
  validateWorkspaceMode,
  validateBranchName,
  validateSteerText,
  validateForkRequest,
  validateGraphRequest,
  validateBodiesRequest,
  validateSynthesizeRequest,
  validateCanvasLayoutGet,
  validateCanvasLayoutPatch,
  validateCanvasLayoutReset,
  validateResolveBranchDrift,
  validateCleanupBranchWorktree,
  validateLineageImpact,
  validateLineageRecompute,
  validateDraftPropose,
  validateDraftConfirm,
  validateDraftDismiss,
  isQueryWhat,
  isOwnerMutateOp,
} = await import(pathToFileURL(path.join(TMP, 'validate.mts')).href)
const {createProject} = await import(pathToFileURL(path.join(TMP, 'projects.mts')).href)

test('IV1 query 入参校验：QueryWhat 词表与 id 必填', () => {
  const ok = validateQueryRequest({ id: 'q1', what: 'm4-trial', args: { limit: 3 } })
  assert.equal(ok.ok, true)
  assert.equal(ok.what, 'm4-trial')
  assert.deepEqual(ok.args, { limit: 3 })

  const badWhat = validateQueryRequest({ id: 'q2', what: 'drop-table' })
  assert.equal(badWhat.ok, false)
  assert.equal(badWhat.id, 'q2')

  assert.equal(validateQueryRequest({ id: '', what: 'tasks' }).ok, false)
  assert.equal(validateQueryRequest(null).ok, false)
  assert.equal(validateQueryRequest({ id: 'q3', what: 'tasks', args: 'not-object' }).args, undefined)
  assert.equal(isQueryWhat('provenance'), true)
  assert.equal(isQueryWhat('nope'), false)
})

test('IV2 mutate 入参校验：OwnerMutateOp 词表与 id 必填', () => {
  const ok = validateMutateRequest({ id: 'm1', op: 'workspace.undo', args: { a: 1 } })
  assert.equal(ok.ok, true)
  assert.equal(ok.op, 'workspace.undo')
  assert.deepEqual(ok.args, { a: 1 })

  const badOp = validateMutateRequest({ id: 'm2', op: 'memory.purge' })
  assert.equal(badOp.ok, false)
  assert.equal(badOp.id, 'm2')

  assert.equal(validateMutateRequest({ id: 'm3', op: 'task.activate', args: [] }).args, undefined)
  assert.equal(validateMutateRequest({ id: 'm4', op: 'task.activate' }).ok, true)
  assert.equal(isOwnerMutateOp('task.activate'), true)
  assert.equal(isOwnerMutateOp('nope'), false)
})

test('IV3 chrome 颜色只接受 #rgb/#rrggbb/#rrggbbaa', () => {
  assert.deepEqual(
    validateChromePayload({ color: '#0b0e11', symbolColor: '#ffffff' }),
    { color: '#0b0e11', symbolColor: '#ffffff' },
  )
  assert.equal(validateChromePayload({ color: 'red', symbolColor: '#fff' }), null)
  assert.equal(validateChromePayload({ color: '#fff; background:url(x)', symbolColor: '#fff' }), null)
  assert.equal(validateChromePayload({ color: '#abc', symbolColor: 3 }), null)
  assert.equal(validateChromePayload(null), null)
})

test('IV4 project 名拒绝路径穿越与保留字符', () => {
  const table = [
    ['voidia-desktop', 'voidia-desktop'],
    ['  demo  ', 'demo'],
    ['../escape', null],
    ['a/b', null],
    ['a\\b', null],
    ['.', null],
    ['..', null],
    ['bad:name', null],
    ['.hidden', null],
    ['folder..name', null],
    ['folder.', null],
    ['CON', null],
    ['nul.txt', null],
    ['', null],
    [null, null],
    [123, null],
  ]
  for (const [input, expected] of table) {
    assert.equal(validateProjectName(input), expected, `validateProjectName(${JSON.stringify(input)})`)
  }
})

test('IV-CANVAS canvas.layout.* 入参校验', () => {
  assert.equal(validateCanvasLayoutGet({ workspaceKey: 'ws-1', sessionId: 's1' }).ok, true)
  assert.equal(validateCanvasLayoutGet({ workspaceKey: '' }).ok, false)
  assert.equal(validateCanvasLayoutPatch({
    workspaceKey: 'ws-1',
    ops: [{ op: 'node.upsert', node: { nodeId: 'note:1', nodeKind: 'note' } }],
  }).ok, true)
  assert.equal(validateCanvasLayoutPatch({ workspaceKey: 'ws-1', ops: [] }).ok, false)
  assert.equal(validateCanvasLayoutPatch({ workspaceKey: 'ws-1', ops: [{ op: 'bad.op' }] }).ok, false)
  assert.equal(validateCanvasLayoutPatch({
    workspaceKey: 'ws-1',
    ops: Array.from({ length: 201 }, () => ({ op: 'node.delete', nodeId: 'x' })),
  }).ok, false)
  assert.equal(validateCanvasLayoutReset({ workspaceKey: 'ws-1', scope: 'positions' }).ok, true)
  assert.equal(validateCanvasLayoutReset({ workspaceKey: 'ws-1', scope: 'drop-all' }).ok, false)
})

test('主进程只在工作区内创建新项目目录，并拒绝同名路径', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voidia-project-create-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  assert.equal(await createProject(root, '新项目'), '新项目')
  assert.equal(fs.statSync(path.join(root, '新项目')).isDirectory(), true)
  await assert.rejects(createProject(root, '../outside'), /非法项目名/)
  await assert.rejects(createProject(root, '新项目'), /同名项目或文件已存在/)
})

test('IV5 attachments / strings / modes 收敛', () => {
  const atts = normalizeAttachments([
    { path: '  C:/x/a.md  ', kind: 'file', name: ' a.md ' },
    { path: '' },
    null,
    'x',
  ])
  assert.deepEqual(atts, [{ path: 'C:/x/a.md', kind: 'file', name: 'a.md' }])
  assert.equal(normalizeAttachments('nope'), undefined)

  assert.deepEqual(validateStringList(['a', 'b']), ['a', 'b'])
  assert.equal(validateStringList(['a', 1]), null)
  assert.equal(validateStringList('a'), null)
  assert.equal(validateStringList(new Array(65).fill('a')), null)

  assert.equal(validateKbTargetMode('directory'), 'directory')
  assert.equal(validateKbTargetMode('file'), 'file')
  assert.equal(validateKbTargetMode('x'), null)
  assert.equal(validateKbTargetMode(undefined), null)

  assert.equal(validateWorkspaceMode('reveal'), 'reveal')
  assert.equal(validateWorkspaceMode('open'), 'open')
  assert.equal(validateWorkspaceMode('x'), 'open')
})

test('IV6 v2.2 steer / fork / graph / bodies / synthesize 入参校验', () => {
  assert.equal(validateBranchName('main'), 'main')
  assert.equal(validateBranchName('branch_1.a-b'), 'branch_1.a-b')
  assert.equal(validateBranchName('bad/branch'), null)
  assert.equal(validateBranchName(''), null)

  assert.equal(validateSteerText('  换用 mm 单位  '), '换用 mm 单位')
  assert.equal(validateSteerText('   '), null)
  assert.equal(validateSteerText('x'.repeat(8001)), null)

  assert.equal(validateForkRequest({ sourceBranch: 'main', atSeq: 3 }).ok, true)
  assert.equal(validateForkRequest({ sourceBranch: 'main', atSeq: 0 }).ok, false)
  assert.equal(validateForkRequest({ sourceBranch: 'main', atSeq: 3, newBranchId: 'main' }).ok, false)
  assert.equal(validateForkRequest({ sourceBranch: 'main', atSeq: 3, mode: 'invalid' }).ok, false)

  assert.equal(validateGraphRequest(undefined).ok, true)
  assert.equal(validateGraphRequest({ sessionId: 's1', branchFilter: 'main' }).ok, true)
  assert.equal(validateGraphRequest({ branchFilter: 'a/b' }).ok, false)

  assert.equal(validateBodiesRequest({ selectors: [{ branchId: 'main', seq: 2 }], limit: 10 }).ok, true)
  assert.equal(validateBodiesRequest({ selectors: [] }).ok, false)
  assert.equal(validateBodiesRequest({ selectors: Array.from({ length: 41 }, (_, i) => ({ branchId: 'main', seq: i + 1 })) }).ok, false)
  assert.equal(validateBodiesRequest({ selectors: [{ branchId: 'main', seq: 1 }], limit: 21 }).ok, false)

  assert.equal(validateSynthesizeRequest({
    sourceBranch: 'branch-a', targetBranch: 'main', sourceSeqs: [2], summary: '结论摘要',
  }).ok, true)
  assert.equal(validateSynthesizeRequest({
    sourceBranch: 'branch-a', targetBranch: 'branch-a', sourceSeqs: [2], summary: '自环',
  }).ok, false)
  assert.equal(validateSynthesizeRequest({
    sourceBranch: 'branch-a', targetBranch: 'main', sourceSeqs: [2], summary: 'x'.repeat(501),
  }).ok, false)
  assert.equal(validateSynthesizeRequest({
    sourceBranch: 'branch-a', targetBranch: 'main', sourceSeqs: [2], summary: '   ',
  }).ok, false)
})

test('IV7 Stage 3 drift / worktree cleanup / lineage impact & recompute 入参校验', () => {
  assert.equal(validateResolveBranchDrift({ branchId: 'wf-1', action: 'adopt-current' }).ok, true)
  assert.equal(validateResolveBranchDrift({ branchId: 'wf-1', action: 'upgrade-to-write', createWorktree: true }).ok, true)
  assert.equal(validateResolveBranchDrift({ branchId: 'bad/id', action: 'adopt-current' }).ok, false)
  assert.equal(validateResolveBranchDrift({ branchId: 'wf-1', action: 'delete-disk' }).ok, false)
  assert.equal(validateResolveBranchDrift({ branchId: 'wf-1', action: 'adopt-current', createWorktree: 'yes' }).ok, false)

  assert.equal(validateCleanupBranchWorktree({ branchId: 'wf-1', sessionId: 's1' }).ok, true)
  assert.equal(validateCleanupBranchWorktree({ branchId: '' }).ok, false)

  assert.equal(validateLineageImpact(undefined).ok, true)
  assert.equal(validateLineageImpact({ workspaceKey: 'ws', currentParams: { a: { seed: 42 } } }).ok, true)
  assert.equal(validateLineageImpact({ currentParams: [] }).ok, false)

  assert.equal(validateLineageRecompute({ target: 'metrics.json', command: 'node run.js' }).ok, true)
  assert.equal(validateLineageRecompute({ target: 'metrics.json', command: '   ' }).ok, false)
  assert.equal(validateLineageRecompute({ target: '', command: 'node run.js' }).ok, false)
  assert.equal(validateLineageRecompute({ target: 'metrics.json', command: 'node run.js', timeoutMs: 0 }).ok, false)
})

test('IV8 Stage 4 draft.propose / draft.confirm / draft.dismiss 入参校验', () => {
  assert.equal(validateDraftPropose({ goal: '优化方案', sourceBranch: 'main', atSeq: 2 }).ok, true)
  assert.equal(validateDraftPropose({ goal: '   ' }).ok, false)
  assert.equal(validateDraftPropose({ goal: 'x'.repeat(4001) }).ok, false)
  assert.equal(validateDraftPropose({ goal: 'ok', sourceBranch: 'bad/name' }).ok, false)
  assert.equal(validateDraftPropose({ goal: 'ok', atSeq: 0 }).ok, false)

  assert.equal(validateDraftConfirm({ nodeId: 'draft:g1:0', forkMode: 'readonly-think' }).ok, true)
  assert.equal(validateDraftConfirm({ nodeId: 'draft:g1:0', forkMode: 'workspace-write' }).ok, true)
  assert.equal(validateDraftConfirm({ nodeId: '' }).ok, false)
  assert.equal(validateDraftConfirm({ nodeId: 'draft:g1:0', forkMode: 'yolo' }).ok, false)

  assert.equal(validateDraftDismiss({ nodeId: 'draft:g1:0', reason: 'skip' }).ok, true)
  assert.equal(validateDraftDismiss({ nodeId: '' }).ok, false)
  assert.equal(validateDraftDismiss({ nodeId: 'draft:g1:0', reason: 'x'.repeat(513) }).ok, false)
})
