/** 同步分类与实际请求共用出站目标。模型不能指定服务端点。 */
export const WEB_HOSTS = {
  firecrawl: 'api.firecrawl.dev',
  duckduckgo: 'html.duckduckgo.com',
  arxiv: 'export.arxiv.org',
  crossref: 'api.crossref.org',
} as const

export type AcademicSource = 'arxiv' | 'crossref'

export function academicSources(args: unknown): AcademicSource[] {
  const a = (args ?? {}) as Record<string, unknown>
  if (typeof a.arxivId === 'string' && a.arxivId.trim()) return ['arxiv']
  if (typeof a.doi === 'string' && a.doi.trim()) return ['crossref']
  const source = typeof a.source === 'string' ? a.source.trim() : ''
  return source === 'arxiv' || source === 'crossref' ? [source] : ['arxiv', 'crossref']
}
