/** 占位符密钥识别（纯函数、零宿主依赖；供云端路由与原生隔离驱动共享）。 */
const PLACEHOLDER_KEYS: ReadonlySet<string> = new Set([
  'llama-local',
  'strata-local',
  'local',
  'placeholder',
  'dummy',
])

export function isPlaceholderApiKey(raw: string | undefined): boolean {
  if (typeof raw !== 'string') return true
  const trimmed = raw.trim()
  if (trimmed === '') return true
  return PLACEHOLDER_KEYS.has(trimmed.toLowerCase())
}
