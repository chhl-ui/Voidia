const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const sha = value => crypto.createHash('sha256').update(value).digest('hex')
const files = {
  'rms-threshold.md': 'RMS 阈值：0.05 mm → 0.03 mm\n复测计划：边缘视场 8 点，每点 3 次。\n',
  'invoices.csv': '日期,金额\n2026-12-01,120.00\n2026-12-02,88.50\n',
}

exports.files = files

exports.fixture = now => {
  const task = (id, phase, title, extra = {}) => ({
    id, phase, title, objective: title, updatedAt: now, revision: 4,
    acceptance: { kind: 'owner-confirm' }, usage: { rounds: 2, costUsd: 0.008, ms: 30000 },
    budget: { maxRounds: 12 }, ...extra,
  })
  const rows = [
    task('r1', 'verifying', '将镜片偏心 RMS 阈值从 0.05 mm 改为 0.03 mm 并给出复测计划', {
      review: { assumptions: ['沿用上次标定的采样间隔'], blindSpots: ['缺少高温实测'], verification: '与独立标定表逐项对照' },
    }),
    task('d1', 'verifying', '清理并合并本月发票 CSV 并导出汇总', {
      review: { assumptions: ['发票金额单位为元'], blindSpots: ['跨月冲红未覆盖'], verification: '逐行核对去重前后总额' },
    }),
  ]
  const sourceItems = {
    r1: [{ id: 'r1:0', path: 'rms-threshold.md', sha256: sha(files['rms-threshold.md']), recordedAt: now, producedBy: 'voidia_write' }],
    d1: [{ id: 'd1:0', path: 'invoices.csv', sha256: sha(files['invoices.csv']), recordedAt: now, producedBy: 'voidia_write' }],
  }
  return {
    rows,
    snapshot: currentSessionId => ({ currentSessionId, boundTaskId: null, tasks: rows }),
    sources: taskId => ({ taskId, items: sourceItems[taskId] ?? [] }),
    openTasks: () => rows.map(r => ({ id: r.id, title: r.title, phase: r.phase, updatedAt: r.updatedAt })),
    mutate: ({ op, args }) => {
      const row = rows.find(t => t.id === args.taskId)
      assert.ok(row, `unknown task ${args.taskId}`)
      assert.equal(row.revision, args.expectedRevision, 'revision mismatch')
      if (op === 'task.reject') {
        row.phase = 'active'
        row.lastRejection = args.reason
      } else if (op === 'task.accept') {
        row.phase = 'done'
      } else {
        assert.fail(`unexpected drill task op: ${op}`)
      }
      row.revision += 1
      row.updatedAt = Date.now()
      return { task: row }
    },
  }
}

