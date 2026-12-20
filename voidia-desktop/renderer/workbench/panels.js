/**
 * 玻璃盒工作台 · 九大主面板（ADR-14）。
 *
 * 1. overview   总览：态势条、Action Cards、绑定任务焦点、沉默预算 & 普瑞赛斯信标、[owner-ui] 回执流
 * 2. tasks      任务作战台：四档过滤、详情检视、activate/pause/resume/unblock/accept/reject/bind/cancel 直操
 * 3. memory     记忆与意图玻璃盒：检索/钉住/解钉/更正/遗忘/引用 + 意图列表与取消
 * 4. proactive  双回路主动性与留言：沉默预算、专注静默开关、普瑞赛斯留言解锁阅读/忽略
 * 5. assets     演进资产与技能图谱：MetaAsset 过滤、门禁回执、批准生效/回滚、传统技能直操
 * 6. devices    物理设备数字孪生：desired vs observed 对比表、漂移高亮、签发高危确认令牌、安全态复位
 * 7. health     可露希尔自观测哨兵：六项指标仪表 + 诊断告警
 * 8. sessions   会话档案与运行控制：沙箱三档、模型后端切换+重启服务、污点清除、会话切换/删除
 * 9. explore    探索协作与后台续跑：分支拓扑树、共享黑板时间线、run.steer/prune/promote、耐用后台作业与动作卡原地续跑
 *
 * 依赖 WB (core.js)。
 */
'use strict'

