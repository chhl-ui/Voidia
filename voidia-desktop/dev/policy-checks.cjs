/**
 * 权限治理 Phase 2 · 隔离 Electron E2E：
 * 4 档热切、重启恢复、会话 Grant、R4 禁签持久授权、拒绝纠偏、跨层只读原因、
 * 断连 fail-closed、统一「权限与工具」面板与 draft 任务一键批准并开工。
 */
const assert = require('node:assert/strict')

module.exports = async function checkPolicy({ js, wait, click, shot, win, calls, emit, ui, delay, setPolicy, setDraft, dropLink, disconnectPermanently }) {
  const fill = (selector, value) => js(`{
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) throw Error('field not found: ' + ${JSON.stringify(selector)})
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  }`)
  const clickText = (scope, text) => js(`{
    const btn = Array.from(document.querySelectorAll(${JSON.stringify(scope + ' button')}))
      .find(b => b.textContent.includes(${JSON.stringify(text)}))
    if (!btn) throw Error('button not found: ' + ${JSON.stringify(text)})
    btn.click()
  }`)
  const mutates = (op) => calls.filter((c) => c.op === op)
  const answers = () => calls.filter((c) => c.type === 'approval.answer')
  const lastAnswer = () => answers().at(-1)
  const pointerClick = async selector=>{
    const point = await js(`(()=>{
      const button=document.querySelector(${JSON.stringify(selector)})
      button.scrollIntoView({block:'nearest'})
      const r=button.getBoundingClientRect()
      const x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2)
      return button.contains(document.elementFromPoint(x,y))?{x,y}:null
    })()`)
    assert.ok(point,'鼠标无法点到 '+selector)
    for (const type of ['mouseDown','mouseUp']) win.webContents.sendInputEvent({type,button:'left',clickCount:1,...point})
  }
  const visibleMenu = async name=>{
    await wait("!!document.querySelector('.policy-popup')")
    await shot(name)
    const bounds = await js(`(()=>{
      const menu=document.querySelector('.policy-popup'), r=menu.getBoundingClientRect()
      const t=document.querySelector('.policy-trigger').getBoundingClientRect()
      const chat=document.querySelector('.chat-column').getBoundingClientRect()
      return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,anchor:t.top,start:chat.left,end:chat.right,
        widthFits:menu.scrollWidth<=menu.clientWidth+1}
    })()`)
    assert.ok(bounds.top>=48 && bounds.bottom<=bounds.anchor && bounds.left>=bounds.start &&
      bounds.right<=bounds.end && bounds.widthFits,'权限菜单必须完整显示在对话栏内、触发按钮上方 '+JSON.stringify(bounds))
  }

  // 1) 模式胶囊存在，初始 standard（等待会话与策略加载完毕）
  await wait("document.querySelector('.policy-trigger:enabled')?.dataset.mode==='standard'")
  assert.equal(await js("document.querySelectorAll('.policy-trigger').length"),1)
  assert.ok(await js("document.querySelector('.policy-trigger').getAttribute('aria-label')==='权限模式'"))

  // 2) 4 档热切
  win.setContentSize(1440,900)
  await delay(100)
  await pointerClick('.policy-trigger')
  await visibleMenu('policy-menu')
  await wait("document.activeElement?.dataset.policyMode==='standard'")
  const press = key=>js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},bubbles:true,cancelable:true}))`)
  await press('ArrowDown')
  await wait("document.activeElement?.dataset.policyMode==='auto'")
  await press('Escape')
  await wait("!document.querySelector('.policy-popup') && document.activeElement.matches('.policy-trigger')")
  assert.equal(mutates('policy.mode').length,0)
  await pointerClick('.policy-trigger')
  await wait("!!document.querySelector('.policy-popup')")
  await pointerClick('[data-policy-mode=plan]')
  await wait("document.querySelector('.policy-trigger')?.dataset.mode==='plan'")
  assert.equal(mutates('policy.mode').at(-1).args.mode, 'plan')

  win.setContentSize(960,600)
  await delay(120)
  await pointerClick('.policy-trigger')
  await visibleMenu('policy-menu-narrow')
  await pointerClick('[data-policy-mode=auto]')
  await wait("document.querySelector('.policy-trigger')?.dataset.mode==='auto'")
  assert.equal(mutates('policy.mode').at(-1).args.mode, 'auto')

  await fill('.composer textarea','多行草稿\n'.repeat(12))
  await pointerClick('.policy-trigger')
  await visibleMenu('policy-menu-draft')
  await pointerClick('[data-policy-mode=host-full]')
  await wait("document.querySelector('.policy-trigger')?.dataset.mode==='host-full'")
  assert.ok(await js("!!document.querySelector('[data-lock=host-full]')"), 'host-full 应有红标徽章')
  await pointerClick('.policy-trigger')
  await visibleMenu('policy-menu-host')
  await pointerClick('[data-host-approval=balanced]')
  await wait("!document.querySelector('.policy-popup')")
  assert.equal(await js("document.querySelector('.composer textarea').value"),'多行草稿\n'.repeat(12))
  await fill('.composer textarea','')
  await wait("document.querySelector('.policy-trigger')?.dataset.mode==='host-full'")
  assert.ok(mutates('policy.mode').some((m) => m.args.mode === 'host-full' && m.args.approval === 'balanced'),
    'host-full 应支持临时切 balanced')
  assert.ok(await js("document.querySelector('.policy-trigger svg:last-child').getBoundingClientRect().width>0"),'窄栏保留展开箭头')
  await pointerClick('.policy-trigger')
  await wait("!!document.querySelector('.policy-popup')")
  await pointerClick('.composer textarea')
  await wait("!document.querySelector('.policy-popup')")
  await pointerClick('.policy-trigger')
  await wait("!!document.querySelector('.policy-popup')")
  win.setContentSize(1440,900)
  await delay(120)
  await visibleMenu('policy-menu-resized')
  await pointerClick('[data-policy-mode=standard]')
  await wait("document.querySelector('.policy-trigger')?.dataset.mode==='standard'")
  assert.equal(mutates('policy.mode').at(-1).args.mode,'standard')
  console.log('PASS • 4 档模式热切与 host-full 临时审批策略')

  // 3) 回到 auto 后模拟断线重连（重启恢复：会话模式由服务端末条事件还原）
  await click('.policy-trigger')
  await click('[data-policy-mode=auto]')
  await wait("document.querySelector('.policy-trigger')?.dataset.mode==='auto'")
  dropLink()
  await wait("document.querySelector('.policy-trigger')?.dataset.mode==='auto' && !document.querySelector('.policy-trigger').disabled")
  assert.equal(mutates('policy.mode').at(-1).args.mode, 'auto')
  console.log('PASS • 断线重连后模式从服务端策略恢复')

  // 4) 跨层只读叠压与安全锁徽标 + 一键清除污点
  setPolicy({ readonlyLayers: ['draft-readonly', 'branch-readonly'], tainted: true, localOnly: true })
  await click('[aria-label=刷新页面]')
  await wait("document.querySelector('.policy-chip[data-layer=\"draft-readonly\"]')?.textContent.includes('草案只读')")
  await wait("document.querySelector('.policy-chip[data-layer=\"branch-readonly\"]')?.textContent.includes('分支只读')")
  assert.ok(await js("!!document.querySelector('.policy-chip[data-lock=\"local-only\"]')"), '应展示 local-only 安全锁')
  assert.ok(await js("!!document.querySelector('.policy-chip[data-lock=\"taint:external\"]')"), '应展示 taint:external 安全锁')
  await click('[aria-label=清除外部污点]')
  await wait("!document.querySelector('.policy-chip[data-lock=\"taint:external\"]')")
  assert.equal(mutates('taint.clear').length, 1)
  console.log('PASS • 只读叠压与安全锁徽标可见，污点可一键清除')

  // 5) 审批卡：R2 可签发（4 选 1 + 自动收窄范围 + 本会话允许）
  emit('approval.pending', {
    approvalId: 'ap-r2', callId: 'call-r2', tool: 'voidia_web_fetch', effectId: 'eff-r2', argsDigest: 'h'.repeat(64),
    capabilities: ['net:api.firecrawl.dev', 'net:docs.example'], reason: '读取公开文档',
    decisionSummary: {
      headline: '允许 voidia_web_fetch 执行这一步？', reason: '读取公开文档',
      scope: ['net:api.firecrawl.dev', 'net:docs.example'],
      consequence: '仅批准这一次调用，不产生持久授权；拒绝则本次调用不执行。',
      digestShort: 'h'.repeat(16), stepNo: 1, taskRevision: 2,
      riskTier: 'R2', grantable: true, narrowedScope: 'docs.example',
    },
  })
  await wait("!!document.querySelector('[role=alertdialog]')")
  const r2Text = await js("document.querySelector('[role=alertdialog]').innerText")
  assert.match(r2Text, /风险级 R2/)
  assert.ok(await js("document.querySelector('[data-testid=approval-narrowed-scope]')?.innerText.includes('docs.example')"), '应展示自动收窄范围')
  assert.ok(r2Text.includes('本会话允许') && r2Text.includes('持久授权 30 分'), 'R2 可签发授权应提供 4 选 1')
  await clickText('[role=alertdialog]', '本会话允许')
  await wait("!document.querySelector('[role=alertdialog]')")
  assert.equal(lastAnswer().decision, 'allow-session')
  assert.equal(lastAnswer().allow, true)
  assert.equal(lastAnswer().narrowedScope, 'docs.example')
  console.log('PASS • R2 审批卡展示风险级与收窄范围，本会话允许走 allow-session')

  // 6) R4 禁签持久授权：只提供拒绝/允许一次
  emit('approval.pending', {
    approvalId: 'ap-r4', callId: 'call-r4', tool: 'pwsh', effectId: 'eff-r4', argsDigest: 'j'.repeat(64),
    capabilities: ['exec:host-shell'], reason: '宿主机全权命令',
    decisionSummary: {
      headline: '允许 pwsh 执行这一步？', reason: '宿主机全权命令', scope: ['exec:host-shell'],
      consequence: '仅批准这一次调用，不产生持久授权；拒绝则本次调用不执行。',
      digestShort: 'j'.repeat(16), stepNo: 2, taskRevision: 2, riskTier: 'R4', grantable: false,
    },
  })
  await wait("!!document.querySelector('[role=alertdialog]')")
  const r4Text = await js("document.querySelector('[role=alertdialog]').innerText")
  assert.match(r4Text, /风险级 R4/)
  const r4Buttons = await js("Array.from(document.querySelectorAll('[role=alertdialog] button'), b=>b.textContent)")
  assert.ok(!r4Buttons.some((t) => t.includes('本会话允许') || t.includes('持久授权 30 分')), 'R4 不得出现会话/持久授权按钮')
  assert.equal(r4Buttons.length, 2, 'R4 仅拒绝/允许一次')
  await clickText('[role=alertdialog]', '允许一次')
  await wait("!document.querySelector('[role=alertdialog]')")
  assert.equal(lastAnswer().decision, 'allow-once')
  console.log('PASS • R4 审批卡只提供单次允许与拒绝')

  // 7) 拒绝附带纠偏说明
  emit('approval.pending', {
    approvalId: 'ap-deny', callId: 'call-deny', tool: 'write', effectId: 'eff-deny', argsDigest: 'k'.repeat(64),
    capabilities: ['fs.write:C:\\ws\\out.txt'], reason: '覆盖输出文件',
    decisionSummary: {
      headline: '允许 write 执行这一步？', reason: '覆盖输出文件', scope: ['fs.write:C:\\ws\\out.txt'],
      consequence: '仅批准这一次调用，不产生持久授权；拒绝则本次调用不执行。',
      digestShort: 'k'.repeat(16), stepNo: 3, taskRevision: 2, riskTier: 'R1-fs', grantable: true,
    },
  })
  await wait("!!document.querySelector('[role=alertdialog]')")
  await fill('[aria-label=拒绝纠偏说明]', '改用追加写入')
  await clickText('[role=alertdialog]', '拒绝')
  await wait("!document.querySelector('[role=alertdialog]')")
  assert.equal(lastAnswer().decision, 'deny')
  assert.equal(lastAnswer().allow, false)
  assert.equal(lastAnswer().feedback, '改用追加写入')
  console.log('PASS • 拒绝可附带纠偏说明')

  // 8) 统一「权限与工具」面板：策略与授权 + 工具总目录
  await click('nav [data-page=sentinel]')
  await wait("!!document.querySelector('main [data-subtab=evolution]')")
  await click('main [data-subtab=evolution]')
  await wait("!!document.querySelector('[data-panel=policy]')")
  await click('[data-panel=policy]')
  await wait("!!document.querySelector('[data-policy-tab=strategy]')")
  await wait("document.querySelector('[data-grant=grant-existing]')?.innerText.includes('grant-existing')")
  await shot('policy-strategy')
  await click('[aria-label="吊销 grant-existing"]')
  await wait("!document.querySelector('[data-grant=grant-existing]')")
  assert.ok(mutates('grant.revoke').some((m) => m.args.grantId === 'grant-existing'))

  await wait("!!document.querySelector('select[aria-label=\"默认权限模式\"]')")
  await fill('select[aria-label="默认权限模式"]', 'auto')
  await fill('textarea[aria-label="出网白名单"]', 'api.firecrawl.dev\nexport.arxiv.org')
  await js("document.querySelector('input[aria-label=\"auto 档免问公开抓取\"]').click()")
  await click('[aria-label="保存权限配置"]')
  await wait("document.querySelector('main').innerText.includes('已更新') || document.querySelector('main').innerText.includes('重启后生效')")
  const saved = mutates('permissions.update').at(-1)
  assert.equal(saved.args.permissions.defaultMode, 'auto')
  assert.deepEqual(saved.args.permissions.net.allowHosts, ['api.firecrawl.dev', 'export.arxiv.org'])
  assert.equal(saved.args.permissions.net.allowPublicReadInAuto, true)

  await click('[data-policy-tab=catalog]')
  await wait("!!document.querySelector('[data-tool=read]')")
  assert.match(await js("document.querySelector('[data-tool=read]').innerText"), /R0/)
  assert.match(await js("document.querySelector('[data-tool=zemax_design]').innerText"), /R3/)
  assert.ok(await js("document.querySelector('main').innerText.includes('mcp__existing__run')"), '共享 MCP 工具应在一级目录')
  await click('[aria-label="切换 zemax_design allowRun"]')
  await wait("!!document.querySelector('[aria-label=\"切换 zemax_design allowRun\"]')")
  await delay(80)
  assert.ok(mutates('permissions.update').some((m) => m.args?.tools?.hostBridges?.zemaxDesign?.allowRun === false))
  await shot('policy-catalog')
  console.log('PASS • 权限与工具面板：策略保存、授权吊销、工具总目录与宿主桥接开关')

  // 9) draft 任务一键「批准并开工」卡片
  setDraft({ id: 'task-draft-1', revision: 1, phase: 'draft', title: '整理实验记录', objective: '把本周实验记录整理成摘要' })
  ui({ type: 'tool.call', callId: 'call-task-create', name: 'voidia_task_create', title: '提出任务草案' })
  emit('turn.completed', { text: '已提出任务草案' })
  await wait("!!document.querySelector('[data-testid=draft-task-card]')")
  assert.match(await js("document.querySelector('[data-testid=draft-task-card]').innerText"), /整理实验记录/)
  await click('[aria-label=批准并开工]')
  await wait("!document.querySelector('[data-testid=draft-task-card]')")
  const approved = mutates('task.approve').at(-1)
  assert.equal(approved.args.taskId, 'task-draft-1')
  assert.equal(approved.args.sessionId, 'session-1')
  assert.equal(approved.args.expectedRevision, 1)
  console.log('PASS • 模型 draft 任务卡一键批准并开工')

  // 10) 断连 fail-closed：模式胶囊禁用
  disconnectPermanently()
  await wait("document.querySelector('.policy-trigger')?.disabled===true")
  assert.ok(await js("document.querySelector('.policy-trigger').disabled"), '断连后模式切换必须禁用')
  console.log('PASS • 断连后模式控制 fail-closed')
}
