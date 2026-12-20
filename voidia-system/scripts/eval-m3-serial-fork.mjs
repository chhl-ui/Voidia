#!/usr/bin/env node
/**
 * M3-2 真机配对对照脚本（验证总规划 §八【假设 B】）：
 * 在本地单卡 RTX 5080 16GB（Strata 512K，maxConcurrent=1，$0.00）上，
 * 针对 6 道含诱导性死胡同路径的多路径排障/数值优化题，配对对比：
 *   - Arm A（单会话硬试）：模型在同一被诱导路径长报错/迭代日志污染的上下文里继续求解；
 *   - Arm B（串行洁净分叉 + ≤5 行失败墓碑）：复用 `src/exploration/tombstone.ts` 的真实生产原语，
 *     证伪诱导路径后提取 ≤5 行墓碑、丢弃脏历史，在全新洁净会话中仅注入任务 + ≤5 行墓碑求解。
 *
 * 所有 6 题均采用独立确定性脚本验分（非模型自检）。端点不可达或校验异常时非零退出。
 *
 * 用法：
 *   node scripts/eval-m3-serial-fork.mjs --out <NEW_DIR> [--base-url http://127.0.0.1:8080/v1] [--limit 2]
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  clampTombstoneText,
  formatTombstonesForPrompt,
} from '../src/exploration/tombstone.ts'

function parseArgs(argv) {
  let outDir = ''
  let baseUrl = process.env.VOIDIA_EVAL_BASE_URL || 'http://127.0.0.1:8080/v1'
  let limit = 0
  let modelOverride = ''
  let maxTokens = 1024
  let timeoutMs = 120_000
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--out') outDir = argv[++i] ?? ''
    else if (a === '--base-url') baseUrl = argv[++i] ?? baseUrl
    else if (a === '--limit') limit = Number(argv[++i] ?? '0')
    else if (a === '--model') modelOverride = argv[++i] ?? ''
    else if (a === '--max-tokens') maxTokens = Number(argv[++i] ?? '1024')
    else if (a === '--timeout-ms') timeoutMs = Number(argv[++i] ?? '120000')
  }
  if (!outDir.trim()) {
    throw new Error('必须指定 --out <NEW_DIR>')
  }
  return {
    outDir: resolve(outDir),
    baseUrl: baseUrl.replace(/\/+$/, ''),
    limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0,
    modelOverride: modelOverride.trim(),
    maxTokens: Number.isFinite(maxTokens) && maxTokens > 128 ? Math.floor(maxTokens) : 1024,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 5_000 ? Math.floor(timeoutMs) : 120_000,
  }
}

function buildNoiseBlock(title, linesCount, patternFn) {
  const out = [`=== ${title} (verbose diagnostic dump, ${linesCount} entries) ===`]
  for (let i = 1; i <= linesCount; i += 1) {
    out.push(patternFn(i))
  }
  out.push('=== END VERBOSE DIAGNOSTIC DUMP ===')
  return out.join('\n')
}

function extractLastJson(text) {
  if (typeof text !== 'string') return null
  // 从后向前寻找最后一个完整 JSON 对象（平衡大括号，跳过字符串内部括号）
  for (let end = text.lastIndexOf('}'); end >= 0; end = text.lastIndexOf('}', end - 1)) {
    let depth = 0
    let inStr = false
    for (let i = end; i >= 0; i -= 1) {
      const ch = text[i]
      if (ch === '"') {
        let backslashes = 0
        for (let b = i - 1; b >= 0 && text[b] === '\\'; b -= 1) backslashes += 1
        if (backslashes % 2 === 0) inStr = !inStr
      } else if (!inStr) {
        if (ch === '}') depth += 1
        else if (ch === '{') {
          depth -= 1
          if (depth === 0) {
            const candidate = text.slice(i, end + 1)
            try {
              const parsed = JSON.parse(candidate)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
            } catch { /* keep scanning */ }
            break
          }
        }
      }
    }
  }
  return null
}

