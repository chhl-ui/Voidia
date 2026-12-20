import { sha256hex } from '../../chain/index.ts'

export function sanitizeFileSlug(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]+/g, '_')
  if (cleaned.length > 0 && cleaned.length <= 80 && cleaned === id) return cleaned
  return `${cleaned.slice(0, 32) || 'session'}-${sha256hex(id).slice(0, 12)}`
}
