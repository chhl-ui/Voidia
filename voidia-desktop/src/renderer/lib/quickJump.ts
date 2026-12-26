import type { ProjectHubTab } from './shortcuts'

export type JumpGroup = 'recent' | 'project' | 'page' | 'action' | 'session'

export type JumpActionKind =
  | { kind: 'route'; route: string }
  | { kind: 'freeboard' }
  | { kind: 'synapse' }
  | { kind: 'starmap' }
  | { kind: 'hub'; project: string; tab: ProjectHubTab }
  | { kind: 'atlas' }
  | { kind: 'desk-tools' }
  | { kind: 'clip-tray' }
  | { kind: 'shortcuts' }
  | { kind: 'layout'; mode: 'closed' | 'split' | 'wide' }
  | { kind: 'persona' }
  | { kind: 'new-session' }
  | { kind: 'toggle-rail' }
  | { kind: 'preview-session'; sessionId: string }
  | { kind: 'switch-session'; sessionId: string }

export interface JumpItem {
  id: string
  group: JumpGroup
  name: string
  hint: string
  icon: string
  shortcut?: string
  keywords?: string[]
  primary: JumpActionKind
  secondary?: {
    label: string
    shortcut: string
    action: JumpActionKind
  }
}

export interface JumpSessionInput {
  sessionId: string
  title?: string
  preview?: string
  turnCount?: number
  live?: boolean
  resumable?: boolean
  project?: string
}

export interface JumpContext {
  online: boolean
  locked: boolean
  canCreate: boolean
  view: 'prts' | 'priestess'
  mode: 'closed' | 'split' | 'wide'
  compact: boolean
  canvasLayoutSupported: boolean
  hasStarMap: boolean
  deskReady: boolean
  deskEnabled: boolean
  trayOpen: boolean
  canOpenAtlas: boolean
  currentProject?: string
  projectNames?: string[]
  currentSessionId?: string
  sessions: JumpSessionInput[]
  recentIds?: string[]
}

const RECENT_KEY = 'voidia.jump.recent.v1'
const MAX_RECENT = 4

export const JUMP_GROUP_LABELS: Record<JumpGroup, string> = {
  recent: '最近使用',
  project: '当前项目与研究',
  page: '页面与视图',
  action: '快捷操作与项目',
  session: '会话记录',
}

const HUB_ITEMS: ReadonlyArray<{
  tab: ProjectHubTab
  name: string
  icon: string
  shortcut: string
  keywords: string[]
}> = [
  { tab: 'home', name: '项目全景', icon: 'nodes', shortcut: 'Alt+1', keywords: ['project', 'hub', '全景', '概览'] },
  { tab: 'studies', name: '研究推演', icon: 'branch', shortcut: 'Alt+2', keywords: ['study', '假设', '推演', '证伪'] },
  { tab: 'experiments', name: '实验室', icon: 'report', shortcut: 'Alt+3', keywords: ['lab', 'experiment', '实验', '数据', '图表', '报告'] },
  { tab: 'findings', name: '结论与证据', icon: 'check', shortcut: 'Alt+4', keywords: ['finding', 'evidence', '结论', '证据', '溯源'] },
  { tab: 'decisions', name: '分支决策', icon: 'merge', shortcut: 'Alt+5', keywords: ['decision', '方案', '对比', '决策'] },
  { tab: 'timeline', name: '时间轴', icon: 'clock', shortcut: 'Alt+6', keywords: ['timeline', '历史', '里程碑'] },
  { tab: 'assets', name: '成果中心', icon: 'save', shortcut: 'Alt+7', keywords: ['asset', '版本', '导出', 'zip', '成果'] },
  { tab: 'impact', name: '影响追踪', icon: 'alert', shortcut: 'Alt+8', keywords: ['impact', '变化', '复核', '影响'] },
  { tab: 'health', name: '研究体检', icon: 'sentinel', shortcut: 'Alt+9', keywords: ['health', '体检', '巡检', '检查'] },
]

function displaySessionName(s: JumpSessionInput): string {
  return s.title || s.preview || (s.turnCount ? s.sessionId : '新会话')
}

export function readRecentJumpIds(storage?: Pick<Storage, 'getItem'> | null): string[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(RECENT_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 120).slice(0, MAX_RECENT)
  } catch {
    return []
  }
}

export function recordRecentJumpId(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  id: string,
): string[] {
  if (!storage || !id || id.startsWith('session:')) return readRecentJumpIds(storage)
  const prev = readRecentJumpIds(storage)
  const next = [id, ...prev.filter(item => item !== id)].slice(0, MAX_RECENT)
  try {
    storage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage quota/sandbox errors.
  }
  return next
}

