/**
 * VOIDIA 构成主义物理交互动效引擎（零侵入增强，不改动任何业务协议与事件流）：
 * 1. 背景几何阻尼视差（鼠标移动时红圆环/红楔轻柔反向位移）
 * 2. 12 栏非对称网格自动配比（7:5 / 5:7 交错）+ 切页阶梯入场（Stagger Reveal）
 * 3. 主按钮/导航/发送键点击几何圆环脉冲（尊重 prefers-reduced-motion）
 */
'use strict'

;(() => {
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false

  // ---------------------------------------------------------------- 1. 12 栏非对称配比 + 交错入场
  const panelEl = document.getElementById('panel')

  function decoratePanel() {
    if (!panelEl) return
    // 给 .ov-grid 里的非通栏卡片按行分配 7:5 / 5:7 交错跨度，保证每行满 12 栏
    const grid = panelEl.querySelector('.ov-grid')
    if (grid) {
      const normals = [...grid.children].filter(
        (el) => el.classList.contains('card') && !el.classList.contains('span-2'),
      )
      normals.forEach((el, idx) => {
        const row = Math.floor(idx / 2)
        const col = idx % 2
        // 若最后一个落单，自动铺满整行
        if (idx === normals.length - 1 && col === 0) {
          el.classList.add('span-2')
          el.removeAttribute('data-span')
          return
        }
        const span = (row % 2 === 0) ? (col === 0 ? '7' : '5') : (col === 0 ? '5' : '7')
        el.setAttribute('data-span', span)
      })
    }

    if (reduced) return
    const items = panelEl.querySelectorAll('.ov-grid > .card, .card-stack > .card, .rows > .row-card, .plist > .pitem, .gauge-grid > .gauge')
    let i = 0
    for (const el of items) {
      if (el.dataset.staggered === '1') continue
      el.dataset.staggered = '1'
      el.style.setProperty('--stagger-i', String(Math.min(i, 8)))
      el.classList.add('stagger-in')
      i += 1
    }
  }

  if (panelEl) {
    decoratePanel()
    const obs = new MutationObserver(() => decoratePanel())
    obs.observe(panelEl, { childList: true, subtree: false })
  }

  if (reduced) return

  // ---------------------------------------------------------------- 2. 背景几何阻尼视差
  let targetX = 0
  let targetY = 0
  let curX = 0
  let curY = 0
  let ticking = false

  function stepParallax() {
    curX += (targetX - curX) * 0.09
    curY += (targetY - curY) * 0.09
    document.documentElement.style.setProperty('--px', `${curX.toFixed(2)}px`)
    document.documentElement.style.setProperty('--py', `${curY.toFixed(2)}px`)
    if (Math.abs(targetX - curX) > 0.08 || Math.abs(targetY - curY) > 0.08) {
      requestAnimationFrame(stepParallax)
    } else {
      ticking = false
    }
  }

  window.addEventListener('pointermove', (e) => {
    const nx = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2
    const ny = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2
    targetX = nx * 14
    targetY = ny * 12
    if (!ticking) {
      ticking = true
      requestAnimationFrame(stepParallax)
    }
  }, { passive: true })

  // ---------------------------------------------------------------- 3. 点击构成主义扩张几何圆环
  document.addEventListener('pointerdown', (e) => {
    const target = e.target instanceof Element
      ? e.target.closest('.btn.primary, .rail-item, .send, .ov-tile, .persona button')
      : null
    if (!target) return
    const ring = document.createElement('i')
    ring.className = 'geo-burst'
    ring.style.left = `${e.clientX}px`
    ring.style.top = `${e.clientY}px`
    document.body.appendChild(ring)
    ring.addEventListener('animationend', () => ring.remove(), { once: true })
  }, { passive: true })
})()
