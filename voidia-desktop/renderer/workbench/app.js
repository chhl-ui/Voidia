/**
 * 玻璃盒工作台 · 主装配与推送分发：
 * 连接 window.voidia 推送、全局快捷键、顶栏胶囊交互、state/patch 增量同步。
 */
'use strict'

;(() => {
  const {
    $, h, S, emit,
    query, settleRpc, absorbBadRequest, resetRpc,
    sysLine, delta, toolEvent, turnEnd, renderStreamBrief,
    setBusy, setPhase, setLink, setMode, parseModeFromHost, parseSessionFromHost,
    toggleFocusChat,
    setModelState, parseModelFromHost, closeModelPopover,
    setView, switchPersona, applyPersonaChannelState, seedChannelSessions, setSessionLabel, updateCapsule,
    toast, settleApproval, autosize, isModalOpen,
    boot, panels,
  } = window.WB

  // ---------------------------------------------------------------- 首次连接后同步全局快照

  async function syncBootstrapSnapshots() {
    const [rSb, rPer, rTasks, rModel, rCont] = await Promise.all([
      query('sandbox'),
      query('persona'),
      query('tasks'),
      query('model'),
      query('continuity'),
    ])

    if (rSb.ok && typeof rSb.data?.mode === 'string') setMode(rSb.data.mode)
    if (rModel.ok && rModel.data) {
      setModelState(rModel.data)
    }

    if (rPer.ok) {
      S.persona = {
        active: rPer.data?.active ?? null,
        presets: Array.isArray(rPer.data?.presets) ? rPer.data.presets : [],
        channels: rPer.data?.channels && typeof rPer.data.channels === 'object' ? { ...rPer.data.channels } : {},
        available: 'yes',
      }
      seedChannelSessions(S.persona.channels)
      if (S.persona.active === 'voidia' || S.persona.active === 'priestess') {
        const hasMessages = document.querySelector('#stream .msg.user, #stream .msg.assistant') !== null
        setView(S.persona.active, {
          silent: true,
          sessionId: rPer.data?.currentSessionId ?? S.persona.channels[S.persona.active] ?? null,
          preserveStream: hasMessages,
        })
      }
    } else if (rPer.code === 'unavailable') {
      S.persona.available = 'no'
    }

    if (rTasks.ok) {
      const { tasks = [], boundTaskId = null, currentSessionId = null } = rTasks.data ?? {}
      if (currentSessionId) setSessionLabel(currentSessionId)
      S.boundTask = tasks.find((t) => t.id === boundTaskId) ?? null
      updateCapsule()
    }

    if (rCont.ok && rCont.data) {
      renderStreamBrief(rCont.data)
    }

    await panels.refresh()
  }

  // ---------------------------------------------------------------- state/patch 增量同步

  function handleStatePatch(push) {
    if (typeof push.seq === 'number' && push.seq > S.lastSeq) S.lastSeq = push.seq
    S.receipts.push({
      seq: push.seq ?? S.lastSeq,
      domain: push.domain,
      op: push.op,
      receipt: push.receipt,
      ts: push.ts,
      at: Date.now(),
    })
    if (S.receipts.length > 30) S.receipts.splice(0, S.receipts.length - 30)

    // 人格频道切换先切消息流与视图，再写入本频道回执，避免「已切入 B」写进 A 频道流里
    if (push.domain === 'persona' && push.patch && typeof push.patch.active === 'string') {
      applyPersonaChannelState(push.patch, { silent: true })
    }

    if (push.receipt) {
      sysLine('patch', `[owner-ui #${push.seq}] ${push.receipt}`, h('span.tag.blue', push.domain))
      toast('ok', push.receipt)
    }

    if (push.domain === 'tasks' && push.patch?.task) {
      const t = push.patch.task
      if (push.op === 'task.bind' || S.boundTask?.id === t.id) {
        S.boundTask = t
        updateCapsule()
      }
    }

    if (push.domain === 'model' && push.patch && typeof push.patch === 'object') {
      setModelState(push.patch)
    }

    if (push.domain === 'background' && push.patch?.job && typeof push.patch.job === 'object') {
      const job = push.patch.job
      if (job.status !== 'blocked') {
        let removed = false
        for (const [cardId, card] of S.cards) {
          if (card.sessionId === job.sessionId || cardId === job.actionCard?.cardId) {
            S.cards.delete(cardId)
            removed = true
          }
        }
        if (removed) emit('cards')
      }
    }

    emit('patch', push)
  }

  // ---------------------------------------------------------------- 后台动作卡 & 语音状态

  function handleActionCard(push) {
    S.cards.set(push.cardId, push)
    emit('cards')
    toast('warn', `后台任务受阻：${push.tool}（${push.reason}）`)
    const jump = h('button.btn.ghost-sm', {
      type: 'button',
      on: { click: () => panels.open('explore') },
    }, '前往裁定')
    sysLine('warn', `后台动作卡 [${push.taskId}] ${push.tool}：${push.reason}`, jump)
  }

  function handleRunProgress(push) {
    if (!push?.runId) return
    S.runProgress.set(push.runId, push)
    emit('run-progress', push)
  }

  function handleVoiceState(push) {
    document.body.dataset.voice = push.state
    const label = push.state === 'speaking' ? '语音播报中' : push.state === 'interrupted' ? '已打断' : ''
    const base = S.sessionId ? `会话 ${S.sessionId}` : '会话 —'
    $('comp-session').textContent = label ? `${base} · ${label}` : base
  }

  // ---------------------------------------------------------------- 所有者通道推送总分发

  window.voidia.onPush((push) => {
    switch (push.type) {
      case 'link': {
        if (push.state === 'up') {
          if (S.link !== 'up') S.linkedAt = Date.now()
          if (boot.isDone()) sysLine('ok', '所有者通道已接入')
        } else if (push.state === 'retry') {
          const msg = `连不上服务端：${push.message}（${Math.round((push.delayMs ?? 1000) / 1000)}s 后第 ${(push.attempt ?? 0) + 1} 次重试）`
          const last = document.querySelector('#stream > .sys.err:last-child .sys-text')
          if (boot.isDone()) {
            if (last !== null && last.textContent.startsWith('连不上服务端：')) last.textContent = msg
            else sysLine('err', msg)
          }
        } else if (push.state === 'busy') {
          sysLine('err', `${push.message}；${Math.round((push.delayMs ?? 1000) / 1000)}s 后重试`)
        } else if (push.state === 'down') {
          sysLine('err', push.message || '与服务端的连接已断开')
        }

        if (push.state !== 'up') setBusy(false)
        setLink(push.state)
        setPhase(S.serverPhase)
        boot.onLink(push)

        if (push.state === 'up') {
          resetRpc()
          void syncBootstrapSnapshots()
        }
        return
      }

      case 'event':
        if (push.kind === 'delta') {
          delta(push.text)
        } else if (push.kind === 'host') {
          parseModeFromHost(push.text)
          parseModelFromHost(push.text)
          parseSessionFromHost(push.text)
          sysLine('host', push.text.replace(/\n$/, ''))
        } else if (push.kind === 'turn-end') {
          turnEnd()
        }
        return

      case 'tool':
        if (!S.busy) setBusy(true)
        toolEvent(push)
        return

      case 'approval.request':
        window.WB.showApproval(push)
        return

      case 'status':
        setPhase(push.phase)
        return

      case 'query.result':
      case 'owner/mutate.result':
        settleRpc(push)
        return

      case 'state/patch':
        handleStatePatch(push)
        return

      case 'action.card':
        handleActionCard(push)
        return

      case 'run.progress':
        handleRunProgress(push)
        return

      case 'voice.state':
        handleVoiceState(push)
        return

      case 'desktop-action':
        if (push.action === 'switch-persona' && (push.preset === 'voidia' || push.preset === 'priestess')) {
          void switchPersona(push.preset)
        } else if (push.action === 'open-panel' && typeof push.panel === 'string') {
          panels.open(push.panel)
        }
        return

      case 'desktop-notice':
        if (push.message) {
          toast(push.level === 'err' ? 'err' : push.level === 'ok' ? 'ok' : 'warn', push.message)
          sysLine(push.level === 'err' ? 'err' : 'info', push.message)
        }
        return

      case 'error':
        if (push.code === 'bad-request' && absorbBadRequest()) return
        sysLine('err', `[${push.code}] ${push.message}`)
        return
    }
  })

  // ---------------------------------------------------------------- 顶栏交互 & 快捷键

  $('capsule').addEventListener('click', () => panels.open('tasks'))
  $('mode-chip').addEventListener('click', () => panels.open('sessions'))

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!boot.isDone()) { e.preventDefault(); boot.finish(); return }
      if (isModalOpen()) return
      const pal = $('palette')
      if (pal && !pal.classList.contains('hidden')) { pal.classList.add('hidden'); return }
      const pop = $('model-popover')
      if (pop && !pop.classList.contains('hidden')) { closeModelPopover(); return }
      if ('drawer' in document.body.dataset) { e.preventDefault(); window.WB.closeDrawer(); return }
    }

    if (S.approval !== null && !isModalOpen() && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (e.key === 'y' || e.key === 'Y') { e.preventDefault(); settleApproval(true); return }
      if (e.key === 'n' || e.key === 'N') { e.preventDefault(); settleApproval(false); return }
    }

    if (e.key === 'F5') {
      e.preventDefault()
      void panels.refresh()
      return
    }

    if (e.ctrlKey && e.shiftKey && (e.key === 'p' || e.key === 'P')) {
      e.preventDefault()
      void switchPersona(S.view === 'voidia' ? 'priestess' : 'voidia')
      return
    }

    if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key === '\\') {
      if (S.view === 'voidia') { e.preventDefault(); toggleFocusChat() }
      return
    }

    if (e.ctrlKey && !e.altKey && !e.shiftKey && ((e.key >= '1' && e.key <= '9') || e.key === '0')) {
      const ids = panels.navIds()
      const idx = e.key === '0' ? 9 : Number(e.key) - 1
      if (ids[idx]) { e.preventDefault(); panels.open(ids[idx]) }
    }
  })

  // ---------------------------------------------------------------- 启动

  panels.init()
  autosize()
  window.voidia.ready()
})()