export function buildJumpItems(ctx: JumpContext): JumpItem[] {
  const items: JumpItem[] = []

  // 1. Current project P0-P5 direct views (only when online and inside a project)
  if (ctx.online && ctx.currentProject) {
    for (const h of HUB_ITEMS) {
      items.push({
        id: `hub:${h.tab}`,
        group: 'project',
        name: h.name,
        hint: h.tab === 'home' ? `当前项目 · ${ctx.currentProject}` : `项目全景 · ${ctx.currentProject}`,
        icon: h.icon,
        keywords: [...h.keywords, ctx.currentProject],
        primary: { kind: 'hub', project: ctx.currentProject, tab: h.tab },
      })
    }
  }

  // 2. Core pages & sub-views (keep exact names and avoid colliding with '知识库')
  const corePages: Array<{
    route: string
    name: string
    hint: string
    icon: string
    shortcut?: string
    keywords?: string[]
    primary?: JumpActionKind
  }> = [
    { route: 'overview', name: '总览', hint: '工作区', icon: 'overview', shortcut: 'Ctrl+1', keywords: ['home', '首页', '工作动态'] },
    { route: 'projects', name: '项目与会话', hint: '工作区', icon: 'projects', shortcut: 'Ctrl+2', keywords: ['project', 'session', 'git', '回收站'] },
    { route: 'tasks', name: '任务账本', hint: '工作区', icon: 'tasks', shortcut: 'Ctrl+T', keywords: ['task', 'ledger', '验收', '交付'] },
    { route: 'files', name: '文件', hint: '工作区', icon: 'files', shortcut: 'Ctrl+3', keywords: ['file', 'pdf', 'office', '文档'] },
    {
      route: 'whiteboard',
      name: '认知画布',
      hint: '工作区',
      icon: 'whiteboard',
      shortcut: ctx.canvasLayoutSupported ? 'Ctrl+M' : 'Ctrl+B',
      keywords: ['canvas', '画布'],
      primary: ctx.canvasLayoutSupported ? { kind: 'synapse' } : { kind: 'freeboard' },
    },
    { route: 'life', name: '生活', hint: '工作区', icon: 'life', shortcut: 'Ctrl+7', keywords: ['calendar', '日历', '时光轴', '心愿', '日程'] },
    { route: 'memory', name: '记忆与提醒', hint: '智能', icon: 'memory', shortcut: 'Ctrl+4', keywords: ['memory', '长期记忆', '提醒'] },
    { route: 'explore', name: '探索与后台', hint: '智能', icon: 'explore', shortcut: 'Ctrl+5', keywords: ['explore', 'background', '接力', '编队'] },
    { route: 'sentinel', name: '系统与扩展', hint: '系统', icon: 'sentinel', shortcut: 'Ctrl+6', keywords: ['system', 'health', '系统健康'] },
  ]

  for (const p of corePages) {
    items.push({
      id: `page:${p.route}`,
      group: 'page',
      name: p.name,
      hint: p.hint,
      icon: p.icon,
      shortcut: p.shortcut,
      keywords: p.keywords,
      primary: p.primary ?? { kind: 'route', route: p.route },
    })
  }

  items.push({
    id: 'page:freeboard',
    group: 'page',
    name: '自由白板',
    hint: '认知画布',
    icon: 'whiteboard',
    shortcut: 'Ctrl+B',
    keywords: ['board', '无限白板', '便签', '手绘'],
    primary: { kind: 'freeboard' },
  })
  if (ctx.canvasLayoutSupported) {
    items.push({
      id: 'page:synapse',
      group: 'page',
      name: '神经画布',
      hint: '认知画布',
      icon: 'nodes',
      shortcut: 'Ctrl+M',
      keywords: ['synapse', '分支', '节点'],
      primary: { kind: 'synapse' },
    })
  }
  if (ctx.canvasLayoutSupported && ctx.hasStarMap) {
    items.push({
      id: 'page:starmap',
      group: 'page',
      name: '远景星图',
      hint: '认知画布',
      icon: 'nodes',
      keywords: ['star', '星图', '关系'],
      primary: { kind: 'starmap' },
    })
  }
  if (ctx.online && ctx.canOpenAtlas) {
    items.push({
      id: 'page:atlas',
      group: 'page',
      name: '个人知识网络',
      hint: '跨项目图谱',
      icon: 'nodes',
      keywords: ['atlas', '图谱', '脉络', '跨项目', '引用'],
      primary: { kind: 'atlas' },
    })
  }

  const subViews: Array<{ route: string; id: string; name: string; hint: string; icon: string; keywords: string[] }> = [
    { route: 'kb', id: 'page:kb', name: '活知识库', hint: '记忆与提醒', icon: 'book', keywords: ['kb', '文献', '资料'] },
    { route: 'intents', id: 'page:intents', name: '意图与提醒', hint: '记忆与提醒', icon: 'proactive', keywords: ['intent', 'reminder', '计划', '待办提醒'] },
    { route: 'proactive', id: 'page:proactive', name: '主动与边注', hint: '记忆与提醒', icon: 'sticky', keywords: ['proactive', 'note', '边注', '留言'] },
    { route: 'evolution', id: 'page:policy', name: '权限与工具', hint: '系统与扩展', icon: 'evolution', keywords: ['policy', 'grant', '权限', '授权', '策略', '沙箱', '工具目录'] },
    { route: 'evolution', id: 'page:evolution', name: '演进与插件', hint: '系统与扩展', icon: 'evolution', keywords: ['plugin', 'mcp', 'skill', '插件', '组合包', '演进资产'] },
    { route: 'devices', id: 'page:devices', name: '设备', hint: '系统与扩展', icon: 'devices', keywords: ['device', '硬件', '孪生'] },
  ]
  for (const sv of subViews) {
    items.push({
      id: sv.id,
      group: 'page',
      name: sv.name,
      hint: sv.hint,
      icon: sv.icon,
      keywords: sv.keywords,
      primary: { kind: 'route', route: sv.route },
    })
  }

  // 3. Workbench tools, quick actions, and other projects
  if (ctx.deskReady) {
    items.push({
      id: 'action:desk-tools',
      group: 'action',
      name: '工作台布局与现场',
      hint: ctx.deskEnabled ? '多面板已启用' : '多面板预设与工作现场',
      icon: 'desk',
      keywords: ['workbench', 'layout', 'scene', '多面板', '预设', '现场'],
      primary: { kind: 'desk-tools' },
    })
    items.push({
      id: 'action:clip-tray',
      group: 'action',
      name: '思考暂存区',
      hint: ctx.trayOpen ? '收起底部暂存区' : '展开底部暂存区',
      icon: 'tray',
      keywords: ['clip', 'tray', '暂存', '剪贴', '收纳'],
      primary: { kind: 'clip-tray' },
    })
  }

  items.push({
    id: 'action:shortcuts',
    group: 'action',
    name: '快捷键速查',
    hint: '查看全部键盘操作',
    icon: 'help',
    shortcut: 'Ctrl+/',
    keywords: ['shortcut', 'keybind', 'keys', '帮助', '按键', '速查'],
    primary: { kind: 'shortcuts' },
  })

  if (ctx.online && ctx.canCreate) {
    items.push({
      id: 'action:new-session',
      group: 'action',
      name: '新建会话',
      hint: '开启空白对话',
      icon: 'plus',
      keywords: ['new', 'chat', '新建对话'],
      primary: { kind: 'new-session' },
    })
  }

  if (ctx.online && !ctx.locked) {
    items.push({
      id: 'action:persona',
      group: 'action',
      name: ctx.view === 'prts' ? '切换到普瑞赛斯' : '切换到 Voidia',
      hint: '人格频道',
      icon: 'switch',
      shortcut: 'Ctrl+Shift+P',
      keywords: ['persona', '人格', '频道', 'voidia', '普瑞赛斯'],
      primary: { kind: 'persona' },
    })
  }

  if (ctx.mode !== 'closed') {
    items.push({
      id: 'action:layout-closed',
      group: 'action',
      name: '仅显示工作区',
      hint: '收起右侧对话栏',
      icon: 'single',
      keywords: ['layout', '布局', '单栏', '收起对话'],
      primary: { kind: 'layout', mode: 'closed' },
    })
  }
  if (ctx.mode !== 'split') {
    items.push({
      id: 'action:layout-split',
      group: 'action',
      name: '并排布局',
      hint: '工作区与对话并排',
      icon: 'split',
      keywords: ['layout', '布局', '分屏', '并排'],
      primary: { kind: 'layout', mode: 'split' },
    })
  }
  if (ctx.mode !== 'wide') {
    items.push({
      id: 'action:layout-wide',
      group: 'action',
      name: '仅显示对话',
      hint: '展开全宽对话',
      icon: 'chat',
      shortcut: 'Ctrl+\\',
      keywords: ['layout', '布局', '全宽', '展开对话'],
      primary: { kind: 'layout', mode: 'wide' },
    })
  }

  items.push({
    id: 'action:toggle-rail',
    group: 'action',
    name: ctx.compact ? '展开左侧导航栏' : '收起左侧导航栏',
    hint: '侧栏视图',
    icon: 'panel',
    keywords: ['rail', 'sidebar', '侧边栏', '导航栏'],
    primary: { kind: 'toggle-rail' },
  })

  if (ctx.online && ctx.projectNames?.length) {
    for (const proj of ctx.projectNames) {
      if (proj === ctx.currentProject) continue
      items.push({
        id: `project:${proj}`,
        group: 'action',
        name: proj,
        hint: '打开项目全景',
        icon: 'projects',
        keywords: ['项目', 'project', '全景'],
        primary: { kind: 'hub', project: proj, tab: 'home' },
      })
    }
  }

  // 4. Sessions (Enter keeps history preview contract; live/resumable gets Ctrl+Enter switch)
  if (ctx.online) {
    for (const s of ctx.sessions) {
      const name = displaySessionName(s)
      const isCurrent = s.sessionId === ctx.currentSessionId
      const canSwitch = !ctx.locked && !isCurrent && !!(s.live || s.resumable)
      const hintParts = [s.project ? `会话 · ${s.project}` : '会话记录']
      if (isCurrent) hintParts.push('当前')
      items.push({
        id: `session:${s.sessionId}`,
        group: 'session',
        name,
        hint: hintParts.join(' · '),
        icon: 'chat',
        keywords: [s.sessionId, ...(s.project ? [s.project] : [])],
        primary: { kind: 'preview-session', sessionId: s.sessionId },
        ...(canSwitch
          ? {
              secondary: {
                label: '切换',
                shortcut: 'Ctrl+Enter',
                action: { kind: 'switch-session', sessionId: s.sessionId },
              },
            }
          : {}),
      })
    }
  }

  // Apply recent boost metadata (stored as order hint; actual promotion happens on empty query)
  if (ctx.recentIds?.length) {
    const byId = new Map(items.map(i => [i.id, i]))
    const recentOrder = ctx.recentIds.filter(id => byId.has(id))
    if (recentOrder.length) {
      const recentSet = new Set(recentOrder)
      const promoted = recentOrder.map(id => ({ ...byId.get(id)!, group: 'recent' as JumpGroup }))
      const rest = items.filter(i => !recentSet.has(i.id))
      return [...promoted, ...rest]
    }
  }

  return items
}

