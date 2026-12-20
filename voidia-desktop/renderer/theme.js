/**
 * 主题装载：在 <head> 里同步执行，避免无样式闪烁。
 * 主题名来自主进程 loadFile 的 query（main.cjs 读 --theme= / VOIDIA_THEME），只认白名单。
 * 每个主题是 themes/<名>.css 一个完整样式表，主题之间不共享视觉规则。
 */
'use strict'

;(() => {
  const THEMES = ['arknights', 'endfield', 'rhinelab']
  const asked = new URLSearchParams(location.search).get('theme')
  const theme = THEMES.includes(asked) ? asked : THEMES[0]
  document.documentElement.dataset.theme = theme
  document.getElementById('theme-css').href = `themes/${theme}.css`

  // 主题文案：index.html 里的默认文案是明日方舟主题的；其他主题只替换世界观相关的几处，
  // 由 renderer.js 启动时套用（text：选择器 → 文本；bootLines：开机自检三行）。
  const COPY = {
    endfield: {
      text: {
        '.crumb': '终末地工业 / 协议终端',
        '.scene-word': 'VOIDIA // ENDFIELD',
        '#boot-start b': '进入终端',
        '#boot-start small': 'ENTER',
      },
      bootLines: ['读取终端配置', '校验所有者通道', '接入 VOIDIA 服务端'],
    },
  }
  window.VOIDIA_COPY = COPY[theme] ?? null

  // rhinelab 是嵌入型主题：界面由 themes/rhinelab/ 里的 RhineLabUI 应用提供，
  // 本仓不重画它的任何视觉。原生终端层由 themes/rhinelab.css 隐藏。
  if (theme === 'rhinelab') {
    const mount = () => {
      if (document.getElementById('rhinelab-frame')) return
      const f = document.createElement('iframe')
      f.id = 'rhinelab-frame'
      f.src = 'themes/rhinelab/index.html'
      f.title = 'RhineLabUI'
      f.setAttribute('allow', 'fullscreen')
      document.body.append(f)
    }
    if (document.readyState === 'loading') addEventListener('DOMContentLoaded', mount)
    else mount()

    // 接收 iframe 里 rhinelab-bridge.js 的消息：
    // EXPORT ↓ → 以该档案为主题向 VOIDIA 发一条开场消息（开新会话；VOIDIA 的 /switch
    //            只能切进程内的 live 会话，历史会话在 DSH 门面上没有运行时 resume 入口）
    // 收藏 → VOIDIA 没有收藏表，先落在本机 localStorage，仅作展示
    addEventListener('message', (e) => {
      const d = e.data
      if (!d || d.source !== 'rhinelab') return
      if (d.type === 'enter-session' && typeof d.sessionId === 'string' && d.sessionId !== '') {
        const title = typeof d.title === 'string' && d.title !== '' ? d.title : d.sessionId
        window.voidia?.send(`我们从档案「${title}」继续。（原会话 ${d.sessionId}）`)
      } else if (d.type === 'bookmark-session' && typeof d.sessionId === 'string') {
        try {
          const KEY = 'voidia.rhinelab.bookmarks'
          const list = JSON.parse(localStorage.getItem(KEY) || '[]')
          if (!list.includes(d.sessionId)) list.push(d.sessionId)
          localStorage.setItem(KEY, JSON.stringify(list))
        } catch {
          /* localStorage 不可用时忽略 */
        }
      }
    })
  }
})()