exports.check = async ({ js, wait, click, wc, win, shot, calls, emit, delay, ledger, workspace, reload }) => {
  const actions = op => calls.filter(r => r.op === 'task.' + op)
  const has = selector => wait('!!document.querySelector(' + JSON.stringify(selector) + ')')
  const flows = [
    {
      id: 'r1', title: '将镜片偏心 RMS 阈值从 0.05 mm 改为 0.03 mm 并给出复测计划',
      file: path.join(workspace, 'rms-threshold.md'), original: files['rms-threshold.md'],
      reason: '复测计划缺少边缘视场采样说明', marker: 'RMS 阈值：0.05 mm → 0.03 mm',
    },
    {
      id: 'd1', title: '清理并合并本月发票 CSV 并导出汇总',
      file: path.join(workspace, 'invoices.csv'), original: files['invoices.csv'],
      reason: '缺少重复发票去重说明', marker: '88.50',
    },
  ]
  win.setContentSize(1440, 900)
  const overview = async () => {
    await has('nav [data-page=overview]')
    await click('nav [data-page=overview]')
    await has('[data-work=task]')
  }
  const openFromOverview = async flow => {
    await overview()
    const row = '[data-work=task][title=' + JSON.stringify(flow.title) + ']'
    await has(row)
    await click(row)
    await has('.work-detail [aria-label=查看任务详情]')
    await click('.work-detail [aria-label=查看任务详情]')
    await has('[data-task-detail="' + flow.id + '"]')
  }
  const preview = async expect => {
    await has('[aria-label=预览证据文件]')
    await click('[aria-label=预览证据文件]')
    await has('[data-digest=' + expect + ']')
  }
  const closePreview = async () => {
    await click('[aria-label=关闭证据预览]')
    await wait("!document.querySelector('.evidence-look')")
  }
  const confirm = async op => {
    await has('[data-task-action="' + op + '"]:enabled')
    await click('[data-task-action="' + op + '"]')
    await has('.task-confirm[open]')
  }
  const submit = async () => {
    await click('.task-confirm [type=submit]')
    await wait("!document.querySelector('.task-confirm')")
  }

  for (const flow of flows) {
    const acceptBefore = actions('accept').length
    // 1. 总览 → 正确任务详情。
    await openFromOverview(flow)
    assert.ok(await js("document.querySelector('[data-task-detail=" + flow.id + "]') !== null"))
    // 2. Ctrl+T 回到任务列表并选中正确任务，核对证据摘要。
    await click('[aria-label=返回任务列表]').catch(() => {})
    await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'t',ctrlKey:true,bubbles:true}))")
    await has('.task-list')
    await click('[data-task-id="' + flow.id + '"]')
    await has('[data-task-detail="' + flow.id + '"]')
    await preview('match')
    assert.ok(await js("document.querySelector('.evidence-look').innerText.includes(" + JSON.stringify(flow.marker) + ")"))
    await closePreview()
    await shot('drill-' + flow.id + '-match')

    // 3. 送审后换文件 → 摘要不一致，验收被拒绝。
    fs.appendFileSync(flow.file, '（送审后未复核修改）')
    await preview('changed')
    await shot('drill-' + flow.id + '-changed')
    await closePreview()
    await confirm('accept')
    assert.match(await js("document.querySelector('.task-confirm').innerText"), /摘要不一致/)
    await click('.task-confirm [type=button]')
    await wait("!document.querySelector('.task-confirm')")
    assert.equal(actions('accept').length, acceptBefore, '摘要不一致时不得提交验收')

    // 4. 驳回返工。
    await confirm('reject')
    await wait("document.querySelector('.task-confirm [type=submit]')?.disabled === true")
    await wc.insertText(flow.reason)
    await wait("document.querySelector('.task-confirm [type=submit]')?.disabled === false")
    await submit()
    await wait("document.querySelector('.task-detail')?.textContent.includes(" + JSON.stringify(flow.reason) + ")")
    assert.equal(ledger.rows.find(t => t.id === flow.id).phase, 'active')

    // 5. 修复文件并重新提交（模拟模型重新送审），随后重启窗口。
    fs.writeFileSync(flow.file, flow.original)
    const row = ledger.rows.find(t => t.id === flow.id)
    row.phase = 'verifying'
    row.revision += 1
    row.updatedAt = Date.now()
    emit('state.patch', { domain: 'tasks', op: 'task.update', patch: {}, receipt: '', ts: Date.now() })
    await delay(80)
    await reload()

    // 6. 重启后从总览回到同一任务，重新核对证据并验收。
    await openFromOverview(flow)
    assert.equal(ledger.rows.find(t => t.id === flow.id).phase, 'verifying')
    await preview('match')
    await closePreview()
    await confirm('accept')
    await submit()
    await wait("document.querySelector('[data-task-detail=" + JSON.stringify(flow.id) + "]') === null || !document.querySelector('[data-task-action=accept]')")
    assert.equal(ledger.rows.find(t => t.id === flow.id).phase, 'done')
    assert.equal(actions('accept').filter(a => a.args?.taskId === flow.id).length, 1)
    await shot('drill-' + flow.id + '-done')
    console.log('PASS • 演练 ' + flow.id + '：总览定位、Ctrl+T 核对、摘要不一致拒绝、驳回、重交、重启、验收')
  }
  assert.deepEqual(calls.filter(r => r.op === 'task.reject').map(r => r.args.taskId).sort(), ['d1', 'r1'])
  assert.deepEqual(calls.filter(r => r.op === 'task.accept').map(r => r.args.taskId).sort(), ['d1', 'r1'])
}
