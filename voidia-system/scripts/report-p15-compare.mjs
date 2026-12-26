import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { renderP15Markdown, summarizeP15, verifyP15Dataset } from '../src/bench/p15-compare.ts'

const args = process.argv.slice(2)
const outIdx = args.indexOf('--out')
const outDir = resolve(outIdx >= 0 ? args[outIdx + 1] : 'C:/voidia-benchmark/p15-compare-20261222')
const dataset = JSON.parse(readFileSync(join(process.cwd(), 'bench', 'p15-compare-20261222.json'), 'utf8'))
verifyP15Dataset(dataset)
const resultsDir = join(outDir, 'results')
const records = []
for (const name of readdirSync(resultsDir)) {
  if (!name.endsWith('.json')) continue
  records.push(JSON.parse(readFileSync(join(resultsDir, name), 'utf8')))
}
const mainTasks = dataset.tasks.filter((t) => t.group === 'main').map((t) => t.id)
const summary = summarizeP15(records, {
  totalCapUsd: dataset.budget.totalCapUsd,
  perTaskCapUsd: dataset.budget.perTaskCapUsd,
  mainTasks,
  minTeamUsageRate: 0.3,
})
writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
writeFileSync(join(outDir, 'report.md'), `${renderP15Markdown(summary, dataset)}\n`, 'utf8')
if (args.includes('--docs')) {
  const docPath = join(process.cwd(), 'docs', 'guides', 'p15-compare-20261222.md')
  writeFileSync(docPath, `${renderP15Markdown(summary, dataset)}\n`, 'utf8')
  console.log(`wrote ${docPath}`)
}
console.log(JSON.stringify({
  records: records.length,
  groups: Object.fromEntries(Object.entries(summary.groups).map(([g, s]) => [g, { n: s.n, passed: s.passed, passRate: s.passRate, medianWallMs: s.medianWallMs, totalTokens: s.totalTokens, costUsd: s.costUsd, teamUsedCount: s.teamUsedCount, subSessions: s.subSessions }])),
  gates: { bVsA: summary.gates.bVsA.passed, cVsB: summary.gates.cVsB.passed, cVsA: summary.gates.cVsA.passed },
  totalCostUsd: summary.totalCostUsd,
  withinBudget: summary.withinBudget,
  report: join(outDir, 'report.md'),
}, null, 2))
