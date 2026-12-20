/**
 * RhineLabUI ⇄ VOIDIA 桥接。
 *
 * 在 RhineLabUI 的详情页里：
 *   - 「EXPORT ↓」(.export-button) → 进入该档案对应的 VOIDIA 会话（/switch）
 *   - 「SAVE ARCHIVE」([data-action="bookmark"]) → 收藏该会话
 *
 * 档案与真实会话的对应关系由 content/archives.json 决定：每条的 en 字段就是
 * sessionId（详情页把它渲染进 <h2>），所以这里从 DOM 读即可，不需要再查表。
 */
;(() => {
  'use strict'

  const SESSION_RE = /^voidia-(serve|chat)-[\w-]+$/

  const currentArchive = () => {
    const h2 = document.querySelector('#detail-content h2, .detail-content h2')
    const raw = h2 ? h2.textContent.trim() : ''
    // 详情页 <h2> 渲染的是 archives.json 的 en 字段 = sessionId；
    // .detail-title-cn 是中文标题（档案标题），带过去让对方知道在聊什么。
    const titleEl = document.querySelector('#detail-content .detail-title-cn, .detail-content .detail-title-cn')
    // .detail-title-cn 的结构是「标题 + <span>分类</span>」，只取首个文本节点，别把分类拼进来
    const rawTitle = titleEl?.firstChild?.textContent ?? titleEl?.textContent ?? ''
    const title = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 60)
    return { sessionId: SESSION_RE.test(raw) ? raw : '', title }
  }

  const post = (type, payload = {}) => {
    try {
      window.parent.postMessage({ source: 'rhinelab', type, ...payload }, '*')
    } catch {
      /* 不在 iframe 里时静默忽略 */
    }
  }

  document.addEventListener(
    'click',
    (e) => {
      const target = e.target
      if (!(target instanceof Element)) return

      // 下载按钮 → 进入会话
      const exportBtn = target.closest('.export-button')
      if (exportBtn) {
        const { sessionId, title } = currentArchive()
        if (sessionId !== '') {
          e.preventDefault()
          e.stopPropagation()
          post('enter-session', { sessionId, title })
        }
        // 空位档案：保持原生下载行为，不拦
        return
      }

      // 收藏按钮 → 收藏会话（视觉仍由 RhineLabUI 自己处理，这里只上报）
      const bookmark = target.closest('[data-action="bookmark"]')
      if (bookmark) {
        const { sessionId } = currentArchive()
        if (sessionId !== '') post('bookmark-session', { sessionId })
      }
    },
    true, // 捕获阶段：先于 RhineLabUI 自己的处理器
  )
})()