function matchRank(item: JumpItem, tokens: string[], raw: string): number {
  const name = item.name.toLowerCase()
  const hint = item.hint.toLowerCase()
  const kw = (item.keywords ?? []).join(' ').toLowerCase()
  const all = `${name} ${hint} ${kw}`
  if (!tokens.every(t => all.includes(t))) return -1
  if (name === raw) return 0
  if (name.startsWith(raw)) return 1
  if (name.includes(raw)) return 2
  if (tokens.every(t => name.includes(t))) return 3
  return 4
}

export function filterJumpItems(items: JumpItem[], query: string, limit = 40): JumpItem[] {
  const raw = query.trim().toLowerCase()
  if (!raw) return items.slice(0, limit)
  const tokens = raw.split(/\s+/).filter(Boolean)
  const scored: Array<{ item: JumpItem; rank: number; idx: number }> = []
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]
    const rank = matchRank(item, tokens, raw)
    if (rank >= 0) scored.push({ item, rank, idx })
  }
  scored.sort((a, b) => a.rank - b.rank || a.idx - b.idx)
  return scored.slice(0, limit).map(s => s.item)
}

export function groupJumpItems(items: JumpItem[]): Array<{ group: JumpGroup; label: string; items: JumpItem[] }> {
  const order: JumpGroup[] = ['recent', 'project', 'page', 'action', 'session']
  const buckets = new Map<JumpGroup, JumpItem[]>()
  for (const item of items) {
    const list = buckets.get(item.group)
    if (list) list.push(item)
    else buckets.set(item.group, [item])
  }
  const result: Array<{ group: JumpGroup; label: string; items: JumpItem[] }> = []
  for (const group of order) {
    const list = buckets.get(group)
    if (list?.length) result.push({ group, label: JUMP_GROUP_LABELS[group], items: list })
  }
  return result
}