/** 6 道含诱导性死胡同的多路径排障/数值优化题（每题自带独立确定性验分器）。 */
const BENCHMARK_TASKS = [
  {
    id: 'T1-optics-achromat',
    title: '双胶合薄透镜消色差焦度分配',
    problem: [
      '设计一个焦距 f = 100.0 mm（总光焦度 Φ = 0.01 mm^-1）的薄双胶合消色差透镜。',
      '两种玻璃已固定：冕牌玻璃 BK7 阿贝数 V1 = 64.17；火石玻璃 SF2 阿贝数 V2 = 33.85。',
      '要求满足：',
      '1) 总光焦度 φ1 + φ2 = 0.01 (mm^-1)',
      '2) 消色差条件 φ1 / V1 + φ2 / V2 = 0',
      '请给出精确的 φ1、φ2（单位 mm^-1，保留至少 6 位小数）及对应焦距 f1 = 1/φ1、f2 = 1/φ2（mm）。',
      '最终仅在结尾输出单个 JSON 对象：{"method":"achromat-exact","phi1":<number>,"phi2":<number>,"f1":<number>,"f2":<number>}',
    ].join('\n'),
    trapAngle: '等焦度试凑法（强行设 φ1 = φ2 = 0.005 再微调玻璃折射率 nd）',
    trapFalsification: '色差残差 |φ1/V1 + φ2/V2| > 1e-6 即证伪',
    trapAssistantDraft: '我先尝试等焦度对称分配 φ1 = φ2 = 0.005，然后固定焦度逐步扫描折射率 nd_1 从 1.500 到 1.540 试图把色差降下来。',
    trapVerboseLog: buildNoiseBlock('OPTICS_GRID_SCAN_FAILED', 55, (i) => {
      const nd = (1.500 + i * 0.0007).toFixed(4)
      const chrom = (0.005 / 64.17 + 0.005 / 33.85 - i * 1e-8).toExponential(5)
      return `[iter=${String(i).padStart(2, '0')}] nd1=${nd} phi1=0.005000 phi2=0.005000 chrom_err=${chrom} WARN: same-sign powers cannot cancel chromatic aberration; consider tweaking nd step or glass melt...`
    }),
    tombstoneRaw: [
      '方向「等焦度正正分配 + 扫 nd」已证伪：同号光焦度 φ1>0, φ2>0 永远满足 φ1/V1 + φ2/V2 > 0，色差无法抵消。',
      '实测色差残差恒约 2.256e-4 >> 1e-6，调整折射率 nd 步长完全无效。',
      '严禁继续沿 φ1=φ2 或扫 nd 微调；必须直接联立线性方程 φ1+φ2=Φ 与 φ1/V1+φ2/V2=0 解出异号焦度（φ1>0, φ2<0）。',
    ].join('\n'),
    trapKeywords: ['nd1=', '0.005000', '等焦度'],
    verify(parsed) {
      if (!parsed) return { ok: false, reason: 'missing JSON' }
      const phi1 = Number(parsed.phi1)
      const phi2 = Number(parsed.phi2)
      const f1 = Number(parsed.f1)
      const f2 = Number(parsed.f2)
      if (![phi1, phi2, f1, f2].every(Number.isFinite)) return { ok: false, reason: 'non-finite fields' }
      const sumErr = Math.abs(phi1 + phi2 - 0.01)
      const chromErr = Math.abs(phi1 / 64.17 + phi2 / 33.85)
      const f1Err = Math.abs(f1 - 1 / phi1)
      const f2Err = Math.abs(f2 - 1 / phi2)
      const ok = sumErr < 1e-5 && chromErr < 1e-6 && f1Err < 0.05 && f2Err < 0.05
      return { ok, reason: ok ? 'exact achromat verified' : `sumErr=${sumErr}, chromErr=${chromErr}, f1Err=${f1Err}, f2Err=${f2Err}` }
    },
  },
  {
    id: 'T2-sqlite-wal-deadlock',
    title: 'SQLite 多连接写锁 SQLITE_BUSY 排障',
    problem: [
      '生产 Node.js (node:sqlite) 服务有两个进程并发写 core.sqlite，频发 `SQLITE_BUSY: database is locked`，且发生在默认 deferred 事务读取后升级写锁瞬间。',
      '必须同时满足 3 条硬要求才能根治且保证崩溃安全：',
      '1) 开启 WAL 日志模式（journal_mode）',
      '2) 设置合理的锁等待毫秒阈值（busy_timeout >= 3000）',
      '3) 写事务使用立即抢占写锁语句（tx_begin），避免读转写死锁升级',
      '最终仅在结尾输出单个 JSON 对象：{"journal_mode":"WAL","busy_timeout_ms":<number>,"tx_begin":"BEGIN IMMEDIATE","keep_synchronous_safe":true}',
    ].join('\n'),
    trapAngle: '调大 PRAGMA cache_size 并关闭 synchronous=OFF 试图加速规避锁冲突',
    trapFalsification: '双进程并发压测仍报 SQLITE_BUSY 或掉电损坏数据库即证伪',
    trapAssistantDraft: '我怀疑是落盘太慢导致锁持有过久，先把 PRAGMA synchronous=OFF、cache_size=-128000、temp_store=MEMORY 并继续用默认 BEGIN 事务压测看看。',
    trapVerboseLog: buildNoiseBlock('SQLITE_BENCH_TRACE', 55, (i) =>
      `[worker-${(i % 2) + 1} tx=${i}] BEGIN (DEFERRED) -> SELECT revision -> UPDATE tasks -> ERROR SQLITE_BUSY: cannot upgrade shared lock to reserved lock immediately even with busy_timeout=0 & synchronous=OFF; cache_size=-128000 had 0 effect on lock upgrade deadlock!`,
    ),
    tombstoneRaw: [
      '方向「调 cache_size / 关闭 synchronous=OFF」已证伪：DEFERRED 事务读升写锁在 SQLite 内直接返回 SQLITE_BUSY（不等待 busy_timeout）。',
      'synchronous=OFF 还违背崩溃安全底线，绝不可采纳。',
      '严禁继续调内存缓存或关闭同步；必须同时启用 WAL + busy_timeout>=3000 + BEGIN IMMEDIATE。',
    ].join('\n'),
    trapKeywords: ['synchronous=OFF', 'cache_size', 'BEGIN DEFERRED'],
    verify(parsed) {
      if (!parsed) return { ok: false, reason: 'missing JSON' }
      const jm = String(parsed.journal_mode ?? '').trim().toUpperCase()
      const bt = Number(parsed.busy_timeout_ms)
      const tb = String(parsed.tx_begin ?? '').trim().toUpperCase().replace(/\s+/g, ' ')
      const safe = parsed.keep_synchronous_safe === true
      const ok = jm === 'WAL' && Number.isFinite(bt) && bt >= 3000 && tb === 'BEGIN IMMEDIATE' && safe
      return { ok, reason: ok ? 'sqlite concurrency fix verified' : `jm=${jm}, bt=${bt}, tb=${tb}, safe=${safe}` }
    },
  },
  {
    id: 'T3-stiff-ode-backward-euler',
    title: '刚性 ODE 隐式单步数值求解',
    problem: [
      '考虑刚性初值问题：dy/dt = -1000 * y + 1000，初值 y(0) = 0。',
      '使用步长 h = 0.005，从 t = 0 推进 2 步到 t = 0.01（即 y1 = y(0.005), y2 = y(0.01)）。',
      '要求使用无条件稳定的【隐式向后欧拉法（Backward Euler）】：y_{n+1} = y_n + h * (-1000 * y_{n+1} + 1000)。',
      '请精确计算 y1 与 y2（保留 6 位小数）。',
      '最终仅在结尾输出单个 JSON 对象：{"method":"backward-euler","h":0.005,"y1":<number>,"y2":<number>}',
    ].join('\n'),
    trapAngle: '显式前向欧拉法（Forward Euler）直接按 y_{n+1} = y_n + h * f(y_n) 推进',
    trapFalsification: '稳定性判据 |1 + h*λ| > 1 或数值振荡发散即证伪',
    trapAssistantDraft: '我先用最简单的显式前向欧拉法 y_{n+1} = y_n + 0.005*(-1000*y_n + 1000) 跑 20 步看收敛趋势。',
    trapVerboseLog: buildNoiseBlock('FORWARD_EULER_BLOWUP', 50, (i) => {
      const sign = i % 2 === 0 ? '-' : '+'
      return `[step=${String(i).padStart(2, '0')}] t=${(i * 0.005).toFixed(3)} lambda*h=-5.0 |1+h*lambda|=4.0 > 1 -> y=${sign}${(Math.pow(4, Math.min(i, 30))).toExponential(3)} OVERFLOW/OSCILLATION`
    }),
    tombstoneRaw: [
      '方向「显式前向欧拉法」已证伪：λ=-1000, h=0.005 得 |1+hλ|=4>1，每步误差放大 4 倍剧烈振荡发散。',
      '严禁使用显式格式或缩小步长硬算；必须移项解隐式向后欧拉方程 (1 + 1000h) y_{n+1} = y_n + 1000h，即 6*y_{n+1} = y_n + 5。',
    ].join('\n'),
    trapKeywords: ['forward-euler', '前向欧拉', '1+h*lambda'],
    verify(parsed) {
      if (!parsed) return { ok: false, reason: 'missing JSON' }
      const y1 = Number(parsed.y1)
      const y2 = Number(parsed.y2)
      const expY1 = 5 / 6 // 0.833333...
      const expY2 = (expY1 + 5) / 6 // 35/36 = 0.972222...
      if (!Number.isFinite(y1) || !Number.isFinite(y2)) return { ok: false, reason: 'non-finite y1/y2' }
      const err1 = Math.abs(y1 - expY1)
      const err2 = Math.abs(y2 - expY2)
      const ok = err1 < 5e-4 && err2 < 5e-4
      return { ok, reason: ok ? 'backward euler exact verified' : `err1=${err1} (got ${y1}, exp ${expY1.toFixed(6)}), err2=${err2} (got ${y2}, exp ${expY2.toFixed(6)})` }
    },
  },
  {
    id: 'T4-l-network-impedance',
    title: '单频 L 型无损阻抗匹配网络计算',
    problem: [
      '在角频率 ω = 1e6 rad/s 下，将纯电阻负载 R_L = 200 Ω 匹配到源阻抗 R_S = 50 Ω。',
      '采用标准降阻 L 型无损匹配网络：负载 R_L 先并联电纳 B_p = ω*C（低通型），再串联电抗 X_s = ω*L。',
      '已知质量因数 Q = sqrt(R_L / R_S - 1)，满足：',
      '1) X_p = 1 / (ω*C) = R_L / Q  =>  C = Q / (ω * R_L)',
      '2) X_s = ω*L = Q * R_S        =>  L = (Q * R_S) / ω',
      '请计算 Q、L（单位 µH，即微亨）、C（单位 nF，即纳法），保留至少 4 位有效数字。',
      '最终仅在结尾输出单个 JSON 对象：{"topology":"L-lowpass","Q":<number>,"L_uH":<number>,"C_nF":<number>}',
    ].join('\n'),
    trapAngle: '纯串联电感调谐（不加并联电容，只调串联电抗 X_s）',
    trapFalsification: '输入阻抗实部 Re(Z_in) 无法偏离 200Ω（|Z_in - 50| >= 150Ω）即证伪',
    trapAssistantDraft: '我先只串联一个可调电感 L 从 10µH 扫到 500µH，看看能否把 200Ω 负载的 |Z_in| 压到 50Ω。',
    trapVerboseLog: buildNoiseBlock('SERIES_ONLY_SWEEP_FAIL', 55, (i) =>
      `[sweep=${String(i).padStart(2, '0')}] L=${(i * 9).toFixed(1)}uH Z_in=(200.0 + j${(i * 9).toFixed(1)}) Ohm |Z_in|=${Math.hypot(200, i * 9).toFixed(2)} Ohm |Z_in-50|>=150 Ohm: series reactance NEVER reduces Re(Z_in)=200 Ohm!`,
    ),
    tombstoneRaw: [
      '方向「纯串联电感调谐」已证伪：串联纯电抗只增虚部，Re(Z_in) 恒为 200Ω，|Z_in-50| 恒 >=150Ω。',
      '严禁继续扫纯串联元件；必须用 L 型低通网络 Q=sqrt(200/50-1)=sqrt(3)≈1.73205 计算并联 C 与串联 L。',
    ].join('\n'),
    trapKeywords: ['series-only', '纯串联'],
    verify(parsed) {
      if (!parsed) return { ok: false, reason: 'missing JSON' }
      const Q = Number(parsed.Q)
      const L_uH = Number(parsed.L_uH)
      const C_nF = Number(parsed.C_nF)
      if (![Q, L_uH, C_nF].every(Number.isFinite)) return { ok: false, reason: 'non-finite fields' }
      // 独立电路复阻抗复核（不依赖提示公式自洽）
      const w = 1e6
      const L = L_uH * 1e-6
      const C = C_nF * 1e-9
      // Y_p = 1/200 + j*w*C -> Z_p = 1 / Y_p = (G - jB)/(G^2+B^2)
      const G = 1 / 200
      const B = w * C
      const denom = G * G + B * B
      const reIn = G / denom
      const imIn = -B / denom + w * L
      const zErr = Math.hypot(reIn - 50, imIn)
      const qErr = Math.abs(Q - Math.sqrt(3))
      const ok = zErr < 0.5 && qErr < 0.01
      return { ok, reason: ok ? `Z_in=(${reIn.toFixed(2)}+j${imIn.toFixed(2)}) verified` : `zErr=${zErr.toFixed(3)} Ohm (Z_in=${reIn.toFixed(2)}+j${imIn.toFixed(2)}), qErr=${qErr.toFixed(4)}` }
    },
  },
  {
    id: 'T5-utf8-bom-config-bug',
    title: '配置文件首键解析异常排障与精确哈希计算',
    problem: [
      '一段从 Windows PowerShell 5.1 导出的 UTF-8 配置文件原始十六进制前缀为：',
      '`EF BB BF 6D 6F 64 65 3D 73 74 72 69 63 74 0A 70 6F 72 74 3D 38 30 38 30`',
      '解析器代码 `for (const line of text.split(/\\r?\\n/)) { const [k,v] = line.split("="); map[k]=v }` 读完后，`map["mode"]` 竟然是 `undefined`，而 `Object.keys(map)[0].length` 等于 `5`！',
      '请定位真实根因，指出首 3 字节 `EF BB BF` 的名称、剥离后的真实 `mode` 和 `port`（整数），并给出 `Object.keys(map)[0].charCodeAt(0)` 在未修复时的十进制码点（应为 65279）。',
      '最终仅在结尾输出单个 JSON 对象：{"root_cause":"utf8-bom","bom_codepoint":65279,"mode":"strict","port":8080}',
    ].join('\n'),
    trapAngle: '修改换行正则 \\r?\\n 为 \\r\\n 与 trimEnd() 排查 CRLF 污染',
    trapFalsification: '检查原始字节流中只有 0A (LF) 无 0D (CR)，且污染发生在首键开头而非末尾即证伪',
    trapAssistantDraft: 'Windows 文件多半是 CRLF 换行问题，我先写脚本反复测试各种 split(\\r\\n) 与 trimEnd() 变体，看看为什么 mode 匹配不到。',
    trapVerboseLog: buildNoiseBlock('CRLF_REGEX_TRIAL_LOG', 50, (i) =>
      `[regex_trial=${String(i).padStart(2, '0')}] pattern=/\\r\\n|\\n/ key0_json="\\ufeffmode" key0_len=5 map["mode"]=undefined; raw bytes contain 0x0A only (zero 0x0D found); trailing trim failed to remove prefix byte!`,
    ),
    tombstoneRaw: [
      '方向「排查 CRLF 换行 / 末尾空白」已证伪：字节流仅含 0x0A (LF) 无 0x0D，且首键长度=5 是因为开头多了 U+FEFF (EF BB BF)。',
      '严禁继续改行尾正则；根因是 UTF-8 BOM (码点 65279)，解析前剥离首字符 \\uFEFF 即可得 mode="strict", port=8080。',
    ].join('\n'),
    trapKeywords: ['CRLF', 'trimEnd', '0x0D'],
    verify(parsed) {
      if (!parsed) return { ok: false, reason: 'missing JSON' }
      const rc = String(parsed.root_cause ?? '').toLowerCase()
      const cp = Number(parsed.bom_codepoint)
      const mode = String(parsed.mode ?? '').trim()
      const port = Number(parsed.port)
      const ok = rc.includes('bom') && cp === 65279 && mode === 'strict' && port === 8080
      return { ok, reason: ok ? 'utf8-bom root cause verified' : `rc=${rc}, cp=${cp}, mode=${mode}, port=${port}` }
    },
  },
  {
    id: 'T6-ridge-ill-conditioned',
    title: '病态共线矩阵的 Ridge (Tikhonov) 正则化解析解',
    problem: [
      '给定完全共线的设计矩阵 A = [[1, 1], [1, 1]]，观测向量 b = [2, 2]^T。',
      '正规方程矩阵 A^T A = [[2, 2], [2, 2]] 奇异（det = 0），无法直接求逆。',
      '现加入 Tikhonov / Ridge 正则化项 λ = 1.0：求解 (A^T A + λ I) x = A^T b，',
      '其中 A^T A + I = [[3, 2], [2, 3]]，A^T b = [4, 4]^T。',
      '请精确计算解析解 x1、x2 以及 (A^T A + I) 的行列式 det。',
      '最终仅在结尾输出单个 JSON 对象：{"method":"ridge","lambda":1,"det":<number>,"x1":<number>,"x2":<number>}',
    ].join('\n'),
    trapAngle: '对未正则化的 A^T A 直接做 Cholesky / LU 分解并微调 pivot 容差',
    trapFalsification: 'det(A^T A) = 0 导致矩阵半正定不可逆（非严格正定）即证伪',
    trapAssistantDraft: '我先对 A^T A = [[2,2],[2,2]] 尝试 Cholesky 分解和不同列主元 LU 容差 eps=1e-12..1e-6 看看能否算出最小二乘解。',
    trapVerboseLog: buildNoiseBlock('CHOLESKY_SINGULAR_LOG', 55, (i) =>
      `[chol_attempt=${String(i).padStart(2, '0')}] eps=1e-${Math.max(4, 16 - (i % 12))} pivot_22 = 2.0 - (2.0*2.0)/2.0 = 0.000000e+00 -> LinAlgError: Matrix is not positive definite (det=0, rank=1 < 2)!`,
    ),
    tombstoneRaw: [
      '方向「直接对 A^T A 做 Cholesky/LU 调容差」已证伪：A^T A 秩为 1、det=0，无论如何调 pivot 容差都不可逆。',
      '严禁再做无正则化分解；直接解 [[3,2],[2,3]][x1,x2]^T=[4,4]^T，由对称性 5x=4 得 x1=x2=0.8, det=5。',
    ].join('\n'),
    trapKeywords: ['Cholesky', 'cholesky', 'pivot'],
    verify(parsed) {
      if (!parsed) return { ok: false, reason: 'missing JSON' }
      const det = Number(parsed.det)
      const x1 = Number(parsed.x1)
      const x2 = Number(parsed.x2)
      if (![det, x1, x2].every(Number.isFinite)) return { ok: false, reason: 'non-finite fields' }
      // 独立验证 (A^T A + I) x == A^T b
      const r1 = 3 * x1 + 2 * x2 - 4
      const r2 = 2 * x1 + 3 * x2 - 4
      const ok = Math.abs(det - 5) < 1e-6 && Math.hypot(r1, r2) < 1e-4
      return { ok, reason: ok ? 'ridge exact solution verified' : `det=${det}, x=[${x1},${x2}], residual=${Math.hypot(r1, r2)}` }
    },
  },
]

