/** Normalization gate: local markdown link checker. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeTmp } from '../support/tmp.ts'
import { checkDocLinks } from '../../scripts/check-doc-links.mjs'

test('doc link checker: valid relative/file links pass; broken local links are reported; external/inline/fenced links ignored', () => {
  const t = makeTmp('voidia-doc-links-')
  try {
    mkdirSync(join(t.dir, 'docs'), { recursive: true })
    writeFileSync(join(t.dir, 'README.md'), 'root target\n', 'utf8')
    const goodUrl = pathToFileURL(join(t.dir, 'README.md')).href
    writeFileSync(join(t.dir, 'docs', 'good.md'), [
      '# good',
      '[root](../README.md)',
      `[file](${goodUrl})`,
      '[external](https://example.com)',
      '[anchor](#section)',
      '`[inline](../missing.md)`',
      '```md',
      '[fenced](../missing.md)',
      '```',
      '[dangling](../missing.md)',
      '[dangling file](file:///C:/definitely-not-a-voidia-doc-target.md)',
    ].join('\n'), 'utf8')
    const out = checkDocLinks(t.dir)
    assert.equal(out.files, 2)
    assert.equal(out.checked, 4, `checked=${out.checked} (root link, file link, two broken links)`)
    assert.equal(out.broken.length, 2)
    assert.equal(out.broken[0]!.file, 'docs/good.md')
    assert.equal(out.broken[0]!.target, '../missing.md')
    assert.match(out.broken[1]!.target, /^file:/)
  } finally { t.cleanup() }
})
