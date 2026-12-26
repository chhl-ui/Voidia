export type ProjectHubTab =
  | 'home'
  | 'studies'
  | 'experiments'
  | 'findings'
  | 'decisions'
  | 'timeline'
  | 'assets'
  | 'impact'
  | 'health'

export interface ProjectHubTabMeta {
  id: ProjectHubTab
  label: string
  section: 0 | 1 | 2
  shortcut: string
  keywords: string[]
}

export const PROJECT_HUB_TABS: readonly ProjectHubTabMeta[] = [
  { id: 'home', label: '项目全景', section: 0, shortcut: 'Alt+1', keywords: ['project', 'hub', '全景', '概览'] },
  { id: 'studies', label: '研究推演', section: 1, shortcut: 'Alt+2', keywords: ['study', '假设', '推演', '证伪'] },
  { id: 'experiments', label: '实验室', section: 1, shortcut: 'Alt+3', keywords: ['lab', 'experiment', '实验', '数据', '图表', '报告'] },
  { id: 'findings', label: '结论与证据', section: 1, shortcut: 'Alt+4', keywords: ['finding', 'evidence', '结论', '证据', '溯源'] },
  { id: 'decisions', label: '分支决策', section: 1, shortcut: 'Alt+5', keywords: ['decision', '方案', '对比', '决策'] },
  { id: 'timeline', label: '时间轴', section: 2, shortcut: 'Alt+6', keywords: ['timeline', '历史', '里程碑'] },
  { id: 'assets', label: '成果中心', section: 2, shortcut: 'Alt+7', keywords: ['asset', '版本', '导出', 'zip', '成果'] },
  { id: 'impact', label: '影响追踪', section: 2, shortcut: 'Alt+8', keywords: ['impact', '变化', '复核', '影响'] },
  { id: 'health', label: '研究体检', section: 2, shortcut: 'Alt+9', keywords: ['health', '体检', '巡检', '检查'] },
] as const

export interface ShortcutEntry {
  keys: string[]
  label: string
  note?: string
}

export interface ShortcutGroup {
  id: string
  title: string
  items: ShortcutEntry[]
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    id: 'global',
    title: '全局与快速直达',
    items: [
      { keys: ['Ctrl+K'], label: '快速查找与命令面板', note: '按 Enter 预览会话，Ctrl+Enter 直接切换活会话' },
      { keys: ['Ctrl+/'], label: '打开快捷键速查', note: '非输入区也可按 ?' },
      { keys: ['Alt+Space'], label: '显示或隐藏主工作台', note: '系统全局呼出' },
      { keys: ['Ctrl+Alt+Space'], label: '呼出随手记浮窗', note: '浮窗内 Ctrl+Enter 确认，Esc 收起' },
      { keys: ['Ctrl+Shift+P'], label: '切换人格频道', note: 'Voidia 与普瑞赛斯独立对话流' },
      { keys: ['F5'], label: '刷新当前页面' },
    ],
  },
  {
    id: 'nav',
    title: '模块与工作台布局',
    items: [
      { keys: ['Ctrl+1', '…', 'Ctrl+7'], label: '切换主页面', note: '总览 / 项目与会话 / 文件 / 记忆 / 探索 / 系统 / 生活' },
      { keys: ['Ctrl+0'], label: '打开系统与扩展' },
      { keys: ['Ctrl+T'], label: '打开任务账本' },
      { keys: ['Ctrl+M'], label: '打开或离开神经画布' },
      { keys: ['Ctrl+B'], label: '打开离线自由白板' },
      { keys: ['Ctrl+\\'], label: '在并排与仅对话间切换' },
      { keys: ['←', '→', 'Home'], label: '调整或复位对话栏宽度', note: '需先聚焦中间分隔线' },
    ],
  },
  {
    id: 'chat',
    title: '对话与操作审批',
    items: [
      { keys: ['Enter'], label: '发送消息或执行命令', note: 'Shift+Enter 换行' },
      { keys: ['/'], label: '呼出斜杠命令建议', note: 'Tab 或 Enter 补全，Esc 关闭' },
      { keys: ['Ctrl+F'], label: '查找当前对话消息', note: 'Enter / Shift+Enter 前后跳转' },
      { keys: ['Y', 'N'], label: '单次允许或拒绝审批', note: '不在输入框与弹窗内时生效' },
    ],
  },
  {
    id: 'canvas-files',
    title: '画布、白板与文件',
    items: [
      { keys: ['Ctrl+Shift+F'], label: '在神经画布中景查找节点' },
      { keys: ['T', 'Tab', 'L', 'P', 'V'], label: '白板便签 / 分支 / 连线 / 手绘 / 选择' },
      { keys: ['F', 'Ctrl+D', 'Ctrl+Z'], label: '白板适应全部 / 复制 / 撤销' },
      { keys: ['←', '→', 'F2', 'Ctrl+S'], label: '文件预览切换 / 重命名 / 保存文本' },
    ],
  },
  {
    id: 'project-hub',
    title: '项目全景弹窗',
    items: [
      { keys: ['Alt+1', '…', 'Alt+9'], label: '直切项目全景 9 个视图', note: '全景 / 推演 / 实验室 / 结论 / 决策 / 时间轴 / 成果 / 影响 / 体检' },
      { keys: ['Alt+[', 'Alt+]'], label: '切换上一项 / 下一项项目视图' },
      { keys: ['Space'], label: '按住速览结论依据', note: '在结论与证据页选中条目时生效' },
      { keys: ['Esc'], label: '关闭当前弹窗或返回' },
    ],
  },
] as const

export function filterShortcutGroups(query: string): ShortcutGroup[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return SHORTCUT_GROUPS.map(g => ({ ...g, items: [...g.items] }))
  const matched: ShortcutGroup[] = []
  for (const group of SHORTCUT_GROUPS) {
    const groupTitle = group.title.toLowerCase()
    const items = group.items.filter(item => {
      const hay = [groupTitle, item.label, item.note ?? '', ...item.keys].join(' ').toLowerCase()
      return tokens.every(t => hay.includes(t))
    })
    if (items.length) matched.push({ ...group, items })
  }
  return matched
}