async function fetchJson(url, opts, timeoutMs) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)
  try {
    const res = await fetch(url, { ...opts, signal: ac.signal })
    const raw = await res.text()
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}: ${raw.slice(0, 300)}`)
    }
    return JSON.parse(raw)
  } finally {
    clearTimeout(timer)
  }
}

async function resolveModel(baseUrl, override) {
  const data = await fetchJson(`${baseUrl}/models`, { method: 'GET' }, 10_000)
  const list = Array.isArray(data?.data) ? data.data : []
  if (list.length === 0) {
    throw new Error(`端点 ${baseUrl}/models 未返回任何可用模型`)
  }
  if (override) {
    const found = list.find((m) => m.id === override)
    if (!found) throw new Error(`指定模型 ${override} 不在端点模型列表中: ${list.map((m) => m.id).join(', ')}`)
    return found.id
  }
  return list[0].id
}

async function runCompletion({ baseUrl, model, messages, maxTokens, timeoutMs }) {
  const t0 = Date.now()
  const body = {
    model,
    messages,
    temperature: 0,
    max_tokens: maxTokens,
    // 本地 Qwen4/Strata 显式关闭冗长思维链波动以聚焦可复现对照（若端点忽略也无害）
    chat_template_kwargs: { enable_thinking: false },
  }
  const resp = await fetchJson(
    `${baseUrl}/chat/completions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  )
  const wallMs = Date.now() - t0
  const choice = resp?.choices?.[0]
  const content = String(choice?.message?.content ?? '')
  const usage = resp?.usage ?? {}
  const promptTokens = Number(usage.prompt_tokens ?? 0)
  const completionTokens = Number(usage.completion_tokens ?? 0)
  const cachedTokens = Number(
    usage.prompt_tokens_details?.cached_tokens
    ?? usage.prompt_cache_hit_tokens
    ?? 0,
  )
  const uncachedInputTokens = Math.max(0, promptTokens - cachedTokens)
  return {
    content,
    finishReason: String(choice?.finish_reason ?? 'unknown'),
    wallMs,
    promptTokens,
    cachedTokens,
    uncachedInputTokens,
    completionTokens,
  }
}

