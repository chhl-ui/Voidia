/** Only these optional tool factories can be switched off. Core services have no entry. */
export const BUILTIN_PLUGINS = Object.freeze({
  sessions: '会话检索',
  intents: '意图提醒',
  firecrawl: 'Firecrawl 联网',
  academic: '学术检索',
  skills: '技能管理',
  kb: '知识库检索',
  artifacts: '交付物自检',
  'doc-inspect': '文档结构检查',
  subtask: '子任务',
  fanout: '并行专才',
  exploration: '探索与黑板',
})

export type BuiltinPluginId = keyof typeof BUILTIN_PLUGINS

export function isBuiltinPlugin(id: unknown): id is BuiltinPluginId {
  return typeof id === 'string' && Object.hasOwn(BUILTIN_PLUGINS, id)
}
