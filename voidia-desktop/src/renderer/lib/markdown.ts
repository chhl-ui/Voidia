/**
 * Markdown 渲染桥：复用 legacy `renderer\pixel\markdown.js`（零依赖、转义所有原始 HTML、
 * 仅白名单标签与 http/https/mailto 链接；已由 test\markdown.test.cjs 覆盖）。
 *
 * 唯一改动：旧渲染器给表格单元格输出 `style="text-align:…"`，在收紧后的 CSP
 * （`style-src 'self'`，无 `unsafe-inline`）下会被拦截，这里改写为等价 class，
 * 由 styles.css 里的 `.md-align-*` 规则承载。
 */

// @ts-ignore legacy IIFE 脚本（无类型声明）；运行时挂载 window.VOIDIAMarkdown
import '../../../renderer/pixel/markdown.js'

interface MarkdownApi {
  renderMarkdown(text: string): string
  highlightCode(code: string, lang: string): string
}

export function highlightCode(text:string, lang:string) {
  const api = (window as unknown as { VOIDIAMarkdown?: MarkdownApi }).VOIDIAMarkdown
  return api?.highlightCode(text,lang) ?? ''
}

function sanitizeForCsp(html: string): string {
  return html.replace(/style="text-align:(left|center|right)"/g, (_m, align: string) => `class="md-align-${align}"`)
}

/** 返回已做 CSP 清洗的 HTML；legacy 渲染器缺失或抛错时返回空串（调用方回退纯文本）。 */
export function renderMarkdownHtml(text: string): string {
  const api = (window as unknown as { VOIDIAMarkdown?: MarkdownApi }).VOIDIAMarkdown
  if (!api || typeof api.renderMarkdown !== 'function') return ''
  try {
    return sanitizeForCsp(api.renderMarkdown(text))
  } catch {
    return ''
  }
}
