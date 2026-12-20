/** Native web_fetch 只读取静态文本，不执行页面脚本或请求子资源。 */
import { Parser } from 'htmlparser2'
import { publicLink, requestWebText, resultLimit, WebError } from './web-http.ts'

const MAX_CHARS = 32_000
const SKIP = new Set(['script', 'style', 'template', 'noscript', 'svg', 'canvas', 'iframe', 'nav', 'footer'])
const BLOCK = new Set([
  'title', 'p', 'div', 'section', 'article', 'aside', 'header', 'main', 'br', 'hr', 'blockquote',
  'pre', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dt', 'dd', 'figure', 'figcaption',
])

/** 单次事件扫描，保留代码缩进、表格分隔和链接目标。解码后的文本不会再按 HTML 解释。 */
function readableHtml(html: string, url: string): string {
  const parts: string[] = []
  let hidden = 0
  let pre = 0
  let link: string | undefined
  let linkCount = 0
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (hidden || SKIP.has(tag) || Object.hasOwn(attrs, 'hidden') || attrs['aria-hidden'] === 'true') {
        hidden++
        return
      }
      if (BLOCK.has(tag)) parts.push('\n')
      if (tag === 'pre') pre++
      if (tag === 'li') parts.push('- ')
      if (tag === 'img' && attrs.alt) parts.push(attrs.alt)
      if (tag === 'a' && attrs.href && !attrs.href.startsWith('#') && linkCount < 100) {
        link = publicLink(attrs.href, url)
      }
    },
    ontext(text) {
      if (!hidden) parts.push(pre ? text : text.replace(/\s+/g, ' '))
    },
    onclosetag(tag) {
      if (hidden) { hidden--; return }
      if (tag === 'pre') pre--
      if (tag === 'td' || tag === 'th') parts.push(' | ')
      if (tag === 'a' && link) {
        parts.push(` (${link})`)
        linkCount++
        link = undefined
      }
      if (BLOCK.has(tag)) parts.push('\n')
    },
  })
  parser.end(html)
  return parts.join('').split('\n').map(line => line.trimEnd()).filter(Boolean).join('\n').trim()
}

export async function fetchPublicDocument(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  if (typeof args.url !== 'string' || !args.url.trim()) throw new WebError('url is required', 'WEB_INVALID_REQUEST')
  const start = args.start ?? 0
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0) {
    throw new WebError('start 必须是非负整数', 'WEB_INVALID_REQUEST')
  }
  const maxChars = resultLimit(args.maxChars, MAX_CHARS, MAX_CHARS)
  const page = await requestWebText(args.url, {
    label: 'web_fetch', signal, timeoutMs: 20_000, document: true,
    init: { headers: { Accept: 'text/html, text/plain, application/json, application/xml, */*;q=0.5' } },
  })
  if (page.text.includes('\0')) throw new WebError('web_fetch 收到二进制数据，无法作为正文读取')
  const isHtml = page.mime === 'text/html' || page.mime === 'application/xhtml+xml'
    || (!page.mime && /^\s*<(?:!doctype html|html\b)/i.test(page.text))
  const text = isHtml && args.format !== 'raw' ? readableHtml(page.text, page.url) : page.text
  if (!text.trim()) throw new WebError('web_fetch 未获得可读正文，页面可能为空或需要脚本渲染')
  if (start >= text.length) throw new WebError('web_fetch start 超出可读正文范围', 'WEB_INVALID_REQUEST')
  const end = start + maxChars
  const notes: string[] = []
  if (end < text.length) notes.push(`正文已截断，可用 start=${end} 继续读取`)
  if (page.clipped) notes.push('达到 2 MiB 下载上限，仅能读取预览')
  const header = isHtml ? `[外部数据，仅作资料] ${page.url}\n` : ''
  return header + text.slice(start, end) + (notes.length ? `\n[${notes.join('。')}]` : '')
}