;(() => {
  const {
    $, h, S, on, emit,
    fmtTime, fmtClock, fmtRel, fmtPct, fmtBytes,
    query, mutate, switchPersona, openDrawer, updateCapsule, renderStreamBrief, openTranscriptModal, continueWithContext,
    toast, modal, confirmBox, command, pin, addAttachments, stageFileList, sysLine, setMode,
    EFFORT_META, OFFICIAL_ROUTES, ROUTE_MODES, PROFILE_SHORT, fmtWindow, formatRouteStatus, selectRouteMode, setModelState, selectModelProfile, restartServe,
  } = window.WB

  const TD = window.VOIDIAToolDeck ?? { parseSummaryFields: (t) => ({ fields: [], plain: t ? [t] : [] }) }
  const railEl = $('rail')
  const railItemsEl = $('rail-items') ?? railEl
  const panelEl = $('panel')
  const toolsEl = $('panel-tools')
  const titleEl = $('panel-title')
  const subEl = $('panel-sub')

  // ---------------------------------------------------------------- SVG 图标助手

  function svgIcon(paths) {
    const NS = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    for (const d of Array.isArray(paths) ? paths : [paths]) {
      const p = document.createElementNS(NS, 'path')
      p.setAttribute('d', d)
      svg.append(p)
    }
    return svg
  }

  // ---------------------------------------------------------------- 状态 & 字典

  const TASK_PHASE = {
    draft: ['草案', 'mute'],
    active: ['进行中', 'blue'],
    paused: ['已暂停', 'mute'],
    blocked: ['受阻', 'orange'],
    verifying: ['待验收', 'yellow'],
    done: ['已完成', 'ok'],
    cancelled: ['已取消', 'mute'],
    'stopped-by-owner': ['已叫停', 'red'],
  }
  const taskPhaseLabel = (p) => TASK_PHASE[p]?.[0] ?? p

  const ASSET_PHASE = {
    candidate: ['候选', 'blue'],
    canary: ['灰度测试', 'yellow'],
    observing: ['观测期', 'blue'],
    active: ['已生效', 'ok'],
    retired: ['已退役', 'mute'],
    rejected: ['已驳回', 'red'],
  }

  const DEVICE_STATUS = {
    synced: ['已对齐', 'ok'],
    pending: ['执行中', 'yellow'],
    drifted: ['状态漂移', 'orange'],
    'failed-safe': ['安全联锁', 'red'],
    offline: ['离线', 'mute'],
  }

  const RISK_TONE = { low: 'ok', medium: 'yellow', high: 'red' }

  const NAV = [
    { id: 'overview', label: '总览', sub: 'OVERVIEW', key: '1', icon: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'] },
    { id: 'tasks', label: '任务', sub: 'MISSIONS', key: '2', icon: ['M9 6h11M9 12h11M9 18h11', 'M4 6h.01M4 12h.01M4 18h.01'] },
    { id: 'memory', label: '记忆', sub: 'MEMORY & INTENTS', key: '3', icon: ['M12 3l8 4.5v9L12 21l-8-4.5v-9z', 'M12 12l8-4.5M12 12v9M12 12L4 7.5'] },
    { id: 'proactive', label: '主动', sub: 'PROACTIVE & NOTES', key: '4', icon: ['M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9', 'M13.7 21a2 2 0 0 1-3.4 0'] },
    { id: 'assets', label: '演进', sub: 'EVOLUTION ASSETS', key: '5', icon: ['M12 2l3 7h7l-5.5 4.5L18.5 21 12 16.8 5.5 21l2-7.5L2 9h7z'] },
    { id: 'devices', label: '设备', sub: 'DIGITAL TWINS', key: '6', icon: ['M7 7h10v10H7z', 'M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3'] },
    { id: 'health', label: '哨兵', sub: 'CLOSURE SENTINEL', key: '7', icon: ['M3 12h4l3-7 4 14 3-7h4'] },
    { id: 'sessions', label: '运行', sub: 'SESSIONS & RUNTIME', key: '8', icon: ['M4 6h16v12H4z', 'M8 10l3 2-3 2M13 14h3'] },
    { id: 'explore', label: '探索', sub: 'EXPLORATION & COLLAB', key: '9', icon: ['M6 4v16', 'M6 12h6l4-5', 'M12 12l4 5', 'M18 7a2 2 0 1 0 0.01 0z', 'M18 17a2 2 0 1 0 0.01 0z'] },
    { id: 'files', label: '文件', sub: 'WORKSPACE & ARTIFACTS', key: '0', icon: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'] },
  ]

  let activePanel = 'overview'
  let renderSeq = 0

  // 各面板交互局部状态（跨刷新保留）
  let taskFilter = 'open'
  let taskFilterAuto = true
  let taskSel = null
  let runSel = null
  let showSyntheticSessions = false
  let tokenChartMode = 'daily' // 'daily' | 'weekly' | 'cumulative'
  let memSub = 'memory' // 'memory' | 'kb' | 'intents'
  let memQuery = ''
  let kbQuery = ''
  let intentAll = false
  const pinnedMemIds = new Set()
  const unlockedNotes = new Map() // noteId -> PriestessNote
  let assetPhase = 'all'
  const issuedTokens = new Map() // deviceId -> confirmation
  let filesDir = ''
  let filesQuery = ''
  let filesSort = 'mtime' // 'mtime' | 'name'
  let filesShowHidden = false
  let filesSelected = null
  let filesPreviewMode = 'rendered' // 'rendered' | 'source'
  let filesImgZoom = false
  let filesSearchTimer = 0

  const badges = {
    overview: 0,
    tasks: 0,
    proactive: 0,
    health: 0,
    explore: 0,
  }

  // ---------------------------------------------------------------- 共用渲染元件

  function badge(text, tone = 'mute') { return h(`span.tag.${tone}`, text) }

  function btn(label, cls, onClick, attrs = {}) {
    return h(`button.btn${cls ? `.${cls}` : ''}`, { type: 'button', on: { click: onClick }, ...attrs }, label)
  }

  function pinBtn(kind, id, label, note) {
    return btn('引用', 'ghost-sm', () => pin(kind, id, label, note), { title: '将此对象钉入右侧对话输入栏' })
  }

  function progressBar(label, used, limit, fmt) {
    const hasLimit = typeof limit === 'number' && limit > 0
    const pct = hasLimit ? Math.min(100, Math.round((used / limit) * 100)) : null
    const fill = h(`i.bar-fill${pct !== null && pct >= 90 ? '.hot' : ''}`, { style: `width:${pct ?? 0}%` })
    return h('div.bar-row',
      h('div.bar-meta', h('span', label), h('span.mono', `${fmt(used)}${hasLimit ? ` / ${fmt(limit)}` : ''}`)),
      h('div.bar-track', fill))
  }

  function statePanel(title, body, fallbackCmd) {
    const actions = [btn('重试', 'primary', () => void refresh())]
    if (fallbackCmd) {
      actions.push(btn(`在终端执行 ${fallbackCmd.trim()}`, '', () => {
        if (fallbackCmd.endsWith(' ')) window.WB.fill(fallbackCmd)
        else command(fallbackCmd)
      }))
    }
    return h('div.pstate', h('b', title), h('p', body), h('div.pstate-acts', ...actions))
  }

  function checkResult(r, fallbackCmd) {
    if (r.ok) return null
    if (r.code === 'offline') return statePanel('未接入本舰服务端', '请先启动或等待 voidia-system chat:serve 就绪。', null)
    if (r.code === 'unsupported') return statePanel('服务端不支持只读查询', r.message, fallbackCmd)
    if (r.code === 'unavailable') return statePanel('模块未配置', r.message, fallbackCmd)
    return statePanel('调取失败', `${r.code}：${r.message}`, fallbackCmd)
  }

  function buildNav() {
    railItemsEl.replaceChildren(...NAV.map((n) => {
      const cnt = badges[n.id] ?? 0
      const item = h(`button.rail-item${n.id === activePanel ? '.on' : ''}`, {
        type: 'button',
        dataset: { panel: n.id },
        title: `${n.label}（Ctrl+${n.key}）`,
        on: { click: () => open(n.id) },
      },
        svgIcon(n.icon),
        h('span.rail-label', n.label),
        cnt > 0 ? h('i.rail-badge', cnt > 9 ? '9+' : String(cnt)) : null,
      )
      return item
    }))
  }

  function syncNavBadges() {
    for (const btnEl of railEl.querySelectorAll('.rail-item')) {
      const id = btnEl.dataset.panel
      btnEl.classList.toggle('on', id === activePanel)
      const cnt = badges[id] ?? 0
      let b = btnEl.querySelector('.rail-badge')
      if (cnt > 0) {
        if (b === null) { b = h('i.rail-badge'); btnEl.append(b) }
        b.textContent = cnt > 9 ? '9+' : String(cnt)
      } else if (b !== null) {
        b.remove()
      }
    }
  }

  // ---------------------------------------------------------------- 任务快捷直操辅助

  async function doRejectTask(t) {
    const r = await modal({
      title: '验收驳回任务',
      sub: `${t.title} (${t.id})`,
      body: '直操经 owner/mutate 写回账本（任意待验收任务均可直接驳回，不限本会话绑定）。',
      fields: [{ key: 'reason', label: '驳回理由（VOIDIA 将据此返工）', type: 'textarea', required: true, placeholder: '说明缺失或不符合预期的验收条件…' }],
      yes: '驳回并退回 active',
      tone: 'danger',
    })
    if (r === null) return
    const res = await mutate('task.reject', { taskId: t.id, expectedRevision: t.revision, reason: r.values.reason })
    if (res.ok) await refresh()
  }

  async function doCancelTask(t) {
    if (!await confirmBox('取消这个任务？', `${t.title}\n${t.id}\n\n直操将任务相位推入 cancelled，不可恢复。`, '确认取消任务', 'danger')) return
    const res = await mutate('task.cancel', { taskId: t.id, expectedRevision: t.revision })
    if (res.ok) await refresh()
  }

  function taskActionButtons(t, boundTaskId, { compact = false } = {}) {
    const acts = []
    if (t.phase === 'draft') {
      acts.push(btn('激活', 'primary', async () => {
        if ((await mutate('task.activate', { taskId: t.id, expectedRevision: t.revision })).ok) await refresh()
      }))
    }
    if (t.phase === 'active') {
      acts.push(btn('暂停', '', async () => {
        if ((await mutate('task.pause', { taskId: t.id, expectedRevision: t.revision })).ok) await refresh()
      }))
    }
    if (t.phase === 'paused') {
      acts.push(btn('恢复执行', 'primary', async () => {
        if ((await mutate('task.resume', { taskId: t.id, expectedRevision: t.revision })).ok) await refresh()
      }))
    }
    if (t.phase === 'blocked') {
      acts.push(btn('解除阻塞', 'primary', async () => {
        if ((await mutate('task.unblock', { taskId: t.id, expectedRevision: t.revision })).ok) await refresh()
      }))
    }
    if (t.phase === 'verifying') {
      acts.push(btn('验收通过', 'primary', async () => {
        if ((await mutate('task.accept', { taskId: t.id, expectedRevision: t.revision })).ok) await refresh()
      }))
      acts.push(btn('驳回', 'danger-ghost', () => void doRejectTask(t)))
    }
    if (!compact && t.id !== boundTaskId && ['draft', 'active', 'paused', 'blocked', 'verifying'].includes(t.phase)) {
      acts.push(btn('绑定本会话', '', async () => {
        if ((await mutate('task.bind', { taskId: t.id, expectedRevision: t.revision })).ok) await refresh()
      }))
    }
    if (!compact && ['draft', 'active', 'paused', 'blocked', 'verifying'].includes(t.phase)) {
      acts.push(btn('取消任务', 'danger-ghost', () => void doCancelTask(t)))
    }
    acts.push(pinBtn('任务', t.id, t.title, taskPhaseLabel(t.phase)))
    return acts
  }

  // ---------------------------------------------------------------- Token 活动计量卡（每日热力图 / 每周 / 累计）

  function buildTokenActivityCard(activity) {
    const fmt = TD.fmtCompactTokens ?? ((n) => String(n ?? 0))
    const days = Array.isArray(activity?.days) ? activity.days : []
    const todayKey = activity?.todayKey || new Date().toISOString().slice(0, 10)
    const hm = TD.buildTokenHeatmap(days, todayKey)
    const wk = TD.buildWeeklySeries(days, todayKey)
    const cum = TD.buildCumulativeSeries(days, todayKey)

    const todayCell = hm.weeks.flat().find((c) => c.day === hm.todayKey) ?? {
      day: hm.todayKey,
      totalTokens: activity?.todayTokens ?? 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      calls: 0,
    }

    const detailEl = h('div.ta-detail.num')
    const legendEl = h('div.ta-legend',
      h('span', '少'),
      ...[0, 1, 2, 3, 4].map((lv) => h('i.ta-cell-lg', { dataset: { lvl: String(lv) } })),
      h('span', '多'),
    )
    const vizEl = h('div.ta-viz')

    function formatDayDetail(c) {
      const totalIn = (c.inputTokens || 0) + (c.cacheReadTokens || 0) + (c.cacheWriteTokens || 0)
      const cacheNote = c.cacheReadTokens > 0 ? `（含缓存 ${fmt(c.cacheReadTokens)}）` : ''
      const callNote = c.calls > 0 ? ` · ${c.calls} 次请求` : ''
      return `${c.day} · ${fmt(c.totalTokens)} Token · 输入 ${fmt(totalIn)}${cacheNote} / 输出 ${fmt(c.outputTokens || 0)}${callNote}`
    }

    function renderMonthsRow(months, colCount) {
      const row = h('div.ta-months', { style: `grid-template-columns:repeat(${colCount}, minmax(0, 1fr))` })
      for (const m of months) {
        row.append(h('span', { style: `grid-column:${m.col + 1} / span 4` }, m.label))
      }
      return row
    }

    function renderMode(mode) {
      tokenChartMode = mode
      for (const b of modeWrap.querySelectorAll('button')) {
        b.classList.toggle('on', b.dataset.mode === mode)
      }
      legendEl.classList.toggle('hidden', mode !== 'daily')
      vizEl.replaceChildren()

      if (mode === 'daily') {
        detailEl.textContent = formatDayDetail(todayCell)
        const colCount = hm.weeks.length
        const grid = h('div.ta-grid', { style: `grid-template-columns:repeat(${colCount}, minmax(0, 1fr))` })
        let activeBtn = null
        for (const week of hm.weeks) {
          for (const cell of week) {
            if (!cell.inWindow) {
              grid.append(h('i.ta-cell.out', { 'aria-hidden': 'true' }))
              continue
            }
            const el = h('button.ta-cell', {
              type: 'button',
              dataset: { lvl: String(cell.level), day: cell.day },
              title: formatDayDetail(cell),
              'aria-label': formatDayDetail(cell),
              on: {
                mouseenter: () => {
                  activeBtn?.classList.remove('active')
                  activeBtn = el
                  el.classList.add('active')
                  detailEl.textContent = formatDayDetail(cell)
                },
                focus: () => {
                  activeBtn?.classList.remove('active')
                  activeBtn = el
                  el.classList.add('active')
                  detailEl.textContent = formatDayDetail(cell)
                },
                click: () => {
                  activeBtn?.classList.remove('active')
                  activeBtn = el
                  el.classList.add('active')
                  detailEl.textContent = formatDayDetail(cell)
                },
              },
            })
            if (cell.day === hm.todayKey) {
              el.classList.add('today', 'active')
              activeBtn = el
            }
            grid.append(el)
          }
        }
        vizEl.append(renderMonthsRow(hm.months, colCount), grid)
        return
      }

      if (mode === 'weekly') {
        const latest = wk.bars.at(-1)
        const fmtWeek = (b) => {
          const totalIn = b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens
          return `${b.startDay} ~ ${b.endDay} · ${fmt(b.totalTokens)} Token · 输入 ${fmt(totalIn)} / 输出 ${fmt(b.outputTokens)} · ${b.calls} 次`
        }
        detailEl.textContent = latest ? fmtWeek(latest) : '近一年暂无周记录'
        const colCount = wk.bars.length
        const barsEl = h('div.ta-bars', { style: `grid-template-columns:repeat(${colCount}, minmax(0, 1fr))` })
        let activeBar = null
        for (const b of wk.bars) {
          const pct = wk.maxWeekTokens > 0 && b.totalTokens > 0
            ? Math.max(6, Math.round((b.totalTokens / wk.maxWeekTokens) * 100))
            : 0
          const colEl = h('button.ta-bar-col', {
            type: 'button',
            title: fmtWeek(b),
            on: {
              mouseenter: () => {
                activeBar?.classList.remove('active')
                activeBar = colEl
                colEl.classList.add('active')
                detailEl.textContent = fmtWeek(b)
              },
              click: () => {
                activeBar?.classList.remove('active')
                activeBar = colEl
                colEl.classList.add('active')
                detailEl.textContent = fmtWeek(b)
              },
            },
          }, h(`i.ta-bar-fill${pct > 0 ? '.has' : ''}`, { style: `height:${pct}%` }))
          barsEl.append(colEl)
        }
        vizEl.append(renderMonthsRow(wk.months, colCount), barsEl)
        return
      }

      // cumulative
      const pts = cum.points
      const lastPt = pts.at(-1)
      const fmtCum = (pt) => `截至 ${pt.day} · 累计 ${fmt(pt.cumulativeTokens)} Token · 当周 +${fmt(pt.weekTokens)} · 累计输入 ${fmt(pt.cumulativeInput)} / 输出 ${fmt(pt.cumulativeOutput)}`
      detailEl.textContent = lastPt ? fmtCum(lastPt) : '近一年暂无累计数据'
      const W = 530
      const H = 96
      const maxV = Math.max(1, cum.totalTokens)
      const coords = pts.map((pt, idx) => {
        const x = pts.length <= 1 ? W : (idx / (pts.length - 1)) * W
        const y = H - 6 - (pt.cumulativeTokens / maxV) * (H - 14)
        return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), pt }
      })

      const NS = 'http://www.w3.org/2000/svg'
      const svg = document.createElementNS(NS, 'svg')
      svg.setAttribute('class', 'ta-cum-svg')
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`)
      svg.setAttribute('preserveAspectRatio', 'none')

      // 3 条柔和水平参考线
      for (const ratio of [0.25, 0.5, 0.75]) {
        const line = document.createElementNS(NS, 'line')
        const y = (H - 6 - ratio * (H - 14)).toFixed(1)
        line.setAttribute('x1', '0')
        line.setAttribute('x2', String(W))
        line.setAttribute('y1', y)
        line.setAttribute('y2', y)
        line.setAttribute('class', 'ta-gridline')
        svg.append(line)
      }

      if (coords.length > 0) {
        const lineD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x} ${c.y}`).join(' ')
        const areaD = `${lineD} L${coords.at(-1).x} ${H} L${coords[0].x} ${H} Z`
        const area = document.createElementNS(NS, 'path')
        area.setAttribute('d', areaD)
        area.setAttribute('class', 'ta-cum-area')
        const path = document.createElementNS(NS, 'path')
        path.setAttribute('d', lineD)
        path.setAttribute('class', 'ta-cum-line')
        svg.append(area, path)
      }

      const cursorLine = document.createElementNS(NS, 'line')
      cursorLine.setAttribute('class', 'ta-cum-cursor')
      cursorLine.setAttribute('y1', '0')
      cursorLine.setAttribute('y2', String(H))
      const cursorDot = document.createElementNS(NS, 'circle')
      cursorDot.setAttribute('class', 'ta-cum-dot')
      cursorDot.setAttribute('r', '4')
      const setCursor = (c) => {
        cursorLine.setAttribute('x1', String(c.x))
        cursorLine.setAttribute('x2', String(c.x))
        cursorDot.setAttribute('cx', String(c.x))
        cursorDot.setAttribute('cy', String(c.y))
        detailEl.textContent = fmtCum(c.pt)
      }
      if (coords.length > 0) setCursor(coords.at(-1))
      svg.append(cursorLine, cursorDot)

      const hitStrip = h('div.ta-cum-hits', { style: `grid-template-columns:repeat(${Math.max(1, coords.length)}, minmax(0, 1fr))` },
        ...coords.map((c) => h('button', {
          type: 'button',
          title: fmtCum(c.pt),
          on: { mouseenter: () => setCursor(c), click: () => setCursor(c) },
        })),
      )

      vizEl.append(
        renderMonthsRow(cum.months, Math.max(1, pts.length)),
        h('div.ta-cum-wrap', svg, hitStrip),
      )
    }

    const modeWrap = h('div.ta-modes', { role: 'tablist', 'aria-label': 'Token 统计视图' },
      ...[
        ['daily', '每日'],
        ['weekly', '每周'],
        ['cumulative', '累计'],
      ].map(([id, label]) => h(`button${tokenChartMode === id ? '.on' : ''}`, {
        type: 'button',
        dataset: { mode: id },
        on: { click: () => renderMode(id) },
      }, label)),
    )

    const kpis = h('div.ta-kpis',
      h('div.ta-kpi', h('small', '今日 Token'), h('b.num', fmt(activity?.todayTokens ?? 0))),
      h('div.ta-kpi', h('small', '近一年总量'), h('b.num', fmt(activity?.yearTokens ?? 0))),
      h('div.ta-kpi', h('small', '单日峰值'), h('b.num', fmt(activity?.peakTokens ?? 0))),
      h('div.ta-kpi', h('small', '活跃天数'), h('b.num', String(activity?.activeDays ?? 0))),
    )

    renderMode(tokenChartMode)

    return h('section.card.span-2.ta-card',
      h('div.ta-head',
        h('div.ta-head-l', h('b', 'Token 活动'), h('small', '全部本地留痕 · 近一年')),
        modeWrap,
      ),
      kpis,
      vizEl,
      h('div.ta-foot',
        h('div.ta-foot-l',
          detailEl,
          h('small.ta-note', '只统计本机保留的费用留痕库；主会话、子任务与巩固请求都算在内。'),
        ),
        legendEl,
      ),
    )
  }

  // ---------------------------------------------------------------- 1. 总览 (overview)

  async function renderOverview(alive) {
    if (S.link !== 'up') {
      panelEl.replaceChildren(statePanel('等待接入所有者通道', '管道连上后总览视图会自动同步账本、主动性、数字孪生与哨兵报告；你也可以先查看面板结构或手动点重试。', null))
      return
    }
    panelEl.replaceChildren(h('div.loading', '正在汇聚工作台实时视图…'))
    const [rTasks, rPro, rHealth, rDevices, rAssets, rSandbox, rCost, rTrial, rRuns, rBg, rCont] = await Promise.all([
      query('tasks'),
      query('proactive'),
      query('health'),
      query('devices'),
      query('assets'),
      query('sandbox'),
      query('cost'),
      query('trial'),
      query('runs'),
      query('background'),
      query('continuity'),
    ])
    if (!alive()) return

    if (rCont.ok && rCont.data) renderStreamBrief(rCont.data)

    // 同步顶栏派生状态
    if (rSandbox.ok && typeof rSandbox.data?.mode === 'string') setMode(rSandbox.data.mode)
    let bound = null
    if (rTasks.ok) {
      const { tasks = [], boundTaskId = null, currentSessionId = null } = rTasks.data ?? {}
      if (currentSessionId) { S.sessionId = currentSessionId; $('comp-session').textContent = `会话 ${currentSessionId}` }
      bound = tasks.find((t) => t.id === boundTaskId) ?? null
      S.boundTask = bound
      updateCapsule()
      badges.tasks = tasks.filter((t) => ['active', 'paused', 'blocked', 'verifying', 'draft'].includes(t.phase)).length
    }
    if (rPro.ok) {
      const unread = (rPro.data?.notes ?? []).filter((n) => n.status === 'pending' || n.status === 'hinted').length
      badges.proactive = unread
    }
    if (rHealth.ok) {
      badges.health = rHealth.data?.alerts?.length ?? 0
    }
    const ovRuns = rRuns.ok ? (rRuns.data?.runs ?? []) : []
    const ovBgJobs = rBg.ok ? (rBg.data?.jobs ?? []) : []
    const activeRunsCount = ovRuns.filter((x) => ['scout', 'deep', 'converge'].includes(x.run?.phase)).length
    const pendingBgCount = ovBgJobs.filter((j) => ['blocked', 'interrupted', 'running', 'queued'].includes(j.status)).length
    badges.explore = activeRunsCount + pendingBgCount
    badges.overview = S.cards.size
    syncNavBadges()

    const root = h('div.ov-grid')

    // ---- 1. 态势感知条
    const hData = rHealth.ok ? rHealth.data : null
    const hStatus = hData?.status ?? 'unknown'
    const hText = hStatus === 'healthy' ? '哨兵正常' : hStatus === 'degraded' ? '哨兵降级' : hStatus === 'critical' ? '哨兵告警' : '哨兵未配置'
    const hTone = hStatus === 'healthy' ? 'ok' : hStatus === 'degraded' ? 'yellow' : hStatus === 'critical' ? 'red' : 'mute'

    const modeBtns = ['read-only', 'workspace-write', 'danger-full-access'].map((m) => {
      const short = m === 'read-only' ? 'VIEW' : m === 'workspace-write' ? 'EDIT' : 'FULL'
      const cmd = m === 'read-only' ? '/sandbox view' : m === 'workspace-write' ? '/sandbox edit' : '/sandbox full'
      return h(`button.seg-btn${S.sandbox === m ? '.on' : ''}${m === 'danger-full-access' ? '.danger' : ''}`, {
        type: 'button',
        on: { click: () => command(cmd) },
      }, short)
    })

    root.append(h('section.card.span-2.ov-strip',
      h('div.strip-metrics',
        h('div.metric-pill', h('small', '当前会话'), h('b.mono', S.sessionId ?? '—')),
        h('div.metric-pill', h('small', '回合'), h('b.num#ov-turns', String(S.stats.turns))),
        h('div.metric-pill', h('small', '工具'), h('b.num#ov-tools', String(S.stats.tools))),
        h('div.metric-pill', h('small', '零 Token 直操'), h('b.num.accent#ov-muts', String(S.stats.mutations))),
        h('button.pill-btn', { type: 'button', title: '前往运行控制配置模型与思考强度', on: { click: () => open('sessions') } },
          badge(`${PROFILE_SHORT[S.model.profile] ?? S.model.profile} · ${(S.model.reasoningEffort || 'high').toUpperCase()}`, S.model.needsRestart ? 'yellow' : 'blue')),
        h('button.pill-btn', { type: 'button', on: { click: () => open('health') } }, badge(hText, hTone)),
      ),
      h('div.strip-controls',
        h('div.seg-group', { title: '沙箱档位快切' }, ...modeBtns),
        btn('清污点', 'ghost-sm', async () => {
          if ((await mutate('taint.clear', {})).ok) await refresh()
        }, { title: '清除当前会话外部污点标记（taint.clear）' }),
      ),
    ))

    // ---- 1b. 上次做到哪 · 工作脉络简报 (Work Continuity Brief)
    if (rCont.ok && rCont.data) {
      const c = rCont.data
      const openTasks = Array.isArray(c.openTasks) ? c.openTasks : []
      const doneTasks = Array.isArray(c.recentDoneTasks) ? c.recentDoneTasks : []
      const summaries = Array.isArray(c.summaries) ? c.summaries : []
      const recentSessions = Array.isArray(c.recentSessions) ? c.recentSessions : []
      const pendingIntents = Array.isArray(c.pendingIntents) ? c.pendingIntents : []
      const pendingBg = Array.isArray(c.pendingBgJobs) ? c.pendingBgJobs : []

      const todoCol = h('div.cont-col')
      todoCol.append(h('div.cont-col-head',
        h('span.cont-dot.todo'),
        h('b', '待继续 / 未完成'),
        badge(`${openTasks.length + summaries.length + pendingBg.length + pendingIntents.length} 项`, openTasks.length + summaries.length + pendingBg.length > 0 ? 'orange' : 'mute'),
      ))
      const todoList = h('div.cont-list')
      for (const t of openTasks.slice(0, 4)) {
        const [lbl, tone] = TASK_PHASE[t.phase] ?? [t.phase, 'mute']
        todoList.append(h('div.cont-item',
          h('div.cont-item-main',
            h('div.cont-item-top', badge(lbl, tone), h('b', t.title)),
            t.resume?.next ? h('p.cont-sub', `下一步：${t.resume.next}`) : (t.objective ? h('p.cont-sub', t.objective) : null),
          ),
          h('div.cont-acts',
            btn('接着做', 'primary', () => continueWithContext('任务', t.id, t.title, t.resume?.next || lbl, `继续推进任务「${t.title}」`)),
            btn('详情', 'ghost-sm', () => { taskSel = t.id; taskFilter = 'all'; taskFilterAuto = false; open('tasks') }),
          ),
        ))
      }
      for (const s of summaries.slice(0, 3)) {
        const parsed = TD.parseSummaryFields(s.text)
        const stateF = parsed.fields.find((f) => f.key.includes('状态'))
        const nextF = parsed.fields.find((f) => f.key.includes('下一步') || f.key.includes('待办'))
        const taskF = parsed.fields.find((f) => f.key.includes('任务') || f.key.includes('主题'))
        const headline = stateF?.value || taskF?.value || parsed.plain[0] || s.text.slice(0, 72)
        todoList.append(h('div.cont-item.summary',
          h('div.cont-item-main',
            h('div.cont-item-top', badge('归档进度', 'yellow'), h('b', headline), h('span.mono.mute', fmtTime(s.generatedAtMs))),
            nextF ? h('p.cont-sub', `${nextF.key}：${nextF.value}`) : null,
          ),
          h('div.cont-acts',
            btn('接着做', 'primary', () => continueWithContext('会话进度', s.subjectId, headline.slice(0, 36), nextF?.value || '', `请按上次归档进度继续：${nextF?.value || headline}`)),
            btn('回看', 'ghost-sm', () => void openTranscriptModal(s.subjectId, taskF?.value || headline.slice(0, 30))),
          ),
        ))
      }
      for (const j of pendingBg.slice(0, 2)) {
        todoList.append(h('div.cont-item',
          h('div.cont-item-main',
            h('div.cont-item-top', badge(j.status === 'blocked' ? '后台受阻' : '后台中断', 'orange'), h('b.mono', j.jobId)),
            h('p.cont-sub', j.actionCard?.reason || j.prompt?.slice(0, 90) || '等待裁定或原地续跑'),
          ),
          h('div.cont-acts', btn('处理', 'primary', () => open('explore'))),
        ))
      }
      for (const it of pendingIntents.slice(0, 2)) {
        todoList.append(h('div.cont-item',
          h('div.cont-item-main',
            h('div.cont-item-top', badge('待提醒', 'blue'), h('b', it.action), badge(fmtRel(it.fireAtMs), 'mute')),
            it.conditionRaw ? h('p.cont-sub', `「${it.conditionRaw}」`) : null,
          ),
          h('div.cont-acts', btn('查看', 'ghost-sm', () => { memSub = 'intents'; open('memory') })),
        ))
      }
      if (todoList.childElementCount === 0) {
        todoList.append(h('p.mute.cont-empty', '目前没有积压的未完成任务或待办，可以随时发起新工作。'))
      }
      todoCol.append(todoList)

      const doneCol = h('div.cont-col')
      doneCol.append(h('div.cont-col-head',
        h('span.cont-dot.done'),
        h('b', '近期已完成 & 最近会话'),
        badge(`${doneTasks.length} 完成 · ${recentSessions.length} 会话`, 'ok'),
      ))
      const doneList = h('div.cont-list')
      for (const t of doneTasks.slice(0, 3)) {
        doneList.append(h('div.cont-item.done',
          h('div.cont-item-main',
            h('div.cont-item-top', badge('已完成', 'ok'), h('b', t.title)),
            h('p.cont-sub', `验收于 ${fmtTime(t.updatedAt)}${t.resume?.lastCompletedStep ? ` · 共完成 ${t.resume.lastCompletedStep} 步` : ''}`),
          ),
          h('div.cont-acts',
            btn('查看', 'ghost-sm', () => { taskSel = t.id; taskFilter = 'closed'; taskFilterAuto = false; open('tasks') }),
          ),
        ))
      }
      for (const rs of recentSessions.slice(0, 4)) {
        const label = rs.title || rs.firstText || rs.sessionId
        const sub = rs.lastAssistantText || rs.lastUserText || `${rs.turnCount} 条对话记录`
        doneList.append(h('div.cont-item.session',
          h('div.cont-item-main',
            h('div.cont-item-top',
              badge(rs.hasSummary ? '有摘要' : '会话', rs.hasSummary ? 'blue' : 'mute'),
              h('b', label),
              rs.turnCount > 0 ? h('span.mono.mute', `${rs.turnCount}轮`) : null,
              h('span.mono.mute', fmtTime(rs.lastModifiedMs)),
            ),
            h('p.cont-sub', sub),
          ),
          h('div.cont-acts',
            btn('回看', '', () => void openTranscriptModal(rs.sessionId, label)),
            btn('续聊', 'ghost-sm', () => continueWithContext('历史会话', rs.sessionId, label.slice(0, 32), sub.slice(0, 72), `请结合之前「${label}」的进展继续：`)),
          ),
        ))
      }
      if (doneList.childElementCount === 0) {
        doneList.append(h('p.mute.cont-empty', '暂无已完成任务或历史会话记录。'))
      }
      doneCol.append(doneList)

      root.append(h('section.card.span-2.cont-card',
        h('div.card-head',
          h('b', '上次做到哪 · 工作脉络简报'),
          h('small', 'CONTINUITY'),
          h('span.tb-spacer'),
          btn('会话档案 →', 'ghost-sm', () => open('sessions')),
        ),
        h('div.cont-grid', todoCol, doneCol),
      ))
    }

    // ---- 1c. Token 活动计量热力图（每日 / 每周 / 累计）
    if (rCost.ok && rCost.data) {
      const act = rCost.data.activity ?? {
        windowDays: 365,
        todayKey: new Date().toISOString().slice(0, 10),
        todayTokens: 0,
        yearTokens: (rCost.data.model?.inputTokens ?? 0)
          + (rCost.data.model?.cacheReadTokens ?? 0)
          + (rCost.data.model?.cacheWriteTokens ?? 0)
          + (rCost.data.model?.outputTokens ?? 0)
          + (rCost.data.consolidation?.inputTokens ?? 0)
          + (rCost.data.consolidation?.outputTokens ?? 0),
        peakTokens: 0,
        peakDay: null,
        activeDays: 0,
        days: [],
      }
      root.append(buildTokenActivityCard(act))
    }

    // ---- 2. 后台动作卡 (Action Cards)
    if (S.cards.size > 0) {
      const cardsWrap = h('div.card-stack')
      for (const card of S.cards.values()) {
        const matchedJob = ovBgJobs.find((j) =>
          j.status === 'blocked' && (j.sessionId === card.sessionId || j.actionCard?.cardId === card.cardId))
        cardsWrap.append(h('div.action-card',
          h('div.ac-head',
            badge('后台挂起动作卡', 'orange'),
            h('b.mono', card.tool),
            h('span.mono.mute', `task ${card.taskId}`),
            h('span.tb-spacer'),
            h('time.mute', fmtTime(card.createdAtMs)),
          ),
          h('p.ac-reason', card.reason),
          card.capabilities?.length ? h('div.tags-line', ...card.capabilities.map((c) => badge(c, 'mute'))) : null,
          h('div.btn-row',
            matchedJob
              ? btn('批准动作卡并原地续跑', 'primary', async () => {
                  if ((await mutate('bg.resume', { jobId: matchedJob.jobId, approveActionCard: true })).ok) {
                    S.cards.delete(card.cardId)
                    badges.overview = S.cards.size
                    syncNavBadges()
                    await refresh()
                  }
                })
              : btn('解除任务阻塞', 'primary', async () => {
                  if ((await mutate('task.unblock', { taskId: card.taskId })).ok) {
                    S.cards.delete(card.cardId)
                    badges.overview = S.cards.size
                    syncNavBadges()
                    await refresh()
                  }
                }),
            btn('前往探索面板', '', () => open('explore')),
            btn('查看任务', '', () => { taskSel = card.taskId; open('tasks') }),
            pinBtn('动作卡', card.cardId, card.tool, `task=${card.taskId}`),
            btn('忽略', 'ghost-sm', () => {
              S.cards.delete(card.cardId)
              badges.overview = S.cards.size
              syncNavBadges()
              void refresh()
            }),
          ),
        ))
      }
      root.append(h('section.card.span-2.glow-orange',
        h('div.card-head', h('b', `待裁定动作卡 (${S.cards.size})`), h('small', 'NON-BLOCKING ACTION CARDS')),
        cardsWrap,
      ))
    }

    // ---- 3. 当前绑定任务焦点卡
    let taskCard
    if (!rTasks.ok) {
      taskCard = h('section.card', h('div.card-head', h('b', '任务焦点'), h('small', 'MISSION FOCUS')), h('p.mute', rTasks.message))
    } else if (bound !== null) {
      const [lbl, tone] = TASK_PHASE[bound.phase] ?? [bound.phase, 'mute']
      const b = bound.budget ?? {}
      const u = bound.usage ?? { costUsd: 0, rounds: 0, ms: 0 }
      taskCard = h('section.card',
        h('div.card-head', h('b', '当前绑定任务'), badge(lbl, tone), h('span.tb-spacer'), btn('全部任务 →', 'ghost-sm', () => open('tasks'))),
        h('h3.focus-title', bound.title),
        bound.objective && bound.objective !== bound.title ? h('p.focus-obj', bound.objective) : null,
        bound.blockedReason ? h('div.alert-line.orange', `受阻：${bound.blockedReason.message}`) : null,
        h('div.bars',
          progressBar('费用', u.costUsd, b.maxCostUsd, (v) => `$${Number(v).toFixed(2)}`),
          progressBar('轮次', u.rounds, b.maxRounds, (v) => String(v)),
        ),
        h('div.kv-line', h('span', `已完成：${bound.resume?.lastCompletedStep ?? '无'}`), h('span', `下一步：${bound.resume?.next ?? '未记录'}`)),
        h('div.btn-row', ...taskActionButtons(bound, bound.id, { compact: true })),
      )
    } else {
      const latestOpen = (rTasks.data?.tasks ?? []).filter((t) => !['done', 'cancelled', 'stopped-by-owner'].includes(t.phase)).slice(0, 3)
      taskCard = h('section.card',
        h('div.card-head', h('b', '任务作战台'), h('small', 'NO BOUND TASK'), h('span.tb-spacer'), btn('新建任务', 'primary', () => void promptNewTask())),
        latestOpen.length === 0
          ? h('p.mute', '当前无进行中或待验收任务。你可以点击右上角直接立项，或在对话中让 VOIDIA 创建草案。')
          : h('div.mini-list', ...latestOpen.map((t) => {
              const [lbl, tone] = TASK_PHASE[t.phase] ?? [t.phase, 'mute']
              return h('div.mini-row',
                badge(lbl, tone),
                h('button.link-btn', { type: 'button', on: { click: () => { taskSel = t.id; open('tasks') } } }, t.title),
                btn('绑定', 'ghost-sm', async () => {
                  if ((await mutate('task.bind', { taskId: t.id, expectedRevision: t.revision })).ok) await refresh()
                }),
              )
            })),
      )
    }
    root.append(taskCard)

    // ---- 4. 主动性 & 普瑞赛斯留言信标
    let proCard
    if (!rPro.ok) {
      proCard = h('section.card', h('div.card-head', h('b', '主动性与沉默预算'), h('small', 'PROACTIVE')), h('p.mute', rPro.message))
    } else {
      const sb = rPro.data?.silenceBudget
      const hint = rPro.data?.pendingHint
      const focus = sb?.focusSilent === true
      proCard = h('section.card',
        h('div.card-head',
          h('b', '主动性与沉默预算'),
          focus ? badge('专注静默中', 'yellow') : badge('正常节流', 'ok'),
          h('span.tb-spacer'),
          btn('详单 →', 'ghost-sm', () => open('proactive')),
        ),
        sb ? h('div.ov-stats',
          h('div.ov-stat', h('small', '今日配额'), h('b.num', `${sb.dayCount} / ${sb.dailyCap}`)),
          h('div.ov-stat', h('small', '未回应'), h('b.num', String(sb.unanswered))),
          h('div.ov-stat', h('small', '专注静默'), btn(focus ? '关闭静默' : '开启专注静默', focus ? 'primary' : '', async () => {
            if ((await mutate('silence.focus', { active: !focus })).ok) await refresh()
          })),
        ) : null,
        hint ? h('div.beacon',
          h('div.beacon-dot'),
          h('div.beacon-body', h('b', '普瑞赛斯有未读留言'), h('p', hint.hint)),
          btn('解锁阅读', 'primary', () => void unlockNoteFlow(hint.noteId)),
        ) : h('p.mute', '暂无未解锁的普瑞赛斯留言。'),
      )
    }
    root.append(proCard)

    // ---- 5. 子系统速览（设备孪生 + 演进资产）
    const sysCard = h('section.card')
    const devs = rDevices.ok ? (rDevices.data?.devices ?? []) : []
    const assets = rAssets.ok ? (rAssets.data?.assets ?? []) : []
    const drifted = devs.filter((d) => d.status === 'drifted' || d.status === 'failed-safe')
    const pendingAssets = assets.filter((a) => ['candidate', 'canary', 'observing'].includes(a.phase))
    sysCard.append(
      h('div.card-head', h('b', '系统纵览'), h('small', 'TWINS & EVOLUTION')),
      h('div.ov-tiles',
        h('button.ov-tile', { type: 'button', on: { click: () => open('devices') } },
          h('small', '设备数字孪生'),
          h('b.num', `${devs.length} 台`),
          drifted.length > 0 ? badge(`${drifted.length} 台漂移/联锁`, 'orange') : badge('全部对齐', 'ok'),
        ),
        h('button.ov-tile', { type: 'button', on: { click: () => open('assets') } },
          h('small', '演进资产图谱'),
          h('b.num', `${assets.length} 项`),
          pendingAssets.length > 0 ? badge(`${pendingAssets.length} 项待批`, 'yellow') : badge('运行稳定', 'ok'),
        ),
        h('button.ov-tile', { type: 'button', on: { click: () => open('explore') } },
          h('small', '探索协作 / 后台池'),
          h('b.num', `${ovRuns.length} 探索 · ${ovBgJobs.length} 作业`),
          badges.explore > 0 ? badge(`${badges.explore} 活跃/待续跑`, 'blue') : badge('空闲', 'mute'),
        ),
      ),
      hData?.alerts?.length ? h('div.alert-line.red',
        h('span', `可露希尔哨兵检测到 ${hData.alerts.length} 条异常：${hData.alerts[0].diagnosis}`),
        btn('排查', 'ghost-sm', () => open('health')),
      ) : h('p.mute', '可露希尔哨兵未报告缓存断崖、Tier1 漂移或世界模型冲突。'),
    )
    root.append(sysCard)

    // ---- 5b. V1-16 费用分账与 T0-a 7 天试用进度
    if (rCost.ok || rTrial.ok) {
      const cData = rCost.ok ? rCost.data : null
      const tData = rTrial.ok ? rTrial.data : null
      const gateOk = cData?.gate?.ok !== false
      const hasCap = typeof cData?.capUsd === 'number' && cData.capUsd > 0
      const fmtUsd = (v) => `$${Number(v ?? 0).toFixed(4)}`
      const trialCard = h('section.card',
        h('div.card-head',
          h('b', 'V1-16 费用分账与 T0-a 试用进度'),
          cData ? badge(hasCap ? (gateOk ? '额度内' : '已触顶') : '未设额度', hasCap ? (gateOk ? 'ok' : 'red') : 'mute') : null,
          h('span.tb-spacer'),
          btn('明细 →', 'ghost-sm', () => open('health')),
        ),
      )
      if (cData) {
        trialCard.append(
          h('div.ov-stats',
            h('div.ov-stat', h('small', '模型费用'), h('b.num', fmtUsd(cData.model?.usd))),
            h('div.ov-stat', h('small', '巩固费用'), h('b.num', fmtUsd(cData.consolidation?.usd))),
            h('div.ov-stat', h('small', '今日合计'), h('b.num', fmtUsd(cData.todayUsd))),
          ),
          progressBar('试运行额度', cData.totalUsd ?? 0, hasCap ? cData.capUsd : null, fmtUsd),
        )
      }
      if (tData) {
        const crossDays = tData.tasks?.crossDayCount ?? 0
        const vFacts = tData.memory?.verifierFacts ?? 0
        const rejFix = tData.tasks?.rejectFixCount ?? 0
        const kbDocs = tData.kb?.docs ?? 0
        trialCard.append(
          h('div.ov-tiles',
            h('button.ov-tile', { type: 'button', on: { click: () => open('health') } },
              h('small', 'V1-13 活跃日 / 驳回修复'),
              h('b.num', `${crossDays}/7 天 · ${rejFix}/5`),
              crossDays >= 7 ? badge('跨日达标', 'ok') : badge('积累中', 'blue'),
            ),
            h('button.ov-tile', { type: 'button', on: { click: () => { memSub = 'kb'; open('memory') } } },
              h('small', '外部文献库 / T3-a 事实'),
              h('b.num', `${kbDocs} 篇 · ${vFacts}/20`),
              kbDocs > 0 ? badge('点此检索文献', 'blue') : badge('待导入 PDF/MD', 'mute'),
            ),
          ),
        )
      }
      root.append(trialCard)
    }

    // ---- 6. [owner-ui] 直操回执流
    const recCard = h('section.card')
    const recent = [...S.receipts].reverse().slice(0, 8)
    recCard.append(
      h('div.card-head', h('b', '[owner-ui] 直操同步回执'), h('small', '0 TOKEN · TIER 2 SYNC')),
      recent.length === 0
        ? h('p.mute', '在左侧面板点击直操按钮后，状态变更即时落库并产生 state/patch；下轮对话自动向模型同步此回执。')
        : h('ul.receipt-list', ...recent.map((r) => h('li',
            h('span.mono.mute', `#${r.seq}`),
            badge(r.domain, 'blue'),
            h('span.rec-text', r.receipt),
            h('time.mute', fmtClock(r.at)),
          ))),
    )
    root.append(recCard)

    panelEl.replaceChildren(root)
  }

  // ---------------------------------------------------------------- 2. 任务作战台 (tasks)

  const TASK_FILTERS = {
    open: ['进行中', (t) => ['draft', 'active', 'paused', 'blocked'].includes(t.phase)],
    verifying: ['待验收', (t) => t.phase === 'verifying'],
    closed: ['已结束', (t) => ['done', 'cancelled', 'stopped-by-owner'].includes(t.phase)],
    all: ['全部', () => true],
  }

  async function promptNewTask() {
    const r = await modal({
      title: '新建任务',
      sub: '通过 /task 创建草案任务并进入账本',
      fields: [{ key: 'obj', label: '任务目标', type: 'textarea', required: true, placeholder: '例如：整理本周仿真数据并输出结构化摘要' }],
      yes: '创建任务',
    })
    if (r === null) return
    command(`/task ${r.values.obj}`)
    setTimeout(() => void refresh(), 500)
  }

  async function renderTasks(alive) {
    panelEl.replaceChildren(h('div.loading', '正在调取任务账本…'))
    const r = await query('tasks')
    if (!alive()) return
    const errNode = checkResult(r, '/tasks')
    if (errNode !== null) { panelEl.replaceChildren(errNode); return }

    const { tasks = [], boundTaskId = null, currentSessionId = null } = r.data ?? {}
    if (currentSessionId) { S.sessionId = currentSessionId; $('comp-session').textContent = `会话 ${currentSessionId}` }
    S.boundTask = tasks.find((t) => t.id === boundTaskId) ?? null
    updateCapsule()

    if (taskFilterAuto && taskFilter === 'open' && tasks.length > 0 && tasks.filter(TASK_FILTERS.open[1]).length === 0) {
      taskFilter = tasks.filter(TASK_FILTERS.verifying[1]).length > 0 ? 'verifying' : 'all'
    }

    const tabs = h('div.tabs', ...Object.entries(TASK_FILTERS).map(([k, [label, fn]]) =>
      h(`button.tab${k === taskFilter ? '.on' : ''}`, {
        type: 'button',
        on: { click: () => { taskFilter = k; taskFilterAuto = false; void refresh() } },
      }, `${label} `, h('span.num', String(tasks.filter(fn).length)))))
    toolsEl.append(tabs, btn('新建任务', 'primary', () => void promptNewTask()))

    const shown = tasks.filter(TASK_FILTERS[taskFilter][1]).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    if (!shown.some((t) => t.id === taskSel)) taskSel = shown[0]?.id ?? null
    const selected = shown.find((t) => t.id === taskSel)

    const list = h('div.plist')
    if (shown.length === 0) list.append(h('div.empty-box', `没有${TASK_FILTERS[taskFilter][0]}的任务`))
    for (const t of shown) {
      const [lbl, tone] = TASK_PHASE[t.phase] ?? [t.phase, 'mute']
      list.append(h(`button.pitem${t.id === taskSel ? '.sel' : ''}`, {
        type: 'button',
        on: { click: () => { taskSel = t.id; void refresh() } },
      },
        h('b.pitem-title', t.title),
        h('div.pitem-meta', badge(lbl, tone), t.id === boundTaskId ? badge('本会话', 'blue') : null, h('span.mono.mute', t.id)),
      ))
    }

    let detail
    if (selected === undefined) {
      detail = h('div.pdetail', h('div.empty-box', '选择左侧任务查看详情与直操控制'))
    } else {
      const [lbl, tone] = TASK_PHASE[selected.phase] ?? [selected.phase, 'mute']
      const b = selected.budget ?? {}
      const u = selected.usage ?? { costUsd: 0, rounds: 0, ms: 0 }
      const res = selected.resume ?? {}
      detail = h('div.pdetail',
        h('div.detail-head', badge(lbl, tone), selected.id === boundTaskId ? badge('已绑定本会话', 'blue') : null, h('span.mono.mute', `${selected.id} · rev ${selected.revision}`)),
        h('h2.detail-title', selected.title),
        selected.objective && selected.objective !== selected.title ? h('p.detail-obj', selected.objective) : null,
        selected.blockedReason ? h('div.alert-line.orange', `受阻（${selected.blockedReason.code}）：${selected.blockedReason.message}`) : null,
        selected.lastRejection ? h('div.alert-line.red', `上次驳回：${selected.lastRejection}`) : null,
        h('div.subsec', h('small', 'BUDGET & USAGE · 预算与消耗'),
          progressBar('费用', u.costUsd ?? 0, b.maxCostUsd, (v) => `$${Number(v).toFixed(2)}`),
          progressBar('轮次', u.rounds ?? 0, b.maxRounds, (v) => String(v)),
          progressBar('时长', u.ms ?? 0, b.maxMs, (v) => `${Math.round(v / 60000)} 分钟`),
        ),
        h('div.subsec', h('small', 'RESUME · 检查点与进度'),
          h('div.kv-box',
            h('div', h('span.mute', '已完成步骤：'), h('b', String(res.lastCompletedStep ?? '无'))),
            h('div', h('span.mute', '下一步计划：'), h('b', String(res.next ?? '未记录'))),
          ),
          Array.isArray(res.open) && res.open.length > 0 ? h('ul.open-list', ...res.open.map((o) => h('li', o))) : null,
        ),
        h('div.meta-foot', `创建 ${fmtTime(selected.createdAt)} · 更新 ${fmtTime(selected.updatedAt)} · 验收方式：${selected.acceptance?.kind === 'checks' ? '自动检查' : '博士确认'}`),
        h('div.btn-row', ...taskActionButtons(selected, boundTaskId)),
      )
    }

    panelEl.replaceChildren(h('div.split', list, detail))
  }

  // ---------------------------------------------------------------- 3. 记忆与意图 (memory)

  async function renderMemory(alive) {
    toolsEl.append(h('div.tabs',
      h(`button.tab${memSub === 'memory' ? '.on' : ''}`, { type: 'button', on: { click: () => { memSub = 'memory'; void refresh() } } }, '长期记忆检索'),
      h(`button.tab${memSub === 'kb' ? '.on' : ''}`, { type: 'button', on: { click: () => { memSub = 'kb'; void refresh() } } }, '外部文献库'),
      h(`button.tab${memSub === 'intents' ? '.on' : ''}`, { type: 'button', on: { click: () => { memSub = 'intents'; void refresh() } } }, '时间与条件意图'),
    ))

    if (memSub === 'kb') { await renderKbView(alive); return }
    if (memSub === 'intents') { await renderIntentsView(alive); return }

    const inp = h('input', { type: 'text', value: memQuery, placeholder: '输入人名、项目、偏好、技术决定或事件关键词…', spellcheck: 'false' })
    const form = h('form.search-bar', {
      on: { submit: (e) => { e.preventDefault(); memQuery = inp.value.trim(); void refresh() } },
    }, inp, h('button.btn.primary', { type: 'submit' }, '检索'))

    const chips = h('div.chip-bar', h('small.mute', '快捷词：'), ...['偏好', '项目', '实验', '显卡'].map((kw) =>
      btn(kw, 'ghost-sm', () => { memQuery = kw; void refresh() })))

    const results = h('div.rows')
    panelEl.replaceChildren(form, chips, results)
    if (memQuery === '') {
      results.append(h('div.empty-box', '输入关键词检索长期记忆；命中条目支持 zero-token 永久钉住（L3 遗忘豁免）或直接引用到对话。'))
      setTimeout(() => inp.focus(), 20)
      return
    }

    results.replaceChildren(h('div.loading', '正在检索长期记忆…'))
    const r = await query('memory', { query: memQuery })
    if (!alive()) return
    const errNode = checkResult(r, '/memory ')
    if (errNode !== null) { results.replaceChildren(errNode); return }

    const hits = r.data?.hits ?? []
    results.replaceChildren()
    if (hits.length === 0) { results.append(h('div.empty-box', `「${memQuery}」暂无命中条目`)); return }

    for (const hit of hits) {
      const isPinned = hit.pinned === true || pinnedMemIds.has(hit.id)
      const row = h('div.row-card',
        h('div.row-main',
          h('div.row-tags', badge(hit.kind, 'blue'), isPinned ? badge('已钉住 · L3 豁免', 'yellow') : null, h('span.mono.mute', hit.time ? fmtTime(Date.parse(hit.time)) || hit.time : '时间未知'), h('span.mono.mute', hit.id)),
          h('p.row-body', hit.text),
        ),
        h('div.btn-row',
          isPinned
            ? btn('解除钉住', '', async () => {
                const res = await mutate('memory.unpin', { factId: hit.id })
                if (res.ok) { pinnedMemIds.delete(hit.id); await refresh() }
              })
            : btn('永久钉住', 'primary', async () => {
                const res = await mutate('memory.pin', { factId: hit.id, reason: 'workbench-pin' })
                if (res.ok) { pinnedMemIds.add(hit.id); await refresh() }
              }),
          !isPinned ? btn('解钉', 'ghost-sm', async () => {
            const res = await mutate('memory.unpin', { factId: hit.id })
            if (res.ok) { pinnedMemIds.delete(hit.id); await refresh() }
          }, { title: '若该条目之前已被钉住，可直接解除' }) : null,
          btn('更正', '', async () => {
            const m = await modal({
              title: '更正记忆条目',
              sub: hit.id,
              fields: [{ key: 'text', label: '新内容', type: 'textarea', value: hit.text, required: true }],
              yes: '提交更正',
            })
            if (m !== null) { command(`/correct ${hit.id} ${m.values.text}`); setTimeout(() => void refresh(), 500) }
          }),
          btn('遗忘', 'danger-ghost', async () => {
            if (await confirmBox('确认遗忘这条记忆？', `${hit.text}\n\nID：${hit.id}`, '确认遗忘', 'danger')) {
              command(`/forget ${hit.id} --yes`)
              setTimeout(() => void refresh(), 500)
            }
          }),
          pinBtn('记忆', hit.id, hit.text.slice(0, 26), hit.kind),
        ),
      )
      results.append(row)
    }
  }

  const KB_TRUST = { external: ['外部 · 污点', 'orange'], local: ['本地', 'blue'], owner: ['自有', 'ok'] }
  const KB_INGEST_EXTS = new Set(['.md', '.txt', '.pdf'])
  const isKbIngestableName = (name) => {
    const m = /\.[^.\\/]+$/.exec(String(name || '').toLowerCase())
    return m !== null && KB_INGEST_EXTS.has(m[0])
  }

  /** 一键导入外部文献库（KB）确认弹窗：所有者选信任级与标签后走 owner/mutate kb.ingest。 */
  async function openKbIngestModal({ targetPath, isDirectory = false, displayName = '' }) {
    if (!targetPath) return false
    let sourceTrust = 'external'
    let includePdf = true
    let pruneMissing = false

    const trustOpts = [
      ['external', '外部 · 污点（默认）', 'external', '外部论文/网文保持「外部 · 污点」，模型命中时会自动升级高危动作审批。'],
      ['local', '本地手册', 'local', '受信任的本地规范/技术手册，命中时不触发外部污点审批升级。'],
      ['owner', '自有文档', 'owner', '博士本人编写的最高信任级文档，命中时不触发外部污点。'],
    ]
    const trustBar = h('div.kb-trust-seg')
    const trustHint = h('small.kb-trust-hint')
    const syncTrustButtons = () => {
      const cur = trustOpts.find(([val]) => val === sourceTrust) ?? trustOpts[0]
      trustHint.textContent = cur[3]
      trustBar.replaceChildren(...trustOpts.map(([val, lbl, tone]) => h(
        `button.kb-trust-btn.tone-${tone}${sourceTrust === val ? '.on' : ''}`,
        {
          type: 'button',
          'aria-pressed': sourceTrust === val ? 'true' : 'false',
          on: { click: () => { sourceTrust = val; syncTrustButtons() } },
        },
        sourceTrust === val ? `✓ ${lbl}` : lbl,
      )))
    }
    syncTrustButtons()

    const pdfCheck = h('input', {
      type: 'checkbox',
      checked: includePdf,
      on: { change: (e) => { includePdf = Boolean(e.target.checked) } },
    })
    const pruneCheck = h('input', {
      type: 'checkbox',
      checked: pruneMissing,
      on: { change: (e) => { pruneMissing = Boolean(e.target.checked) } },
    })

    const body = h('div.kb-ingest-form',
      h('p.quote.mono', targetPath),
      h('div.kb-field-row',
        h('span.kb-field-lbl', '信任等级'),
        trustBar,
      ),
      trustHint,
      isDirectory
        ? h('div.kb-checks',
          h('label.kb-check', pdfCheck, h('span', '同时解析目录内 PDF（使用本机 pypdf 提取页号）')),
          h('label.kb-check', pruneCheck, h('span', '同步清理该目录下已删除文件的旧索引（--prune）')),
        )
        : null,
    )

    const r = await modal({
      title: isDirectory ? '导入目录至外部文献库' : `入库至外部文献库 · ${displayName || targetPath}`,
      sub: '仅所有者通道写入 kb.sqlite，模型侧保持严格只读',
      body,
      fields: [{ key: 'tags', label: '可选标签（逗号分隔，如 optics, paper）', value: '', placeholder: '留空不加标签' }],
      yes: '立即入库',
      tone: 'primary',
    })
    if (!r) return false
    const tags = String(r.values.tags || '').split(',').map((s) => s.trim()).filter(Boolean)
    toast('info', `正在解析并入库「${displayName || targetPath}」（大 PDF 可能需要数十秒）…`)
    const res = await mutate('kb.ingest', {
      path: targetPath,
      sourceTrust,
      tags,
      ...(isDirectory ? { includePdf, pruneMissing } : {}),
    })
    if (res.ok) {
      return true
    }
    return false
  }

  async function pickAndIngestKb(mode) {
    if (typeof window.voidia?.pickKbTarget !== 'function') {
      toast('err', '当前环境不支持系统文件选择器，请使用 CLI：voidia kb ingest')
      return
    }
    const picked = await window.voidia.pickKbTarget(mode)
    if (!picked || picked.canceled || !picked.path) return
    const ok = await openKbIngestModal({
      targetPath: picked.path,
      isDirectory: mode === 'directory',
      displayName: picked.path.split(/[\\/]/).pop() || picked.path,
    })
    if (ok && activePanel === 'memory') void refresh()
  }

  async function renderKbView(alive) {
    const inp = h('input', { type: 'text', value: kbQuery, placeholder: '输入关键词检索已入库文献与技术手册（留空显示全部文档）…', spellcheck: 'false' })
    const form = h('form.search-bar', {
      on: { submit: (e) => { e.preventDefault(); kbQuery = inp.value.trim(); void refresh() } },
    }, inp, h('button.btn.primary', { type: 'submit' }, '检索'),
      kbQuery !== '' ? btn('清空', 'ghost-sm', () => { kbQuery = ''; void refresh() }) : null)

    const body = h('div.stack')
    panelEl.replaceChildren(form, body)
    body.append(h('div.loading', '正在读取外部文献库…'))

    const r = await query('kb', kbQuery === '' ? {} : { query: kbQuery, limit: 12 })
    if (!alive()) return
    const errNode = checkResult(r, null)
    if (errNode !== null) { body.replaceChildren(errNode); return }

    const { docs = [], totalChunks = 0, hits = [] } = r.data ?? {}
    body.replaceChildren(
      h('div.gate-box',
        badge(`文档 ${docs.length} 篇`, 'blue'),
        badge(`分块 ${totalChunks}`, 'mute'),
        h('span.tb-spacer'),
        btn('导入文件', 'primary', () => void pickAndIngestKb('file')),
        btn('导入目录', 'ghost-sm', () => void pickAndIngestKb('directory')),
      ),
    )

    if (kbQuery === '') {
      if (docs.length === 0) {
        body.append(h('div.empty-box', '外部文献库为空。点击上方「导入文件 / 导入目录」（或在文件面板选中 MD/TXT/PDF 点「入库 KB」）即可一键建库。'))
        return
      }
      body.append(h('div.rows', ...docs.map((d) => {
        const [tLbl, tTone] = KB_TRUST[d.sourceTrust] ?? [d.sourceTrust, 'mute']
        return h('div.row-card',
          h('div.row-main',
            h('div.row-tags',
              badge(tLbl, tTone),
              badge(`${d.chunkCount} 块`, 'mute'),
              ...(d.tags ?? []).map((t) => badge(`#${t}`, 'mute')),
              h('span.mono.mute', fmtTime(d.updatedAtMs)),
            ),
            h('b.row-title', d.title),
            h('p.quote.mono', d.uri),
          ),
          h('div.btn-row',
            pinBtn('文献', d.uri, d.title, `${d.chunkCount} 块 · ${d.sourceTrust}`),
            btn('移除', 'ghost-sm danger', async () => {
              if (!await confirmBox('从外部文献库移除', `将移除「${d.title}」的索引与分块（不删除磁盘原文件）。\n\n${d.uri}`, '确认移除', 'danger')) return
              const rm = await mutate('kb.remove', { uri: d.uri })
              if (rm.ok) {
                toast('ok', rm.receipt || `已移除 ${d.title}`)
                void refresh()
              } else {
                toast('err', `移除失败：${rm.message || '未知错误'}`)
              }
            }),
          ),
        )
      })))
      return
    }

    if (hits.length === 0) {
      body.append(h('div.empty-box', `「${kbQuery}」在外部文献库中无命中`))
      return
    }
    body.append(h('div.rows', ...hits.map((hit) => {
      const [tLbl, tTone] = KB_TRUST[hit.sourceTrust] ?? [hit.sourceTrust, 'mute']
      return h('div.row-card',
        h('div.row-main',
          h('div.row-tags',
            badge(tLbl, tTone),
            hit.page !== null && hit.page !== undefined ? badge(`p.${hit.page}`, 'yellow') : null,
            hit.heading ? badge(hit.heading, 'blue') : null,
            h('span.mono.mute', hit.citation),
          ),
          h('b.row-title', hit.title),
          h('p.row-body', hit.snippet),
        ),
        h('div.btn-row',
          btn('查看原文', '', () => void showKbChunk(hit)),
          pinBtn('文献', hit.citation, hit.title, hit.page !== null && hit.page !== undefined ? `p.${hit.page}` : hit.sourceTrust),
        ),
      )
    })))
  }

  async function showKbChunk(hit) {
    const r = await query('kb', { chunkId: hit.chunkId })
    if (!r.ok || !r.data?.chunk) {
      toast('err', `读取原文失败：${r.message ?? '未知错误'}`)
      return
    }
    const { chunk, document: doc, citation } = r.data
    const [tLbl, tTone] = KB_TRUST[doc?.sourceTrust ?? hit.sourceTrust] ?? [hit.sourceTrust, 'mute']
    const meta = h('div.stack',
      h('div.row-tags',
        badge(tLbl, tTone),
        chunk.page !== null && chunk.page !== undefined ? badge(`p.${chunk.page}`, 'yellow') : null,
        chunk.heading ? badge(chunk.heading, 'blue') : null,
        h('span.mono.mute', `区间 ${chunk.charStart}..${chunk.charEnd}`),
        chunk.tokenEstimate !== undefined ? h('span.mono.mute', `~${chunk.tokenEstimate} tok`) : null,
      ),
      h('p.quote.mono', doc?.uri ?? hit.uri),
      h('pre', {
        style: 'margin:0;padding:10px 12px;max-height:320px;overflow:auto;white-space:pre-wrap;word-break:break-word;border-radius:8px;border:1px solid var(--rule);background:var(--code-card-bg);color:var(--ink-0);font-size:12.5px;line-height:1.6;user-select:text;',
      }, chunk.text),
    )
    const m = await modal({
      title: doc?.title ?? hit.title,
      sub: citation ?? hit.citation,
      body: meta,
      yes: '钉入对话引用',
      no: '关闭',
    })
    if (m !== null) {
      pin('文献', citation ?? hit.citation, doc?.title ?? hit.title, chunk.page !== null && chunk.page !== undefined ? `p.${chunk.page}` : (doc?.sourceTrust ?? hit.sourceTrust))
    }
  }

  const INTENT_STATUS = { pending: ['待触发', 'blue'], fired: ['已触发', 'ok'], cancelled: ['已取消', 'mute'] }

  async function renderIntentsView(alive) {
    toolsEl.append(h('div.tabs',
      h(`button.tab${!intentAll ? '.on' : ''}`, { type: 'button', on: { click: () => { intentAll = false; void refresh() } } }, '待触发'),
      h(`button.tab${intentAll ? '.on' : ''}`, { type: 'button', on: { click: () => { intentAll = true; void refresh() } } }, '全部'),
    ))
    panelEl.replaceChildren(h('div.loading', '正在调取意图队列…'))
    const r = await query('intents', { all: intentAll })
    if (!alive()) return
    const errNode = checkResult(r, '/intent')
    if (errNode !== null) { panelEl.replaceChildren(errNode); return }

    const intents = [...(r.data?.intents ?? [])].sort((a, b) => (a.fireAtMs ?? 0) - (b.fireAtMs ?? 0))
    if (intents.length === 0) {
      panelEl.replaceChildren(h('div.empty-box', intentAll ? '还没有任何意图记录' : '当前没有待触发的时间/条件意图'))
      return
    }
    panelEl.replaceChildren(h('div.rows', ...intents.map((it) => {
      const [lbl, tone] = INTENT_STATUS[it.status] ?? [it.status, 'mute']
      return h('div.row-card',
        h('div.row-main',
          h('div.row-tags', badge(lbl, tone), h('span.mono', `计划 ${fmtTime(it.fireAtMs)}`), it.status === 'pending' ? badge(fmtRel(it.fireAtMs), 'blue') : null, it.firedAtMs ? h('span.mono.mute', `实触发 ${fmtTime(it.firedAtMs)}`) : null),
          h('b.row-title', it.action),
          h('p.quote', `「${it.conditionRaw}」`),
        ),
        h('div.btn-row',
          it.status === 'pending' ? btn('取消意图', 'danger-ghost', async () => {
            if (await confirmBox('取消这条意图？', `${it.action}\n「${it.conditionRaw}」`, '取消意图', 'danger')) {
              command(`/intent cancel ${it.intentId}`)
              setTimeout(() => void refresh(), 500)
            }
          }) : null,
          pinBtn('意图', it.intentId, it.action, it.conditionRaw),
        ),
      )
    })))
  }

  // ---------------------------------------------------------------- 4. 主动性与普瑞赛斯留言 (proactive)

  const NOTE_STATUS = { pending: ['未读', 'yellow'], hinted: ['已轻提示', 'blue'], read: ['已解锁', 'ok'], dismissed: ['已忽略', 'mute'] }

  async function unlockNoteFlow(noteId) {
    if (S.view !== 'priestess') {
      const ok = await confirmBox('切换至普瑞赛斯视角并解锁留言？', '该留言仅可在普瑞赛斯态解锁正文；确认后将切入普瑞赛斯沉浸视图并立即读取。', '切入并解锁', 'primary')
      if (!ok) return
      await switchPersona('priestess')
    }
    const res = await mutate('note.read', noteId ? { noteId } : {})
    if (res.ok && Array.isArray(res.data?.notes)) {
      for (const n of res.data.notes) unlockedNotes.set(n.noteId, n)
      await refresh()
      if (S.view === 'priestess') openDrawer()
    }
  }

  async function renderProactive(alive) {
    panelEl.replaceChildren(h('div.loading', '正在调取双回路主动性与留言状态…'))
    const r = await query('proactive')
    if (!alive()) return
    const errNode = checkResult(r, null)
    if (errNode !== null) { panelEl.replaceChildren(errNode); return }

    const sb = r.data?.silenceBudget
    const hint = r.data?.pendingHint
    const notes = r.data?.notes ?? []
    badges.proactive = notes.filter((n) => n.status === 'pending' || n.status === 'hinted').length
    syncNavBadges()

    const wrap = h('div.stack')

    // 沉默预算卡
    if (sb) {
      const focus = sb.focusSilent === true
      const ratio = sb.dailyCap > 0 ? Math.min(100, Math.round((sb.dayCount / sb.dailyCap) * 100)) : 0
      wrap.append(h('section.card',
        h('div.card-head',
          h('b', '统一沉默预算 (Silence Budget)'),
          focus ? badge('专注静默已开启', 'yellow') : badge('正常运行', 'ok'),
          h('span.tb-spacer'),
          btn(focus ? '关闭专注静默' : '开启专注静默', focus ? 'primary' : '', async () => {
            if ((await mutate('silence.focus', { active: !focus })).ok) await refresh()
          }),
        ),
        progressBar('今日主动打扰配额', sb.dayCount, sb.dailyCap, (v) => `${v} 次`),
        h('div.ov-stats',
          h('div.ov-stat', h('small', '连续未回应'), h('b.num', String(sb.unanswered))),
          h('div.ov-stat', h('small', '上次触发'), h('b.mono', fmtTime(sb.lastFiredAtMs))),
          h('div.ov-stat', h('small', '下次最早允许'), h('b.mono', fmtTime(sb.nextAllowedAtMs))),
          h('div.ov-stat', h('small', '占用比例'), h('b.num', `${ratio}%`)),
        ),
      ))
    }

    // 信标提醒
    if (hint) {
      wrap.append(h('div.beacon',
        h('div.beacon-dot'),
        h('div.beacon-body', h('b', `信标提示 · ${hint.noteId}`), h('p', `${hint.hint}（触发原因：${hint.triggerReason}）`)),
        btn(S.view === 'priestess' ? '解锁全部待读' : '切至普瑞赛斯解锁', 'primary', () => void unlockNoteFlow(hint.noteId)),
      ))
    }

    // 留言匣列表
    const notesSec = h('section.card',
      h('div.card-head', h('b', `普瑞赛斯留言匣 (${notes.length})`), h('small', 'PRIESTESS NOTES')),
    )
    if (notes.length === 0) {
      notesSec.append(h('p.mute', '暂无留言元数据。仅在检测到显著情绪/关系事件时由静默回路生成。'))
    } else {
      const list = h('div.rows')
      for (const n of notes) {
        const [lbl, tone] = NOTE_STATUS[n.status] ?? [n.status, 'mute']
        const cached = unlockedNotes.get(n.noteId)
        const canAct = n.status === 'pending' || n.status === 'hinted'
        list.append(h('div.row-card.note-card',
          h('div.row-main',
            h('div.row-tags',
              badge(lbl, tone),
              h('span.mono', n.noteId),
              badge(`效价 ${Number(n.valence).toFixed(2)} / 唤醒 ${Number(n.arousal).toFixed(2)}`, 'mute'),
              h('span.mono.mute', fmtTime(n.createdAtMs)),
            ),
            h('div.mute', `触发归因：${n.triggerReason}`),
            cached ? h('blockquote.note-letter', cached.content) : h('p.mute', n.status === 'read' ? '已解锁（若在历史会话中阅读，点击可重新提取正文）。' : '正文已密封，仅在普瑞赛斯视角下可解锁阅读。'),
          ),
          h('div.btn-row',
            n.status !== 'dismissed' ? btn(S.view === 'priestess' ? '解锁阅读' : '切入并解锁', 'primary', () => void unlockNoteFlow(n.noteId)) : null,
            canAct ? btn('忽略', 'danger-ghost', async () => {
              if ((await mutate('note.dismiss', { noteId: n.noteId })).ok) await refresh()
            }) : null,
            cached ? pinBtn('留言', n.noteId, n.triggerReason, cached.content.slice(0, 36)) : null,
          ),
        ))
      }
      notesSec.append(list)
    }
    wrap.append(notesSec)
    panelEl.replaceChildren(wrap)
  }

  // ---------------------------------------------------------------- 5. 演进资产与技能图谱 (assets)

  async function renderAssets(alive) {
    panelEl.replaceChildren(h('div.loading', '正在调取演进资产图谱…'))
    const [r, evRes] = await Promise.all([query('assets'), query('evolution')])
    if (!alive()) return
    const errNode = checkResult(r, null)
    if (errNode !== null) { panelEl.replaceChildren(errNode); return }

    const assets = r.data?.assets ?? []
    const ev = evRes.ok ? (evRes.data ?? {}) : {}
    const impactById = new Map((ev.impactAudit?.entries ?? []).map((e) => [e.assetId, e]))
    const phases = ['all', 'candidate', 'canary', 'observing', 'active', 'retired']
    toolsEl.append(h('div.tabs', ...phases.map((p) =>
      h(`button.tab${assetPhase === p ? '.on' : ''}`, {
        type: 'button',
        on: { click: () => { assetPhase = p; void refresh() } },
      }, p === 'all' ? `全部 ${assets.length}` : `${ASSET_PHASE[p]?.[0] ?? p} ${assets.filter((a) => a.phase === p).length}`))))

    const shown = assetPhase === 'all' ? assets : assets.filter((a) => a.phase === assetPhase)
    const wrap = h('div.stack')

    // RSI 飞轮状态卡（仅在服务端支持 query('evolution') 时展示）
    if (evRes.ok) {
      const sched = ev.scheduler
      const counts = ev.counts ?? {}
      const spent = Number(ev.monthlySpentUsd ?? 0)
      const cap = Number(ev.monthlyCapUsd ?? 5)
      let reflectBusy = false
      const reflectBtn = btn('触发反事实反思', 'primary', async () => {
        if (reflectBusy) return
        reflectBusy = true
        reflectBtn.disabled = true
        reflectBtn.textContent = '反思中…'
        try {
          if ((await mutate('evolution.reflect', { maxProposals: 3 })).ok) await refresh()
        } finally {
          reflectBusy = false
          reflectBtn.disabled = false
          reflectBtn.textContent = '触发反事实反思'
        }
      })
      wrap.append(h('section.card.rsi-flywheel-card',
        h('div.card-head',
          h('b', '非参数 RSI 进化飞轮'),
          sched ? badge(sched.running ? '运行中' : '空闲就绪', sched.running ? 'blue' : 'ok') : badge('手动触发', 'mute'),
          h('span.tb-spacer'),
          h('span.mono.mute', `private ${counts.privateEpisodes ?? 0} · synthetic ${counts.syntheticEpisodes ?? 0} · benchmark ${counts.benchmarkEpisodes ?? 0}`),
        ),
        progressBar('本月进化预算', spent, cap, (v) => `$${Number(v).toFixed(4)}`),
        sched ? h('div.tags-line',
          badge(`调度 ${sched.runs ?? 0} 次`, 'mute'),
          badge(`清扫 ${sched.sweepsApplied ?? 0} 项`, 'mute'),
          badge(`反思 ${sched.llmReflectRuns ?? 0} 次`, 'mute'),
          badge(`提案 ${sched.proposalsCreated ?? 0} 条`, 'blue'),
        ) : null,
        h('div.btn-row',
          btn('代谢清扫', '', async () => {
            if ((await mutate('asset.sweep', {})).ok) await refresh()
          }),
          reflectBtn,
        ),
      ))

      const pendingCaptures = ev.pendingCaptures ?? []
      wrap.append(h('section.card.rsi-capture-card',
        h('div.card-head',
          h('b', `待审阅真实经验（严格脱敏预览 · ${pendingCaptures.length}）`),
          h('small', 'ZERO PRIVATE TEXT · WHITELIST ONLY'),
        ),
        pendingCaptures.length === 0
          ? h('p.mute', '暂无待审阅的多步真实任务轨迹（完成 ≥3 步工具调用或出错自愈的日常任务后自动出现）。')
          : h('div.card-stack', ...pendingCaptures.map((item) => h('div.rsi-capture-row',
            h('div.ac-head',
              badge(item.alreadyCaptured ? '已入池' : '待审批', item.alreadyCaptured ? 'ok' : 'yellow'),
              badge(item.outcomeVerdict, item.outcomeVerdict === 'pass' ? 'ok' : item.outcomeVerdict === 'fail' ? 'red' : 'mute'),
              item.isRepairChain ? badge('修复链', 'blue') : null,
              h('span.mono.mute', `${item.sanitizedId} · ${item.toolCalls}步 / 错${item.toolErrors} / 返工${item.reworkCount}`),
            ),
            item.structuralTags?.length ? h('div.tags-line', ...item.structuralTags.map((tg) => badge(`#${tg}`, 'mute'))) : null,
            h('div.mono.rsi-trace-line', item.compactTrace || ''),
            item.alreadyCaptured ? null : h('div.btn-row',
              btn('批准入进化池', 'primary', async () => {
                if ((await mutate('evolution.capture', { episodeIds: [item.rawEpisodeId] })).ok) await refresh()
              }),
            ),
          ))),
      ))

      const promotable = ev.promotableSkills ?? []
      if (promotable.length > 0) {
        wrap.append(h('section.card.compact',
          h('div.card-head',
            h('b', `旧技能库待升级候选 (${promotable.length})`),
            h('span.tb-spacer'),
            btn('全部升级至演进候选', 'primary', async () => {
              if ((await mutate('evolution.sync-skills', {})).ok) await refresh()
            }),
          ),
          h('div.tags-line', ...promotable.map((sk) => badge(`${sk.title} (${sk.adoptedBy})`, 'blue'))),
        ))
      }

      const l3 = ev.l3Plugins ?? { pending: [], active: [], retired: [] }
      const l3Pending = l3.pending ?? []
      const l3Active = l3.active ?? []
      const l3IdInput = h('input.l3-input', { placeholder: '插件ID (如 csv-stats)', type: 'text' })
      const l3TitleInput = h('input.l3-input', { placeholder: '标题 (如 CSV 统计扩展)', type: 'text' })
      const l3SpecInput = h('textarea.l3-textarea', { placeholder: '需求规格：描述新工具 voidia_ext_* 的输入、输出与工作区文件约束…', rows: 2 })
      let l3Busy = false
      const l3DraftBtn = btn('生成 L3 草案并沙箱单测', 'primary', async () => {
        if (l3Busy) return
        const pluginId = String(l3IdInput.value || '').trim()
        const title = String(l3TitleInput.value || '').trim()
        const specification = String(l3SpecInput.value || '').trim()
        if (!pluginId || !title || !specification) return
        l3Busy = true
        l3DraftBtn.disabled = true
        l3DraftBtn.textContent = '生成与沙箱测试中…'
        try {
          if ((await mutate('l3.draft', { pluginId, title, specification })).ok) {
            l3IdInput.value = ''
            l3TitleInput.value = ''
            l3SpecInput.value = ''
            await refresh()
          }
        } finally {
          l3Busy = false
          l3DraftBtn.disabled = false
          l3DraftBtn.textContent = '生成 L3 草案并沙箱单测'
        }
      })

      wrap.append(h('section.card.l3-plugin-card',
        h('div.card-head',
          h('b', `L3 硬能力插件工厂（待审 ${l3Pending.length} · 已启用 ${l3Active.length}）`),
          h('small', 'OWNER APPROVAL · RESTART TO LOAD'),
        ),
        h('div.l3-form',
          h('div.l3-form-row', l3IdInput, l3TitleInput),
          l3SpecInput,
          h('div.btn-row', l3DraftBtn),
        ),
        l3Pending.length === 0
          ? null
          : h('div.card-stack', ...l3Pending.map((p) => h('div.rsi-capture-row',
            h('div.ac-head',
              badge('待博士审批', 'yellow'),
              p.sandboxTested ? badge('沙箱单测通过', 'ok') : badge('未测试', 'red'),
              h('b', p.title),
              h('span.mono.mute', `${p.toolName} · sha:${String(p.codeSha256 || '').slice(0, 10)}`),
            ),
            h('div.tags-line', ...(p.capabilities || []).map((c) => h('span.badge.l3-cap-badge', c))),
            p.sourcePreview
              ? h('details.l3-code-details',
                h('summary', '查看受限源码预览 (index.ts)'),
                h('pre.l3-code-preview', p.sourcePreview),
              )
              : null,
            h('div.btn-row',
              btn('批准生效（重启加载）', 'primary', async () => {
                if ((await mutate('l3.approve', { assetId: p.assetId, expectedRevision: p.revision })).ok) await refresh()
              }),
              btn('驳回', 'danger', async () => {
                if ((await mutate('l3.disable', { assetId: p.assetId, expectedRevision: p.revision, reason: 'owner-rejected-l3-draft' })).ok) await refresh()
              }),
            ),
          ))),
        l3Active.length === 0
          ? null
          : h('div.card-stack', ...l3Active.map((p) => h('div.rsi-capture-row',
            h('div.ac-head',
              badge('已启用 (重启加载)', 'ok'),
              h('b', p.title),
              h('span.mono.mute', `${p.toolName} · sha:${String(p.codeSha256 || '').slice(0, 10)}`),
              h('span.tb-spacer'),
              btn('一键禁用（重启生效）', 'danger', async () => {
                if ((await mutate('l3.disable', { assetId: p.assetId, expectedRevision: p.revision })).ok) await refresh()
              }),
            ),
          ))),
      ))
    }

    if (shown.length === 0) {
      wrap.append(h('div.empty-box', '当前筛选下没有演进资产记录'))
    } else {
      for (const a of shown) {
        const [lbl, tone] = ASSET_PHASE[a.phase] ?? [a.phase, 'mute']
        const g = a.gateReceipt
        const imp = impactById.get(a.id)
        const canApprove = ['candidate', 'canary', 'observing'].includes(a.phase)
        const canRollback = ['active', 'canary', 'observing'].includes(a.phase)
        wrap.append(h('section.card',
          h('div.card-head',
            badge(lbl, tone),
            badge(`${a.kind} · ${a.tier}`, a.tier === 'hard' ? 'orange' : 'blue'),
            imp ? badge(
              `审计:${imp.verdict} (${fmtPct(imp.withAsset?.passRate ?? 0)} vs ${fmtPct(imp.withoutAsset?.passRate ?? 0)})`,
              imp.verdict === 'beneficial' ? 'ok' : imp.verdict === 'harmful' ? 'red' : 'mute',
            ) : null,
            h('span.mono.mute', `${a.id} · rev ${a.revision}`),
            h('span.tb-spacer'),
            h('span.mono.mute', `有效 ${a.effectiveUses} 次（成功 ${a.successUses} / 失败 ${a.failureUses}）`),
          ),
          h('h3.focus-title', a.title),
          h('p.focus-obj', a.summary),
          a.structuralTags?.length ? h('div.tags-line', ...a.structuralTags.map((t) => badge(`#${t}`, 'mute')), ...(a.sourceDomains ?? []).map((d) => badge(d, 'blue'))) : null,
          a.manifest?.capabilities?.length ? h('div.tags-line', h('small.mute', '声明能力：'), ...a.manifest.capabilities.map((c) => badge(c, 'orange'))) : null,
          g ? h('div.gate-box',
            badge(g.shadowPassed ? 'Shadow 通过' : 'Shadow 未过', g.shadowPassed ? 'ok' : 'red'),
            badge(g.holdoutPassed ? 'Holdout 通过' : 'Holdout 未过', g.holdoutPassed ? 'ok' : 'red'),
            h('span.mono', `提升 ${fmtPct(g.targetPassBefore)} → ${fmtPct(g.targetPassAfter)}`),
            h('span.mono', `Holdout ${fmtPct(g.holdoutPassRate)}`),
            h('span.mono', `回归 ${g.regressionCount} · 越权 ${g.unauthorizedAttempts}`),
            g.basis ? h('span.mute', `依据：${g.basis}`) : null,
          ) : null,
          a.retireReason ? h('div.alert-line.red', `退役原因：${a.retireReason}`) : null,
          h('div.btn-row',
            canApprove ? btn('批准生效', 'primary', async () => {
              const m = await modal({
                title: '批准演进资产生效',
                sub: `${a.title} (${a.id})`,
                fields: [{ key: 'basis', label: '审批依据（可选）', type: 'text', value: '博士在玻璃盒工作台核验门禁回执后批准' }],
                yes: '批准生效',
              })
              if (m !== null && (await mutate('asset.approve', { assetId: a.id, expectedRevision: a.revision, basis: m.values.basis || undefined })).ok) {
                await refresh()
              }
            }) : null,
            canRollback ? btn('回滚退役', 'danger-ghost', async () => {
              const m = await modal({
                title: '回滚并退役演进资产',
                sub: `${a.title} (${a.id})`,
                fields: [{ key: 'reason', label: '退役原因', type: 'text', required: true, placeholder: '说明退化或风险原因…' }],
                yes: '回滚退役',
                tone: 'danger',
              })
              if (m !== null && (await mutate('asset.rollback', { assetId: a.id, expectedRevision: a.revision, reason: m.values.reason })).ok) {
                await refresh()
              }
            }) : null,
            pinBtn('演进资产', a.id, a.title, `${a.kind} · ${a.phase}`),
          ),
        ))
      }
    }

    // 传统技能库直操快捷入口 (skill.adopt / skill.retire)
    const skillInput = h('input', { type: 'text', placeholder: '输入 skillId（例如 skl_xxx）' })
    wrap.append(h('section.card.compact',
      h('div.card-head', h('b', '技能库直操 (skill.adopt / skill.retire)'), h('small', 'SKILL STORE')),
      h('div.inline-form',
        skillInput,
        btn('采用技能', 'primary', async () => {
          const id = skillInput.value.trim()
          if (!id) { toast('warn', '请输入 skillId'); return }
          await mutate('skill.adopt', { skillId: id })
        }),
        btn('退役技能', 'danger-ghost', async () => {
          const id = skillInput.value.trim()
          if (!id) { toast('warn', '请输入 skillId'); return }
          const m = await modal({
            title: '退役技能',
            sub: id,
            fields: [{ key: 'reason', label: '退役原因', type: 'text', required: true }],
            yes: '确认退役',
            tone: 'danger',
          })
          if (m !== null) await mutate('skill.retire', { skillId: id, reason: m.values.reason })
        }),
      ),
    ))

    panelEl.replaceChildren(wrap)
  }

  // ---------------------------------------------------------------- 6. 物理设备数字孪生 (devices)

  async function renderDevices(alive) {
    panelEl.replaceChildren(h('div.loading', '正在读取物理设备数字孪生状态…'))
    const r = await query('devices')
    if (!alive()) return
    const errNode = checkResult(r, null)
    if (errNode !== null) { panelEl.replaceChildren(errNode); return }

    const devices = r.data?.devices ?? []
    if (devices.length === 0) {
      panelEl.replaceChildren(h('div.empty-box', '当前未注册任何物理设备 Digital Twin。'))
      return
    }

    const wrap = h('div.stack')
    for (const d of devices) {
      const desc = d.descriptor ?? {}
      const [sLbl, sTone] = DEVICE_STATUS[d.status] ?? [d.status, 'mute']
      const driftSet = new Set(d.driftFields ?? [])
      const keys = [...new Set([...Object.keys(d.desired ?? {}), ...Object.keys(d.observed ?? {})])].sort()
      const tok = issuedTokens.get(desc.deviceId)

      const table = h('table.twin-table',
        h('thead', h('tr', h('th', '字段'), h('th', '期望态 (Desired)'), h('th', '观测态 (Observed)'), h('th', '安全态 (Safe)'))),
        h('tbody', ...keys.map((k) => {
          const drifted = driftSet.has(k)
          return h(`tr${drifted ? '.drift' : ''}`,
            h('td.mono', k),
            h('td.mono', JSON.stringify(d.desired?.[k])),
            h('td.mono', JSON.stringify(d.observed?.[k])),
            h('td.mono.mute', JSON.stringify(desc.safeState?.[k])),
          )
        })),
      )

      wrap.append(h('section.card',
        h('div.card-head',
          badge(sLbl, sTone),
          badge(`风险：${desc.riskLevel}`, RISK_TONE[desc.riskLevel] ?? 'mute'),
          h('b', desc.name),
          h('span.mono.mute', `${desc.deviceId} · ${desc.kind} · v${d.desiredVersion}`),
          h('span.tb-spacer'),
          h('span.mono.mute', `观测于 ${fmtTime(d.observedAtMs)}`),
        ),
        d.lastError ? h('div.alert-line.red', `最近异常：${d.lastError}`) : null,
        table,
        tok ? h('div.token-banner',
          h('div',
            h('b', '已签发一次性确认令牌'),
            h('code.mono', tok.token),
            h('small.mute', `过期时间 ${fmtTime(tok.expiresAtMs)} (${fmtRel(tok.expiresAtMs)})`),
          ),
          btn('引用令牌', 'ghost-sm', () => pin('确认令牌', tok.token, desc.name, `deviceId=${desc.deviceId}`)),
        ) : null,
        h('div.btn-row',
          btn('签发确认令牌', 'primary', async () => {
            const m = await modal({
              title: '签发高危设备状态确认令牌',
              sub: `${desc.name} (${desc.deviceId})`,
              body: '一次性令牌用于核准本次目标状态写操作（默认 120s 过期）。',
              fields: [{
                key: 'desired',
                label: '期望状态 JSON (desiredState)',
                type: 'json',
                required: true,
                value: JSON.stringify(Object.keys(d.desired ?? {}).length ? d.desired : desc.safeState ?? {}, null, 2),
              }],
              yes: '签发令牌',
            })
            if (m === null) return
            const res = await mutate('device.confirm', { deviceId: desc.deviceId, desiredState: m.values.desired })
            if (res.ok && res.data?.confirmation) {
              issuedTokens.set(desc.deviceId, res.data.confirmation)
              await refresh()
            }
          }),
          btn('安全态强制复位', 'danger-ghost', async () => {
            if (!await confirmBox('强制设备回退到安全态？', `${desc.name} (${desc.deviceId})\n目标安全态：${JSON.stringify(desc.safeState)}`, '安全态复位', 'danger')) return
            if ((await mutate('device.safe-reset', { deviceId: desc.deviceId, reason: 'workbench-safe-reset' })).ok) {
              issuedTokens.delete(desc.deviceId)
              await refresh()
            }
          }),
          pinBtn('设备', desc.deviceId, desc.name, `status=${d.status}`),
        ),
      ))
    }
    panelEl.replaceChildren(wrap)
  }

  // ---------------------------------------------------------------- 7. 可露希尔自观测哨兵 (health)

  async function renderHealth(alive) {
    panelEl.replaceChildren(h('div.loading', '正在读取可露希尔自观测哨兵与试用明细…'))
    const [r, rCost, rTrial] = await Promise.all([query('health'), query('cost'), query('trial')])
    if (!alive()) return
    const errNode = checkResult(r, null)
    if (errNode !== null && !rCost.ok && !rTrial.ok) { panelEl.replaceChildren(errNode); return }

    const wrap = h('div.stack')
    if (errNode !== null) {
      wrap.append(errNode)
    } else {
      const rep = r.data ?? {}
      const m = rep.metrics ?? {}
      const alerts = rep.alerts ?? []
      badges.health = alerts.length
      syncNavBadges()

      const statusTone = rep.status === 'healthy' ? 'ok' : rep.status === 'degraded' ? 'yellow' : 'red'
      const statusLabel = rep.status === 'healthy' ? '系统闭环健康 (HEALTHY)' : rep.status === 'degraded' ? '系统性能退化 (DEGRADED)' : '触发关键告警 (CRITICAL)'

      const gauges = [
        ['Prompt Cache 命中率', fmtPct(m.cacheHitRate), `基线 ${fmtPct(m.cacheBaselineHitRate)}`],
        ['Tier 1 漂移次数', String(m.tier1Drifts ?? 0), '最近采样窗口内静态快照变更'],
        ['世界模型冲突率', fmtPct(m.worldModelConflictRate), 'active 槽位多值冲突比例'],
        ['装配裁剪丢弃率', fmtPct(m.assemblyDropRate), '上下文预算压缩溢出比例'],
        ['主动打扰忽略率', fmtPct(m.proactiveIgnoreRate), '主动召回未被回应占比'],
        ['连续未回应轮次', String(m.proactiveUnansweredStreak ?? 0), '触发退避阈值前连击计数'],
      ]

      wrap.append(h('section.card.health-hero',
        badge(statusLabel, statusTone),
        h('span.tb-spacer'),
        h('span.mono.mute', `最近评估：${fmtTime(rep.evaluatedAtMs)}`),
      ))
      wrap.append(h('div.gauge-grid', ...gauges.map(([name, val, sub]) =>
        h('div.gauge', h('small', name), h('b.num', val), h('span.mute', sub)))))

      const alertCard = h('section.card',
        h('div.card-head', h('b', `诊断告警 (${alerts.length})`), h('small', 'CLOSURE ALERTS')),
      )
      if (alerts.length === 0) {
        alertCard.append(h('p.mute', '所有观测指标均在安全阈值内。'))
      } else {
        alertCard.append(h('div.rows', ...alerts.map((a) => h('div.row-card',
          h('div.row-main',
            h('div.row-tags', badge(a.severity.toUpperCase(), a.severity === 'critical' ? 'red' : 'yellow'), h('b.mono', a.metric), h('span.mono', `当前 ${a.current} / 阈值 ${a.threshold}`)),
            h('p.row-body', a.diagnosis),
          ),
          h('div.btn-row', pinBtn('哨兵告警', a.id, a.metric, a.diagnosis)),
        ))))
      }
      wrap.append(alertCard)
    }

    if (rCost.ok || rTrial.ok) {
      const c = rCost.ok ? rCost.data : null
      const tr = rTrial.ok ? rTrial.data : null
      const fmtUsd = (v) => `$${Number(v ?? 0).toFixed(4)}`
      const fmtTok = (n) => Number(n ?? 0).toLocaleString('en-US')
      const detailCard = h('section.card',
        h('div.card-head',
          h('b', 'V1-16 费用分账与 T0-a 7 天核销明细'),
          h('small', 'COST & T0-a TELEMETRY'),
          h('span.tb-spacer'),
          btn('/cost 终端报告', 'ghost-sm', () => command('/cost')),
        ),
      )
      if (c) {
        const hasCap = typeof c.capUsd === 'number' && c.capUsd > 0
        const gateOk = c.gate?.ok !== false
        detailCard.append(
          h('div.kv-box',
            h('div', h('span.mute', '模型账户：'), h('b.num', fmtUsd(c.model?.usd)), h('small.mono.mute', ` · in ${fmtTok(c.model?.inputTokens)} / out ${fmtTok(c.model?.outputTokens)} / cr ${fmtTok(c.model?.cacheReadTokens)}`)),
            h('div', h('span.mute', '巩固账户：'), h('b.num', fmtUsd(c.consolidation?.usd)), h('small.mono.mute', ` · in ${fmtTok(c.consolidation?.inputTokens)} / out ${fmtTok(c.consolidation?.outputTokens)} / cr ${fmtTok(c.consolidation?.cacheReadTokens)}`)),
          ),
          progressBar('试用期总计', c.totalUsd ?? 0, hasCap ? c.capUsd : null, fmtUsd),
          h('div.gate-box',
            badge(hasCap ? (gateOk ? `闸门正常 (${fmtUsd(c.capUsd)} 上限)` : '已超冻结额度') : '未设费用上限', hasCap ? (gateOk ? 'ok' : 'red') : 'mute'),
            h('span.mono', `今日消费 ${fmtUsd(c.todayUsd)}`),
            c.sinceMs ? h('span.mono.mute', `起算 ${fmtTime(c.sinceMs)}`) : null,
          ),
        )
      }
      if (tr) {
        const g = tr.gates ?? {}
        const gateChips = [
          ['V1-07 主动回忆采样', g.v1_07_proactiveSampleReady ? '就绪' : '待积累', g.v1_07_proactiveSampleReady ? 'ok' : 'mute'],
          ['V1-12 停机审计', `${g.v1_12_stopAuditObserved ?? 0} 次`, (g.v1_12_stopAuditObserved ?? 0) > 0 ? 'ok' : 'mute'],
          ['V1-13 连续跨日', g.v1_13_crossDaysProgress ?? '0/7', (tr.tasks?.crossDayCount ?? 0) >= 7 ? 'ok' : 'blue'],
          ['V1-16 双账户分账', g.v1_16_dualAccountActive ? '双路激活' : '待触发巩固', g.v1_16_dualAccountActive ? 'ok' : 'yellow'],
          ['T3-a 经验事实', g.t3a_verifierFactsProgress ?? '0/20', (tr.memory?.verifierFacts ?? 0) >= 20 ? 'ok' : 'blue'],
          ['T3-a 驳回修复', g.t3a_rejectFixProgress ?? '0/5', (tr.tasks?.rejectFixCount ?? 0) >= 5 ? 'ok' : 'blue'],
          ['KB 外部文献库', tr.kb?.exists ? `${tr.kb.docs} 篇 / ${tr.kb.chunks} 块` : '未建库', tr.kb?.docs > 0 ? 'ok' : 'mute'],
        ]
        detailCard.append(h('div.tags-line', ...gateChips.map(([k, v, tone]) => badge(`${k}: ${v}`, tone))))
      }
      wrap.append(detailCard)
    }

    panelEl.replaceChildren(wrap)
  }

  // ---------------------------------------------------------------- 8. 会话档案与运行控制 (sessions)

  async function renderSessions(alive) {
    panelEl.replaceChildren(h('div.loading', '正在调取会话档案与运行态…'))
    const [rSess, rSb, rMod, rMcp] = await Promise.all([query('sessions'), query('sandbox'), query('model'), query('mcp')])
    if (!alive()) return
    if (rSb.ok && typeof rSb.data?.mode === 'string') setMode(rSb.data.mode)
    if (rMod.ok && rMod.data) setModelState(rMod.data, { silent: true })

    const wrap = h('div.stack')
    const curEff = (S.model.reasoningEffort || 'high').toLowerCase()
    const rt = S.model.routing
    const isOfficial = S.model.profile === 'deepseek' || rt?.activeTarget === 'cloud'

    // 运行控制面板
    wrap.append(h('section.card',
      h('div.card-head',
        h('b', '模型、思考强度与运行控制'),
        h('small', 'MODEL · EFFORT · SANDBOX'),
        S.model.needsRestart ? badge('预设变更待重启', 'yellow') : null,
      ),
      h('div.ctrl-grid',
        h('div.ctrl-group',
          h('small.mute', '思考强度（下一轮热切生效）'),
          h('div.btn-row', ...EFFORT_META.map((ef) =>
            btn(`${ef.label} (${ef.short})`, curEff === ef.id ? 'primary' : '', async () => {
              const res = await mutate('model.effort', { effort: ef.id })
              if (res.ok && res.data) setModelState(res.data)
            }, { title: ef.desc }))),
        ),
        h('div.ctrl-group',
          h('small.mute', '模型后端预设（切换本地模型未在线时自动拉起并重启）'),
          h('div.btn-row',
            ...(S.model.profiles ?? []).map((p) =>
              btn(`${PROFILE_SHORT[p.id] ?? p.id} ${fmtWindow(p.contextWindow)}`, S.model.profile === p.id ? 'primary' : '', () => void selectModelProfile(p.id), { title: p.label })),
            btn('重启服务生效', S.model.needsRestart ? 'primary' : '', () => void restartServe()),
          ),
        ),
        rt ? h('div.ctrl-group',
          h('small.mute', '云端 / 本地混合路由（免重启热切，立即生效）'),
          h('div.btn-row', ...ROUTE_MODES.map((rm) => {
            const disabled = (rm.id === 'cloud' && !rt.cloudAvailable) || (rm.id === 'local' && !rt.localAvailable)
            const title = rm.id === 'cloud' && !rt.cloudAvailable
              ? '未配置 DeepSeek 云端 API Key'
              : rm.id === 'local' && !rt.localAvailable
                ? '未配置本地模型端点'
                : rm.desc
            return btn(`${rm.label} (${rm.id.toUpperCase()})`, rt.mode === rm.id ? 'primary' : '', async () => {
              if (await selectRouteMode(rm.id)) await refresh()
            }, { disabled, title })
          })),
          h('small.mute.mono', formatRouteStatus(rt)),
        ) : null,
        h('div.ctrl-group',
          h('small.mute', isOfficial ? '官方模型路由（下一轮热切生效）' : '官方模型路由（仅 DeepSeek 官方或云端路由生效时可用）'),
          h('div.btn-row', ...OFFICIAL_ROUTES.map((rt) =>
            btn(rt.label, S.model.model === rt.id ? 'primary' : '', async () => {
              const res = await mutate('model.select', { model: rt.id })
              if (res.ok && res.data) setModelState(res.data)
            }, { disabled: !isOfficial, title: rt.desc }))),
        ),
        h('div.ctrl-group',
          h('small.mute', '沙箱档位（实时生效）与污点清理'),
          h('div.btn-row',
            btn('仅可查看 (VIEW)', S.sandbox === 'read-only' ? 'primary' : '', () => command('/sandbox view')),
            btn('区内修改 (EDIT)', S.sandbox === 'workspace-write' ? 'primary' : '', () => command('/sandbox edit')),
            btn('完全权限 (FULL)', S.sandbox === 'danger-full-access' ? 'danger' : 'danger-ghost', () => command('/sandbox full')),
            btn('清除污点 (taint.clear)', '', async () => { await mutate('taint.clear', {}) }),
          ),
        ),
      ),
    ))

    // 外部工具与受控浏览器（MCP Client，全量受 K2a 守卫与 Egress 防火墙约束）
    if (rMcp.ok && rMcp.data) {
      const mcp = rMcp.data
      const servers = Array.isArray(mcp.servers) ? mcp.servers : []
      const presets = Array.isArray(mcp.presets) ? mcp.presets : []
      const configuredNames = new Set(servers.map((s) => s.serverName))
      const unaddedPresets = presets.filter((p) => !configuredNames.has(p.entry?.serverName || p.id))
      const mcpCard = h('section.card',
        h('div.card-head',
          h('b', `外部工具与受控浏览器 (MCP · ${mcp.totalConnected ?? 0} 在线 / ${mcp.totalTools ?? 0} 工具)`),
          h('small', 'MANAGED MCP · K2a GUARDED'),
          h('span.tb-spacer'),
          btn('/mcp 终端状态', 'ghost-sm', () => command('/mcp')),
          btn('重启服务生效', 'ghost-sm', () => void restartServe()),
        ),
        h('p.mute', '所有外部 MCP 工具均经 K2a 授权审批与 Egress 防火墙检查，默认未授权即询问博士。配置变更后需重启服务生效。'),
      )
      if (servers.length > 0) {
        mcpCard.append(h('div.rows', ...servers.map((s) => {
          const stBadge = s.state === 'connected'
            ? badge(`已连接 · ${(s.tools ?? []).length} 工具`, 'ok')
            : s.state === 'disabled'
              ? badge('已停用', 'mute')
              : badge('未连接/异常', 'yellow')
          return h('div.row-card',
            h('div.row-main',
              h('div.row-tags',
                h('b.mono', s.serverName),
                stBadge,
                badge(s.transport || 'stdio', 'mute'),
                badge(s.trust === 'owner' ? 'OWNER' : 'EXTERNAL', s.trust === 'owner' ? 'ok' : 'yellow'),
              ),
              s.description ? h('p.row-body', s.description) : null,
              s.error ? h('small.mono.mute', `状态说明：${s.error}`) : null,
              Array.isArray(s.tools) && s.tools.length > 0
                ? h('small.mono.mute', `已注册工具：${s.tools.slice(0, 8).join(', ')}${s.tools.length > 8 ? ` 等 ${s.tools.length} 项` : ''}`)
                : null,
            ),
            h('div.btn-row',
              btn(s.enabled ? '停用' : '启用', s.enabled ? '' : 'primary', async () => {
                const res = await mutate('mcp.toggle', { serverName: s.serverName, enabled: !s.enabled })
                if (res.ok) await refresh()
              }),
              btn('移除', 'danger-ghost', async () => {
                if (!await confirmBox(`移除外部 MCP「${s.serverName}」？`, '移除后需重启服务释放连接；不会删除本地密钥文件。', '移除', 'danger')) return
                const res = await mutate('mcp.remove', { serverName: s.serverName })
                if (res.ok) await refresh()
              }),
            ),
          )
        })))
      } else {
        mcpCard.append(h('p.mute', '尚未添加外部 MCP Server。可从下方预置一键添加 Playwright 受控浏览器或 GitHub 等外部工具。'))
      }
      if (unaddedPresets.length > 0) {
        mcpCard.append(
          h('div.ctrl-group',
            h('small.mute', '一键添加预置模板（默认关闭，也可直接添加并启用）'),
            h('div.btn-row', ...unaddedPresets.flatMap((p) => [
              btn(`+ ${p.title}`, '', async () => {
                const res = await mutate('mcp.add-preset', { presetId: p.id, enabled: false })
                if (res.ok) await refresh()
              }, { title: p.description }),
              btn(`+ ${p.id} 并启用`, 'ghost-sm', async () => {
                const res = await mutate('mcp.add-preset', { presetId: p.id, enabled: true })
                if (res.ok) await refresh()
              }, { title: `${p.description}（添加后自动置为启用，重启生效）` }),
            ])),
          ),
        )
      }
      wrap.append(mcpCard)
    }

    const errNode = checkResult(rSess, '/sessions')
    if (errNode !== null) {
      wrap.append(errNode)
      panelEl.replaceChildren(wrap)
      return
    }

    const { sessions = [], currentSessionId = null } = rSess.data ?? {}
    if (currentSessionId) { S.sessionId = currentSessionId; $('comp-session').textContent = `会话 ${currentSessionId}` }
    const hiddenSynthetic = sessions.filter((s) => s.synthetic === true && s.sessionId !== currentSessionId).length
    const visibleSessions = showSyntheticSessions
      ? sessions
      : sessions.filter((s) => s.synthetic !== true || s.sessionId === currentSessionId)
    const rows = [...visibleSessions].sort((a, b) =>
      Number(b.sessionId === currentSessionId) - Number(a.sessionId === currentSessionId)
      || Number(b.live) - Number(a.live)
      || (b.lastModifiedMs ?? 0) - (a.lastModifiedMs ?? 0))

    const sessSec = h('section.card',
      h('div.card-head',
        h('b', `会话档案 (${rows.length})`),
        h('small', 'SESSION ARCHIVE'),
        h('span.tb-spacer'),
        hiddenSynthetic > 0 ? btn(
          showSyntheticSessions ? '隐藏子会话' : `显示子会话 (+${hiddenSynthetic})`,
          'ghost-sm',
          () => { showSyntheticSessions = !showSyntheticSessions; void refresh() },
        ) : null,
        btn('新建会话', 'primary', () => command('/new')),
      ),
    )
    if (rows.length === 0) {
      sessSec.append(h('p.mute', '暂无历史会话记录'))
    } else {
      sessSec.append(h('div.rows', ...rows.map((s) => {
        const isCur = s.sessionId === currentSessionId
        const titleLabel = s.title || s.preview || ''
        return h(`div.row-card${isCur ? '.cur' : ''}`,
          h('div.row-main',
            h('div.row-tags',
              isCur ? badge('当前', 'yellow') : null,
              s.live ? badge('活跃', 'blue') : badge('历史归档', 'mute'),
              s.onDisk ? badge('已存盘', 'ok') : null,
              typeof s.turnCount === 'number' && s.turnCount > 0 ? badge(`${s.turnCount} 条对话`, 'blue') : null,
              s.synthetic ? badge('子会话', 'mute') : null,
              h('span.mono.mute', s.lastModifiedMs === null ? '仅内存' : fmtTime(s.lastModifiedMs)),
            ),
            titleLabel ? h('b.row-title', titleLabel) : null,
            h('span.mono.mute', s.sessionId),
            s.title && s.preview && s.preview !== s.title ? h('p.quote', s.preview) : null,
          ),
          h('div.btn-row',
            (s.onDisk || (s.turnCount ?? 0) > 0) ? btn('回看对话', isCur ? '' : 'primary', () => void openTranscriptModal(s.sessionId, titleLabel || s.sessionId)) : null,
            s.live && !isCur ? btn('切换', '', () => { command(`/switch ${s.sessionId}`); setTimeout(() => void refresh(), 500) }) : null,
            !isCur && (s.onDisk || (s.turnCount ?? 0) > 0) ? btn('引用续聊', '', () => continueWithContext('历史会话', s.sessionId, titleLabel || s.sessionId, s.preview || '', `请结合之前会话「${titleLabel || s.sessionId}」继续：`)) : null,
            !isCur && s.onDisk ? btn('删除', 'danger-ghost', async () => {
              if (await confirmBox('确认删除这个会话档案？', `将删除会话 ${s.sessionId} 的本地持久化数据，不可恢复。`, '删除会话', 'danger')) {
                command(`/forget-session ${s.sessionId} --yes`)
                setTimeout(() => void refresh(), 500)
              }
            }) : null,
            pinBtn('会话', s.sessionId, titleLabel || s.sessionId, s.live ? 'live' : 'archived'),
          ),
        )
      })))
    }
    wrap.append(sessSec)
    panelEl.replaceChildren(wrap)
  }

  // ---------------------------------------------------------------- 9. 探索协作与后台续跑 (explore)

  const RUN_PHASE = {
    scout: ['侦察 Scout', 'blue'],
    deep: ['深潜 Deep', 'yellow'],
    converge: ['收敛 Adjudicate', 'orange'],
    done: ['已完成', 'ok'],
    cancelled: ['已取消', 'mute'],
    interrupted: ['重启中断', 'orange'],
  }
  const BRANCH_STATUS = {
    queued: ['排队', 'mute'],
    running: ['运行中', 'blue'],
    blocked: ['待裁定', 'orange'],
    interrupted: ['已中断', 'orange'],
    completed: ['已完成', 'ok'],
    failed: ['失败', 'red'],
    pruned: ['已剪枝', 'mute'],
  }
  const BOARD_KIND = {
    hypothesis: ['假设', 'blue'],
    finding: ['发现', 'ok'],
    dead_end: ['死胡同', 'red'],
    artifact_candidate: ['候选产物', 'yellow'],
    question_for_owner: ['待博士答复', 'orange'],
  }

  async function doSteerBranch(runId, b) {
    const r = await modal({
      title: '探索分支中段引导（Live Steer）',
      sub: `${runId} / ${b.branchId} (${b.angle})`,
      body: '实时注入纠偏指令：运行中分支走 agent.steer()，排队分支追加上下文，零打断兄弟分支。',
      fields: [
        { key: 'instruction', label: '引导指令（1..1000 字）', type: 'textarea', required: true, placeholder: '例如：放弃显式步长 0.05，直接改用 RK4 + dt=0.01 并输出残差…' },
      ],
      yes: '发送引导',
      tone: 'primary',
    })
    if (r === null) return
    if ((await mutate('run.steer', { runId, branchId: b.branchId, instruction: r.values.instruction })).ok) await refresh()
  }

  async function doPruneBranch(runId, b) {
    const r = await modal({
      title: '剪枝探索分支',
      sub: `${runId} / ${b.branchId} (${b.angle})`,
      body: '立即中止该分支活体并标记 pruned，历史记录与负结果保留用于对照。',
      fields: [
        { key: 'reason', label: '剪枝原因（可选）', type: 'text', placeholder: '例如：方向已证伪或收敛偏慢' },
      ],
      yes: '确认剪枝',
      tone: 'danger',
    })
    if (r === null) return
    if ((await mutate('run.prune', {
      runId,
      branchId: b.branchId,
      ...(r.values.reason ? { reason: r.values.reason } : {}),
    })).ok) await refresh()
  }

  async function doPromoteBranch(runId, branchId, defaultSource = '') {
    const r = await modal({
      title: 'Promotion Gate · 晋升胜出分支产物',
      sub: `${runId} / ${branchId}`,
      body: '经路径包含性检查与 verifyArtifact 结构校验后原子复制到主工作区并登记 K1 证据，负结果保留不动。',
      fields: [
        { key: 'sourcePath', label: '分支内产物路径', type: 'text', required: true, value: defaultSource, placeholder: '例如：out/summary.json' },
        { key: 'destRelPath', label: '主工作区目标相对路径（可空，默认 out/<文件名>）', type: 'text', placeholder: '例如：out/final_summary.json' },
      ],
      yes: '校验并晋升',
      tone: 'primary',
    })
    if (r === null) return
    if ((await mutate('run.promote', {
      runId,
      branchId,
      sourcePath: r.values.sourcePath,
      ...(r.values.destRelPath ? { destRelPath: r.values.destRelPath } : {}),
    })).ok) await refresh()
  }

  async function renderExplore(alive) {
    panelEl.replaceChildren(h('div.loading', '正在同步多分支探索树、黑板与后台池…'))
    const [rRuns, rBg] = await Promise.all([query('runs'), query('background')])
    if (!alive()) return
    const errRuns = checkResult(rRuns)
    if (errRuns !== null) { panelEl.replaceChildren(errRuns); return }

    const runs = rRuns.data?.runs ?? []
    const bgJobs = rBg.ok ? (rBg.data?.jobs ?? []) : []
    const activeRunsCount = runs.filter((x) => ['scout', 'deep', 'converge'].includes(x.run?.phase)).length
    const pendingBgCount = bgJobs.filter((j) => ['blocked', 'interrupted', 'running', 'queued'].includes(j.status)).length
    badges.explore = activeRunsCount + pendingBgCount
    syncNavBadges()

    toolsEl.append(btn('刷新状态', 'ghost-sm', () => void refresh()))

    if (!runs.some((x) => x.run?.runId === runSel)) runSel = runs[0]?.run?.runId ?? null
    const selected = runs.find((x) => x.run?.runId === runSel) ?? null

    const wrap = h('div.explore-stack')

    // ---- 1. 多分支探索树（左 Runs / 右 Branches + 黑板）
    const split = h('div.psplit')
    const left = h('div.plist')
    if (runs.length === 0) {
      left.append(h('div.pempty', '当前任务暂无多分支探索运行；开启任务后可通过 voidia_explore_start 发起扩散探索。'))
    } else {
      for (const snap of [...runs].reverse()) {
        const run = snap.run
        const prog = S.runProgress.get(run.runId)
        const [phLbl, phTone] = RUN_PHASE[run.phase] ?? [run.phase, 'mute']
        const branchTotal = prog?.branchCount ?? snap.branches?.length ?? 0
        const spent = prog?.spentUsd ?? run.spentUsd ?? 0
        const item = h(`button.pitem.tone-${phTone}${run.runId === runSel ? '.sel' : ''}`, {
          type: 'button',
          on: { click: () => { runSel = run.runId; void refresh() } },
        },
          h('div.pitem-top', badge(phLbl, phTone), run.winnerBranchId ? badge(`胜出 ${run.winnerBranchId}`, 'ok') : null, h('span.num', run.runId)),
          h('b', run.goal || run.runId),
          h('div.pitem-meta', h('span.num', `${branchTotal} 分支 · $${Number(spent).toFixed(4)} / $${Number(run.budget?.maxTotalCostUsd ?? 0).toFixed(2)}`), h('span', fmtTime(run.updatedAtMs))),
        )
        left.append(item)
      }
    }

    const right = h('div.pdetail')
    if (selected === null) {
      right.append(h('div.pempty', '选择左侧一次探索运行查看分支拓扑与共享黑板。'))
    } else {
      const run = selected.run
      const branches = selected.branches ?? []
      const entries = selected.boardEntries ?? []
      const [phLbl, phTone] = RUN_PHASE[run.phase] ?? [run.phase, 'mute']

      right.append(
        h('div.pdetail-head', badge(phLbl, phTone), h('span.mono', run.runId), h('span.num', `task=${run.taskId}`), run.winnerBranchId ? badge(`Winner: ${run.winnerBranchId}`, 'ok') : null),
        h('h2', run.goal || run.runId),
        progressBar('探索费用预算', run.spentUsd ?? 0, run.budget?.maxTotalCostUsd ?? null, (v) => `$${Number(v).toFixed(4)}`),
      )

      const brSec = h('section.card')
      brSec.append(h('div.card-head', h('b', `探索分支 (${branches.length})`), h('small', 'DEPTH = 1 · STAR TOPOLOGY')))
      if (branches.length === 0) {
        brSec.append(h('p.mute', '尚无分支。'))
      } else {
        const brList = h('div.card-stack')
        for (const b of branches) {
          const [stLbl, stTone] = BRANCH_STATUS[b.status] ?? [b.status, 'mute']
          const canSteer = b.status === 'running' || b.status === 'queued'
          const canPrune = b.status === 'running' || b.status === 'queued' || b.status === 'blocked' || b.status === 'interrupted'
          const canPromote = b.status === 'completed'
          const cardEl = h('div.action-card',
            h('div.ac-head',
              badge(stLbl, stTone),
              badge(b.role.toUpperCase(), b.role === 'scout' ? 'blue' : 'yellow'),
              b.profile ? badge(b.profile, 'ink') : null,
              b.routeTarget === 'cloud'
                ? badge(`CLOUD · ${b.resolvedModel || 'deepseek'}`, 'blue')
                : b.routeTarget === 'local'
                  ? badge(`LOCAL $0 · ${b.resolvedModel || 'local'}`, 'ok')
                  : null,
              b.repairRound > 0 ? badge(`自纠 #${b.repairRound}`, 'orange') : null,
              b.worktreePath ? badge('git worktree', 'ink') : badge('subtask-dir', 'mute'),
              h('b.mono', b.branchId),
              h('span.num.mute', b.angle),
            ),
            h('p.ac-reason', `证伪条件：${b.falsificationCriterion}`),
            b.summary ? h('p.mute', `摘要：${b.summary.slice(0, 220)}`) : null,
            b.errorCode ? h('div.alert-line.orange', `终止码：${b.errorCode}`) : null,
            h('div.btn-row',
              canSteer ? btn('中段引导', 'primary', () => void doSteerBranch(run.runId, b)) : null,
              canPrune ? btn('剪枝', 'danger-ghost', () => void doPruneBranch(run.runId, b)) : null,
              canPromote ? btn('晋升产物', '', () => void doPromoteBranch(run.runId, b.branchId)) : null,
              pinBtn('分支', b.branchId, `${run.runId}/${b.branchId}`, `${b.angle} (${b.status})`),
            ),
          )
          brList.append(cardEl)
        }
        brSec.append(brList)
      }
      right.append(brSec)

      const bbSec = h('section.card')
      bbSec.append(h('div.card-head', h('b', `共享黑板时间线 (${entries.length})`), h('small', 'TYPED BLACKBOARD · MONOTONIC TAINT')))
      if (entries.length === 0) {
        bbSec.append(h('p.mute', '尚无黑板条目。'))
      } else {
        const bbList = h('div.card-stack')
        for (const e of [...entries].reverse()) {
          const [kLbl, kTone] = BOARD_KIND[e.kind] ?? [e.kind, 'mute']
          const refs = Array.isArray(e.evidenceRefs) ? e.evidenceRefs : []
          bbList.append(h('div.action-card',
            h('div.ac-head',
              h('span.mono.mute', `#${e.seq}`),
              badge(kLbl, kTone),
              e.sourceTrust === 'external' ? badge('EXTERNAL TAINT', 'red') : badge(e.sourceTrust, 'mute'),
              h('b', e.title),
              h('span.mono.mute', `by ${e.branchId}`),
            ),
            h('p.ac-reason', e.content),
            refs.length > 0 ? h('div.tags-line', ...refs.map((rf) => badge(rf, 'ink'))) : null,
            e.kind === 'artifact_candidate' && refs.length > 0 ? h('div.btn-row',
              btn('以此候选直接晋升', 'primary', () => void doPromoteBranch(run.runId, e.branchId, refs[0])),
            ) : null,
          ))
        }
        bbSec.append(bbList)
      }
      right.append(bbSec)
    }
    split.append(left, right)
    wrap.append(split)

    // ---- 2. 耐用后台 Actor 池与动作卡原地续跑
    const bgSec = h('section.card')
    bgSec.append(h('div.card-head', h('b', `耐用后台作业与动作卡续跑 (${bgJobs.length})`), h('small', 'DURABLE BACKGROUND ACTORS')))
    if (bgJobs.length === 0) {
      bgSec.append(h('p.mute', '当前无持久化后台作业。'))
    } else {
      const list = h('div.card-stack')
      for (const j of bgJobs) {
        const [stLbl, stTone] = BRANCH_STATUS[j.status] ?? [j.status, 'mute']
        const isResumable = j.status === 'blocked' || j.status === 'interrupted'
        const isActive = j.status === 'queued' || j.status === 'running'
        list.append(h('div.action-card',
          h('div.ac-head',
            badge(stLbl, stTone),
            h('b.mono', j.jobId),
            h('span.mono.mute', `task=${j.taskId}`),
            j.actionCard ? badge(`动作卡: ${j.actionCard.tool}`, 'orange') : null,
            h('span.tb-spacer'),
            h('time.mute', fmtTime(j.createdAtMs)),
          ),
          h('p.ac-reason', j.actionCard ? `待裁定原因：${j.actionCard.reason}` : (j.error || j.prompt?.slice(0, 180) || '')),
          h('div.btn-row',
            j.status === 'blocked' ? btn('批准动作卡并原地续跑', 'primary', async () => {
              if ((await mutate('bg.resume', { jobId: j.jobId, approveActionCard: true })).ok) await refresh()
            }) : null,
            j.status === 'interrupted' ? btn('核对并原地续跑', 'primary', async () => {
              if ((await mutate('bg.resume', { jobId: j.jobId })).ok) await refresh()
            }) : null,
            (isActive || isResumable) ? btn('取消作业', 'danger-ghost', async () => {
              if ((await mutate('bg.cancel', { jobId: j.jobId })).ok) await refresh()
            }) : null,
          ),
        ))
      }
      bgSec.append(list)
    }
    wrap.append(bgSec)
    panelEl.replaceChildren(wrap)
  }

  // ================================================================ 10. 工作区文件与产物预览

  const FILE_KIND_TAG = {
    dir: ['DIR', 'blue'],
    image: ['IMG', 'ok'],
    markdown: ['MD', 'blue'],
    csv: ['CSV', 'ok'],
    json: ['JSON', 'yellow'],
    code: ['CODE', 'mute'],
    pdf: ['PDF', 'red'],
    docx: ['DOCX', 'blue'],
    xlsx: ['XLSX', 'ok'],
    binary: ['BIN', 'mute'],
  }

  function renderFilePreviewBody(pv) {
    if (!pv || !pv.ok) {
      return h('div.empty-box', pv?.error || '无法预览该文件')
    }
    if (pv.kind === 'image') {
      if (pv.tooLarge || !pv.dataUrl) {
        return h('div.ws-doc-box',
          h('b', pv.name),
          h('p.mute', pv.summary || '图片过大，请使用系统默认程序打开'),
        )
      }
      const img = h(`img.ws-img-preview${filesImgZoom ? '.zoom' : ''}`, {
        src: pv.dataUrl,
        alt: pv.name,
        title: filesImgZoom ? '点击适应窗口' : '点击 100% 原尺寸查看',
        on: {
          click: () => {
            filesImgZoom = !filesImgZoom
            img.classList.toggle('zoom', filesImgZoom)
          },
        },
      })
      return h('div.ws-img-stage', img, h('div.ws-pv-foot', pv.summary || ''))
    }

    if (pv.kind === 'markdown') {
      if (filesPreviewMode === 'source') {
        const pre = h('pre.ws-code-pre', h('code', pv.text || ''))
        return h('div.ws-code-wrap', pre, pv.truncated ? h('div.ws-pv-foot', '内容超过 256 KB 已截断，可点击「系统打开」查看全文') : null)
      }
      const box = h('div.ws-md-preview.md')
      box.innerHTML = window.VOIDIAMarkdown
        ? window.VOIDIAMarkdown.renderMarkdown(pv.text || '')
        : String(pv.text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      return h('div.ws-md-wrap', box, pv.truncated ? h('div.ws-pv-foot', '内容超过 256 KB 已截断') : null)
    }

    if (pv.kind === 'csv') {
      if (filesPreviewMode === 'source' || !pv.table || pv.table.headers.length === 0) {
        return h('div.ws-code-wrap',
          h('pre.ws-code-pre', h('code', pv.text || '')),
          pv.truncated ? h('div.ws-pv-foot', '预览已截断') : null,
        )
      }
      const { headers, rows, totalRows, shownRows } = pv.table
      const thead = h('thead', h('tr', h('th.ws-rno', '#'), ...headers.map((col) => h('th', col || '—'))))
      const tbody = h('tbody', ...rows.map((r, i) => h('tr',
        h('td.ws-rno', String(i + 1)),
        ...headers.map((_, ci) => h('td', r[ci] ?? '')),
      )))
      return h('div.ws-table-wrap',
        h('div.ws-table-scroll', h('table.ws-csv-table', thead, tbody)),
        h('div.ws-pv-foot', `${pv.summary || ''}（当前展示前 ${shownRows} / ${totalRows} 行）`),
      )
    }

    if (pv.kind === 'json' || pv.kind === 'code') {
      const code = h('code')
      if (window.VOIDIAMarkdown?.highlightCode) {
        code.innerHTML = window.VOIDIAMarkdown.highlightCode(pv.text || '', pv.lang || (pv.kind === 'json' ? 'json' : 'text'))
      } else {
        code.textContent = pv.text || ''
      }
      return h('div.ws-code-wrap',
        pv.summary ? h('div.ws-pv-summary', pv.summary) : null,
        h('pre.ws-code-pre', code),
        pv.truncated ? h('div.ws-pv-foot', '内容超过 256 KB 已截断，可点击「系统打开」查看全文') : null,
      )
    }

    if (pv.kind === 'pdf' || pv.kind === 'docx' || pv.kind === 'xlsx') {
      const s = pv.structure || {}
      const parts = [h('div.ws-pv-summary', pv.summary || `${pv.kind.toUpperCase()} 文档`)]
      if (pv.kind === 'pdf') {
        parts.push(h('div.ws-kv-grid',
          h('div.ws-kv', h('small', 'PDF 版本'), h('b', s.version || '—')),
          h('div.ws-kv', h('small', '页数'), h('b', String(s.pageCount ?? '—'))),
          h('div.ws-kv', h('small', '流对象'), h('b', String(s.streamCount ?? '—'))),
          h('div.ws-kv', h('small', '结构完整'), h('b', s.hasEof ? '正常 (%%EOF)' : '缺少 EOF')),
        ))
        if (s.title) parts.push(h('div.ws-sec-box', h('small', '文档标题'), h('p', s.title)))
      } else if (pv.kind === 'docx') {
        parts.push(h('div.ws-kv-grid',
          h('div.ws-kv', h('small', '段落数'), h('b', String(s.paragraphCount ?? 0))),
          h('div.ws-kv', h('small', '标题数'), h('b', String(s.headings?.length ?? 0))),
          h('div.ws-kv', h('small', '表格数'), h('b', String(s.tableCount ?? 0))),
        ))
        if (Array.isArray(s.headings) && s.headings.length > 0) {
          parts.push(h('div.ws-sec-box', h('small', '文档标题大纲'), h('ul.ws-outline', ...s.headings.map((hd) => h('li', hd)))))
        }
        if (Array.isArray(s.sampleParagraphs) && s.sampleParagraphs.length > 0) {
          parts.push(h('div.ws-sec-box', h('small', '正文节选'), ...s.sampleParagraphs.map((p) => h('p.ws-para', p))))
        }
      } else if (pv.kind === 'xlsx') {
        const sheets = Array.isArray(s.sheets) ? s.sheets : []
        parts.push(h('div.ws-sec-box', h('small', `工作表清单（共 ${sheets.length} 张）`),
          ...sheets.map((sh) => h('div.ws-sheet-card',
            h('div.ws-sheet-head', h('b', sh.name), h('small.mono', `${sh.rows} 行 · ${sh.columns} 列`)),
            sh.headers?.length > 0 ? h('div.ws-sheet-cols', ...sh.headers.map((col) => h('span.tag.mute', col || '空'))) : h('small.mute', '无表头'),
          )),
        ))
      }
      return h('div.ws-doc-box', ...parts)
    }

    return h('div.ws-doc-box',
      h('b', pv.name),
      h('p.mute', pv.summary || '二进制文件暂不支持内联预览，可点击右上角使用系统默认程序打开。'),
    )
  }

  async function renderFiles(alive) {
    if (typeof window.voidia?.listWorkspace !== 'function') {
      panelEl.replaceChildren(statePanel('工作区服务不可用', '当前运行环境未暴露工作区文件浏览接口。', null))
      return
    }

    const searchInput = h('input.ws-search', {
      type: 'search',
      placeholder: '搜索文件名或路径…',
      value: filesQuery,
      on: {
        input: (e) => {
          filesQuery = e.target.value
          clearTimeout(filesSearchTimer)
          filesSearchTimer = setTimeout(() => { void refresh() }, 180)
        },
      },
    })
    const sortBtn = btn(filesSort === 'mtime' ? '排序：最近修改' : '排序：按名称', 'ghost-sm', () => {
      filesSort = filesSort === 'mtime' ? 'name' : 'mtime'
      void refresh()
    })
    const importBtn = btn('导入文件', 'primary', async () => {
      const res = await window.voidia.pickFiles?.({ targetRelDir: filesDir || undefined })
      if (!res || res.canceled) return
      if (Array.isArray(res.files) && res.files.length > 0) {
        filesSelected = res.files[0].relPath
        toast('ok', `已导入 ${res.files.length} 个文件`)
        void refresh()
      } else if (res.error) {
        toast('err', res.error)
      }
    })
    const openDirBtn = btn('打开目录', 'ghost-sm', async () => {
      const r = await window.voidia.openWorkspacePath?.(filesDir || '', 'open')
      if (r && !r.ok) toast('err', r.error || '无法打开目录')
    })
    toolsEl.replaceChildren(searchInput, sortBtn, importBtn, openDirBtn)

    const listing = await window.voidia.listWorkspace(filesDir, {
      query: filesQuery,
      sortBy: filesSort,
      showHidden: filesShowHidden,
    })
    if (!alive()) return
    if (!listing || !listing.ok) {
      panelEl.replaceChildren(statePanel('读取工作区失败', listing?.error || '未知错误', null))
      return
    }

    const crumbs = h('div.ws-crumbs',
      ...(listing.breadcrumbs || []).flatMap((b, i) => [
        i > 0 ? h('span.ws-crumb-sep', '/') : null,
        h(`button.ws-crumb${i === listing.breadcrumbs.length - 1 ? '.on' : ''}`, {
          type: 'button',
          on: {
            click: () => {
              filesDir = b.relPath
              filesQuery = ''
              void refresh()
            },
          },
        }, b.name),
      ]),
      h('span.tb-spacer'),
      h('small.mono.mute', `${listing.entries.length} 项${listing.truncated ? '（已截断）' : ''}`),
    )

    const rows = []
    if (listing.parentRelPath !== null && filesQuery.trim() === '') {
      rows.push(h('button.ws-entry.is-dir', {
        type: 'button',
        on: { click: () => { filesDir = listing.parentRelPath; void refresh() } },
      },
        badge('UP', 'mute'),
        h('span.ws-entry-main', h('b', '..'), h('small', '返回上级目录')),
      ))
    }

    for (const ent of listing.entries) {
      const [tagText, tagTone] = FILE_KIND_TAG[ent.kind] ?? ['FILE', 'mute']
      const selected = !ent.isDir && filesSelected === ent.relPath
      rows.push(h(`button.ws-entry${ent.isDir ? '.is-dir' : ''}${selected ? '.on' : ''}`, {
        type: 'button',
        title: ent.relPath,
        on: {
          click: () => {
            if (ent.isDir) {
              filesDir = ent.relPath
              filesQuery = ''
              void refresh()
            } else {
              filesSelected = ent.relPath
              filesPreviewMode = 'rendered'
              filesImgZoom = false
              void refresh()
            }
          },
        },
      },
        badge(tagText, tagTone),
        h('span.ws-entry-main',
          h('b', ent.name),
          h('small', ent.isDir
            ? (filesQuery ? ent.relPath : '目录')
            : [filesQuery ? ent.relPath : fmtBytes(ent.size), fmtRel(ent.mtimeMs)].filter(Boolean).join(' · ')),
        ),
      ))
    }

    const listPane = h('div.ws-list-pane',
      crumbs,
      h('div.ws-entries', ...(rows.length > 0 ? rows : [h('div.empty-box', filesQuery ? '没有匹配的文件' : '当前目录为空，可直接把文件拖到这里导入')])),
    )

    // 左栏支持直接拖放文件导入当前目录
    listPane.addEventListener('dragover', (e) => {
      if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
        e.preventDefault()
        listPane.classList.add('drag-over')
      }
    })
    listPane.addEventListener('dragleave', () => listPane.classList.remove('drag-over'))
    listPane.addEventListener('drop', async (e) => {
      listPane.classList.remove('drag-over')
      if (!e.dataTransfer?.files?.length) return
      e.preventDefault()
      const staged = await stageFileList(e.dataTransfer.files, filesDir || undefined)
      if (staged.length > 0) {
        filesSelected = staged[0].relPath
        toast('ok', `已导入 ${staged.length} 个文件至工作区`)
        void refresh()
      }
    })

    // 右栏预览
    let previewPane
    if (!filesSelected) {
      previewPane = h('div.ws-preview-pane',
        h('div.empty-box',
          h('b', '选择左侧任意文件以预览'),
          h('p', '支持 Markdown 渲染、CSV 表格、JSON/代码高亮、PNG/JPG 图片缩放，以及 PDF / DOCX / XLSX 结构大纲。'),
        ),
      )
    } else {
      const pv = await window.voidia.previewWorkspaceFile(filesSelected)
      if (!alive()) return
      const canToggleSource = pv?.ok && (pv.kind === 'markdown' || pv.kind === 'csv')
      const modeSwitch = canToggleSource
        ? h('div.seg',
          h(`button.seg-b${filesPreviewMode === 'rendered' ? '.on' : ''}`, {
            type: 'button',
            on: { click: () => { filesPreviewMode = 'rendered'; void refresh() } },
          }, pv.kind === 'csv' ? '表格' : '渲染'),
          h(`button.seg-b${filesPreviewMode === 'source' ? '.on' : ''}`, {
            type: 'button',
            on: { click: () => { filesPreviewMode = 'source'; void refresh() } },
          }, '源码'),
        )
        : null
      const head = pv?.ok
        ? h('div.ws-pv-head',
          h('div.ws-pv-title',
            h('b', pv.name),
            h('small.mono', `${pv.relPath} · ${fmtBytes(pv.size)} · ${fmtTime(pv.mtimeMs)}`),
          ),
          h('div.ws-pv-acts',
            modeSwitch,
            btn('引用到对话', 'primary', () => {
              addAttachments([{
                name: pv.name,
                relPath: pv.relPath,
                absPath: pv.absPath,
                kind: pv.kind,
                size: pv.size,
                width: pv.width,
                height: pv.height,
                previewUrl: pv.kind === 'image' ? pv.dataUrl : undefined,
                copied: false,
              }])
              toast('ok', `已附加 ${pv.name} 到对话栏`)
            }),
            isKbIngestableName(pv.name)
              ? btn('入库 KB', 'ghost-sm', () => {
                void openKbIngestModal({
                  targetPath: pv.absPath || pv.relPath,
                  isDirectory: false,
                  displayName: pv.name,
                })
              })
              : null,
            btn('复制路径', 'ghost-sm', () => {
              if (navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(pv.absPath || pv.relPath).then(() => toast('ok', '已复制绝对路径'))
              }
            }),
            btn('系统打开', 'ghost-sm', async () => {
              const r = await window.voidia.openWorkspacePath?.(pv.relPath, 'open')
              if (r && !r.ok) toast('err', r.error || '打开失败')
            }),
            btn('定位', 'ghost-sm', async () => {
              const r = await window.voidia.openWorkspacePath?.(pv.relPath, 'reveal')
              if (r && !r.ok) toast('err', r.error || '定位失败')
            }),
          ),
        )
        : null
      previewPane = h('div.ws-preview-pane', head, h('div.ws-pv-body', renderFilePreviewBody(pv)))
    }

    panelEl.replaceChildren(h('div.split.ws-split', listPane, previewPane))
  }

  /** 从对话附件卡片或工具检视器一键跳转至「文件」面板并预览目标路径。 */
  async function openFile(filePath) {
    if (typeof filePath !== 'string' || filePath.trim() === '') return
    if (typeof window.voidia?.previewWorkspaceFile !== 'function') {
      open('files')
      return
    }
    const pv = await window.voidia.previewWorkspaceFile(filePath.trim())
    if (!pv || !pv.ok) {
      toast('warn', pv?.error || '该路径不在工作区内，无法内联预览')
      return
    }
    const rel = pv.relPath
    const slash = rel.lastIndexOf('/')
    filesDir = slash >= 0 ? rel.slice(0, slash) : ''
    filesQuery = ''
    filesSelected = rel
    filesPreviewMode = 'rendered'
    filesImgZoom = false
    open('files')
  }

  // ---------------------------------------------------------------- 路由与生命周期

  const RENDERERS = {
    overview: renderOverview,
    tasks: renderTasks,
    memory: renderMemory,
    proactive: renderProactive,
    assets: renderAssets,
    devices: renderDevices,
    health: renderHealth,
    sessions: renderSessions,
    explore: renderExplore,
    files: renderFiles,
  }

  function open(id) {
    if (RENDERERS[id] === undefined) return
    activePanel = id
    const meta = NAV.find((n) => n.id === id)
    titleEl.textContent = meta?.label ?? id
    subEl.textContent = meta?.sub ?? ''
    syncNavBadges()
    if (S.view === 'priestess' || S.layout.focusChat || window.innerWidth <= 1020) openDrawer()
    void refresh()
  }

  let refreshTimer = 0
  function scheduleRefresh() {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => { refreshTimer = 0; void refresh() }, 80)
  }

  async function refresh() {
    clearTimeout(refreshTimer)
    refreshTimer = 0
    const seq = ++renderSeq
    const alive = () => seq === renderSeq
    toolsEl.replaceChildren()
    await RENDERERS[activePanel](alive)
  }

  function init() {
    buildNav()
    const meta = NAV.find((n) => n.id === activePanel)
    titleEl.textContent = meta.label
    subEl.textContent = meta.sub
    $('panel-refresh').addEventListener('click', () => void refresh())

    // 状态补丁联动刷新当前受影响视图与局部状态
    on('patch', (p) => {
      if (p.domain === 'memory' && p.patch && typeof p.patch.factId === 'string') {
        if (p.patch.pinned === true) pinnedMemIds.add(p.patch.factId)
        else if (p.patch.pinned === false) pinnedMemIds.delete(p.patch.factId)
      }
      if (p.domain === 'proactive' && Array.isArray(p.patch?.notes)) {
        for (const n of p.patch.notes) if (n?.noteId) unlockedNotes.set(n.noteId, n)
      }
      const related = {
        tasks: ['overview', 'tasks'],
        memory: ['overview', 'memory'],
        kb: ['overview', 'memory'],
        silence: ['overview', 'proactive'],
        proactive: ['overview', 'proactive'],
        skills: ['overview', 'assets'],
        devices: ['overview', 'devices'],
        security: ['overview', 'sessions'],
        persona: ['overview', 'proactive'],
        model: ['overview', 'sessions'],
        runs: ['overview', 'explore'],
        background: ['overview', 'explore'],
      }[p.domain]
      if (related?.includes(activePanel)) scheduleRefresh()
    })

    on('run-progress', () => {
      if (activePanel === 'overview' || activePanel === 'explore') scheduleRefresh()
    })

    on('refresh', scheduleRefresh)
    on('model', () => { if (activePanel === 'overview' || activePanel === 'sessions') scheduleRefresh() })
    on('link', (state) => { if (state !== 'up') scheduleRefresh() })
    on('cards', () => { badges.overview = S.cards.size; syncNavBadges(); if (activePanel === 'overview' || activePanel === 'explore') scheduleRefresh() })
    on('stats', () => {
      const t = $('ov-turns'); if (t) t.textContent = String(S.stats.turns)
      const tl = $('ov-tools'); if (tl) tl.textContent = String(S.stats.tools)
      const m = $('ov-muts'); if (m) m.textContent = String(S.stats.mutations)
    })
    on('turn-end', () => { if (['overview', 'tasks', 'health', 'explore', 'files'].includes(activePanel)) scheduleRefresh() })
    void refresh()
  }

  window.WB.taskPhaseLabel = taskPhaseLabel
  window.WB.panels = {
    init,
    open,
    openFile,
    refresh,
    current: () => activePanel,
    navIds: () => NAV.map((n) => n.id),
  }
})()
