/**
 * Voidia 零依赖富文本 Markdown / 代码高亮 / 原生 MathML 渲染器。
 *
 * 兼容：
 * - Electron 渲染进程（挂载 `window.VoidiaMarkdown`）
 * - Node CommonJS 单元测试（`module.exports`）
 *
 * 安全纪律：
 * - 不透传任何原始 HTML，全部原文经 `esc()` 转义后只产出固定白名单标签；
 * - 链接仅允许 `http://` / `https://` / `mailto:` 协议；
 * - 流式半成品（未闭合围栏代码、未闭合 $$ 公式、半截表格）平滑兜底不闪烁。
 */
'use strict'

;((root) => {
  const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => HTML_ESC[ch])

  // ================================================================ 轻量代码语法高亮

  const LANG_ALIAS = {
    py: 'python', python: 'python', python3: 'python',
    js: 'js', javascript: 'js', mjs: 'js', cjs: 'js', jsx: 'js',
    ts: 'ts', typescript: 'ts', tsx: 'ts',
    ps1: 'pwsh', pwsh: 'pwsh', powershell: 'pwsh',
    sh: 'bash', bash: 'bash', zsh: 'bash', shell: 'bash', cmd: 'bash', bat: 'bash',
    json: 'json', jsonc: 'json',
    sql: 'sql', sqlite: 'sql',
    css: 'css', scss: 'css',
    html: 'html', xml: 'html', svg: 'html',
    yml: 'yaml', yaml: 'yaml',
  }

  const KW_SETS = {
    python: new Set([
      'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
      'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
      'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
      'True', 'try', 'while', 'with', 'yield', 'match', 'case', 'self',
    ]),
    js: new Set([
      'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
      'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for',
      'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of',
      'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
      'undefined', 'var', 'void', 'while', 'with', 'yield',
    ]),
    ts: new Set([
      'abstract', 'any', 'as', 'async', 'await', 'boolean', 'break', 'case', 'catch', 'class',
      'const', 'continue', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export',
      'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'implements', 'import',
      'in', 'infer', 'instanceof', 'interface', 'is', 'keyof', 'let', 'module', 'namespace',
      'never', 'new', 'null', 'number', 'object', 'of', 'override', 'private', 'protected',
      'public', 'readonly', 'return', 'satisfies', 'static', 'string', 'super', 'switch',
      'symbol', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'unknown',
      'var', 'void', 'while', 'yield',
    ]),
    pwsh: new Set([
      'begin', 'break', 'catch', 'class', 'continue', 'data', 'do', 'dynamicparam', 'else',
      'elseif', 'end', 'enum', 'exit', 'filter', 'finally', 'for', 'foreach', 'from',
      'function', 'if', 'in', 'param', 'process', 'return', 'switch', 'throw', 'trap', 'try',
      'until', 'using', 'while', 'true', 'false', 'null',
    ]),
    bash: new Set([
      'case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if',
      'in', 'local', 'readonly', 'return', 'select', 'set', 'then', 'until', 'while', 'echo',
      'cd', 'rm', 'cp', 'mv', 'mkdir', 'grep', 'sed', 'awk', 'curl', 'git', 'npm', 'node',
    ]),
    sql: new Set([
      'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'outer', 'on', 'group',
      'by', 'order', 'asc', 'desc', 'limit', 'offset', 'insert', 'into', 'values', 'update',
      'set', 'delete', 'create', 'table', 'index', 'drop', 'alter', 'and', 'or', 'not', 'in',
      'is', 'null', 'as', 'distinct', 'count', 'sum', 'avg', 'min', 'max', 'case', 'when',
      'then', 'else', 'end', 'having', 'union', 'all', 'exists', 'like', 'pragma',
    ]),
  }

  function highlightCode(code, rawLang) {
    const lang = LANG_ALIAS[(rawLang || '').toLowerCase()] || ''
    if (!lang) return esc(code)

    if (lang === 'json') {
      return esc(code).replace(
        /(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g,
        (m, str, colon, lit, num) => {
          if (str !== undefined) return colon ? `<span class="tok-key">${str}</span>${colon}` : `<span class="tok-str">${str}</span>`
          if (lit !== undefined) return `<span class="tok-kw">${lit}</span>`
          if (num !== undefined) return `<span class="tok-num">${num}</span>`
          return m
        },
      )
    }

    if (lang === 'html') {
      return esc(code).replace(
        /(&lt;!--[\s\S]*?--&gt;)|(&lt;\/?[a-zA-Z][\w:-]*)|(\/?&gt;)|(\s[a-zA-Z_:][\w:.-]*)(=)|(&quot;[^&]*?&quot;|&#39;[^&]*?&#39;)/g,
        (m, cmt, tag, close, attr, eq, str) => {
          if (cmt) return `<span class="tok-cmt">${cmt}</span>`
          if (tag) return `<span class="tok-kw">${tag}</span>`
          if (close) return `<span class="tok-kw">${close}</span>`
          if (attr) return `<span class="tok-key">${attr}</span>${eq}`
          if (str) return `<span class="tok-str">${str}</span>`
          return m
        },
      )
    }

    if (lang === 'yaml') {
      return code.split('\n').map((line) => {
        const cmtIdx = line.search(/(?:^|\s)#/)
        const main = cmtIdx >= 0 ? line.slice(0, cmtIdx) : line
        const cmt = cmtIdx >= 0 ? line.slice(cmtIdx) : ''
        const m = main.match(/^(\s*-?\s*)([\w.-]+)(\s*:\s*)(.*)$/)
        let out
        if (m) {
          const val = m[4]
          let vHtml = esc(val)
          if (/^(true|false|null|~)$/i.test(val.trim())) vHtml = `<span class="tok-kw">${vHtml}</span>`
          else if (/^-?\d+(?:\.\d+)?$/.test(val.trim())) vHtml = `<span class="tok-num">${vHtml}</span>`
          else if (/^(['"]).*\1$/.test(val.trim())) vHtml = `<span class="tok-str">${vHtml}</span>`
          out = `${esc(m[1])}<span class="tok-key">${esc(m[2])}</span>${esc(m[3])}${vHtml}`
        } else {
          out = esc(main)
        }
        return cmt ? `${out}<span class="tok-cmt">${esc(cmt)}</span>` : out
      }).join('\n')
    }

    const kws = KW_SETS[lang]
    if (!kws) return esc(code)

    const hashComment = lang === 'python' || lang === 'pwsh' || lang === 'bash'
    const slashComment = lang === 'js' || lang === 'ts'
    const dashComment = lang === 'sql'
    const caseInsensitive = lang === 'sql' || lang === 'pwsh'

    let i = 0
    const n = code.length
    const out = []
    while (i < n) {
      const ch = code[i]
      // Line comments
      if ((hashComment && ch === '#') || (slashComment && ch === '/' && code[i + 1] === '/') || (dashComment && ch === '-' && code[i + 1] === '-')) {
        let j = i
        while (j < n && code[j] !== '\n') j++
        out.push(`<span class="tok-cmt">${esc(code.slice(i, j))}</span>`)
        i = j
        continue
      }
      // Block comments
      if ((slashComment || dashComment) && ch === '/' && code[i + 1] === '*') {
        let j = i + 2
        while (j < n - 1 && !(code[j] === '*' && code[j + 1] === '/')) j++
        j = Math.min(n, j + 2)
        out.push(`<span class="tok-cmt">${esc(code.slice(i, j))}</span>`)
        i = j
        continue
      }
      // Strings (including triple quotes in python)
      if (ch === '"' || ch === "'" || (slashComment && ch === '`')) {
        const triple = lang === 'python' && code.slice(i, i + 3) === ch.repeat(3)
        let j = i + (triple ? 3 : 1)
        while (j < n) {
          if (triple) {
            if (code.slice(j, j + 3) === ch.repeat(3)) { j += 3; break }
            j++
          } else {
            if (code[j] === '\\' && j + 1 < n) { j += 2; continue }
            if (code[j] === ch) { j++; break }
            if (ch !== '`' && code[j] === '\n') break
            j++
          }
        }
        out.push(`<span class="tok-str">${esc(code.slice(i, j))}</span>`)
        i = j
        continue
      }
      // PowerShell / Bash variables
      if ((lang === 'pwsh' || lang === 'bash') && ch === '$' && /[a-zA-Z_{?]/.test(code[i + 1] || '')) {
        let j = i + 1
        while (j < n && /[\w:{}]/.test(code[j])) j++
        out.push(`<span class="tok-var">${esc(code.slice(i, j))}</span>`)
        i = j
        continue
      }
      // Numbers
      if (/[0-9]/.test(ch) && (i === 0 || !/[\w$]/.test(code[i - 1]))) {
        let j = i
        if (ch === '0' && (code[j + 1] === 'x' || code[j + 1] === 'X')) {
          j += 2
          while (j < n && /[0-9a-fA-F_]/.test(code[j])) j++
        } else {
          while (j < n && /[0-9._eE+-]/.test(code[j])) {
            if ((code[j] === '+' || code[j] === '-') && code[j - 1] !== 'e' && code[j - 1] !== 'E') break
            j++
          }
        }
        out.push(`<span class="tok-num">${esc(code.slice(i, j))}</span>`)
        i = j
        continue
      }
      // Identifiers & keywords
      if (/[a-zA-Z_]/.test(ch)) {
        let j = i + 1
        while (j < n && /[\w]/.test(code[j])) j++
        const word = code.slice(i, j)
        const probe = caseInsensitive ? word.toLowerCase() : word
        if (kws.has(probe)) {
          out.push(`<span class="tok-kw">${esc(word)}</span>`)
        } else if (code[j] === '(') {
          out.push(`<span class="tok-fn">${esc(word)}</span>`)
        } else {
          out.push(esc(word))
        }
        i = j
        continue
      }
      out.push(esc(ch))
      i++
    }
    return out.join('')
  }

  // ================================================================ TeX → 原生 MathML

  const TEX_SYMBOLS = {
    // 希腊字母（小写）
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
    zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
    lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ',
    rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
    phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    // 希腊字母（大写）
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
    Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
    // 运算符与关系符
    times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', ast: '∗', star: '⋆',
    circ: '∘', bullet: '•', oplus: '⊕', otimes: '⊗',
    le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
    approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
    ll: '≪', gg: '≫',
    to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
    Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', mapsto: '↦',
    infty: '∞', partial: '∂', nabla: '∇', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ',
    forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨',
    in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
    cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅',
    perp: '⊥', parallel: '∥', angle: '∠', triangle: '△', degree: '°', prime: '′',
    dots: '…', ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱',
    quad: '\u2001', qquad: '\u2001\u2001', ',': '\u2009', ';': '\u2005', ':': '\u2005', ' ': '\u00A0',
    '{': '{', '}': '}', '%': '%', '&': '&', '_': '_', '#': '#', '$': '$',
    langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋',
    '|': '‖',
  }

  const TEX_BIG_OPS = {
    sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
    bigcup: '⋃', bigcap: '⋂', bigoplus: '⨁', bigotimes: '⨂',
  }

  const TEX_FUNCS = new Set([
    'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
    'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'lim', 'limsup', 'liminf',
    'max', 'min', 'sup', 'inf', 'det', 'dim', 'deg', 'arg', 'gcd', 'mod', 'Pr',
  ])

  const TEX_ACCENTS = {
    hat: '^', widehat: '^', bar: '¯', overline: '¯', vec: '→', tilde: '˜',
    widetilde: '˜', dot: '˙', ddot: '¨',
  }

  function tokenizeTex(src) {
    const tokens = []
    let i = 0
    while (i < src.length) {
      const ch = src[i]
      if (/\s/.test(ch)) { i++; continue }
      if (ch === '\\') {
        if (i + 1 < src.length && /[a-zA-Z]/.test(src[i + 1])) {
          let j = i + 1
          while (j < src.length && /[a-zA-Z]/.test(src[j])) j++
          tokens.push({ t: 'cmd', v: src.slice(i + 1, j) })
          i = j
        } else if (i + 1 < src.length) {
          tokens.push({ t: 'cmd', v: src[i + 1] })
          i += 2
        } else {
          i++
        }
        continue
      }
      if ('{}^_&'.includes(ch)) { tokens.push({ t: ch, v: ch }); i++; continue }
      if (ch === "'") {
        let j = i
        while (j < src.length && src[j] === "'") j++
        tokens.push({ t: 'prime', v: '′'.repeat(j - i) })
        i = j
        continue
      }
      if (/[0-9]/.test(ch)) {
        let j = i
        while (j < src.length && /[0-9.]/.test(src[j])) j++
        tokens.push({ t: 'num', v: src.slice(i, j) })
        i = j
        continue
      }
      if (/[a-zA-Z]/.test(ch)) { tokens.push({ t: 'id', v: ch }); i++; continue }
      tokens.push({ t: 'op', v: ch })
      i++
    }
    return tokens
  }

  function texToMathML(tex, displayBlock) {
    const tokens = tokenizeTex(tex)
    let pos = 0
    const peek = () => tokens[pos]
    const next = () => tokens[pos++]

    function parseGroup() {
      const tok = peek()
      if (!tok) return '<mrow></mrow>'
      if (tok.t === '{') {
        next()
        const inner = parseExpr((t) => t.t === '}')
        if (peek()?.t === '}') next()
        return `<mrow>${inner}</mrow>`
      }
      return parseAtom()
    }

    function readRawTextGroup() {
      const tok = peek()
      if (!tok) return ''
      if (tok.t !== '{') return next().v
      next()
      let depth = 1
      const parts = []
      while (pos < tokens.length && depth > 0) {
        const cur = next()
        if (cur.t === '{') depth++
        else if (cur.t === '}') { depth--; if (depth === 0) break }
        else parts.push(cur.t === 'cmd' ? (TEX_SYMBOLS[cur.v] ?? cur.v) : cur.v)
      }
      return parts.join(' ')
    }

    function parseMatrix(env) {
      const rows = []
      let cells = []
      while (pos < tokens.length) {
        const content = parseExpr((t) =>
          t.t === '&'
          || (t.t === 'cmd' && t.v === '\\')
          || (t.t === 'cmd' && t.v === 'end'),
        )
        cells.push(`<mtd>${content}</mtd>`)
        const stop = peek()
        if (!stop) break
        if (stop.t === '&') { next(); continue }
        if (stop.t === 'cmd' && stop.v === '\\') {
          next()
          rows.push(`<mtr>${cells.join('')}</mtr>`)
          cells = []
          continue
        }
        if (stop.t === 'cmd' && stop.v === 'end') {
          next()
          readRawTextGroup()
          break
        }
      }
      if (cells.length > 0 && !(cells.length === 1 && cells[0] === '<mtd></mtd>')) {
        rows.push(`<mtr>${cells.join('')}</mtr>`)
      }
      const table = `<mtable>${rows.join('')}</mtable>`
      if (env === 'pmatrix') return `<mrow><mo>(</mo>${table}<mo>)</mo></mrow>`
      if (env === 'bmatrix') return `<mrow><mo>[</mo>${table}<mo>]</mo></mrow>`
      if (env === 'Bmatrix') return `<mrow><mo>{</mo>${table}<mo>}</mo></mrow>`
      if (env === 'vmatrix') return `<mrow><mo>|</mo>${table}<mo>|</mo></mrow>`
      if (env === 'cases') return `<mrow><mo>{</mo>${table}</mrow>`
      return table
    }

    function parseAtom() {
      const tok = next()
      if (!tok) return ''
      if (tok.t === '{') {
        const inner = parseExpr((t) => t.t === '}')
        if (peek()?.t === '}') next()
        return `<mrow>${inner}</mrow>`
      }
      if (tok.t === 'num') return `<mn>${esc(tok.v)}</mn>`
      if (tok.t === 'id') return `<mi>${esc(tok.v)}</mi>`
      if (tok.t === 'op') return `<mo>${esc(tok.v)}</mo>`
      if (tok.t === 'prime') return `<mo>${tok.v}</mo>`
      if (tok.t === 'cmd') {
        const c = tok.v
        if (c === 'frac' || c === 'dfrac' || c === 'tfrac') {
          const num = parseGroup()
          const den = parseGroup()
          return `<mfrac>${num}${den}</mfrac>`
        }
        if (c === 'sqrt') {
          if (peek()?.t === 'op' && peek()?.v === '[') {
            next()
            const idx = parseExpr((t) => t.t === 'op' && t.v === ']')
            if (peek()?.t === 'op' && peek()?.v === ']') next()
            const rad = parseGroup()
            return `<mroot>${rad}<mrow>${idx}</mrow></mroot>`
          }
          return `<msqrt>${parseGroup()}</msqrt>`
        }
        if (c === 'text' || c === 'textrm' || c === 'mbox') {
          return `<mtext>${esc(readRawTextGroup())}</mtext>`
        }
        if (c === 'mathrm' || c === 'operatorname') {
          return `<mi mathvariant="normal">${esc(readRawTextGroup())}</mi>`
        }
        if (c === 'mathbf' || c === 'boldsymbol' || c === 'bm') {
          return `<mstyle mathvariant="bold">${parseGroup()}</mstyle>`
        }
        if (c === 'mathbb') {
          return `<mi mathvariant="double-struck">${esc(readRawTextGroup())}</mi>`
        }
        if (c === 'left') {
          const d = next()
          const dStr = !d || d.v === '.' ? '' : (d.t === 'cmd' ? (TEX_SYMBOLS[d.v] ?? d.v) : d.v)
          const inner = parseExpr((t) => t.t === 'cmd' && t.v === 'right')
          let rStr = ''
          if (peek()?.t === 'cmd' && peek()?.v === 'right') {
            next()
            const r = next()
            rStr = !r || r.v === '.' ? '' : (r.t === 'cmd' ? (TEX_SYMBOLS[r.v] ?? r.v) : r.v)
          }
          return `<mrow>${dStr ? `<mo stretchy="true">${esc(dStr)}</mo>` : ''}${inner}${rStr ? `<mo stretchy="true">${esc(rStr)}</mo>` : ''}</mrow>`
        }
        if (c === 'begin') {
          const env = readRawTextGroup().trim()
          return parseMatrix(env)
        }
        if (TEX_ACCENTS[c]) {
          return `<mover accent="true">${parseGroup()}<mo>${TEX_ACCENTS[c]}</mo></mover>`
        }
        if (TEX_BIG_OPS[c]) {
          return `<mo data-big="1">${TEX_BIG_OPS[c]}</mo>`
        }
        if (TEX_FUNCS.has(c)) {
          return `<mi mathvariant="normal">${esc(c)}</mi>`
        }
        if (c === 'displaystyle' || c === 'textstyle' || c === 'limits' || c === 'nolimits') {
          return ''
        }
        if (c === '\\') return '<mspace linebreak="newline"></mspace>'
        if (TEX_SYMBOLS[c] !== undefined) {
          const sym = TEX_SYMBOLS[c]
          const isLetter = /^[α-ωΑ-Ωϵϑϖϱςϕℏℓℜℑ]$/.test(sym)
          return isLetter ? `<mi>${sym}</mi>` : `<mo>${esc(sym)}</mo>`
        }
        return `<mi mathvariant="normal">${esc(c)}</mi>`
      }
      return ''
    }

    function parseTerm() {
      const base = parseAtom()
      if (!base) return ''
      const isBig = base.includes('data-big="1"') || base === '<mi mathvariant="normal">lim</mi>'
      let sub = null
      let sup = null
      while (pos < tokens.length) {
        const tok = peek()
        if (tok.t === 'prime') {
          next()
          sup = sup ? `<mrow>${sup}<mo>${tok.v}</mo></mrow>` : `<mo>${tok.v}</mo>`
        } else if (tok.t === '_' && sub === null) {
          next()
          sub = parseGroup()
        } else if (tok.t === '^' && sup === null) {
          next()
          sup = parseGroup()
        } else {
          break
        }
      }
      if (sub !== null && sup !== null) {
        return isBig && displayBlock
          ? `<munderover>${base}${sub}${sup}</munderover>`
          : `<msubsup>${base}${sub}${sup}</msubsup>`
      }
      if (sub !== null) {
        return isBig && displayBlock ? `<munder>${base}${sub}</munder>` : `<msub>${base}${sub}</msub>`
      }
      if (sup !== null) {
        return isBig && displayBlock ? `<mover>${base}${sup}</mover>` : `<msup>${base}${sup}</msup>`
      }
      return base
    }

    function parseExpr(stopFn) {
      const parts = []
      while (pos < tokens.length) {
        if (stopFn && stopFn(peek())) break
        const t = parseTerm()
        if (t) parts.push(t)
      }
      return parts.join('')
    }

    const inner = parseExpr(null)
    const disp = displayBlock ? 'block' : 'inline'
    return `<math xmlns="http://www.w3.org/1998/Math/MathML" display="${disp}"><mrow>${inner}</mrow></math>`
  }

  function renderMath(tex, displayBlock) {
    const clean = tex.trim()
    if (!clean) return ''
    try {
      const ml = texToMathML(clean, displayBlock)
      return displayBlock
        ? `<div class="md-math-block">${ml}</div>`
        : `<span class="md-math-inline">${ml}</span>`
    } catch {
      return displayBlock
        ? `<div class="md-math-block md-math-fallback"><code>${esc(clean)}</code></div>`
        : `<code class="md-math-fallback">${esc(clean)}</code>`
    }
  }

  // ================================================================ 行内解析

  const SAFE_URL_RE = /^(?:https?:\/\/|mailto:)/i

  /** 过滤常见货币写法（如 `$4.94/$5.00`、`$10`），避免误判为行内公式。 */
  function looksLikeMath(expr) {
    const t = expr.trim()
    if (!t || t.includes('\n')) return false
    if (/^\d[\d,.\s]*(?:[/~\-–—]|(?:USD|RMB|CNY|元))?\s*$/i.test(t)) return false
    if (/^\d+(?:\.\d+)?\s*\/\s*$/.test(t)) return false
    return true
  }

  function renderInline(raw) {
    const slots = []
    const stash = (html) => {
      const idx = slots.length
      slots.push(html)
      return `\u0000S${idx}\u0000`
    }

    // 1. 先保护行内代码（支持单反引号与双反引号）
    let s = raw.replace(/``([^`\n]+?)``|`([^`\n]+?)`/g, (_m, a, b) => {
      const code = a !== undefined ? a.trim() : b
      return stash(`<code>${esc(code)}</code>`)
    })

    // 2. 保护行内公式 \( ... \) 与 $ ... $
    s = s.replace(/\\\((.+?)\\\)/g, (_m, expr) => stash(renderMath(expr, false)))
    s = s.replace(/(^|[^\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g, (m, pre, expr) => {
      if (!looksLikeMath(expr)) return m
      return pre + stash(renderMath(expr, false))
    })

    // 3. 安全转义剩余原文
    s = esc(s)

    // 4. 链接 [label](url)（仅放行白名单协议）
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
      const rawUrl = url.replace(/&amp;/g, '&')
      if (!SAFE_URL_RE.test(rawUrl)) return m
      return stash(`<a class="md-link" href="${esc(rawUrl)}" data-external-url="${esc(rawUrl)}" rel="noopener noreferrer">${label}</a>`)
    })

    // 5. 强调与删除线
    s = s
      .replace(/~~([^~\n]+?)~~/g, '<del>$1</del>')
      .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>')

    // 6. 还原代码 / 公式 / 链接槽位
    return s.replace(/\u0000S(\d+)\u0000/g, (_m, idx) => slots[Number(idx)] ?? '')
  }

  // ================================================================ GFM 表格辅助

  const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/

  function splitTableRow(line) {
    let s = line.trim()
    if (s.startsWith('|')) s = s.slice(1)
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
    const cells = []
    let cur = ''
    let inCode = false
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]
      if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue }
      if (ch === '`') { inCode = !inCode; cur += ch; continue }
      if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue }
      cur += ch
    }
    cells.push(cur.trim())
    return cells
  }

  function parseTableAligns(sepLine) {
    return splitTableRow(sepLine).map((cell) => {
      const l = cell.startsWith(':')
      const r = cell.endsWith(':')
      if (l && r) return 'center'
      if (r) return 'right'
      return 'left'
    })
  }

  function isTableStart(lines, idx) {
    if (idx + 1 >= lines.length) return false
    const head = lines[idx]
    const sep = lines[idx + 1]
    if (!head.includes('|') || !TABLE_SEP_RE.test(sep)) return false
    const hCells = splitTableRow(head)
    const sCells = splitTableRow(sep)
    return hCells.length >= 2 && sCells.length >= 2
  }

  // ================================================================ 块级解析主流程

  const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/
  const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/
  const LIST_RE = /^(\s*)(?:([-*+•])|(\d+)[.)])\s+(.*)$/

  function renderCodeBlock(code, lang) {
    const label = lang ? lang.toUpperCase() : 'CODE'
    const highlighted = highlightCode(code, lang)
    return (
      `<div class="md-code">`
      + `<div class="md-code-head">`
      + `<span class="md-code-lang">${esc(label)}</span>`
      + `<button type="button" class="md-code-copy" data-copy-code title="复制代码">复制</button>`
      + `</div>`
      + `<pre><code>${highlighted}</code></pre>`
      + `</div>`
    )
  }

  function renderBlocks(src) {
    const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n')
    const out = []
    let i = 0

    while (i < lines.length) {
      const line = lines[i]

      // 空行
      if (line.trim() === '') { i++; continue }

      // 围栏代码块（支持未闭合流式兜底）
      const fm = line.match(FENCE_RE)
      if (fm) {
        const fenceChar = fm[1][0]
        const fenceLen = fm[1].length
        const lang = fm[2] || ''
        const buf = []
        i++
        const closeRe = new RegExp(`^\\s*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`)
        while (i < lines.length && !closeRe.test(lines[i])) {
          buf.push(lines[i])
          i++
        }
        if (i < lines.length) i++ // 消费闭合围栏
        out.push(renderCodeBlock(buf.join('\n'), lang))
        continue
      }

      // 块级公式 $$ ... $$ 或 \[ ... \]
      const trimmed = line.trim()
      if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
        const isBracket = trimmed.startsWith('\\[')
        const closeTok = isBracket ? '\\]' : '$$'
        const rest = trimmed.slice(2)
        const sameLineEnd = rest.indexOf(closeTok)
        if (sameLineEnd >= 0) {
          out.push(renderMath(rest.slice(0, sameLineEnd), true))
          i++
          continue
        }
        const buf = rest ? [rest] : []
        i++
        while (i < lines.length) {
          const cur = lines[i]
          const endIdx = cur.indexOf(closeTok)
          if (endIdx >= 0) {
            if (endIdx > 0) buf.push(cur.slice(0, endIdx))
            i++
            break
          }
          buf.push(cur)
          i++
        }
        out.push(renderMath(buf.join('\n'), true))
        continue
      }

      // 水平分隔线
      if (HR_RE.test(line)) {
        out.push('<hr class="md-hr">')
        i++
        continue
      }

      // 标题 # ~ ######
      const hm = line.match(/^(#{1,6})\s+(.*)$/)
      if (hm) {
        const lvl = Math.min(6, hm[1].length)
        const clsLvl = Math.min(4, lvl)
        out.push(`<h${Math.min(6, lvl + 1)} class="md-h${clsLvl}">${renderInline(hm[2].replace(/\s+#+\s*$/, ''))}</h${Math.min(6, lvl + 1)}>`)
        i++
        continue
      }

      // GFM 表格
      if (isTableStart(lines, i)) {
        const headers = splitTableRow(lines[i])
        const aligns = parseTableAligns(lines[i + 1])
        i += 2
        const rows = []
        while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
          if (FENCE_RE.test(lines[i])) break
          rows.push(splitTableRow(lines[i]))
          i++
        }
        const colCount = Math.max(headers.length, aligns.length)
        const ths = Array.from({ length: colCount }, (_, c) => {
          const align = aligns[c] || 'left'
          return `<th style="text-align:${align}">${renderInline(headers[c] ?? '')}</th>`
        }).join('')
        const trs = rows.map((r) => {
          const tds = Array.from({ length: colCount }, (_, c) => {
            const align = aligns[c] || 'left'
            return `<td style="text-align:${align}">${renderInline(r[c] ?? '')}</td>`
          }).join('')
          return `<tr>${tds}</tr>`
        }).join('')
        out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`)
        continue
      }

      // 引用块 >（递归解析内部块级语法）
      if (/^\s*>\s?/.test(line)) {
        const qLines = []
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''))
          i++
        }
        out.push(`<blockquote>${renderBlocks(qLines.join('\n'))}</blockquote>`)
        continue
      }

      // 列表（支持嵌套缩进与 GFM 任务勾选）
      if (LIST_RE.test(line)) {
        const stack = [] // [{ tag: 'ul'|'ol', indent: number }]
        const html = []
        const closeTo = (targetIndent) => {
          while (stack.length > 0 && stack[stack.length - 1].indent > targetIndent) {
            const top = stack.pop()
            html.push(`</li></${top.tag}>`)
          }
        }
        while (i < lines.length) {
          const lm = lines[i].match(LIST_RE)
          if (!lm) break
          const indent = lm[1].replace(/\t/g, '  ').length
          const tag = lm[3] !== undefined ? 'ol' : 'ul'
          let itemText = lm[4]
          let taskAttr = ''
          let taskBox = ''
          let isTask = false
          const tm = itemText.match(/^\[([ xX])\]\s+(.*)$/)
          if (tm && tag === 'ul') {
            isTask = true
            const done = tm[1].toLowerCase() === 'x'
            taskAttr = done ? ' class="md-task md-task-done"' : ' class="md-task"'
            taskBox = `<span class="md-check" aria-hidden="true">${done ? '✓' : ''}</span>`
            itemText = tm[2]
          }
          const renderedItem = isTask ? `${taskBox}<span class="md-task-body">${renderInline(itemText)}</span>` : renderInline(itemText)

          if (stack.length === 0) {
            stack.push({ tag, indent })
            html.push(`<${tag}><li${taskAttr}>${renderedItem}`)
          } else {
            const top = stack[stack.length - 1]
            if (indent > top.indent + 1) {
              stack.push({ tag, indent })
              html.push(`<${tag}><li${taskAttr}>${renderedItem}`)
            } else {
              closeTo(indent)
              if (stack.length === 0 || stack[stack.length - 1].tag !== tag) {
                if (stack.length > 0) {
                  const prev = stack.pop()
                  html.push(`</li></${prev.tag}>`)
                }
                stack.push({ tag, indent })
                html.push(`<${tag}><li${taskAttr}>${renderedItem}`)
              } else {
                html.push(`</li><li${taskAttr}>${renderedItem}`)
              }
            }
          }
          i++
        }
        while (stack.length > 0) {
          const top = stack.pop()
          html.push(`</li></${top.tag}>`)
        }
        out.push(html.join(''))
        continue
      }

      // 普通段落（合并连续文本行，遇到块级起始符号立即停止）
      const pLines = []
      while (i < lines.length) {
        const cur = lines[i]
        if (cur.trim() === '') break
        if (
          pLines.length > 0 && (
            FENCE_RE.test(cur)
            || HR_RE.test(cur)
            || /^#{1,6}\s+/.test(cur)
            || /^\s*>\s?/.test(cur)
            || LIST_RE.test(cur)
            || cur.trim().startsWith('$$')
            || cur.trim().startsWith('\\[')
            || isTableStart(lines, i)
          )
        ) break
        pLines.push(renderInline(cur))
        i++
      }
      out.push(`<p>${pLines.join('<br>')}</p>`)
    }

    return out.join('')
  }

  const api = {
    renderMarkdown: renderBlocks,
    renderInline,
    texToMathML,
    highlightCode,
    esc,
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = api
  if (root) root.VoidiaMarkdown = api
})(typeof window !== 'undefined' ? window : globalThis)
