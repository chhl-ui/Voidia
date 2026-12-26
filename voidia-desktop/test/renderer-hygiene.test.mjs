import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const rendererDir = path.join(root, 'src', 'renderer')

function walk(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full)
  }
  return out
}

test('renderer source contains zero blocking window.confirm / alert / prompt calls', () => {
  const violations = []
  for (const file of walk(rendererDir)) {
    const src = fs.readFileSync(file, 'utf8')
    const rel = path.relative(root, file).replace(/\\/g, '/')
    if (/\bwindow\.(confirm|alert|prompt)\s*\(/.test(src)) {
      violations.push(`${rel}: window.confirm/alert/prompt`)
    }
    // Detect bare confirm('...') / alert('...') / prompt('...') string-argument global calls
    // while allowing local React state setters such as confirm(true) / confirm('') / alert(null).
    if (/(?<![.\w])(confirm|alert|prompt)\s*\(\s*(['"`][^'"`]+|['"`]\s*\+)/.test(src)) {
      violations.push(`${rel}: bare confirm/alert/prompt`)
    }
  }
  assert.deepEqual(violations, [])
})

test('ConfirmDialog component exists and uses native <dialog> showModal', () => {
  const file = path.join(rendererDir, 'components', 'ConfirmDialog.tsx')
  assert.ok(fs.existsSync(file), 'ConfirmDialog.tsx must exist')
  const src = fs.readFileSync(file, 'utf8')
  assert.match(src, /export function ConfirmDialog/)
  assert.match(src, /\.showModal\(\)/)
})

test('Icon.tsx defines shield & xray and PolicyCapsule / CommsPanel do not reuse overview icon', () => {
  const iconSrc = fs.readFileSync(path.join(rendererDir, 'components', 'Icon.tsx'), 'utf8')
  const policySrc = fs.readFileSync(path.join(rendererDir, 'components', 'PolicyCapsule.tsx'), 'utf8')
  const commsSrc = fs.readFileSync(path.join(rendererDir, 'components', 'CommsPanel.tsx'), 'utf8')
  assert.match(iconSrc, /\bshield\s*:/)
  assert.match(iconSrc, /\bxray\s*:/)
  assert.doesNotMatch(policySrc, /name="overview"/)
  assert.doesNotMatch(commsSrc, /name="overview"/)
})

test('SynapseCanvas.tsx stays decomposed under 1000 lines with dedicated subcomponents', () => {
  const dir = path.join(rendererDir, 'components')
  const mainLines = fs.readFileSync(path.join(dir, 'SynapseCanvas.tsx'), 'utf8').replace(/\r\n/g, '\n').split('\n').length
  assert.ok(mainLines <= 1000, `SynapseCanvas.tsx grew to ${mainLines} lines (limit 1000)`)
  for (const name of ['SynapseStarMap.tsx', 'SynapseCard.tsx', 'SynapseInspector.tsx', 'SynapseToolbar.tsx', 'SynapseStageLayer.tsx']) {
    assert.ok(fs.existsSync(path.join(dir, name)), `${name} must exist`)
  }
  assert.ok(fs.existsSync(path.join(rendererDir, 'lib', 'useSynapseData.ts')), 'useSynapseData.ts must exist')
  assert.ok(fs.existsSync(path.join(rendererDir, 'lib', 'useSynapseGestures.ts')), 'useSynapseGestures.ts must exist')
})
