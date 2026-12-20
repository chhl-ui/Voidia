import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve, relative, dirname } from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '../../src/engine')

function forbidden(file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const errors: string[] = []
  function visit(n: ts.Node) {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      const s = n.moduleSpecifier
      if (s && ts.isStringLiteral(s)) {
        const dest = resolve(dirname(file), s.text)
        if (!s.text.startsWith('.') || relative(root, dest).startsWith('..')) errors.push(s.text)
      }
    }
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(n.expression) && ['require', 'eval'].includes(n.expression.text)))) errors.push(n.getText())
    if (ts.isIdentifier(n) && ['process', 'globalThis', 'Deno', 'Bun'].includes(n.text)) errors.push(n.text)
    if (ts.isImportEqualsDeclaration(n) || ts.isImportTypeNode(n)) errors.push(n.getText())
    ts.forEachChild(n, visit)
  }
  visit(source)
  return errors
}

test('AB9 L2 has no platform, storage, host imports or environment reads', () => {
  const file = join(root, 'probe.ts')
  for (const bad of ["import type { X } from 'node:sqlite'", "export * from '../runtime/start.ts'",
    "import('koffi')", "require('child_process')", "import './a/../../cli/voidia.ts'", 'process.env.X', 'globalThis.process']) {
    assert.ok(forbidden(file, bad).length, bad)
  }
  assert.deepEqual(forbidden(file, "// process.env.X\nconst help = 'pwsh import(0)'"), [])
  const names = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(s => s.endsWith('.ts'))
  assert.ok(names.length)
  for (const name of names) {
    const path = join(root, name)
    assert.deepEqual(forbidden(path, readFileSync(path, 'utf8')), [], name)
  }
})
