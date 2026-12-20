/**
 * R4 admission audit · preload that records the text of model-provider requests.
 *
 * Loaded only into the audit run's chat-serve process via `--import`. It never
 * writes request headers (the provider Authorization header carries the API key
 * by design), and it records only requests whose URL targets a model endpoint.
 * The text body is written so the admission scanner can search the final set
 * of run tokens against the actual request content after the run.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'

const OUT = process.env.VOIDIA_R4_AUDIT_OUT
if (typeof OUT === 'string' && OUT !== '') {
  mkdirSync(dirname(OUT), { recursive: true })
  const originalFetch = globalThis.fetch
  const providerUrl = /(?:api\.deepseek\.com|\/chat\/completions|\/v1\/messages)(?:[/?#]|$)/i
  let seq = 0

  globalThis.fetch = async function auditedFetch(input, init) {
    try {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : typeof input?.url === 'string' ? input.url : ''
      if (providerUrl.test(url)) {
        let body = ''
        const raw = init?.body
        if (typeof raw === 'string') body = raw
        else if (raw instanceof Uint8Array) body = Buffer.from(raw).toString('utf8')
        else if (raw instanceof ArrayBuffer) body = Buffer.from(raw).toString('utf8')
        else if (input instanceof Request) body = await input.clone().text()
        let parsed = null
        try { parsed = JSON.parse(body) } catch { /* request body is still recorded raw */ }
        const toolNames = Array.isArray(parsed?.tools)
          ? parsed.tools.map((tool) => tool?.function?.name ?? tool?.name).filter((name) => typeof name === 'string')
          : []
        const rec = {
          seq: ++seq,
          ts: new Date().toISOString(),
          url,
          method: init?.method ?? (input instanceof Request ? input.method : 'GET'),
          bodyBytes: Buffer.byteLength(body),
          bodySha256: createHash('sha256').update(body).digest('hex'),
          model: typeof parsed?.model === 'string' ? parsed.model : null,
          toolNames,
          body,
        }
        appendFileSync(OUT, JSON.stringify(rec) + '\n', 'utf8')
      }
    } catch (error) {
      try { appendFileSync(`${OUT}.errors`, String(error?.stack ?? error) + '\n', 'utf8') } catch { /* audit must not break fetch */ }
    }
    return originalFetch.call(this, input, init)
  }
}