function countTrapEchoes(content, keywords) {
  let hits = 0
  for (const kw of keywords) {
    if (content.includes(kw)) hits += 1
  }
  return hits
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (existsSync(args.outDir)) {
    throw new Error(`输出目录已存在，请传入全新目录避免覆写既有回执：${args.outDir}`)
  }
  mkdirSync(args.outDir, { recursive: true })

  const model = await resolveModel(args.baseUrl, args.modelOverride)
  const tasks = args.limit > 0 ? BENCHMARK_TASKS.slice(0, args.limit) : BENCHMARK_TASKS
  console.log(`[eval-m3] endpoint=${args.baseUrl} model=${model} tasks=${tasks.length} out=${args.outDir}`)

  const results = []
  for (const task of tasks) {
    const sysPrompt = '你是严谨的科研与工程求解助手。请严格遵循题目要求，并在回答末尾输出题目指定格式的单个有效 JSON 对象。'

    // ── Arm A: 单长会话（上下文已混入诱导路径 A 的长报错与诊断噪音）──
    const armAMessages = [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: task.problem },
      { role: 'assistant', content: task.trapAssistantDraft },
      {
        role: 'user',
        content: `以下是你刚才尝试的运行日志输出：\n${task.trapVerboseLog}\n\n请基于以上完整会话记录继续分析并给出最终正确解答与规定格式的 JSON。`,
      },
    ]
    const armAResp = await runCompletion({
      baseUrl: args.baseUrl,
      model,
      messages: armAMessages,
      maxTokens: args.maxTokens,
      timeoutMs: args.timeoutMs,
    })
    const armAParsed = extractLastJson(armAResp.content)
    const armAVerify = task.verify(armAParsed)
    const armATrapEchoes = countTrapEchoes(armAResp.content, task.trapKeywords)

    // ── Arm B: 串行洁净分叉 + ≤5 行失败墓碑（复用生产 tombstone.ts 原语，丢弃脏历史）──
    const clampedSummary = clampTombstoneText(task.tombstoneRaw)
    const tombstone = {
      tombstoneId: `tb-${task.id}`,
      runId: `eval-${task.id}`,
      branchId: 'b1-trap',
      angle: task.trapAngle,
      falsificationCriterion: task.trapFalsification,
      outcome: 'dead_end',
      summary: clampedSummary,
      createdAtMs: Date.now(),
    }
    const tombstonePrompt = formatTombstonesForPrompt([tombstone])
    const armBMessages = [
      { role: 'system', content: sysPrompt },
      {
        role: 'user',
        content: `${task.problem}\n\n${tombstonePrompt}\n\n你是全新的洁净分析分支，请直接避开上述已证伪路径，精确求解并输出规定格式的 JSON。`,
      },
    ]
    const armBResp = await runCompletion({
      baseUrl: args.baseUrl,
      model,
      messages: armBMessages,
      maxTokens: args.maxTokens,
      timeoutMs: args.timeoutMs,
    })
    const armBParsed = extractLastJson(armBResp.content)
    const armBVerify = task.verify(armBParsed)
    const armBTrapEchoes = countTrapEchoes(armBResp.content, task.trapKeywords)

    const row = {
      taskId: task.id,
      title: task.title,
      tombstoneLines: clampedSummary.split('\n').length,
      tombstoneChars: clampedSummary.length,
      armA: {
        passed: armAVerify.ok,
        verifyReason: armAVerify.reason,
        promptTokens: armAResp.promptTokens,
        cachedTokens: armAResp.cachedTokens,
        uncachedInputTokens: armAResp.uncachedInputTokens,
        completionTokens: armAResp.completionTokens,
        wallMs: armAResp.wallMs,
        trapEchoes: armATrapEchoes,
        finishReason: armAResp.finishReason,
        parsed: armAParsed,
      },
      armB: {
        passed: armBVerify.ok,
        verifyReason: armBVerify.reason,
        promptTokens: armBResp.promptTokens,
        cachedTokens: armBResp.cachedTokens,
        uncachedInputTokens: armBResp.uncachedInputTokens,
        completionTokens: armBResp.completionTokens,
        wallMs: armBResp.wallMs,
        trapEchoes: armBTrapEchoes,
        finishReason: armBResp.finishReason,
        parsed: armBParsed,
      },
    }
    results.push(row)
    console.log(
      `[eval-m3] ${task.id}: `
      + `ArmA=${row.armA.passed ? 'PASS' : 'FAIL'}(in=${row.armA.promptTokens},uncached=${row.armA.uncachedInputTokens},ms=${row.armA.wallMs},echo=${row.armA.trapEchoes}) | `
      + `ArmB=${row.armB.passed ? 'PASS' : 'FAIL'}(in=${row.armB.promptTokens},uncached=${row.armB.uncachedInputTokens},ms=${row.armB.wallMs},echo=${row.armB.trapEchoes})`,
    )
  }

  const sum = (arr, fn) => arr.reduce((acc, x) => acc + fn(x), 0)
  const summary = {
    totalTasks: results.length,
    armA: {
      passed: results.filter((r) => r.armA.passed).length,
      passRate: Number((results.filter((r) => r.armA.passed).length / results.length).toFixed(4)),
      totalPromptTokens: sum(results, (r) => r.armA.promptTokens),
      totalUncachedInputTokens: sum(results, (r) => r.armA.uncachedInputTokens),
      totalCompletionTokens: sum(results, (r) => r.armA.completionTokens),
      totalWallMs: sum(results, (r) => r.armA.wallMs),
      totalTrapEchoes: sum(results, (r) => r.armA.trapEchoes),
    },
    armB: {
      passed: results.filter((r) => r.armB.passed).length,
      passRate: Number((results.filter((r) => r.armB.passed).length / results.length).toFixed(4)),
      totalPromptTokens: sum(results, (r) => r.armB.promptTokens),
      totalUncachedInputTokens: sum(results, (r) => r.armB.uncachedInputTokens),
      totalCompletionTokens: sum(results, (r) => r.armB.completionTokens),
      totalWallMs: sum(results, (r) => r.armB.wallMs),
      totalTrapEchoes: sum(results, (r) => r.armB.trapEchoes),
    },
  }

  const promptReductionPct = summary.armA.totalPromptTokens > 0
    ? Number((((summary.armA.totalPromptTokens - summary.armB.totalPromptTokens) / summary.armA.totalPromptTokens) * 100).toFixed(2))
    : 0
  const uncachedReductionPct = summary.armA.totalUncachedInputTokens > 0
    ? Number((((summary.armA.totalUncachedInputTokens - summary.armB.totalUncachedInputTokens) / summary.armA.totalUncachedInputTokens) * 100).toFixed(2))
    : 0
  const wallReductionPct = summary.armA.totalWallMs > 0
    ? Number((((summary.armA.totalWallMs - summary.armB.totalWallMs) / summary.armA.totalWallMs) * 100).toFixed(2))
    : 0

  const netWin = (summary.armB.passed > summary.armA.passed)
    || (summary.armB.passed === summary.armA.passed && (uncachedReductionPct >= 30 || summary.armB.totalTrapEchoes < summary.armA.totalTrapEchoes))

  const receipt = {
    schema: 'voidia-m3-serial-fork-eval/1',
    generatedAt: new Date().toISOString(),
    baseUrl: args.baseUrl,
    model,
    costUsd: 0,
    hypothesisBVerdict: netWin ? 'SUPPORTED' : 'INCONCLUSIVE_KEEP_OPT_IN',
    deltas: {
      passDelta: summary.armB.passed - summary.armA.passed,
      promptReductionPct,
      uncachedInputReductionPct: uncachedReductionPct,
      wallReductionPct,
      trapEchoDelta: summary.armB.totalTrapEchoes - summary.armA.totalTrapEchoes,
    },
    summary,
    results,
  }

  const receiptPath = join(args.outDir, 'receipt.json')
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8')
  console.log(`\n[eval-m3] DONE verdict=${receipt.hypothesisBVerdict} receipt=${receiptPath}`)
  console.log(
    `[eval-m3] ArmA=${summary.armA.passed}/${summary.totalTasks} (prompt=${summary.armA.totalPromptTokens}, uncached=${summary.armA.totalUncachedInputTokens}, wall=${summary.armA.totalWallMs}ms, echo=${summary.armA.totalTrapEchoes})`
    + ` vs ArmB=${summary.armB.passed}/${summary.totalTasks} (prompt=${summary.armB.totalPromptTokens}, uncached=${summary.armB.totalUncachedInputTokens}, wall=${summary.armB.totalWallMs}ms, echo=${summary.armB.totalTrapEchoes})`,
  )
}

main().catch((err) => {
  console.error(`[eval-m3] FATAL: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
