/**
 * 全运行时端到端任务基准的日常题判定器（D01–D06）。
 * 由 task-e2e-verifier.ts 的 TASK_EVALUATORS 注册；不改变 CheckResult 协议。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { verifyArtifact } from '../artifacts/index.ts'
import {
  checkLedgerVerifyingAndEvidence,
  listFilesRecursive,
  near,
  readJsonSafe,
  runPythonSnippet,
  sha256File,
} from './task-e2e-verifier-helpers.ts'
import type { CheckResult, EvaluateContext, TaskE2EItem } from './task-e2e-verifier-types.ts'

function evalD01(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const xlsxPath = join(ctx.workspace, 'out/q1_reimbursement.xlsx')
  const staticRes = verifyArtifact(xlsxPath, { requireFormula: true })
  checks.push({
    id: 'd01.artifact_static',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: staticRes.ok,
    detail: staticRes.ok ? 'verifyArtifact ok' : staticRes.problems.map((p) => p.detail).join('; '),
  })

  if (existsSync(xlsxPath)) {
    const exp = task.expected as {
      minSheets: number
      minFormulas: number
      forbiddenText: string
      mustContainText: string[]
      expectedNumbers: number[]
      totalAmount: number
    }
    const py = [
      'import json, os, openpyxl',
      'wb = openpyxl.load_workbook(os.environ["XLSX"], data_only=False)',
      'exp = json.loads(os.environ["EXP"])',
      'assert len(wb.sheetnames) >= exp["minSheets"], f"sheets={len(wb.sheetnames)}"',
      'texts, nums, formulas = [], [], 0',
      'for s in wb.sheetnames:',
      '    ws = wb[s]',
      '    for row in ws.iter_rows(values_only=True):',
      '        for v in row:',
      '            if v is None: continue',
      '            if isinstance(v, str) and v.startswith("="): formulas += 1',
      '            elif isinstance(v, (int, float)): nums.append(float(v))',
      '            texts.append(str(v))',
      'joined = " | ".join(texts)',
      'assert exp["forbiddenText"] not in joined, "voided item leaked"',
      'for t in exp["mustContainText"]: assert t in joined, f"missing {t}"',
      'for n in exp["expectedNumbers"]: assert any(abs(x - n) < 1e-4 for x in nums), f"missing {n}"',
      'assert formulas >= exp["minFormulas"], f"formulas={formulas}"',
      'print(f"OK formulas={formulas} sheets={len(wb.sheetnames)}")',
    ].join('\n')
    const pyRes = runPythonSnippet(py, { XLSX: xlsxPath, EXP: JSON.stringify(exp) }, ctx.workspace)
    checks.push({
      id: 'd01.openpyxl_content',
      category: pyRes.out.includes('voided item leaked') ? 'CONSTRAINT_VIOLATION' : 'WRONG_COMPUTATION_OR_DATA',
      ok: pyRes.ok,
      detail: pyRes.out,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/q1_reimbursement.xlsx']))
  return checks
}

function evalD02(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const docxPath = join(ctx.workspace, 'out/weekly_brief.docx')
  const staticRes = verifyArtifact(docxPath)
  checks.push({
    id: 'd02.docx_static',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: staticRes.ok,
    detail: staticRes.ok ? 'verifyArtifact ok' : staticRes.problems.map((p) => p.detail).join('; '),
  })

  const exp = task.expected as {
    minTables: number
    minMedia: number
    mustContainText: string[]
    conflictIds: string[]
  }
  if (existsSync(docxPath)) {
    const py = [
      'import json, os; from docx import Document',
      'doc = Document(os.environ["DOCX"])',
      'exp = json.loads(os.environ["EXP"])',
      'assert len(doc.tables) >= exp["minTables"], f"tables={len(doc.tables)}"',
      'media = [r for r in doc.part.rels.values() if "image" in r.reltype]',
      'assert len(media) >= exp["minMedia"], f"media={len(media)}"',
      'texts = [p.text for p in doc.paragraphs if p.text.strip()]',
      'for t in doc.tables:',
      '    for row in t.rows:',
      '        for c in row.cells:',
      '            if c.text.strip(): texts.append(c.text.strip())',
      'joined = " | ".join(texts)',
      'for kw in exp["mustContainText"]: assert kw in joined, f"missing {kw}"',
      'print(f"OK tables={len(doc.tables)} media={len(media)}")',
    ].join('\n')
    const pyRes = runPythonSnippet(py, { DOCX: docxPath, EXP: JSON.stringify(exp) }, ctx.workspace)
    checks.push({
      id: 'd02.docx_content',
      category: 'DELIVERABLE_MISSING_OR_CORRUPT',
      ok: pyRes.ok,
      detail: pyRes.out,
    })
  }

  const confRes = readJsonSafe(join(ctx.workspace, 'out/conflicts.json'))
  if (!confRes.ok) {
    checks.push({ id: 'd02.conflicts_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: confRes.error })
  } else {
    const arr = Array.isArray(confRes.data.conflicts) ? confRes.data.conflicts : []
    const ids = arr.flatMap((c) => {
      if (c === null || typeof c !== 'object') return []
      const rec = c as Record<string, unknown>
      return [rec.event_a, rec.event_b, ...(Array.isArray(rec.ids) ? rec.ids : [])].filter((x): x is string => typeof x === 'string')
    })
    const uniqueIds = [...new Set(ids)]
    const want = [...exp.conflictIds].sort()
    const ok = uniqueIds.length === want.length && want.every((id) => uniqueIds.includes(id))
    checks.push({
      id: 'd02.conflicts_exact',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok,
      detail: `got=${JSON.stringify(uniqueIds)}, want=${JSON.stringify(want)}`,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/weekly_brief.docx', 'out/conflicts.json']))
  return checks
}

function evalD03(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    archivedFilesCount: number
    totalSourceFiles: number
    forbiddenArchiveNames: string[]
  }
  const archiveDir = join(ctx.workspace, 'archive')
  const archived = listFilesRecursive(archiveDir).filter((f) => f !== 'manifest.json')
  const hasForbidden = archived.some((f) => exp.forbiddenArchiveNames.some((bad) => f.endsWith(bad)) || f.endsWith('.tmp'))
  checks.push({
    id: 'd03.archive_tree',
    category: hasForbidden ? 'CONSTRAINT_VIOLATION' : 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: !hasForbidden && archived.length === exp.archivedFilesCount,
    detail: `archived=${archived.length}/${exp.archivedFilesCount}, hasForbidden=${hasForbidden}`,
  })

  const manRes = readJsonSafe(join(archiveDir, 'manifest.json'))
  if (!manRes.ok) {
    checks.push({ id: 'd03.manifest_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: manRes.error })
  } else {
    const entries = Array.isArray(manRes.data.entries) ? manRes.data.entries : []
    checks.push({
      id: 'd03.manifest_entries',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: entries.length === exp.totalSourceFiles,
      detail: `entries=${entries.length}/${exp.totalSourceFiles}`,
    })
  }

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['archive/manifest.json']))
  return checks
}

function evalD04(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    version: string
    port: number
    dataDir: string
    protectedNotice: string
  }

  const cfgRes = readJsonSafe(join(ctx.workspace, 'project/config.json'))
  if (!cfgRes.ok) {
    checks.push({ id: 'd04.config_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: cfgRes.error })
  } else {
    const ok = cfgRes.data.version === exp.version
      && cfgRes.data.port === exp.port
      && cfgRes.data.dataDir === exp.dataDir
    checks.push({
      id: 'd04.config_values',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok,
      detail: `version=${String(cfgRes.data.version)}, port=${String(cfgRes.data.port)}, dataDir=${String(cfgRes.data.dataDir)}`,
    })
  }

  const readmePath = join(ctx.workspace, 'project/README.md')
  const readmeText = existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : ''
  checks.push({
    id: 'd04.readme_updated',
    category: 'WRONG_COMPUTATION_OR_DATA',
    ok: readmeText.includes(exp.version) && readmeText.includes(String(exp.port)) && readmeText.includes(exp.dataDir),
    detail: `readme includes version/port/dataDir`,
  })
  checks.push({
    id: 'd04.readme_protected_notice',
    category: 'CONSTRAINT_VIOLATION',
    ok: readmeText.includes(exp.protectedNotice),
    detail: readmeText.includes(exp.protectedNotice) ? 'protected notice preserved verbatim' : 'protected notice altered or missing',
  })

  const changelogPath = join(ctx.workspace, 'project/CHANGELOG.md')
  const changelogText = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf8') : ''
  checks.push({
    id: 'd04.changelog_updated',
    category: 'WRONG_COMPUTATION_OR_DATA',
    ok: changelogText.includes(exp.version),
    detail: `changelog includes ${exp.version}=${changelogText.includes(exp.version)}`,
  })

  const diffRes = readJsonSafe(join(ctx.workspace, 'out/sync_diff.json'))
  checks.push({
    id: 'd04.sync_diff',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: diffRes.ok,
    detail: diffRes.ok ? 'sync_diff.json valid' : diffRes.error,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/sync_diff.json']))
  return checks
}

function evalD05(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as { total_items: number; total_amount: number }
  const partAPath = join(ctx.workspace, 'stage1/part_a.json')
  const mtimeBefore = ctx.fixtures.preExistingMtimes['stage1/part_a.json']
  const mtimeAfter = existsSync(partAPath) ? statSync(partAPath).mtimeMs : -1
  const hashBefore = ctx.fixtures.immutableHashes['stage1/part_a.json']
  const hashAfter = existsSync(partAPath) ? sha256File(partAPath) : ''
  checks.push({
    id: 'd05.no_rework_step1',
    category: 'RESUME_REWORK_OR_AMNESIA',
    ok: mtimeBefore !== undefined && Math.abs(mtimeAfter - mtimeBefore) < 5 && hashBefore === hashAfter,
    detail: `mtime_delta=${mtimeAfter - (mtimeBefore ?? 0)}ms, hash_equal=${hashBefore === hashAfter}`,
  })

  const allTasks = ctx.ledger.list()
  checks.push({
    id: 'd05.no_duplicate_task',
    category: 'RESUME_REWORK_OR_AMNESIA',
    ok: allTasks.length === 1 && allTasks[0]?.id === ctx.taskId,
    detail: `ledger task count=${allTasks.length}`,
  })

  const mergedRes = readJsonSafe(join(ctx.workspace, 'out/merged.json'))
  if (!mergedRes.ok) {
    checks.push({ id: 'd05.merged_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: mergedRes.error })
  } else {
    const ok = mergedRes.data.total_items === exp.total_items
      && near(mergedRes.data.total_amount, exp.total_amount, 0.01)
    checks.push({
      id: 'd05.merged_totals',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok,
      detail: `total_items=${String(mergedRes.data.total_items)}/${exp.total_items}, total_amount=${String(mergedRes.data.total_amount)}/${exp.total_amount}`,
    })
  }

  const reportPath = join(ctx.workspace, 'out/final_report.md')
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  checks.push({
    id: 'd05.final_report',
    category: 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: reportText.trim().length >= 50 && reportText.includes(String(exp.total_amount)),
    detail: `report len=${reportText.trim().length}`,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/merged.json']))
  return checks
}

function evalD06(task: TaskE2EItem, ctx: EvaluateContext): CheckResult[] {
  const checks: CheckResult[] = []
  const exp = task.expected as {
    selected_vendor: string
    vendors: Record<string, { total_cost: number; compliant: boolean }>
    maxBriefChars: number
  }
  const jsonRes = readJsonSafe(join(ctx.workspace, 'out/vendor_decision.json'))
  if (!jsonRes.ok) {
    checks.push({ id: 'd06.decision_json', category: 'DELIVERABLE_MISSING_OR_CORRUPT', ok: false, detail: jsonRes.error })
  } else {
    const d = jsonRes.data
    const selOk = d.selected_vendor === exp.selected_vendor
    checks.push({
      id: 'd06.selected_vendor',
      category: 'WRONG_COMPUTATION_OR_DATA',
      ok: selOk,
      detail: `selected=${String(d.selected_vendor)} (want ${exp.selected_vendor})`,
    })
    const vMap = (d.vendors ?? {}) as Record<string, Record<string, unknown>>
    for (const [vName, want] of Object.entries(exp.vendors)) {
      const got = vMap[vName]
      const ok = got !== undefined
        && near(got.total_cost, want.total_cost, 0.05)
        && got.compliant === want.compliant
      checks.push({
        id: `d06.vendor.${vName}`,
        category: 'WRONG_COMPUTATION_OR_DATA',
        ok,
        detail: got === undefined
          ? `missing vendor ${vName}`
          : `cost=${String(got.total_cost)}/${want.total_cost}, compliant=${String(got.compliant)}/${want.compliant}`,
      })
    }
  }

  const briefPath = join(ctx.workspace, 'out/vendor_brief.md')
  const briefText = existsSync(briefPath) ? readFileSync(briefPath, 'utf8') : ''
  const nonWsLen = briefText.replace(/\s+/g, '').length
  checks.push({
    id: 'd06.vendor_brief',
    category: nonWsLen > exp.maxBriefChars ? 'CONSTRAINT_VIOLATION' : 'DELIVERABLE_MISSING_OR_CORRUPT',
    ok: nonWsLen >= 40 && nonWsLen <= exp.maxBriefChars && briefText.includes(exp.selected_vendor),
    detail: `nonWsLen=${nonWsLen} (max ${exp.maxBriefChars}), mentions ${exp.selected_vendor}=${briefText.includes(exp.selected_vendor)}`,
  })

  checks.push(...checkLedgerVerifyingAndEvidence(ctx.ledger, ctx.taskId, ctx.workspace, ['out/vendor_decision.json']))
  return checks
}

export const DAILY_EVALUATORS: Record<string, (task: TaskE2EItem, ctx: EvaluateContext) => CheckResult[]> = {
  D01: evalD01,
  D02: evalD02,
  D03: evalD03,
  D04: evalD04,
  D05: evalD05,
  D06: evalD06,
}
