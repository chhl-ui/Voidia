import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { verifyArtifact } from '../../src/artifacts/index.ts'
import { makeTmp } from '../support/tmp.ts'

function fixture(t: TestContext) {
  const tmp = makeTmp('voidia-csv-')
  t.after(() => tmp.cleanup())
  return (data: string) => {
    const file = tmp.db('records.csv')
    writeFileSync(file, data)
    return verifyArtifact(file)
  }
}

test('CSV fields may span lines in headers and data, including empty lines and escaped quotes', t => {
  const inspect = fixture(t)
  for (const eol of ['\r\n', '\n', '\r']) {
    const report = inspect(['"id","说明', '（详细）",extra', '1,"a, ""b""', '', 'c",', '  ', '2,"",x'].join(eol))
    assert.deepEqual(report.problems, [])
    assert.deepEqual(report.stats, { rowCount: 3, columnCount: 3, headerBlankCount: 0 })
  }
  assert.equal(inspect('""\n""\n').stats.headerBlankCount, 1)
  assert.equal(inspect('""""\n""\n').stats.headerBlankCount, 0)
  assert.equal(inspect('  \r\n\n').problems[0]?.code, 'csv-empty')
})

test('CSV rejects broken quoting even when comma counts match', t => {
  const inspect = fixture(t)
  for (const [record, code] of [
    ['1,"unfinished', 'csv-unclosed-quote'], ['1,"x""\r\n2,y', 'csv-unclosed-quote'],
    ['1,ab"cd"', 'csv-invalid-quote'], ['1,"abc"extra', 'csv-invalid-quote'],
  ]) {
    const report = inspect('id,value\n' + record)
    assert.equal(report.ok, false, record)
    assert.equal(report.problems[0].code, code)
    assert.match(report.problems[0].detail, /第 2 行/)
  }
})

test('CSV diagnostics preserve the physical start line and limit repeated errors', t => {
  const inspect = fixture(t)
  const report = inspect('\uFEFFid,\r\n1,"x\r\ny"\r\n\r\n' + '2\r\n'.repeat(10000))
  assert.equal(report.stats.rowCount, 10002)
  assert.deepEqual(report.problems.slice(0, 3).map(p => p.code), ['csv-utf8-bom', 'csv-blank-header', 'csv-column-mismatch'])
  assert.match(report.problems[2].detail, /第 5 行/)
  assert.ok(report.problems.length < 30)
  assert.match(report.problems.at(-1)!.detail, /10000/)
})
