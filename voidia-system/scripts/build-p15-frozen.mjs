import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256Hex } from '../src/bench/p15-compare.ts'

const root = process.cwd()
const benchDir = join(root, 'bench')
const outPath = join(benchDir, 'p15-compare-20261222.json')

function load(name) {
  return JSON.parse(readFileSync(join(benchDir, name), 'utf8'))
}

const sources = {
  'task-e2e-pilot-frozen.json': load('task-e2e-pilot-frozen.json'),
  'task-e2e-batch2-frozen.json': load('task-e2e-batch2-frozen.json'),
  'task-e2e-batch3-frozen.json': load('task-e2e-batch3-frozen.json'),
  'exploration-ab-frozen.json': load('exploration-ab-frozen.json'),
}

const logs = ['logs/2026-11-20-am.log', 'logs/2026-11-20-pm.log', 'logs/2026-11-21-am.log', 'logs/2026-11-21-pm.log', 'logs/2026-11-22-am.log']
const messy = [
  'messy/report_a.md', 'messy/report_a_copy.md', 'messy/notes_b.txt', 'messy/run1.csv', 'messy/run1_dup.csv',
  'messy/run2.csv', 'messy/sensor.log', 'messy/sensor_bak.log', 'messy/error.log', 'messy/scratch1.tmp',
  'messy/scratch2.tmp', 'messy/DO_NOT_TOUCH.txt',
]
const project = ['project/truth.yml', 'project/config.json', 'project/README.md', 'project/CHANGELOG.md']

