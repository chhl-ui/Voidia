import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'voidia-quickjump-test-'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

function loadLib(name) {
  const dst = join(dir, name.replace(/\.ts$/, '.mts'))
  copyFileSync(new URL(`../src/renderer/lib/${name}`, import.meta.url), dst)
  return import(pathToFileURL(dst).href)
}

const qj = await loadLib('quickJump.ts')
const sc = await loadLib('shortcuts.ts')

function baseCtx(overrides = {}) {
  return {
    online: true,
    locked: false,
    canCreate: true,
    view: 'prts',
    mode: 'split',
    compact: false,
    canvasLayoutSupported: true,
    hasStarMap: true,
    deskReady: true,
    deskEnabled: false,
    trayOpen: false,
    canOpenAtlas: true,
    currentProject: '光学系统',
    projectNames: ['光学系统', '日常事务'],
    currentSessionId: 'session-1',
    sessions: [
      { sessionId: 'session-1', title: '当前光学方案', live: true, project: '光学系统' },
      { sessionId: 'session-2', title: '整理十二月实验记录', live: true, project: '光学系统' },
      { sessionId: 'session-3', title: '历史归档会话', live: false, resumable: false, project: '日常事务' },
    ],
    recentIds: [],
    ...overrides,
  }
}

test('exact regression contracts: 知识库 and 整理十二月 each match exactly one option', () => {
  const items = qj.buildJumpItems(baseCtx())
  const kbHits = qj.filterJumpItems(items, '知识库')
  assert.equal(kbHits.length, 1)
  assert.equal(kbHits[0].name, '活知识库')
  assert.deepEqual(kbHits[0].primary, { kind: 'route', route: 'kb' })

  const sessHits = qj.filterJumpItems(items, '整理十二月')
  assert.equal(sessHits.length, 1)
  assert.equal(sessHits[0].name, '整理十二月实验记录')
  assert.deepEqual(sessHits[0].primary, { kind: 'preview-session', sessionId: 'session-2' })
  assert.deepEqual(sessHits[0].secondary?.action, { kind: 'switch-session', sessionId: 'session-2' })
})

test('covers P0-P5 project hub tabs, atlas, desk tools, policy, life, and shortcuts', () => {
  const items = qj.buildJumpItems(baseCtx())
  const lab = qj.filterJumpItems(items, '实验室')
  assert.equal(lab[0]?.name, '实验室')
  assert.deepEqual(lab[0]?.primary, { kind: 'hub', project: '光学系统', tab: 'experiments' })

  const studies = qj.filterJumpItems(items, '研究推演')
  assert.deepEqual(studies[0]?.primary, { kind: 'hub', project: '光学系统', tab: 'studies' })

  const atlas = qj.filterJumpItems(items, '知识网络')
  assert.deepEqual(atlas[0]?.primary, { kind: 'atlas' })

  const policy = qj.filterJumpItems(items, '权限')
  assert.equal(policy[0]?.name, '权限与工具')
  assert.deepEqual(policy[0]?.primary, { kind: 'route', route: 'evolution' })

  const tray = qj.filterJumpItems(items, '暂存')
  assert.deepEqual(tray[0]?.primary, { kind: 'clip-tray' })

  const life = qj.filterJumpItems(items, '生活')
  assert.deepEqual(life[0]?.primary, { kind: 'route', route: 'life' })

  const shortcuts = qj.filterJumpItems(items, '快捷键')
  assert.deepEqual(shortcuts[0]?.primary, { kind: 'shortcuts' })
})

test('multi-word AND search matches project + view and keeps other projects reachable', () => {
  const items = qj.buildJumpItems(baseCtx())
  const combo = qj.filterJumpItems(items, '光学 体检')
  assert.equal(combo.length, 1)
  assert.deepEqual(combo[0].primary, { kind: 'hub', project: '光学系统', tab: 'health' })

  const otherProj = qj.filterJumpItems(items, '日常事务')
  assert.ok(otherProj.some(i => i.primary.kind === 'hub' && i.primary.project === '日常事务' && i.primary.tab === 'home'))
})

test('session secondary switch action respects live/resumable, current session, and locked state', () => {
  const unlocked = qj.buildJumpItems(baseCtx({ locked: false }))
  const byId = id => unlocked.find(i => i.id === `session:${id}`)
  assert.equal(byId('session-1')?.secondary, undefined, 'active session needs no switch action')
  assert.equal(byId('session-2')?.secondary?.shortcut, 'Ctrl+Enter')
  assert.equal(byId('session-3')?.secondary, undefined, 'archived history session cannot switch directly')

  const locked = qj.buildJumpItems(baseCtx({ locked: true }))
  assert.equal(locked.find(i => i.id === 'session:session-2')?.secondary, undefined, 'locked state disables direct switch')
})

test('recent items float to top on empty query without duplicating entries', () => {
  const store = new Map()
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  qj.recordRecentJumpId(storage, 'hub:experiments')
  qj.recordRecentJumpId(storage, 'page:life')
  qj.recordRecentJumpId(storage, 'hub:experiments')
  const recentIds = qj.readRecentJumpIds(storage)
  assert.deepEqual(recentIds, ['hub:experiments', 'page:life'])

  const items = qj.buildJumpItems(baseCtx({ recentIds }))
  const visible = qj.filterJumpItems(items, '')
  const ids = visible.map(i => i.id)
  assert.equal(new Set(ids).size, ids.length, 'no duplicate ids')
  assert.equal(visible[0].id, 'hub:experiments')
  assert.equal(visible[0].group, 'recent')
  assert.equal(visible[1].id, 'page:life')
  assert.equal(visible[1].group, 'recent')
})

test('offline mode hides online-only actions while preserving offline pages and shortcuts', () => {
  const items = qj.buildJumpItems(baseCtx({
    online: false,
    locked: true,
    canCreate: false,
    canvasLayoutSupported: false,
    hasStarMap: false,
    canOpenAtlas: false,
    currentProject: undefined,
    projectNames: [],
    sessions: [],
  }))
  assert.ok(items.some(i => i.id === 'page:files'))
  assert.ok(items.some(i => i.id === 'page:life'))
  assert.ok(items.some(i => i.id === 'page:freeboard'))
  assert.ok(items.some(i => i.id === 'action:shortcuts'))
  assert.ok(!items.some(i => i.primary.kind === 'hub'))
  assert.ok(!items.some(i => i.primary.kind === 'atlas'))
})

test('shortcuts catalog covers real navigation/dialog bindings and filters cleanly', () => {
  assert.ok(sc.SHORTCUT_GROUPS.length >= 4)
  const k = sc.filterShortcutGroups('Ctrl+K')
  assert.ok(k.some(g => g.items.some(i => i.keys.includes('Ctrl+K'))))
  const alt = sc.filterShortcutGroups('项目全景')
  assert.ok(alt.length >= 1)
  const none = sc.filterShortcutGroups('不存在的组合键xyz')
  assert.equal(none.length, 0)
  assert.equal(sc.PROJECT_HUB_TABS.length, 9)
})
