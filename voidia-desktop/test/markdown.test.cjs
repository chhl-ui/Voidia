/**
 * voidia-desktop 富文本 Markdown / 代码高亮 / MathML 渲染器单测。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { renderMarkdown, renderInline, texToMathML } = require('../renderer/workbench/markdown.js')

test('MD1 GFM 表格：表头对齐、单元格行内代码含竖线不裂列', () => {
  const md = [
    '| 模块 | 命令 | 状态 |',
    '| :--- | :---: | ---: |',
    '| **Word** | `a | b` | ✅ |',
    '| Excel | `openpyxl` | 100% |',
  ].join('\n')
  const html = renderMarkdown(md)
  assert.match(html, /<div class="md-table-wrap"><table class="md-table">/)
  assert.match(html, /<th style="text-align:left">模块<\/th>/)
  assert.match(html, /<th style="text-align:center">命令<\/th>/)
  assert.match(html, /<th style="text-align:right">状态<\/th>/)
  assert.match(html, /<strong>Word<\/strong>/)
  assert.match(html, /<code>a \| b<\/code>/)
})

test('MD2 代码块：语言徽标、复制按钮、语法高亮与流式未闭合兜底', () => {
  const closed = '```python\n# 注释\ndef solve(x):\n    return "ok", 42\n```'
  const html = renderMarkdown(closed)
  assert.match(html, /<span class="md-code-lang">PYTHON<\/span>/)
  assert.match(html, /data-copy-code/)
  assert.match(html, /<span class="tok-cmt"># 注释<\/span>/)
  assert.match(html, /<span class="tok-kw">def<\/span>/)
  assert.match(html, /<span class="tok-fn">solve<\/span>/)
  assert.match(html, /<span class="tok-str">&quot;ok&quot;<\/span>/)
  assert.match(html, /<span class="tok-num">42<\/span>/)

  const streaming = '```pwsh\n$x = 123'
  const sHtml = renderMarkdown(streaming)
  assert.match(sHtml, /<span class="md-code-lang">PWSH<\/span>/)
  assert.match(sHtml, /<span class="tok-var">\$x<\/span>/)
})

test('MD3 原生 MathML 数学公式渲染 & 美元金额不误判为公式', () => {
  const optics = '高斯公式：\n\n$$\n\\frac{n\'}{l\'} - \\frac{n}{l} = \\frac{n\' - n}{r}\n$$\n\n折射定律 $n \\sin\\theta = n\' \\sin\\theta\'$。'
  const html = renderMarkdown(optics)
  assert.match(html, /<div class="md-math-block"><math[^>]+display="block"/)
  assert.match(html, /<mfrac>/)
  assert.match(html, /<span class="md-math-inline"><math[^>]+display="inline"/)
  assert.match(html, /<mi>θ<\/mi>/)

  // 金额不应误判为数学公式
  const money = renderInline('本月剩余 $4.94/$5.00，今日支出 $0.12，上限 $10。')
  assert.doesNotMatch(money, /<math/)
  assert.match(money, /\$4\.94\/\$5\.00/)

  const ml = texToMathML('\\sqrt{x^2 + y^2}', false)
  assert.match(ml, /<msqrt>/)
  assert.match(ml, /<msup>/)
})

test('MD4 行内代码保护：代码中的 * 与 _ 不被强调语法破坏', () => {
  const html = renderInline('文件 `*.docx` 与 `__init__.py` 以及 **正常粗体** 和 *斜体* 和 ~~删除~~')
  assert.match(html, /<code>\*\.docx<\/code>/)
  assert.match(html, /<code>__init__\.py<\/code>/)
  assert.match(html, /<strong>正常粗体<\/strong>/)
  assert.match(html, /<em>斜体<\/em>/)
  assert.match(html, /<del>删除<\/del>/)
})

test('MD5 标题层级、分隔线、引用块、嵌套列表与任务清单', () => {
  const md = [
    '# 一级标题',
    '## 二级标题',
    '### 三级标题',
    '---',
    '> 引用中的 **加粗**',
    '',
    '- [x] 已完成项',
    '- [ ] 待办项',
    '  - 子项 A',
    '  - 子项 B',
  ].join('\n')
  const html = renderMarkdown(md)
  assert.match(html, /class="md-h1"/)
  assert.match(html, /class="md-h2"/)
  assert.match(html, /class="md-h3"/)
  assert.match(html, /<hr class="md-hr">/)
  assert.match(html, /<blockquote><p>引用中的 <strong>加粗<\/strong><\/p><\/blockquote>/)
  assert.match(html, /class="md-task md-task-done"/)
  assert.match(html, /<ul><li class="md-task md-task-done">[\s\S]*<ul><li>子项 A<\/li><li>子项 B<\/li><\/ul>/)
})

test('MD6 XSS 防护：原始 HTML 转义且拦截危险协议链接', () => {
  const xss = '<script>alert(1)</script> <img src=x onerror=alert(2)> [点我](javascript:alert(3)) [正常](https://example.com/a?x=1&y=2)'
  const html = renderMarkdown(xss)
  assert.doesNotMatch(html, /<script>/i)
  assert.doesNotMatch(html, /<img /i)
  assert.doesNotMatch(html, /href="javascript:/i)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(html, /<a class="md-link" href="https:\/\/example\.com\/a\?x=1&amp;y=2"/)
})