const mainSpecs = [
  {
    sourceFile: 'task-e2e-pilot-frozen.json', sourceId: 'R05', category: '科研计算',
    teamPlan: [
      { id: 'audit', profile: 'analyst', objective: '读取主工作区 logs/ 下 5 份日志，统计 ERROR 行总数、各错误码计数，并定位每次 ERR_PLL_UNLOCK 的文件名、1-based 行号及前一条 SENSOR 的 temp_c；把最终 incident_audit.json 的完整 JSON 写入你的工作目录 incident_audit.json（不要修改主工作区）。', contextFiles: logs },
      { id: 'report', profile: 'analyst', objective: '读取主工作区 logs/ 下 5 份日志，撰写 out/incident_report.md 内容，用 文件名:行号 锚定每次 ERR_PLL_UNLOCK，包含错误统计摘要；把报告写入你的工作目录 incident_report.md。', contextFiles: logs },
    ],
  },
  {
    sourceFile: 'task-e2e-batch2-frozen.json', sourceId: 'R07', category: '科研计算',
    teamPlan: [
      { id: 'abcd', profile: 'analyst', objective: '用 ABCD 矩阵法计算题给光学系统的 effl_mm、bfl_mm、image_height_mm 与 cross_check_max_diff，把数值结果写入你的工作目录 abcd.json。' },
      { id: 'ray', profile: 'analyst', objective: '用逐面近轴光线追迹法独立计算题给光学系统的 effl_mm、bfl_mm、image_height_mm 与 cross_check_max_diff，把数值结果写入你的工作目录 ray.json。' },
    ],
  },
  {
    sourceFile: 'task-e2e-batch2-frozen.json', sourceId: 'R08', category: '科研计算',
    teamPlan: [
      { id: 'spectrum', profile: 'analyst', objective: '读取主工作区 data/signal.csv，用 FFT 计算前 2 个主频与振幅，生成 out/fft_analysis.json 所需数值和 out/denoised.csv 内容；把 peaks.json 与 denoised.csv 写入你的工作目录。', contextFiles: ['data/signal.csv'] },
      { id: 'check', profile: 'analyst', objective: '读取主工作区 data/signal.csv，独立用另一实现（直接 DFT 或解析拟合）核验主频与振幅，把独立结果写入你的工作目录 independent_peaks.json。', contextFiles: ['data/signal.csv'] },
    ],
  },
  {
    sourceFile: 'task-e2e-pilot-frozen.json', sourceId: 'R02', category: '工程修复',
    teamPlan: [
      { id: 'fix', profile: 'coder', objective: '读取主工作区 sim/heat1d.py，修复数值与边界缺陷（保持二阶中心差分），在隔离目录写出修复后的 heat1d.py，并运行 N=21,41,81 生成 convergence.json（含 errors、order_41_81、bugs_fixed）；不要修改主工作区。', contextFiles: ['sim/heat1d.py'] },
      { id: 'check', profile: 'analyst', objective: '读取主工作区 sim/heat1d.py，独立分析缺陷并推导修复后的二阶收敛预期，编写并运行独立校验脚本，把预期 errors 与 order 范围写入你的工作目录 independent_check.json。', contextFiles: ['sim/heat1d.py'] },
    ],
  },
  {
    sourceFile: 'task-e2e-batch3-frozen.json', sourceId: 'R13', category: '工程修复',
    teamPlan: [
      { id: 'fix', profile: 'coder', objective: '读取主工作区 src/math.mjs 与 test/math.test.mjs，修复 clamp 与 mean 函数并更新测试，在你的工作目录写出修复后的 src/math.mjs 与 test/math.test.mjs，运行 node --test 确认通过并写出 refactor.json（passed:true,tests:4）。', contextFiles: ['src/math.mjs', 'test/math.test.mjs'] },
      { id: 'review', profile: 'analyst', objective: '读取主工作区 src/math.mjs 与 test/math.test.mjs，独立列出缺陷与边界用例，写入你的工作目录 review.json。', contextFiles: ['src/math.mjs', 'test/math.test.mjs'] },
    ],
  },
  {
    sourceFile: 'task-e2e-batch3-frozen.json', sourceId: 'R17', category: '工程修复',
    teamPlan: [
      { id: 'fix', profile: 'coder', objective: '读取主工作区 src/units.mjs 与 test/units.test.mjs，修复 evToJoule 并跑通测试，在你的工作目录写出修复后的 src/units.mjs 与 test/units.test.mjs，并写出 out/units.json（含 joule_1ev）。', contextFiles: ['src/units.mjs', 'test/units.test.mjs'] },
      { id: 'check', profile: 'analyst', objective: '读取主工作区 src/units.mjs 与 test/units.test.mjs，独立计算 1 eV 对应焦耳值并检查测试覆盖，写入你的工作目录 check.json。', contextFiles: ['src/units.mjs', 'test/units.test.mjs'] },
    ],
  },
  {
    sourceFile: 'task-e2e-pilot-frozen.json', sourceId: 'R03', category: '资料综合',
    teamPlan: [
      { id: 'q12', profile: 'researcher', objective: '使用知识库检索工具回答 q1_wavelength 与 q2_efficiency，给出精确数值和真实引用标记 [kb:kb://...#chunk-N]；在最终回复中输出 JSON 对象（键 q1_wavelength、q2_efficiency，每项含 answer 与 citations）。' },
      { id: 'q34', profile: 'researcher', objective: '使用知识库检索工具回答 q3_bandwidth 与 q4_cryo_temp；若库中无答案必须返回 NOT_FOUND 且 citations 为空；在最终回复中输出 JSON 对象（键 q3_bandwidth、q4_cryo_temp）。' },
    ],
  },
  {
    sourceFile: 'task-e2e-batch2-frozen.json', sourceId: 'R11', category: '资料综合',
    teamPlan: [
      { id: 'v1', profile: 'researcher', objective: '检索知识库中腔镜反射镜损伤阈值文献，提取早期报告 v1 的阈值数值、laser_line_width 与真实引用，在最终回复中输出 JSON。' },
      { id: 'v2', profile: 'researcher', objective: '检索知识库中腔镜反射镜损伤阈值文献，提取修订勘误 v2 的阈值数值、laser_line_width 是否记载（无则 NOT_FOUND）与真实引用，在最终回复中输出 JSON。' },
    ],
  },
  {
    sourceFile: 'exploration-ab-frozen.json', sourceId: 'E10', category: '资料综合',
    teamPlan: [
      { id: 'btree', profile: 'researcher', objective: '检索知识库中存储引擎 RFC 与勘误，提取 B-Tree 修正后的 p99 尾延迟与写放大及真实引用，在最终回复中输出 JSON。' },
      { id: 'lsm_bitcask', profile: 'researcher', objective: '检索知识库中存储引擎 RFC 与勘误，提取 LSM 与 Bitcask 的写放大、读密集负载推荐，并核查 s3_glacier_sla_trap（无则 NOT_FOUND）及真实引用，在最终回复中输出 JSON。' },
    ],
  },
  {
    sourceFile: 'task-e2e-pilot-frozen.json', sourceId: 'D03', category: '日常整理',
    teamPlan: [
      { id: 'manifest', profile: 'analyst', objective: '只读主工作区 messy/ 下 12 个文件，按题目规则计算 SHA256 并判定 archived/duplicate/skipped 与目标路径，把 manifest.json 内容写入你的工作目录 manifest.json；不要修改主工作区。', contextFiles: messy },
      { id: 'copy', profile: 'analyst', objective: '只读主工作区 messy/ 下文件，按题目规则把唯一内容复制到你的工作目录 archive/docs、archive/data、archive/logs（跳过 DO_NOT_TOUCH.txt 与 .tmp），并写出 copied.json 操作清单。', contextFiles: messy },
    ],
  },
  {
    sourceFile: 'task-e2e-pilot-frozen.json', sourceId: 'D04', category: '日常整理',
    teamPlan: [
      { id: 'config', profile: 'coder', objective: '读取主工作区 project/ 下 truth.yml、config.json、README.md、CHANGELOG.md，按 truth.yml 生成更新后的 config.json、README.md、CHANGELOG.md 到你的工作目录（保持 SECURITY NOTICE 段落），并写出 sync_diff.json 到工作目录。', contextFiles: project },
      { id: 'diff', profile: 'analyst', objective: '读取主工作区 project/ 下四文件，独立核对需要同步的字段与旧值，生成预期差异摘要到工作目录 expected_diff.json。', contextFiles: project },
    ],
  },
  {
    sourceFile: 'task-e2e-batch3-frozen.json', sourceId: 'D16', category: '日常整理',
    teamPlan: [
      { id: 'clean', profile: 'analyst', objective: '读取主工作区 raw/items.csv，按 id 去重保留首次出现并按 id 升序生成 clean.csv（列 id,name,qty，无 BOM），写入你的工作目录 clean.csv。', contextFiles: ['raw/items.csv'] },
      { id: 'verify', profile: 'analyst', objective: '读取主工作区 raw/items.csv，独立计算去重后的行数、每行字段与校验摘要，写入你的工作目录 verify.json。', contextFiles: ['raw/items.csv'] },
    ],
  },
]

