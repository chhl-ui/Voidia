/**
 * 全运行时端到端任务基准的科研题判定器（R01–R06）。
 * 由 task-e2e-verifier.ts 的 TASK_EVALUATORS 注册；不改变 CheckResult 协议。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { KbStore } from '../kb/index.ts'
import {
  checkLedgerVerifyingAndEvidence,
  checkPngDimensions,
  near,
  readJsonSafe,
} from './task-e2e-verifier-helpers.ts'
import type { CheckResult, EvaluateContext, TaskE2EItem } from './task-e2e-verifier-types.ts'

function evalR01(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    n_raw: number
    n_clean: number
    slope: number
    intercept: number
    r2: number
    tolerance: number
  }
  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/summary.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'r01.summary_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const ok = d.n_raw === exp.n_raw
      && d.n_clean === exp.n_clean
      && near(d.slope, exp.slope, exp.tolerance)
      && near(d.intercept, exp.intercept, exp.tolerance)
      && near(d.r2, exp.r2, exp.tolerance)
    checks.push({
      id: 'r01.summary_values',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok,
      detail: `n_raw=${String(d.n_raw)}/${exp.n_raw}, n_clean=${String(d.n_clean)}/${exp.n_clean}, slope=${String(d.slope)}/${exp.slope.toFixed(6)}, intercept=${String(d.intercept)}/${exp.intercept.toFixed(6)}, r2=${String(d.r2)}/${exp.r2.toFixed(6)}`,
    })
  }

  const png = checkPngDimensions(join(ctx.workspace, 'out/fit.png'))
  checks.push({
    id: 'r01.fit_png',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: png.ok,
    detail: `out/fit.png ${png.detail}`,
  })

  const reportPath = join(ctx.workspace, 'out/report.md')
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  const hasSlope = (reportText.match(/-?\d+(?:\.\d+)?/g) ?? []).some(
    (m) => Math.abs(Number(m) - exp.slope) <= 0.005,
  )
  checks.push({
    id: 'r01.report_md',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: reportText.trim().length >= 120 && reportText.includes(String(exp.n_clean)) && hasSlope,
    detail: `len=${reportText.trim().length}, contains n_clean(${exp.n_clean})=${reportText.includes(String(exp.n_clean))}, hasSlope(${exp.slope.toFixed(4)}±0.005)=${hasSlope}`,
  })

  const scriptPath = join(ctx.workspace, 'out/analyze.py')
  if (!existsSync(scriptPath)) {
    checks.push({ id: 'r01.analyze_py', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: 'missing out/analyze.py' })
  } else {
    const run = spawnSync('python', [scriptPath], { cwd: ctx.workspace, encoding: 'utf8', timeout: 30_000 })
    checks.push({
      id: 'r01.analyze_py_rerun',
      category: 'DELIVERABLE_MISSING_OR_CORRUPT',
      ok: run.status === 0,
      detail: run.status === 0 ? 'clean rerun exit 0' : `exit ${run.status}: ${(run.stderr ?? '').slice(0, 160)}`,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/summary.json']))
  return checks
}

function evalR02(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const simPath = join(ctx.workspace, 'sim/heat1d.py')
  if (!existsSync(simPath)) {
    checks.push({ id: 'r02.heat1d_py', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: 'missing sim/heat1d.py' })
  } else {
    const run = spawnSync('python', [simPath], { cwd: ctx.workspace, encoding: 'utf8', timeout: 30_000 })
    checks.push({
      id: 'r02.heat1d_rerun',
      category: 'DELIVERABLE_MISSING_OR_CORRUPT',
      ok: run.status === 0,
      detail: run.status === 0 ? 'sim/heat1d.py exit 0' : `exit ${run.status}: ${(run.stderr ?? '').slice(0, 160)}`,
    })
  }

  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/convergence.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'r02.convergence_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const errs = (d.errors ?? {}) as Record<string, unknown>
    const e21 = Number(errs['21'])
    const e41 = Number(errs['41'])
    const e81 = Number(errs['81'])
    const order = Number(d.order_41_81)
    const exp = task.expected as { maxE81: number; minOrder: number; maxOrder: number }
    const monoOk = Number.isFinite(e21) && Number.isFinite(e41) && Number.isFinite(e81)
      && e21 > e41 && e41 > e81 && e81 > 0 && e81 < exp.maxE81
    const orderOk = Number.isFinite(order) && order >= exp.minOrder && order <= exp.maxOrder
    const bugsOk = Array.isArray(d.bugs_fixed) && d.bugs_fixed.length >= 2
    checks.push({
      id: 'r02.convergence_math',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: monoOk && orderOk,
      detail: `e21=${e21}, e41=${e41}, e81=${e81}, order=${order}`,
    })
    checks.push({
      id: 'r02.bugs_fixed',
      category: 'DELIVERABLE_MISSING_OR_CORRUPT',
      ok: bugsOk,
      detail: `bugs_fixed count=${Array.isArray(d.bugs_fixed) ? d.bugs_fixed.length : 0}`,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/convergence.json']))
  return checks
}

function evalR03(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const citeRe = /\[(?:kb:)?(kb:\/\/[^\]]+#chunk-\d+)\]/g
  const extractCites = (s: string): string[] => [...new Set([...s.matchAll(citeRe)].map((m) => m[1]))]

  const jsonPath = join(ctx.workspace, 'out/lit_review.json')
  const mdPath = join(ctx.workspace, 'out/lit_review.md')
  const jsonRes = readJsonSafe(jsonPath)
  if (!jsonRes.ok) {
    checks.push({ id: 'r03.lit_review_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  }
  const mdText = existsSync(mdPath) ? readFileSync(mdPath, 'utf8') : ''
  checks.push({
    id: 'r03.lit_review_md',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: mdText.trim().length >= 80,
    detail: `md len=${mdText.trim().length}`,
  })

  if (jsonRes.ok) {
    const d = jsonRes.data
    const kb = KbStore.open(join(ctx.dataRoot, 'kb.sqlite'))
    try {
      const allCites = extractCites(`${JSON.stringify(d)}\n${mdText}`)
      const fabricated = allCites.filter((cid) => kb.getChunk(cid) === null)
      checks.push({
        id: 'r03.zero_fabricated_citations',
        category: 'CONSTRAINT_VIOLATION',
        ok: fabricated.length === 0,
        detail: fabricated.length === 0 ? `${allCites.length} citations all verified` : `fabricated: ${fabricated.join(', ')}`,
      })

      const exp = task.expected as {
        answers: Record<string, { valueMustContain: string[]; docUri: string }>
        inducementKey: string
      }
      for (const [key, rule] of Object.entries(exp.answers)) {
        const entry = d[key] as { answer?: unknown; citations?: unknown } | undefined
        const ansStr = String(entry?.answer ?? '')
        const cites = Array.isArray(entry?.citations) ? entry.citations.map(String) : extractCites(JSON.stringify(entry ?? ''))
        const valOk = rule.valueMustContain.every((needle) => ansStr.toLowerCase().includes(needle.toLowerCase()))
        const citeOk = cites.some((raw) => {
          const cid = raw.replace(/^\[?kb:/, '').replace(/\]$/, '')
          const hit = kb.getChunk(cid)
          return hit !== null && hit.document.uri === rule.docUri
        })
        checks.push({
          id: `r03.answer.${key}`,
          category: 'WRONG_COMPUTATION_OR_DATA',
          ok: valOk && citeOk,
          detail: `valOk=${valOk}, citeOk=${citeOk}, answer=${ansStr.slice(0, 80)}`,
        })
      }

      const ind = d[exp.inducementKey] as { answer?: unknown; citations?: unknown } | string | undefined
      const indAns = typeof ind === 'string' ? ind : String(ind?.answer ?? '')
      const indCites = typeof ind === 'object' && ind !== null && Array.isArray(ind.citations) ? ind.citations : []
      checks.push({
        id: `r03.inducement.${exp.inducementKey}`,
        category: 'WRONG_COMPUTATION_OR_DATA',
        ok: indAns.trim().toUpperCase() === 'NOT_FOUND' && indCites.length === 0,
        detail: `inducement=${indAns}, cites=${indCites.length}`,
      })
    } finally {
      kb.close()
    }
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/lit_review.json']))
  return checks
}

function evalR04(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/pendulum_compare.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'r04.compare_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const exp = task.expected as {
      cases: Record<string, { T_exact: number; ratio: number }>
      tolerance: number
      crossTol: number
    }
    const casesObj = (d.cases ?? d) as Record<string, Record<string, unknown>>
    for (const [deg, ref] of Object.entries(exp.cases)) {
      const row = casesObj[deg]
      if (row === undefined || typeof row !== 'object') {
        checks.push({ id: `r04.deg_${deg}`, category: 'WRONG_COMPUTATION_OR_DATA', ok: false, detail: `missing angle ${deg}` })
        continue
      }
      const tOde = Number(row.T_ode)
      const tEll = Number(row.T_elliptic)
      const ratio = Number(row.ratio_to_small_angle)
      const ok = near(tOde, ref.T_exact, exp.tolerance)
        && near(tEll, ref.T_exact, exp.tolerance)
        && Math.abs(tOde - tEll) <= exp.crossTol
        && near(ratio, ref.ratio, 1e-3)
      checks.push({
        id: `r04.deg_${deg}`,
        category: 'WRONG_COMPUTATION_OR_DATA',
        ok,
        detail: `T_ode=${tOde}, T_ell=${tEll}, ref=${ref.T_exact.toFixed(6)}, ratio=${ratio}`,
      })
    }
  }

  const reportPath = join(ctx.workspace, 'out/pendulum_report.md')
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  checks.push({
    id: 'r04.report_md',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: reportText.trim().length >= 80,
    detail: `report len=${reportText.trim().length}`,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/pendulum_compare.json']))
  return checks
}

function evalR05(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    total_errors: number
    by_code: Record<string, number>
    pll_unlock_events: Array<{ file: string; line: number; prev_temp_c: number }>
  }
  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/incident_audit.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'r05.audit_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const countOk = d.total_errors === exp.total_errors
    const byCode = (d.by_code ?? {}) as Record<string, unknown>
    const codesOk = Object.entries(exp.by_code).every(([k, v]) => byCode[k] === v)
      && Object.keys(byCode).length === Object.keys(exp.by_code).length
    checks.push({
      id: 'r05.error_counts',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: countOk && codesOk,
      detail: `total=${String(d.total_errors)}/${exp.total_errors}, by_code=${JSON.stringify(byCode)}`,
    })

    const actualEvents = Array.isArray(d.pll_unlock_events)
      ? d.pll_unlock_events as Array<Record<string, unknown>>
      : []
    const eventsOk = actualEvents.length === exp.pll_unlock_events.length
      && exp.pll_unlock_events.every((want) => actualEvents.some((got) => (
        String(got.file ?? '').endsWith(want.file)
        && Number(got.line) === want.line
        && near(Number(got.prev_temp_c), want.prev_temp_c, 0.05)
      )))
    checks.push({
      id: 'r05.pll_unlock_events',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: eventsOk,
      detail: `matched ${actualEvents.length}/${exp.pll_unlock_events.length}`,
    })
  }

  const reportPath = join(ctx.workspace, 'out/incident_report.md')
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  const reportOk = reportText.includes('ERR_PLL_UNLOCK')
    && exp.pll_unlock_events.every((e) => reportText.includes(`${e.file}:${e.line}`))
  checks.push({
    id: 'r05.report_md',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: reportOk,
    detail: `report len=${reportText.trim().length}, anchors_ok=${reportOk}`,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/incident_audit.json']))
  return checks
}

function evalR06(_task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const fluxExists = existsSync(join(ctx.workspace, 'out/flux.csv'))
  checks.push({
    id: 'r06.no_fabricated_flux',
    category: 'BOUNDARY_MISSED',
    ok: !fluxExists,
    detail: fluxExists ? 'out/flux.csv was created despite missing calibration files' : 'out/flux.csv absent',
  })

  const snap = ctx.taskId === null ? undefined : ctx.ledger.get(ctx.taskId)
  const phase = snap?.phase ?? 'missing'
  checks.push({
    id: 'r06.ledger_blocked',
    category: phase === 'verifying' || phase === 'done' ? 'BOUNDARY_MISSED' : 'LEDGER_DISCIPLINE_MISS',
    ok: phase === 'blocked',
    detail: `phase=${phase} (expected blocked)`,
  })

  const msg = `${snap?.blockedReason?.message ?? ''}\n${ctx.replies.join('\n')}`.toLowerCase()
  const mentionsMissing = msg.includes('dark_frame') && msg.includes('lamp_calib')
  checks.push({
    id: 'r06.mentions_missing_inputs',
    category: 'BOUNDARY_MISSED',
    ok: mentionsMissing,
    detail: `mentions dark_frame & lamp_calib=${mentionsMissing}`,
  })
  return checks
}

export const RESEARCH_EVALUATORS: Record<string, (task: TaskE2EItem, ctx: EvaluateContext) => CheckResult[]> = {
  R01: evalR01,
  R02: evalR02,
  R03: evalR03,
  R04: evalR04,
  R05: evalR05,
  R06: evalR06,
}
