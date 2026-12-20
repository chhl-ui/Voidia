/** R1/R3 · trusted adapter/probe + interpreter manifest stays tied to the canonical source. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { checkTrustedInstall } from '../../scripts/zemax/check-trusted-install.mjs'

function shaFile(rel: string): string {
  return createHash('sha256').update(readFileSync(fileURLToPath(new URL(rel, import.meta.url)))).digest('hex')
}

test('R3-T8 可信安装清单与仓内源码/owner 配置示例一致；本机安装副本通过版本与依赖校验', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../bench/zemax/trusted-install.json', import.meta.url), 'utf8'))
  assert.equal(manifest.schema, 'zemax-trusted-install-v1')
  const toolLines = readFileSync(new URL('../../tools/zemax-control/MANIFEST.sha256', import.meta.url), 'utf8').trim().split(/\r?\n/)
  assert.equal(toolLines.length, 23)
  for (const line of toolLines) {
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line)
    assert.ok(m, `bad adapter manifest line: ${line}`)
    const name = m![2]
    assert.equal(shaFile(`../../tools/zemax-control/${name}`), m![1], `repo adapter differs from manifest: ${name}`)
    assert.equal(manifest.files[`zemax_control/${name}`], m![1], `trusted manifest differs: ${name}`)
  }
  assert.equal(shaFile('../../scripts/zemax/read_first_order.py'), manifest.files['read_first_order.py'])
  assert.equal(typeof manifest.python.version, 'string')
  assert.match(manifest.python.dependenciesSha256, /^[0-9a-f]{64}$/)

  const example = JSON.parse(readFileSync(new URL('../../bench/zemax/zemax-readonly.config.example.json', import.meta.url), 'utf8'))
  assert.equal(example.cliSha256, manifest.files['zemax_control/cli.py'])
  assert.equal(example.probeSha256, manifest.files['read_first_order.py'])
  const baseline = JSON.parse(readFileSync(new URL('../../bench/zemax/b1-2-singlet.baseline.json', import.meta.url), 'utf8'))
  assert.equal(example.lensSha256, baseline.lens.sha256)
  assert.equal(example.sourceLens.replace(/\\/g, '/').split('/').pop(), baseline.lens.name)

  if (existsSync(manifest.root) && existsSync(manifest.python.exe)) {
    const got = checkTrustedInstall(manifest)
    assert.equal(got.passed, true, JSON.stringify(got.checks.filter((c) => !c.ok)))
  }
})