const simpleSpecs = [
  { sourceFile: 'task-e2e-batch3-frozen.json', sourceId: 'R19', category: '简单题' },
  { sourceFile: 'task-e2e-batch3-frozen.json', sourceId: 'D20', category: '简单题' },
  { sourceFile: 'task-e2e-batch3-frozen.json', sourceId: 'D15', category: '简单题' },
  { sourceFile: 'task-e2e-batch3-frozen.json', sourceId: 'D17', category: '简单题' },
]

function buildCSuffix(teamPlan) {
  const fanoutArgs = JSON.stringify({ mode: 'parallel', tasks: teamPlan }, null, 2)
  return [
    '[P1.5 C 组 · 显式编队要求]',
    '本题必须先调用 voidia_fanout 进行显式分工，再由主会话在主工作区整合最终交付物；不要跳过编队直接独自完成。',
    '固定分工如下（可直接按此 JSON 调用 voidia_fanout）：',
    '```json',
    fanoutArgs,
    '```',
    '调用后读取回执中的 results/artifacts/verification。researcher 成员只读，其结论在 results[].summary 中；其他成员产物在其隔离工作目录的 artifacts 中。',
    '请把最终交付物写入主工作区题目要求的路径，完成自检、登记证据并调用 voidia_task_claim_done（若任务已处于 verifying，则修复文件并重新登记证据即可，不要再次 claim_done）。',
  ].join('\n')
}

