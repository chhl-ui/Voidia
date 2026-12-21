/**
 * 玻璃盒工作台 · 开场动画（神经校准与玻璃舱门启动序列）。
 *
 * 组成部分：
 * 1. #boot-fx Canvas：双层旋转几何环、十字准星刻度、微光粒子矩阵与扫描脉冲波；
 * 2. #boot-word Cipher Scramble：十六进制与符号矩阵逐位解码锁定 Voidia；
 * 3. 四步自检序列与真实所有者通道（link）联动，就绪后开启舱门并释放 Canvas 资源。
 */
'use strict'

;(() => {
  const { $, h, REDUCED, S } = window.WB

  const bootEl = $('boot')
  const canvas = $('boot-fx')
  const wordEl = $('boot-word')
  const logEl = $('boot-log')
  const barEl = $('boot-bar')
  const pctEl = $('boot-pct')

  const BOOT_STEPS = [
    '挂载受保护核心只读视图',
    '校准双回路主动性与沉默预算',
    '同步任务账本与长期记忆索引',
    '接入所有者命名管道',
  ]

  let bootDone = false
  let waitRow = null
  let pct = 0
  let rafId = 0
  let stepIdx = 0

  function setPct(v) {
    pct = Math.max(pct, Math.min(100, v))
    bootEl.style.setProperty('--pct', `${pct}%`)
    if (barEl) barEl.style.width = `${pct}%`
    if (pctEl) pctEl.textContent = String(Math.round(pct)).padStart(2, '0')
  }

  function addStep(text, cls = '') {
    const li = h(`li${cls ? `.${cls}` : ''}`, h('i.b-dot'), h('span', text))
    logEl.append(li)
    return li
  }

  // ---------------------------------------------------------------- Canvas 精密几何与粒子矩阵

  const PARTICLES = Array.from({ length: 42 }, (_, i) => ({
    x: ((i * 73) % 100) / 100,
    y: ((i * 37 + 19) % 100) / 100,
    vx: (((i % 7) - 3) * 0.00018) || 0.00012,
    vy: ((((i * 3) % 7) - 3) * 0.00014) || -0.0001,
    r: 1 + (i % 3) * 0.6,
    a: 0.18 + (i % 5) * 0.11,
  }))

  let pulseR = 0
  const startMs = performance.now()

  function resizeCanvas() {
    if (!canvas) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.max(1, Math.floor(window.innerWidth * dpr))
    canvas.height = Math.max(1, Math.floor(window.innerHeight * dpr))
  }

  function drawFrame(now) {
    if (!canvas || bootDone) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const w = canvas.width
    const hPx = canvas.height
    const cx = w * 0.5
    const cy = hPx * 0.5
    const minDim = Math.min(w, hPx)
    const t = (now - startMs) * 0.001

    ctx.clearRect(0, 0, w, hPx)

    // 构成主义几何底图：非对称红黑斜切楔形 + 瑞士标尺十字与粗线圆环（零模糊）
    const isDark = document.body.dataset.view === 'priestess'
    const ink = isDark ? 'rgba(243, 237, 226, 0.22)' : 'rgba(17, 17, 17, 0.16)'
    const inkStrong = isDark ? 'rgba(243, 237, 226, 0.55)' : 'rgba(17, 17, 17, 0.65)'
    const red = isDark ? '#D93829' : '#D92B2B'
    const redSoft = isDark ? 'rgba(217, 56, 41, 0.14)' : 'rgba(217, 43, 43, 0.10)'

    // 右上至左下构成主义红色斜切几何带
    ctx.save()
    ctx.fillStyle = redSoft
    ctx.beginPath()
    ctx.moveTo(w * 0.72, 0)
    ctx.lineTo(w * 0.86, 0)
    ctx.lineTo(w * 0.28, hPx)
    ctx.lineTo(w * 0.14, hPx)
    ctx.closePath()
    ctx.fill()
    ctx.restore()

    // 脉冲扩展硬边方框
    pulseR = REDUCED ? minDim * 0.30 : ((t * 120 * dpr) % (minDim * 0.58))
    const pulseAlpha = Math.max(0, 0.28 * (1 - pulseR / (minDim * 0.58)))
    ctx.strokeStyle = isDark ? `rgba(217, 56, 41, ${pulseAlpha})` : `rgba(217, 43, 43, ${pulseAlpha})`
    ctx.lineWidth = 1.5 * dpr
    ctx.strokeRect(cx - pulseR, cy - pulseR, pulseR * 2, pulseR * 2)

    // 双层瑞士标尺旋转环 + 构成主义红点
    const rOuter = minDim * 0.36
    const rInner = minDim * 0.26
    ctx.save()
    ctx.translate(cx, cy)

    ctx.save()
    ctx.rotate(t * 0.16)
    ctx.strokeStyle = ink
    ctx.lineWidth = 1.4 * dpr
    ctx.beginPath()
    ctx.arc(0, 0, rOuter, 0, Math.PI * 2)
    ctx.stroke()
    for (let k = 0; k < 24; k++) {
      const ang = (k / 24) * Math.PI * 2
      const tick = k % 6 === 0 ? 14 * dpr : 5 * dpr
      ctx.strokeStyle = k % 6 === 0 ? red : inkStrong
      ctx.lineWidth = (k % 6 === 0 ? 2.2 : 1.1) * dpr
      ctx.beginPath()
      ctx.moveTo(Math.cos(ang) * (rOuter - tick), Math.sin(ang) * (rOuter - tick))
      ctx.lineTo(Math.cos(ang) * (rOuter + 2 * dpr), Math.sin(ang) * (rOuter + 2 * dpr))
      ctx.stroke()
    }
    ctx.restore()

    ctx.save()
    ctx.rotate(-t * 0.24)
    ctx.strokeStyle = red
    ctx.lineWidth = 2 * dpr
    ctx.setLineDash([36 * dpr, 18 * dpr, 8 * dpr, 18 * dpr])
    ctx.beginPath()
    ctx.arc(0, 0, rInner, 0, Math.PI * 2)
    ctx.stroke()
    ctx.setLineDash([])
    // 构成主义轨道实心红方标
    ctx.fillStyle = red
    ctx.fillRect(rInner - 4 * dpr, -4 * dpr, 8 * dpr, 8 * dpr)
    ctx.restore()

    // 十字基准延伸线
    ctx.strokeStyle = ink
    ctx.lineWidth = 1 * dpr
    const span = minDim * 0.48
    const gap = minDim * 0.18
    ctx.beginPath()
    ctx.moveTo(-span, 0); ctx.lineTo(-gap, 0)
    ctx.moveTo(gap, 0); ctx.lineTo(span, 0)
    ctx.moveTo(0, -span); ctx.lineTo(0, -gap)
    ctx.moveTo(0, gap); ctx.lineTo(0, span)
    ctx.stroke()

    ctx.restore()

    if (!REDUCED) rafId = requestAnimationFrame(drawFrame)
  }

  resizeCanvas()
  window.addEventListener('resize', resizeCanvas)
  if (!REDUCED) rafId = requestAnimationFrame(drawFrame)
  else drawFrame(startMs)

  // ---------------------------------------------------------------- 字符矩阵解码 (Cipher Scramble)

  const FINAL_WORD = wordEl?.dataset.final || 'Voidia'
  const GLYPHS = '0123456789ABCDEF#/%*+<>'

  function runScramble() {
    if (!wordEl) return
    if (REDUCED) {
      wordEl.textContent = FINAL_WORD
      wordEl.classList.add('locked')
      return
    }
    let frame = 0
    const totalFrames = 26
    const timer = setInterval(() => {
      if (bootDone) { clearInterval(timer); return }
      frame += 1
      const lockedCount = Math.floor((frame / totalFrames) * FINAL_WORD.length)
      let out = ''
      for (let i = 0; i < FINAL_WORD.length; i++) {
        if (i < lockedCount) out += FINAL_WORD[i]
        else out += GLYPHS[Math.floor(Math.random() * GLYPHS.length)]
      }
      wordEl.textContent = out
      if (frame >= totalFrames) {
        clearInterval(timer)
        wordEl.textContent = FINAL_WORD
        wordEl.classList.add('locked')
      }
    }, 36)
  }
  runScramble()

  // ---------------------------------------------------------------- 四步自检推进

  async function runBootSteps() {
    const targets = [28, 58, 88]
    for (let i = 0; i < BOOT_STEPS.length; i++) {
      if (bootDone) return
      stepIdx = i
      const row = addStep(BOOT_STEPS[i], 'busy')
      if (i === BOOT_STEPS.length - 1) {
        waitRow = row
        if (S.link === 'up') {
          onLink({ state: 'up' })
        }
        break
      }
      setPct(targets[i])
      await new Promise((r) => setTimeout(r, REDUCED ? 0 : 180))
      if (bootDone) return
      row.className = 'ok'
    }
    bootEl.classList.add('waiting')
  }
  void runBootSteps()

  // ---------------------------------------------------------------- 真实链路联动 & 舱门开启

  let readyTriggered = false
  function finishBoot() {
    if (bootDone) return
    bootDone = true
    cancelAnimationFrame(rafId)
    window.removeEventListener('resize', resizeCanvas)
    document.body.removeAttribute('data-booting')
    setTimeout(() => {
      bootEl?.remove()
      $('input')?.focus()
    }, REDUCED ? 0 : 780)
    setTimeout(() => {
      document.body.dataset.settled = ''
    }, REDUCED ? 0 : 1200)
  }

  function onLink(push) {
    if (bootDone) return
    if (push.state === 'up') {
      if (readyTriggered) return
      readyTriggered = true
      if (waitRow !== null) {
        waitRow.className = 'ok'
        waitRow.querySelector('span').textContent = BOOT_STEPS.at(-1)
      }
      setPct(100)
      addStep('玻璃盒工作台已就绪', 'ok final')
      bootEl.classList.add('ready')
      setTimeout(finishBoot, REDUCED ? 0 : 750)
      return
    }

    if (push.state === 'retry') {
      const msg = `连接待命（${push.message} · ${Math.round((push.delayMs ?? 1000) / 1000)}s 后第 ${(push.attempt ?? 0) + 1} 次重试）`
      if (waitRow !== null) {
        waitRow.className = 'err'
        waitRow.querySelector('span').textContent = msg
      } else {
        waitRow = addStep(msg, 'err')
      }
      if ((push.attempt ?? 0) >= 2) finishBoot()
      return
    }

    if (push.state === 'busy') {
      const msg = push.message || '服务端已被其他客户端占用'
      if (waitRow !== null) {
        waitRow.className = 'err'
        waitRow.querySelector('span').textContent = msg
      } else {
        addStep(msg, 'err')
      }
      finishBoot()
    }
  }

  bootEl?.addEventListener('click', finishBoot)

  window.WB.boot = {
    onLink,
    finish: finishBoot,
    isDone: () => bootDone,
    step: () => stepIdx,
  }
})()
