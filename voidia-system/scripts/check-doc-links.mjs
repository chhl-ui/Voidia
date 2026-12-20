#!/usr/bin/env node
/**
 * Normalization gate · check local markdown links in docs/, README.md and AGENTS.md.
 * External URLs, mail links, anchors and inline code are ignored. Fenced code blocks
 * are skipped. Exit 1 with a list when a local target does not exist.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

function markdownFiles(root) {
  const out = []
  for (const name of ['README.md', 'AGENTS.md']) {
    const p = join(root, name)
    if (existsSync(p)) out.push(p)
  }
  const docs = join(root, 'docs')
  if (existsSync(docs)) {
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name)
        if (entry.isDirectory()) walk(p)
        else if (entry.isFile() && entry.name.endsWith('.md')) out.push(p)
      }
    }
    walk(docs)
  }
  return out.sort()
}

/** @returns {{checked:number, files:number, broken:Array<{file:string,line:number,target:string}>}} */
export function checkDocLinks(root = ROOT) {
  const files = markdownFiles(root)
  const broken = []
  let checked = 0
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]
      if (/^\s*(?:```|~~~)/.test(raw)) { inFence = !inFence; continue }
      if (inFence) continue
      const line = raw.replace(/`[^`]*`/g, '')
      for (const match of line.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        let target = match[1].trim().replace(/^<|>$/g, '').replace(/\s+"[^"]*"$/, '')
        if (target === '' || /^(?:https?:|mailto:|#|data:)/i.test(target)) continue
        target = target.split('#')[0]
        if (target === '') continue
        checked += 1
        let resolved
        try {
          if (/^file:/i.test(target)) resolved = fileURLToPath(target)
          else resolved = isAbsolute(target) ? target : resolve(dirname(file), target)
          if (!existsSync(resolved)) {
            let decoded = target
            try { decoded = decodeURIComponent(target) } catch { /* keep original */ }
            resolved = isAbsolute(decoded) ? decoded : resolve(dirname(file), decoded)
          }
        } catch { resolved = '' }
        // A directory link (docs/reference/) is a valid local link too.
        if (resolved === '' || !existsSync(resolved)) {
          broken.push({ file: relative(root, file).replaceAll('\\', '/'), line: i + 1, target })
        }
      }
    }
  }
  return { checked, files: files.length, broken }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const out = checkDocLinks(ROOT)
  for (const b of out.broken) console.error(`${b.file}:${b.line} -> ${b.target}`)
  console.log(`doc links: files=${out.files} checked=${out.checked} broken=${out.broken.length}`)
  process.exit(out.broken.length === 0 ? 0 : 1)
}