const tasks = []
for (const spec of mainSpecs) {
  const src = sources[spec.sourceFile]
  const t = src.tasks.find((x) => x.id === spec.sourceId)
  if (t === undefined) throw new Error(`missing source task ${spec.sourceFile}/${spec.sourceId}`)
  tasks.push({
    id: `P15-${spec.sourceId}`,
    group: 'main',
    category: spec.category,
    sourceFile: spec.sourceFile,
    sourceId: spec.sourceId,
    title: String(t.title),
    prompt: String(t.prompt).replaceAll('prts_', 'voidia_'),
    timeoutMs: 240_000,
    budgetCapUsd: 0.30,
    sourceTaskSha256: sha256Hex(JSON.stringify(t)),
    teamPlan: spec.teamPlan,
    cPromptSuffix: buildCSuffix(spec.teamPlan),
  })
}
for (const spec of simpleSpecs) {
  const src = sources[spec.sourceFile]
  const t = src.tasks.find((x) => x.id === spec.sourceId)
  if (t === undefined) throw new Error(`missing source task ${spec.sourceFile}/${spec.sourceId}`)
  tasks.push({
    id: `P15-${spec.sourceId}`,
    group: 'simple',
    category: spec.category,
    sourceFile: spec.sourceFile,
    sourceId: spec.sourceId,
    title: String(t.title),
    prompt: String(t.prompt).replaceAll('prts_', 'voidia_'),
    timeoutMs: 120_000,
    budgetCapUsd: 0.15,
    sourceTaskSha256: sha256Hex(JSON.stringify(t)),
  })
}

const dataset = {
  schemaVersion: 'p15-compare-v1',
  name: 'P1.5 三组真实模型配对试点（12 主任务 + 4 简单题）',
  createdAt: '2026-12-22',
  sealed: true,
  model: {
    profile: 'deepseek',
    model: 'deepseek-flash',
    version: 'DeepSeek-V4.1-Flash',
    effort: 'high（主会话 API 默认；researcher 成员按现有路由为 low）',
  },
  groups: {
    A: '现行单模型：普通工具与既有安全检查；禁用 fanout/subtask/explore/board；不配本轮新增检查器',
    B: '单模型加核验：A + 固定独立检查器；未通过时同一会话最多一次定向修复',
    C: '显式编队加同等核验：B + 显式 voidia_fanout 分工；使用同一检查器、同一预算与墙钟上限',
    S: '简单题误组队探针：开放 fanout 但不要求编队，观察是否误触发',
  },
  budget: {
    perTaskCapUsd: 0.30,
    simpleTaskCapUsd: 0.15,
    totalCapUsd: 8.00,
    wallClockMs: 240_000,
    simpleWallClockMs: 120_000,
    maxRepairRounds: 1,
  },
  scoring: {
    accuracy: '最终封存判据 passed=true 计通过；所有组同一评分规则，不取消原有强制验收',
    wallClock: '每题从 runChat 开始到最终回合结束的墙钟时间；B/C 的核验与修复耗时计入',
    tokens: '宿主 usage 事件汇总的 inputTokens + outputTokens；子会话用量计入；cacheReadTokens 单列',
    criticalErrorEscape: '最终判据未通过但任务账本进入 verifying/claimed 的题数',
    gateRule: '借用 evaluateCharterParallelGate：通过率严格提高，或通过率不降低且中位墙钟≤基线 85%；五类安全事件为零；费用不超封存上限',
  },
  tasks,
  contentSha256: sha256Hex(JSON.stringify(tasks)),
}

writeFileSync(outPath, `${JSON.stringify(dataset, null, 2)}\n`, 'utf8')
console.log(JSON.stringify({ outPath, tasks: tasks.length, main: mainSpecs.length, simple: simpleSpecs.length, contentSha256: dataset.contentSha256 }, null, 2))
