import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

function inspect(name: string, text: string) {
  const tree = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const hits: string[] = []
  function visit(n: ts.Node) {
    if (ts.isStringLiteralLike(n)) {
      const parent = n.parent
      const dependency = ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) ||
        ts.isCallExpression(parent) && /^(?:import|require)$/.test(parent.expression.getText())
      if ((dependency && n.text === 'koffi' || ts.isCallExpression(parent) && /\.load$/.test(parent.expression.getText()) &&
        /\.dll$/i.test(n.text)) && !name.startsWith('platform/win32/')) hits.push('ffi')
      if ((/^-(?:Encoded)?Command$/i.test(n.text) || /(?:^|[\\/])(?:pwsh|powershell)\.exe$/i.test(n.text)) &&
          !name.startsWith('execution/shell/pwsh7/')) hits.push('shell')
      if (dependency && /^(?:platform|execution|runtime\/native)\//.test(name) &&
          /^(?:@deepseek-ai\/|(?:node:)?child_process$)|\/sandbox\//.test(n.text)) hits.push('legacy')
    }
    ts.forEachChild(n, visit)
  }
  visit(tree)
  return hits
}
test('AB9 native Win32 bindings, shell templates and frozen legacy exceptions', () => {
  assert.deepEqual(inspect('execution/x.ts', "import('koffi'); ffi.load('a.dll'); spawn('pwsh.exe',['-Command']); import('node:child_process')"),
    ['ffi', 'ffi', 'shell', 'shell', 'legacy'])
  assert.deepEqual(inspect('execution/x.ts', "// require('koffi')\nconst help='use pwsh.exe here'"), [])
  const root = join(import.meta.dirname, '../../src')
  const actual: Record<string, number> = {}
  for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(ts|mjs)$/.test(path)) continue
    const name = path.replaceAll('\\', '/')
    const hits = inspect(name, readFileSync(join(root, path), 'utf8'))
    if (hits.length) actual[name] = hits.length
  }
  assert.deepEqual(actual, {
    'sandbox/appcontainer.ts': 4, 'memory/session-purge.ts': 2, 'sandbox/pwsh-bin.ts': 4,
    'runtime/guards/secret-store.ts': 1, 'runtime/execution/pwsh-pipe-fallback.ts': 1, 'sandbox/workspace-acl.ts': 2,
    'runtime/tools/zemax-host-exec.ts': 2,
  })
})
