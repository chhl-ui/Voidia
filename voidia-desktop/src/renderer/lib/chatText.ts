// Quotes travel as readable Markdown in the existing plain-text message. Prefix every line,
// including commands and blank lines. Only the unquoted draft goes into the relay form.
export function composeReply(text:string,quote?:string) {
  const body = text.trim()
  if (!quote) return body
  return quote.split(/\r\n?|\n/).map(line=>'> '+line).join('\n')+'\n\n'+body
}

export function readReply(text:string):{quote?:string;body:string} {
  if (!text.startsWith('> ')) return {body:text}
  const end = text.indexOf('\n\n')
  if (end<0 || end+2===text.length) return {body:text}
  const lines = text.slice(0,end).split('\n')
  if (!lines.every(line=>line.startsWith('> '))) return {body:text}
  return {quote:lines.map(line=>line.slice(2)).join('\n'),body:text.slice(end+2)}
}

export function literalPattern(query:string) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu')
}

// Old hosts can send raw queries or URLs as the title. Only use a known provider or hostname.
export function webActivityLabel(name:unknown, title:unknown):string | undefined {
  switch (name) {
    case 'web_search': return '搜索网页 · DuckDuckGo'
    case 'voidia_web_search': return '搜索网页 · Firecrawl'
    case 'voidia_web_fetch': return '读取网页 · Firecrawl'
    case 'web_fetch':
      return typeof title==='string' && /^读取网页 · (?:[a-z0-9.-]{1,253}|\[[a-f0-9:]+\])$/i.test(title)
        ? title : '读取网页'
    case 'voidia_academic_search':
      return typeof title==='string' && /^检索文献 · (?:arXiv(?: \+ Crossref)?|Crossref)$/.test(title)
        ? title : '检索文献'
  }
}

export function toolActivityLabel(name:unknown, title:unknown):string {
  const web = webActivityLabel(name, title)
  if (web) return web
  const n = typeof name === 'string' ? name.trim() : ''
  if (n === 'read' || n === 'read_image') return '读取文件'
  if (n === 'write' || n === 'edit') return '修改文件'
  if (n === 'glob' || n === 'grep') return '检索代码'
  if (n === 'pwsh' || n === 'bash') return '执行命令'
  if (n.startsWith('voidia_memory_')) return '记忆操作'
  if (n.startsWith('voidia_kb_')) return '知识库检索'
  if (n.startsWith('voidia_task_')) return '任务账本'
  if (n.startsWith('voidia_explore_') || n === 'voidia_fanout') return '探索编排'
  if (n.startsWith('voidia_skill_')) return '技能操作'
  if (n === 'working_directory') return '查看目录'
  if (n !== '' && /^[a-zA-Z0-9_.:-]{1,48}$/.test(n)) return `调用 ${n}`
  return '调用工具'
}
