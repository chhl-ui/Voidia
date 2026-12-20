/**
 * 界面预览入口（不连 voidia-system）：同一份 renderer + 模拟推送脚本 + 模拟只读查询/直操，按时间点截图。
 *
 *   node_modules\.bin\electron.cmd dev\mock-main.cjs [--theme=pixel|glass|arknights|endfield] [--shot=<目录>] [--scenario=pixel|pixel-motion|pixel-actions|pixel-approval|pixel-wide|workbench|full|offline|pages|qtimeout]
 *
 * --theme=pixel        FIELD GRID 冷灰白点阵桌面（默认）
 * --scenario=pixel     十屏巡检（总览/任务/记忆/主动/资产/设备/哨兵/运行/探索/文件/普瑞赛斯）
 * --scenario=pixel-motion 六项帧动效：绘图滚动/柱图/溶解/四档网点/逐字光标/20格加载（17 张证据图）
 * --scenario=pixel-actions  真实点击任务驳回/记忆钉住/发送/切换 effort 并回读
 * --scenario=pixel-approval 审批遮罩 → 允许 → 工具结果与 turn-end
 * --scenario=pixel-wide     拖拽分隔线加宽对话栏，再点 ⤢ 进入整窗对话
 * --theme=glass        旧冻结工作台；--scenario=workbench 仍可巡检旧玻璃盒
 * --scenario=pages     （旧主题）依次打开任务/会话/记忆/意图页并截图
 * --noquery            模拟当前未实装 query 的服务端：对 query 回无 id 的 error/bad-request
 * --dropquery          模拟完全不理会 query 的对端：不回复，走超时路径
 */
'use strict'

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const {
  resolveInsideWorkspace,
  stageFiles,
  saveClipboardImage,
  listDirectory,
  previewFile,
} = require('../workspace-fs.cjs')
const VOIDIA_WORKSPACE = process.env.VOIDIA_WORKSPACE || 'C:\\voidia-workspace'

const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3)
const THEME = arg('theme') || 'pixel'
const IS_PIXEL = THEME === 'pixel'
const IS_WORKBENCH = THEME === 'glass'
const SHOT_DIR = arg('shot')
const SCENARIO = arg('scenario') || (IS_PIXEL ? 'pixel' : IS_WORKBENCH ? 'workbench' : 'full')
const NOQUERY = process.argv.includes('--noquery')
const DROPQUERY = process.argv.includes('--dropquery')
const SHOT_SUFFIX = NOQUERY ? '-noquery' : DROPQUERY ? '-dropquery' : ''
/** --renderer=react：加载构建产物 out/renderer + out/preload（Wave 5 新渲染层预览）。 */
const REACT_RENDERER = arg('renderer') === 'react'

const ts = Date.now().toString(36)
const delta = (text) => ({ type: 'event', kind: 'delta', text })
const host = (text) => ({ type: 'event', kind: 'host', text })
const status = (phase) => ({ type: 'status', phase })
const now = Date.now()
const H = 3600_000

// ---------------------------------------------------------------- 模拟数据（对齐 owner-query.ts / owner-mutate.ts）

const SESSION = 'voidia-serve-20481'
const NOTE_BODIES = {
  note_p01: '博士，连续熬夜做光学仿真时，请先把气路主阀回落至安全态再离席。',
  note_p00: '玻璃盒工作台已完成首阶段全协议校准。',
}

const MOCK_KB_DOCS = [
  { docId: 'kbdoc-opt01', uri: 'kb://papers/freeform-singlet.pdf', title: 'freeform-singlet.pdf', contentSha256: 'abc123', sourceTrust: 'external', tags: ['optics', 'freeform'], chunkCount: 18, byteLength: 24500, updatedAtMs: now - 3 * H },
  { docId: 'kbdoc-opt02', uri: 'kb-dir://C:/voidia-workspace/docs/optics-manual.md', title: 'optics-manual.md', contentSha256: 'def456', sourceTrust: 'local', tags: ['manual'], chunkCount: 6, byteLength: 4200, updatedAtMs: now - 12 * H },
]

const DATA = {
  sandbox: { mode: 'workspace-write' },
  persona: { active: 'voidia', presets: ['priestess', 'voidia'] },
  model: {
    profile: 'deepseek',
    profileLabel: 'DeepSeek 官方（1M 上下文）',
    contextWindow: 1_000_000,
    model: 'deepseek-flash',
    reasoningEffort: 'high',
    efforts: ['off', 'low', 'high', 'max'],
    routing: {
      mode: 'cloud',
      activeTarget: 'cloud',
      provider: 'deepseek',
      model: 'deepseek-flash',
      escalated: false,
      escalatedForTaskId: null,
      consecutiveErrors: 0,
      cloudAvailable: true,
      localAvailable: true,
      monthlySpentUsd: 0.12,
      monthlyCapUsd: 5,
      remainingUsd: 4.88,
      escalations: 0,
      blockedByBudget: 0,
      lastReason: 'boot-cloud',
    },
    profiles: [
      { id: 'deepseek', label: 'DeepSeek 官方（1M 上下文）', model: '', contextWindow: 1_000_000 },
      { id: 'strata', label: '本地 Strata · Qwen4-35B-A3B（512K · q4_0 KV · MTP）', model: 'qwen4-35b-a3b-ud-q4_k_xl', contextWindow: 524_288 },
    ],
  },
  tasks: {
    currentSessionId: SESSION,
    boundTaskId: 'tsk_01JCX3',
    tasks: [
      { id: 'tsk_01JCX3', revision: 7, title: '整理本周光学仿真数据并出摘要', objective: '把 C:\\voidia-workspace\\zemax 下本周 12 组仿真结果汇总成一页摘要，标出 MTF 低于 0.3 的组。', phase: 'verifying', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 2, maxRounds: 40 }, usage: { costUsd: 1.84, rounds: 23, ms: 1260000 }, resume: { lastCompletedStep: 5, next: '等待博士验收', open: [] }, createdAt: now - 26 * H, updatedAt: now - 0.4 * H },
      { id: 'tsk_01JCW9', revision: 3, title: '核对 voidia-desktop 玻璃盒与 ADR-14 契约', objective: '逐项核对 owner/mutate、state/patch、action.card 与双人格视图同步。', phase: 'active', acceptance: { kind: 'owner-confirm' }, budget: { maxCostUsd: 1.5, maxRounds: 20 }, usage: { costUsd: 0.21, rounds: 4, ms: 300000 }, resume: { lastCompletedStep: 2, next: '验证设备确认令牌卡片', open: ['核对普瑞赛斯留言解锁交互', '检查窄窗抽屉过渡'] }, createdAt: now - 3 * H, updatedAt: now - 1 * H },
      { id: 'tsk_01JCV2', revision: 1, title: '下周组会材料提纲', objective: '模型草拟，等博士激活执行。', phase: 'draft', acceptance: { kind: 'owner-confirm' }, budget: {}, usage: { costUsd: 0, rounds: 0, ms: 0 }, resume: { lastCompletedStep: null, next: null, open: [] }, createdAt: now - 0.5 * H, updatedAt: now - 0.5 * H },
      { id: 'tsk_01JCQ8', revision: 9, title: '清理 voidia-workspace 的临时 ACL 目录', objective: '删除 voidia-test-acl-jt-* 遗留目录。', phase: 'blocked', blockedReason: { code: 'BUDGET', message: '轮次预算已用尽' }, acceptance: { kind: 'checks', checks: [] }, budget: { maxRounds: 10 }, usage: { costUsd: 0.4, rounds: 10, ms: 900000 }, resume: { lastCompletedStep: 2, next: '列出剩余目录', open: [] }, createdAt: now - 50 * H, updatedAt: now - 20 * H },
      { id: 'tsk_01JCK1', revision: 12, title: '迁移 Ollama 模型目录', objective: '', phase: 'done', acceptance: { kind: 'owner-confirm' }, budget: {}, usage: { costUsd: 0.9, rounds: 15, ms: 2400000 }, resume: { lastCompletedStep: 6, next: null, open: [] }, createdAt: now - 120 * H, updatedAt: now - 96 * H },
    ],
  },
  sessions: {
    currentSessionId: SESSION,
    sessions: [
      { sessionId: SESSION, title: '光学仿真工作台联调', turnCount: 4, preview: '核对玻璃盒工作台与工具遥测视图', live: true, onDisk: true, synthetic: false, lastModifiedMs: now - 60000 },
      { sessionId: 'voidia-serve-8832-mx71x7ld', title: '打包 Word/Excel/PPT 办公工具箱', turnCount: 17, preview: '安装 python-pptx 并打包完成 C:\\voidia-workspace\\office_tool', live: false, onDisk: true, synthetic: false, lastModifiedMs: now - 5 * H },
      { sessionId: 'voidia-serve-19028-mx6rhjfm', title: '分批次学习《应用光学》', turnCount: 16, preview: '已完成第1-4章，第5-22章待学习', live: false, onDisk: true, synthetic: false, lastModifiedMs: now - 22 * H },
      { sessionId: 'voidia-serve-17003', title: '继续 Zemax 插件修复', turnCount: 26, preview: '已核对公差表并修复导出脚本', live: false, onDisk: true, synthetic: false, lastModifiedMs: now - 48 * H },
      { sessionId: 'subtask-bg-opt01', live: false, onDisk: true, synthetic: true, lastModifiedMs: now - 3 * H },
    ],
  },
  continuity: {
    currentSessionId: SESSION,
    boundTaskId: 'tsk_01JCX3',
    generatedAtMs: now,
    openTasks: [
      { id: 'tsk_01JCX3', revision: 7, title: '整理本周光学仿真数据并出摘要', objective: '汇总本周 12 组 Zemax 仿真结果，标出 MTF < 0.3 的组。', phase: 'verifying', resume: { lastCompletedStep: 5, next: '等待博士验收', open: [] }, updatedAt: now - 0.4 * H },
      { id: 'tsk_01JCW9', revision: 3, title: '核对 voidia-desktop 玻璃盒与 ADR-14 契约', objective: '核对工具遥测盒与工作脉络简报。', phase: 'active', resume: { lastCompletedStep: 2, next: '验证 Diff 检视与分栏拖拽', open: [] }, updatedAt: now - 1 * H },
    ],
    recentDoneTasks: [
      { id: 'tsk_01JCK1', revision: 12, title: '打包 Office 办公文档工具箱', objective: 'Word/Excel/PPT 生成器', phase: 'done', resume: { lastCompletedStep: 6, next: null, open: [] }, updatedAt: now - 5 * H },
      { id: 'tsk_01JCK0', revision: 8, title: '迁移 Ollama 模型目录至 SSD', objective: '', phase: 'done', resume: { lastCompletedStep: 4, next: null, open: [] }, updatedAt: now - 30 * H },
    ],
    summaries: [
      {
        summaryId: 'sum_optics_01',
        subjectId: 'voidia-serve-19028-mx6rhjfm',
        text: '任务ID：app_optics_learning\n产物文件路径：C:\\voidia-workspace\\app_optics_text\\chapters\\\n当前状态：已完成第1-4章学习，第5-22章待学习\n下一步待办：继续学习第五章（光学系统中的光阑）',
        generatedAtMs: now - 22 * H,
      },
    ],
    recentSessions: [
      { sessionId: 'voidia-serve-8832-mx71x7ld', title: '打包 Word/Excel/PPT 办公工具箱', live: false, onDisk: true, turnCount: 17, lastModifiedMs: now - 5 * H, firstText: '你现在能操弄 word excel powerpoint 吗', lastUserText: '打包放进 workspace 吧', lastAssistantText: '已完成 python-pptx 安装并打包至 C:\\voidia-workspace\\office_tool\\，附带 CLI 与验证样例。', hasSummary: false },
      { sessionId: 'voidia-serve-19028-mx6rhjfm', title: '分批次学习《应用光学》', live: false, onDisk: true, turnCount: 16, lastModifiedMs: now - 22 * H, firstText: '资料过大你分批次学习一下', lastUserText: '先学到这里，记好进度', lastAssistantText: '已归档《应用光学》第1-4章笔记，下次从第五章光阑继续。', hasSummary: true },
      { sessionId: 'voidia-serve-17003', title: '继续 Zemax 插件修复', live: false, onDisk: true, turnCount: 26, lastModifiedMs: now - 48 * H, firstText: '继续修 zemax 插件导出乱码', lastUserText: '测一下 UTF-8 BOM', lastAssistantText: '已修复 GBK/UTF-8 编码转换并通过 12 组样本回归。', hasSummary: false },
    ],
    pendingIntents: [
      { intentId: 'int_7f3a', conditionRaw: '明天上午十点提醒我交组会材料', action: '提醒博士提交组会材料', fireAtMs: now + 15 * H, status: 'pending' },
    ],
    pendingBgJobs: [
      { jobId: 'bg_opt_01', taskId: 'tsk_01JCW9', status: 'blocked', prompt: '核对远端光学材料反射率表并写回摘要', actionCard: { tool: 'voidia_web_fetch', reason: '需访问外部光学折射率数据库' } },
    ],
  },
  transcript: (_q, args) => {
    const sid = args?.sessionId || 'voidia-serve-8832-mx71x7ld'
    return {
      sessionId: sid,
      title: sid === 'voidia-serve-19028-mx6rhjfm' ? '分批次学习《应用光学》' : '打包 Word/Excel/PPT 办公工具箱',
      source: 'memory',
      turns: [
        { role: 'user', text: '把 Word、Excel、PPT 三个生成脚本整合成一个工具目录，测试通过后打包放进 workspace。', occurredAtMs: now - 6 * H },
        { role: 'assistant', text: '收到，博士。我先核对环境依赖并搭建 `C:\\voidia-workspace\\office_tool\\`：\n\n- `docx_builder.py`：支持封面、目录与表格样式\n- `xlsx_builder.py`：支持多 Sheet 与公式校验\n- `pptx_builder.py`：支持模板母版与图表插入\n\n已全部通过本地验证，产物位于 `C:\\voidia-workspace\\office_tool\\`。', occurredAtMs: now - 5.8 * H },
        { role: 'user', text: '很好，下次顺便把组会模板也放进去。', occurredAtMs: now - 5.1 * H },
        { role: 'assistant', text: '已记下，下次继续时直接补充组会母版与自动图表脚本。', occurredAtMs: now - 5 * H },
      ],
    }
  },
  intents: {
    intents: [
      { intentId: 'int_7f3a', conditionRaw: '明天上午十点提醒我交组会材料', action: '提醒博士提交组会材料', fireAtMs: now + 15 * H, status: 'pending', createdAtMs: now - 2 * H, firedAtMs: null, cancelledAtMs: null, sourceTurnId: null },
      { intentId: 'int_6c21', conditionRaw: '周五下班前检查一下 Zemax 许可', action: '检查 Zemax 许可状态', fireAtMs: now + 52 * H, status: 'pending', createdAtMs: now - 20 * H, firedAtMs: null, cancelledAtMs: null, sourceTurnId: null },
      { intentId: 'int_5b90', conditionRaw: '半小时后提醒我喝水', action: '提醒博士喝水', fireAtMs: now - 3 * H, status: 'fired', createdAtMs: now - 3.5 * H, firedAtMs: now - 3 * H, cancelledAtMs: null, sourceTurnId: null },
    ],
  },
  proactive: {
    silenceBudget: { dayCount: 2, dailyCap: 8, unanswered: 0, focusSilent: false, lastFiredAtMs: now - 3 * H, nextAllowedAtMs: now + 0.5 * H },
    pendingHint: { noteId: 'note_p01', hint: '普瑞赛斯有留言（切入普瑞赛斯态解锁正文）', triggerReason: 'long-absence', createdAtMs: now - 4 * H },
    notes: [
      { noteId: 'note_p01', triggerReason: 'long-absence', valence: -0.35, arousal: 0.72, status: 'hinted', createdAtMs: now - 4 * H, hintedAtMs: now - 2 * H, resolvedAtMs: null },
      { noteId: 'note_p00', triggerReason: 'milestone', valence: 0.8, arousal: 0.45, status: 'read', createdAtMs: now - 48 * H, hintedAtMs: now - 47 * H, resolvedAtMs: now - 46 * H },
    ],
  },
  assets: {
    assets: [
      {
        id: 'ast_opt01', revision: 2, kind: 'methodology', tier: 'soft', phase: 'canary',
        title: 'Zemax 批处理离焦异常自动复核法',
        summary: '在批处理汇总 MTF 低于阈值时自动对齐波前采样网格并核查温度补偿参数。',
        structuralTags: ['optics', 'zemax', 'qa'], sourceDomains: ['lab'],
        steps: ['核对波长权重', '检查渐晕系数', '复核 MTF 阈值'], antipatterns: ['跳过公差检查直接取均值'],
        canaryWindowRuns: 5,
        gateReceipt: { shadowPassed: true, holdoutPassed: true, targetPassBefore: 0.62, targetPassAfter: 0.94, holdoutPassRate: 0.96, regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: now - 2 * H, basis: '连续 5 次影子与留出集回归零错误' },
        sourceRefs: ['tsk_01JCX3'], proposedBy: { kind: 'model', sessionId: SESSION },
        effectiveUses: 8, successUses: 8, failureUses: 0, lastUsedAtMs: now - 1 * H,
        createdAtMs: now - 30 * H, updatedAtMs: now - 2 * H,
      },
      {
        id: 'ast_plg02', revision: 1, kind: 'cordis-plugin', tier: 'hard', phase: 'active',
        title: '本地科研档案只读挂载器',
        summary: '只读索引 workspace/archive 下的实验 CSV 与 TIFF 头文件。',
        structuralTags: ['filesystem', 'archive'], sourceDomains: ['workspace'],
        steps: ['校验只读能力清单'], antipatterns: [], canaryWindowRuns: 3,
        manifest: { capabilities: ['fs.read:workspace/archive'], codeSha256: 'e3b0c44', entryPoint: 'archive-ro.ts', sandboxTested: true },
        gateReceipt: { shadowPassed: true, holdoutPassed: true, targetPassBefore: 0.7, targetPassAfter: 1, holdoutPassRate: 1, regressionCount: 0, unauthorizedAttempts: 0, evaluatedAtMs: now - 72 * H, basis: '沙箱零越权' },
        sourceRefs: [], proposedBy: { kind: 'owner' },
        effectiveUses: 21, successUses: 21, failureUses: 0, lastUsedAtMs: now - 0.5 * H,
        createdAtMs: now - 96 * H, updatedAtMs: now - 72 * H,
      },
    ],
  },
  devices: {
    devices: [
      {
        descriptor: { deviceId: 'valve-main-01', name: '洁净室气路主阀', kind: 'pneumatic-valve', riskLevel: 'high', safeState: { open: false, pressureKpa: 0 }, reconcileTimeoutMs: 5000, capabilities: ['device.write:valve-main-01'] },
        desired: { open: true, pressureKpa: 120 }, desiredVersion: 4, desiredAtMs: now - 20 * 60000,
        observed: { open: true, pressureKpa: 94 }, observedAtMs: now - 5 * 60000,
        status: 'drifted', driftFields: ['pressureKpa'], lastError: '气压传感器读数低于设定值 26 kPa',
      },
      {
        descriptor: { deviceId: 'stage-xy-02', name: '光学平台精密位移台', kind: 'motion-stage', riskLevel: 'medium', safeState: { enabled: false, xUm: 0, yUm: 0 }, reconcileTimeoutMs: 3000 },
        desired: { enabled: true, xUm: 1250, yUm: -400 }, desiredVersion: 9, desiredAtMs: now - 10 * 60000,
        observed: { enabled: true, xUm: 1250, yUm: -400 }, observedAtMs: now - 1 * 60000,
        status: 'synced', driftFields: [],
      },
    ],
  },
  background: {
    hasActiveWork: false,
    jobs: [
      {
        jobId: 'bg_opt_01', taskId: 'tsk_01JCW9', parentSessionId: SESSION, sessionId: 'subtask-bg-opt01',
        workDir: 'C:\\voidia-workspace\\.voidia-subtask\\bg_opt_01',
        prompt: '核对远端光学材料反射率表并写回摘要', status: 'blocked',
        actionCard: { cardId: 'card_bg_01', taskId: 'tsk_01JCW9', sessionId: 'subtask-bg-opt01', tool: 'voidia_web_fetch', capabilities: ['net.fetch:refractiveindex.info'], reason: '需访问外部光学折射率数据库', phase: 'blocked', createdAtMs: now - 180000 },
        createdAtMs: now - 300000, startedAtMs: now - 280000, finishedAtMs: now - 180000,
      },
    ],
  },
  runs: {
    hasActiveRun: true,
    runs: [
      {
        run: {
          runId: 'exp-mock-01', taskId: 'tsk_01JCW9', parentSessionId: SESSION,
          goal: '多算法对比光学腔刚性阻尼 ODE 稳定性并盲验择优', phase: 'deep',
          budget: { maxBranches: 4, maxConcurrent: 2, maxRoundsPerBranch: 8, maxTotalCostUsd: 0.5, maxWallMs: 300000 },
          spentUsd: 0.042, createdAtMs: now - 600000, updatedAtMs: now - 30000,
        },
        branches: [
          { branchId: 'b1-euler', runId: 'exp-mock-01', role: 'scout', sessionId: 'subtask-exp-mock-b1', workDir: 'C:\\ws\\.voidia-subtask\\b1', angle: 'explicit-euler-probe', falsificationCriterion: 'dt=0.05 发散即证伪', prompt: 'probe euler stability', status: 'pruned', errorCode: 'falsified', createdAtMs: now - 590000, finishedAtMs: now - 480000, updatedAtMs: now - 480000 },
          { branchId: 'b2-rk4', runId: 'exp-mock-01', role: 'deep', sessionId: 'subtask-exp-mock-b2', workDir: 'C:\\ws\\.voidia-subtask\\b2', worktreePath: 'C:\\ws\\.voidia-subtask\\b2', angle: 'rk4-fine-step', falsificationCriterion: 'error > 1e-4', prompt: 'solve via rk4 dt=0.01', status: 'running', createdAtMs: now - 450000, startedAtMs: now - 440000, updatedAtMs: now - 30000 },
          { branchId: 'b3-trap', runId: 'exp-mock-01', role: 'deep', sessionId: 'subtask-exp-mock-b3', workDir: 'C:\\ws\\.voidia-subtask\\b3', angle: 'implicit-trapezoidal', falsificationCriterion: 'error > 1e-4', prompt: 'solve via trapezoidal', status: 'completed', summary: 'Trapezoidal 稳定收敛至 0.540302', createdAtMs: now - 450000, startedAtMs: now - 440000, finishedAtMs: now - 120000, updatedAtMs: now - 120000 },
        ],
        boardEntries: [
          { seq: 1, entryId: 'bb-m1', runId: 'exp-mock-01', branchId: 'b1-euler', kind: 'dead_end', title: '显式 Euler dt=0.05 失稳', content: '|1 - 50*0.05| = 1.5 > 1，20 步后数值发散，已早停证伪。', evidenceRefs: [], sourceTrust: 'local', createdAtMs: now - 490000 },
          { seq: 2, entryId: 'bb-m2', runId: 'exp-mock-01', branchId: 'b3-trap', kind: 'artifact_candidate', title: '隐式梯形法收敛产物就绪', content: 't=1 误差 < 2e-5，建议提交 Clean-Room 盲验。', evidenceRefs: ['out/ode_compare.json'], sourceTrust: 'local', createdAtMs: now - 120000 },
        ],
      },
    ],
  },
  health: {
    evaluatedAtMs: now - 12000,
    status: 'degraded',
    metrics: {
      cacheHitRate: 0.84,
      cacheBaselineHitRate: 0.91,
      tier1Drifts: 1,
      worldModelConflictRate: 0.04,
      assemblyDropRate: 0.12,
      proactiveIgnoreRate: 0.25,
      proactiveUnansweredStreak: 1,
    },
    alerts: [
      {
        id: 'alt_cache_01',
        metric: 'cache-hit-drop',
        severity: 'warn',
        current: 0.84,
        baseline: 0.91,
        threshold: 0.25,
        diagnosis: '检测到 Tier 1 快照因切入新任务域出现一次版本漂移 (v4→v5)，下轮将自动固化前缀缓存。',
      },
    ],
  },
  memory: (q) => ({
    hits: [
      { id: 'fact_a1c9', kind: 'fact', time: '2026-10-29T14:02:00.000Z', text: `博士偏好：交付要成套（设计依据＋验证步骤＋选型取舍），与「${q}」相关` },
      { id: 'fact_9e02', kind: 'profile', time: null, text: '博士的显卡是 RTX 5080，16 GB 显存' },
      { id: 'sum_33f1', kind: 'summary', time: '2026-11-05T09:30:00.000Z', text: '会话摘要：讨论 VOIDIA 桌面端玻璃盒工作台与双人格自适应视图' },
    ],
  }),
  kb: (q, args) => {
    const docs = MOCK_KB_DOCS
    const totalChunks = docs.reduce((s, d) => s + (d.chunkCount || 0), 0)
    const fullChunks = {
      'kbdoc-opt01#c4': {
        chunk: { chunkId: 'kbdoc-opt01#c4', docId: 'kbdoc-opt01', chunkIndex: 4, heading: '3.2 MTF Evaluation', page: 5, text: 'RMS wavefront error converges below 0.04 waves at 587.6 nm across the 18 degree FOV, without using paraxial approximation.', charStart: 4200, charEnd: 4322, tokenEstimate: 31 },
        document: docs[0],
        citation: '[kb:kb://papers/freeform-singlet.pdf#chunk-4]',
      },
      'kbdoc-opt02#c1': {
        chunk: { chunkId: 'kbdoc-opt02#c1', docId: 'kbdoc-opt02', chunkIndex: 1, heading: 'Tolerancing', page: null, text: 'Compensator back focal length shift is bounded within +/- 0.15 mm under Monte Carlo perturbation.', charStart: 380, charEnd: 478, tokenEstimate: 24 },
        document: docs[1],
        citation: '[kb:kb-dir://C:/voidia-workspace/docs/optics-manual.md#chunk-1]',
      },
    }
    if (args?.chunkId) {
      return fullChunks[args.chunkId] ?? undefined
    }
    const allHits = [
      { chunkId: 'kbdoc-opt01#c4', docId: 'kbdoc-opt01', uri: 'kb://papers/freeform-singlet.pdf', title: 'freeform-singlet.pdf', sourceTrust: 'external', tags: ['optics'], chunkIndex: 4, heading: '3.2 MTF Evaluation', page: 5, snippet: 'RMS wavefront error converges below 0.04 waves at 587.6 nm across the 18 degree FOV.', citation: '[kb:kb://papers/freeform-singlet.pdf#chunk-4]', score: 1.8 },
      { chunkId: 'kbdoc-opt02#c1', docId: 'kbdoc-opt02', uri: 'kb-dir://C:/voidia-workspace/docs/optics-manual.md', title: 'optics-manual.md', sourceTrust: 'local', tags: ['manual'], chunkIndex: 1, heading: 'Tolerancing', page: null, snippet: 'Compensator back focal length shift is bounded within +/- 0.15 mm.', citation: '[kb:kb-dir://C:/voidia-workspace/docs/optics-manual.md#chunk-1]', score: 1.2 },
    ]
    const trimmed = String(q || '').trim()
    const hits = trimmed === '' ? [] : allHits.filter((h) => (h.snippet + h.title + (h.heading || '')).toLowerCase().includes(trimmed.toLowerCase()) || true)
    return { docs, totalChunks, query: trimmed, hits }
  },
  cost: {
    model: { inputTokens: 12450, outputTokens: 2180, cacheReadTokens: 8900, cacheWriteTokens: 1200, usd: 0.0048 },
    consolidation: { inputTokens: 3200, outputTokens: 450, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 0 },
    totalUsd: 0.0048,
    todayUsd: 0.0019,
    capUsd: 10,
    sinceMs: now - 24 * H,
    gate: { ok: true },
    activity: {
      windowDays: 365,
      todayKey: '2026-12-03',
      todayTokens: 6_733_635,
      yearTokens: 38_925_770,
      peakTokens: 10_440_763,
      peakDay: '2026-12-02',
      activeDays: 14,
      days: [
        { day: '2026-11-05', inputTokens: 3467, outputTokens: 439, cacheReadTokens: 15360, cacheWriteTokens: 0, totalTokens: 19266, calls: 5, usd: 0.002 },
        { day: '2026-11-06', inputTokens: 90795, outputTokens: 54297, cacheReadTokens: 4013440, cacheWriteTokens: 0, totalTokens: 4158532, calls: 145, usd: 0.16 },
        { day: '2026-11-07', inputTokens: 56825, outputTokens: 18906, cacheReadTokens: 937216, cacheWriteTokens: 0, totalTokens: 1012947, calls: 103, usd: 0.05 },
        { day: '2026-11-09', inputTokens: 47960, outputTokens: 35236, cacheReadTokens: 1621632, cacheWriteTokens: 0, totalTokens: 1704828, calls: 84, usd: 0.07 },
        { day: '2026-11-12', inputTokens: 29, outputTokens: 15453, cacheReadTokens: 276222, cacheWriteTokens: 74425, totalTokens: 366129, calls: 29, usd: 0.02 },
        { day: '2026-11-13', inputTokens: 210, outputTokens: 80298, cacheReadTokens: 4311149, cacheWriteTokens: 190807, totalTokens: 4582464, calls: 210, usd: 0.19 },
        { day: '2026-11-14', inputTokens: 123, outputTokens: 69236, cacheReadTokens: 5587842, cacheWriteTokens: 273601, totalTokens: 5930802, calls: 123, usd: 0.24 },
        { day: '2026-11-23', inputTokens: 21237, outputTokens: 1429, cacheReadTokens: 69837, cacheWriteTokens: 0, totalTokens: 92503, calls: 7, usd: 0.01 },
        { day: '2026-11-24', inputTokens: 19571, outputTokens: 582, cacheReadTokens: 20913, cacheWriteTokens: 0, totalTokens: 41066, calls: 9, usd: 0.01 },
        { day: '2026-11-29', inputTokens: 810, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 816, calls: 3, usd: 0.001 },
        { day: '2026-11-30', inputTokens: 34692, outputTokens: 1883, cacheReadTokens: 241152, cacheWriteTokens: 0, totalTokens: 277727, calls: 18, usd: 0.02 },
        { day: '2026-12-01', inputTokens: 211751, outputTokens: 31202, cacheReadTokens: 3236960, cacheWriteTokens: 0, totalTokens: 3479913, calls: 131, usd: 0.15 },
        { day: '2026-12-02', inputTokens: 447060, outputTokens: 102692, cacheReadTokens: 9891011, cacheWriteTokens: 0, totalTokens: 10440763, calls: 313, usd: 0.42 },
        { day: '2026-12-03', inputTokens: 521627, outputTokens: 42836, cacheReadTokens: 6169172, cacheWriteTokens: 0, totalTokens: 6733635, calls: 174, usd: 0.28 },
      ],
    },
  },
  trial: {
    dataRoot: 'C:\\voidia-data',
    generatedAt: new Date(now).toISOString(),
    activeProfile: 'deepseek',
    sinceMs: now - 7 * 24 * H,
    tasks: { total: 21, byPhase: { done: 11, verifying: 1 }, crossDayCount: 5, activityDates: ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24'], rejectFixCount: 2 },
    memory: { turns: 324, activeFacts: 59, verifierFacts: 8, inferredCards: 4, firstTurnDate: '2026-10-31', lastTurnDate: '2026-11-24' },
    cost: { model: { entries: 18, inputTokens: 12450, outputTokens: 2180, cacheReadTokens: 8900, cacheWriteTokens: 1200, usd: 0.0048 }, consolidation: { entries: 4, inputTokens: 3200, outputTokens: 450, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 0 }, totalUsd: 0.0048, priceWarning: false },
    proactive: { totalMentions: 24, recentMentions: [] },
    audit: { stopEvents: 1, toolDeniedEvents: 2 },
    kb: { exists: true, docs: 2, chunks: 24 },
    gates: { v1_07_proactiveSampleReady: true, v1_12_stopAuditObserved: 1, v1_13_crossDaysProgress: '5/7', v1_16_dualAccountActive: true, t3a_verifierFactsProgress: '8/20', t3a_rejectFixProgress: '2/5' },
  },
  'context.xray': {
    sessionId: SESSION,
    generatedAtMs: now,
    task: {
      id: 'tsk_01JCX3', title: '整理本周光学仿真数据并出摘要', objective: '汇总 12 组仿真并标出 MTF < 0.3',
      phase: 'verifying', revision: 7, lastCompletedStep: 5, next: '等待博士验收', open: [],
    },
    latest: { turn: 4, step: 2, chain: 'assembly', outcome: 'injected', recordedAtMs: now - 60000, budgetTokens: 64000 },
    attention: {
      budgetTokens: 64000, usedTokens: 18420, remainingTokens: 45580, cacheReadTokens: 84210,
      tierTokens: { tier0: 3200, tier1: 7100, tier2: 5300, tier3: 2820 },
      layers: [
        { tier: 'tier0', tokens: 3200 }, { tier: 'tier1', tokens: 7100 },
        { tier: 'tier2', tokens: 5300 }, { tier: 'tier3', tokens: 2820 },
      ],
      keptChains: ['memory', 'skill', 'task-reminder', 'proactive'],
      droppedChains: ['session-recall'],
      ephemeralChains: ['meter', 'loop-hint'],
      entries: [
        { id: 'memory:fact-optics-mtf', chain: 'memory', tier: 2, tokens: 820, kept: true, delivery: 'persistent' },
        { id: 'memory:fact-preference-summary', chain: 'memory', tier: 2, tokens: 420, kept: true, delivery: 'persistent' },
        { id: 'skill:optics-check', chain: 'skill', tier: 1, tokens: 610, kept: true, delivery: 'persistent' },
        { id: 'task:reminder:01JCX3', chain: 'task-reminder', tier: 3, tokens: 380, kept: true, delivery: 'persistent' },
        { id: 'proactive:note-078', chain: 'proactive', tier: 3, tokens: 240, kept: true, delivery: 'ephemeral-tail' },
        { id: 'session-recall:old', chain: 'session-recall', tier: 3, tokens: 1900, kept: false, dropReason: 'budget' },
      ],
      tier1Version: 'tier1-20261215-a', usedChars: 27418,
    },
    recent: [
      { turn: 4, step: 2, chain: 'assembly', outcome: 'injected', recordedAtMs: now - 60000, usedTokens: 18420, budgetTokens: 64000, cacheReadTokens: 84210, entryCount: 6 },
      { turn: 4, step: 1, chain: 'assembly', outcome: 'injected', recordedAtMs: now - 120000, usedTokens: 17610, budgetTokens: 64000, cacheReadTokens: 77400, entryCount: 5 },
      { turn: 3, step: 2, chain: 'assembly', outcome: 'skipped', recordedAtMs: now - 180000, usedTokens: 0, budgetTokens: 64000, cacheReadTokens: 0, entryCount: 0 },
    ],
  },
  provenance: (_query, args) => {
    const taskId = args?.taskId ?? 'tsk_01JCX3'
    const shaA = 'a3f4'.repeat(16)
    const shaB = '9b71'.repeat(16)
    return {
      taskId,
      items: [
        {
          id: `${taskId}:evidence:0`, kind: 'evidence', source: 'ledger.evidence',
          path: 'C:\\voidia-workspace\\tasks\\zemax-summary.md', sha256: shaA, tag: `file-sha256:${shaA}`,
          producedBy: 'tool:write', recordedAt: now - 3500000,
        },
        {
          id: `${taskId}:evidence:1`, kind: 'evidence', source: 'ledger.evidence',
          path: 'C:\\voidia-workspace\\tasks\\mtf-table.csv', sha256: shaB, tag: `file-sha256:${shaB}`,
          producedBy: 'tool:pwsh', recordedAt: now - 4200000,
        },
      ],
      review: { verdict: 'pending', note: '等待博士验收；数据来自 12 组 Zemax 仿真。' },
      lastRejection: '验收缺 MTF 汇总与低透过组标注',
    }
  },
  snapshots: (_query, args) => {
    const taskId = args?.taskId ?? 'tsk_01JCX3'
    return {
      taskId,
      snapshots: [
        {
          snapshotId: 'snap-optics-0002', taskId, stepNo: 5, backend: 'shadow-git', kind: 'pre-write', toolName: 'write',
          ref: 'refs/voidia/snap-optics-0002', workspaceHash: 'f3a1c2d4', affectedPaths: ['tasks/zemax-summary.md', 'tasks/mtf-table.csv'],
          createdAt: now - 3600000,
        },
        {
          snapshotId: 'snap-optics-0001', taskId, stepNo: 3, backend: 'shadow-git', kind: 'pre-write', toolName: 'pwsh',
          ref: 'refs/voidia/snap-optics-0001', workspaceHash: '1b2c3d4e', affectedPaths: ['tasks/zemax-summary.md'],
          createdAt: now - 7200000,
        },
      ],
      irreversibleActions: [
        { seq: 1, taskId, stepNo: 4, toolName: 'pwsh', actionSummary: '向外部服务提交了一条定时任务', capabilities: ['net:post'], recordedAt: now - 5400000 },
      ],
      undos: [],
    }
  },
}

// ---------------------------------------------------------------- 脚本与截图

const BASE_SCRIPT = [
  [900, host('voidia — 已连接（预览）。\n')],
  [900, status('idle')],
]
const SCRIPT = SCENARIO === 'offline'
  ? [
      [600, { type: 'link', state: 'retry', attempt: 1, delayMs: 1000, message: 'ENOENT C:\\voidia-data\\terminal.endpoint' }],
      [1700, { type: 'link', state: 'retry', attempt: 2, delayMs: 2000, message: 'ENOENT C:\\voidia-data\\terminal.endpoint' }],
      [3800, { type: 'link', state: 'retry', attempt: 3, delayMs: 3000, message: 'ENOENT C:\\voidia-data\\terminal.endpoint' }],
    ]
: SCENARIO === 'pixel-motion'
  ? [
      [600, { type: 'link', state: 'up', message: 'C:\\voidia-data' }],
      [650, host('voidia — 点阵工作台动效验证。\n')],
      [650, status('idle')],
    ]
: SCENARIO === 'react-approval'
  ? [
      [600, { type: 'link', state: 'up', message: 'C:\\voidia-data' }],
      [650, host('voidia — 审批卡片验证。\n')],
      [650, status('idle')],
      [1200, {
        type: 'approval.request', callId: 'ra-approval-1', approvalId: 'appr-ra-1', tool: 'pwsh',
        capabilities: ['shell.exec', 'fs.write:C:\\voidia-workspace'],
        reason: '模型请求在工作区写入验证文件',
        decisionSummary: {
          headline: '允许 pwsh 写入验证文件？',
          reason: '本轮会在工作区写入 1 个像素工作台审批回归验证文件（verify.txt）。',
          scope: ['shell.exec', 'fs.write:C:\\voidia-workspace\\verify.txt'],
          consequence: '仅批准这一次调用，不产生持久授权；拒绝则本次调用不执行。',
          digestShort: '7c2f9a10b1e2d3c4', stepNo: 3, taskRevision: 12,
        },
      }],
      [1200, status('awaiting-approval')],
    ]
: (SCENARIO === 'workbench' || SCENARIO === 'pixel' || SCENARIO === 'pixel-projects' || SCENARIO === 'pixel-actions' || SCENARIO === 'pixel-approval' || SCENARIO === 'pixel-wide' || SCENARIO === 'pixel-a1')
    ? [
        [600, { type: 'link', state: 'up', message: 'C:\\voidia-data' }],
        [650, host('voidia — 已连接（玻璃盒预览）。\n')],
        [650, status('idle')],
        [1600, host('[voidia] 当前沙箱档位：区内修改（workspace-write）\n')],
        [1700, { type: 'action.card', cardId: 'card_demo_1', taskId: 'tsk_01JCQ8', sessionId: SESSION, tool: 'pwsh', capabilities: ['shell.exec'], reason: '后台长任务轮次预算耗尽并进入阻塞态，等待博士解除阻塞或调整预算', phase: 'blocked', createdAtMs: now - 120000 }],
        [1900, { type: 'tool', phase: 'call', callId: `w1-${ts}`, name: 'read', detail: '{"path":"C:\\\\voidia-workspace\\\\paraxial.py"}', kind: 'read', title: 'paraxial.py L1–24', preview: { path: 'C:\\voidia-workspace\\paraxial.py' } }],
        [2040, { type: 'tool', phase: 'result', callId: `w1-${ts}`, name: 'read', detail: '', isError: false, kind: 'read', summary: '读取 12 / 48 行', durationMs: 140, preview: { path: 'C:\\voidia-workspace\\paraxial.py', lang: 'python', offset: 1, totalLines: 48, output: 'def paraxial_image(n, n_p, r, l):\n    # 高斯像距公式\n    return n_p / ((n_p - n) / r + n / l)\n' } }],
        [2080, { type: 'tool', phase: 'call', callId: `w2-${ts}`, name: 'edit', detail: '{"path":"C:\\\\voidia-workspace\\\\paraxial.py"}', kind: 'edit', title: 'paraxial.py', preview: { path: 'C:\\voidia-workspace\\paraxial.py' } }],
        [2220, { type: 'tool', phase: 'result', callId: `w2-${ts}`, name: 'edit', detail: '', isError: false, kind: 'edit', summary: '修改 +3 -1 行', durationMs: 140, preview: { path: 'C:\\voidia-workspace\\paraxial.py', diffs: [{ path: 'C:\\voidia-workspace\\paraxial.py', oldText: 'def paraxial_image(n, n_p, r, l):\n    return n_p / ((n_p - n) / r + n / l)', newText: 'def paraxial_image(n, n_p, r, l):\n    denom = (n_p - n) / r + n / l\n    if abs(denom) < 1e-12:\n        return float("inf")\n    return n_p / denom' }] } }],
        [2260, { type: 'tool', phase: 'call', callId: `w3-${ts}`, name: 'pwsh', detail: '{"command":"python -m pytest tests/test_paraxial.py -q"}', kind: 'shell', title: 'python -m pytest tests/test_paraxial.py -q', preview: { lang: 'pwsh', command: 'python -m pytest tests/test_paraxial.py -q' } }],
        [2420, { type: 'tool', phase: 'result', callId: `w3-${ts}`, name: 'pwsh', detail: '', isError: false, kind: 'shell', summary: 'exit 0 · 2 行', durationMs: 160, exitCode: 0, preview: { lang: 'pwsh', command: 'python -m pytest tests/test_paraxial.py -q', output: '6 passed in 0.14s\n[exit code: 0]' } }],
        [2480, delta('## 光学仿真与工作台状态\n\n收到，博士。已完成 `paraxial.py` 零除保护与回归测试，支持表格、公式与代码高亮：\n\n| 模块 | 版本 | 状态 |\n| :--- | :---: | ---: |\n| `python-docx` | 1.2.0 | 就绪 |\n| `openpyxl` | 3.1.5 | 就绪 |\n| `python-pptx` | 1.0.2 | 就绪 |\n\n球面折射高斯公式（本月剩余 $4.94/$5.00）：\n\n$$\\frac{n\'}{l\'} - \\frac{n}{l} = \\frac{n\' - n}{r}$$\n\n- [x] 启动即展示上次工作脉络与历史回看\n- [x] 战术工具遥测盒（光谱条 · Diff · 终端高亮）')],
        [2620, { type: 'event', kind: 'turn-end', text: '' }],
        [2620, status('idle')],
      ]
    : SCENARIO === 'pages' || SCENARIO === 'qtimeout'
      ? [[300, { type: 'link', state: 'up', message: 'C:\\voidia-data' }], ...BASE_SCRIPT]
      : [
          [900, { type: 'link', state: 'up', message: 'C:\\voidia-data' }],
          ...BASE_SCRIPT,
          [2000, host('[voidia] 当前沙箱档位：区内修改（workspace-write）\n')],
          [2200, delta('收到，博士。我先看一下工作区里')],
          [2350, delta(' voidia-desktop 的渲染层结构。')],
          [2450, { type: 'tool', phase: 'call', callId: `c1-${ts}`, name: 'read', detail: '{"path":"C:\\\\voidia-workspace\\\\README.md"}' }],
          [2700, { type: 'tool', phase: 'result', callId: `c1-${ts}`, name: 'read', detail: '' }],
          [2750, { type: 'tool', phase: 'call', callId: `c2-${ts}`, name: 'pwsh', detail: '{"command":"Get-ChildItem -Recurse renderer | Measure-Object"}' }],
          [2900, delta('\n\n读取完成：README 记录了启动方式与验证命令。')],
          [3000, { type: 'tool', phase: 'call', callId: `c3-${ts}`, name: 'write', detail: '{"path":"C:\\\\voidia-workspace\\\\notes.md"}' }],
          [3050, { type: 'tool', phase: 'result', callId: `c3-${ts}`, name: 'write', detail: '拒绝访问。', isError: true }],
          [4200, { type: 'approval.request', callId: `a1-${ts}`, tool: 'pwsh', capabilities: ['shell.exec', 'fs.read:C:\\voidia-workspace'], reason: '模型请求在工作区执行命令：Get-ChildItem -Recurse renderer | Measure-Object' }],
          [4200, status('awaiting-approval')],
        ]

if (SCENARIO === 'pixel-approval') {
  SCRIPT.push(
    [3500, {
      type: 'approval.request', callId: 'px-approval-1', approvalId: 'appr-px-1', tool: 'pwsh',
      capabilities: ['shell.exec', 'fs.write:C:\\voidia-workspace'],
      reason: '模型请求在工作区写入验证文件（像素工作台审批回归）',
      decisionSummary: {
        headline: '允许 pwsh 写入验证文件？',
        reason: '本轮会在工作区写入 1 个像素工作台审批回归验证文件（verify.txt）。',
        scope: ['shell.exec', 'fs.write:C:\\voidia-workspace\\verify.txt'],
        consequence: '仅批准这一次调用，不产生持久授权；拒绝则本次调用不执行。',
        digestShort: '7c2f9a10b1e2d3c4', stepNo: 3, taskRevision: 12,
      },
    }],
    [3500, status('awaiting-approval')],
  )
}

if (SCENARIO === 'pixel-a1') {
  SCRIPT.push(
    [7300, {
      type: 'approval.request', callId: 'px-a1-approval', approvalId: 'appr-a1-1', tool: 'pwsh',
      capabilities: ['shell.exec', 'fs.write:C:\\voidia-workspace\\tasks\\mtf-table.csv'],
      reason: '模型请求写入 MTF 汇总表',
      decisionSummary: {
        headline: '允许 pwsh 写入 MTF 汇总表？',
        reason: '本轮会覆盖 tasks/mtf-table.csv，并把 12 组仿真中 MTF 低于 0.3 的 3 组标出来。',
        scope: ['shell.exec', 'fs.write:C:\\voidia-workspace\\tasks\\mtf-table.csv'],
        consequence: '仅批准这一次调用，不产生持久授权；拒绝则本次调用不执行。',
        digestShort: '9f1c2e3a4b5d6e7f', stepNo: 5, taskRevision: 7,
      },
    }],
    [7300, status('awaiting-approval')],
  )
}

// ---- pixel-motion：六项帧动效的确定性验证脚本 ----
const MOTION_NUM_JS = `(() => {
  const P = window.__VOIDIA_PIXEL__;
  if (window.__motionNumStarted) return 'num-demo-already-started';
  window.__motionNumStarted = true;
  const el = document.querySelector('[data-dm-key="overview.open"]');
  if (!el) return 'no-dot-number';
  el.dataset.dmValue = '128';
  P.motion.enhanceNumbers(el);
  return { from: '4', to: '128', unitsStopMs: 14 * 40, tensStopMs: 22 * 40, hundredsStopMs: 31 * 40 };
})()`
const MOTION_HOVER_IN_JS = `(async () => {
  const P = window.__VOIDIA_PIXEL__;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const card = document.querySelector('.panel-scroll .stat-tile');
  if (!card) return 'no-stat-tile';
  const snap = () => {
    const s = P.motion.hoverSnapshot();
    const cs = getComputedStyle(card, '::before');
    return { level: s.level, attr: card.getAttribute('data-hover-dots'), bgSize: cs.backgroundSize, bgImage: cs.backgroundImage.slice(0, 85), opacity: cs.opacity };
  };
  card.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
  const out = [];
  await wait(10); out.push(snap());
  await wait(50); out.push(snap());
  await wait(55); out.push(snap());
  await wait(55); out.push(snap());
  await wait(45); out.push(snap());
  window.__hoverInSamples = out;
  return out;
})()`
const MOTION_HOVER_OUT_JS = `(async () => {
  const P = window.__VOIDIA_PIXEL__;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const card = document.querySelector('.panel-scroll .stat-tile');
  if (!card) return 'no-stat-tile';
  const snap = () => {
    const s = P.motion.hoverSnapshot();
    return { level: s.level, attr: card.getAttribute('data-hover-dots') };
  };
  card.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
  const out = [];
  await wait(5); out.push(snap());
  await wait(42); out.push(snap());
  await wait(45); out.push(snap());
  await wait(50); out.push(snap());
  await wait(40); out.push(snap());
  return out;
})()`
const MOTION_OPEN_TASKS_JS = `(async () => {
  const P = window.__VOIDIA_PIXEL__;
  if (window.__motionOpenTasks) return 'tasks-demo-already-started';
  window.__motionOpenTasks = true;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  P.openPanel('tasks');
  const out = [];
  await wait(80); out.push({ at: 80, state: P.getDissolveState() });
  await wait(80); out.push({ at: 160, state: P.getDissolveState() });
  await wait(100); out.push({ at: 260, state: P.getDissolveState() });
  await wait(100); out.push({ at: 360, state: P.getDissolveState() });
  await wait(100); out.push({ at: 460, state: P.getDissolveState(), overlays: document.querySelectorAll('.dissolve-overlay').length });
  return out;
})()`
const MOTION_SEND_JS = `(async () => {
  const P = window.__VOIDIA_PIXEL__;
  if (window.__motionSendStarted) return 'send-demo-already-started';
  window.__motionSendStarted = true;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  P.sendText('核对 12 项结果，3 分钟后汇报');
  const samples = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 1950) {
    const cur = document.querySelector('.msg-ai .tw-cursor');
    const body = document.querySelector('.msg-ai .msg-body');
    const last = [...P.state.streams.voidia].filter((x) => x.type === 'assistant').at(-1);
    samples.push({
      ms: Date.now() - t0,
      cursorExists: !!cur,
      cursorVisible: !!cur && !cur.classList.contains('is-off'),
      shown: last && last.tw ? last.tw.shown : null,
      streaming: !!last && last.streaming === true,
      nums: document.querySelectorAll('.msg-ai .num').length,
      bodyLen: body ? body.innerText.length : 0,
    });
    await wait(28);
  }
  window.__twSamples = samples;
  return { samples: samples.length };
})()`
const MOTION_FINAL_JS = `(() => {
  const P = window.__VOIDIA_PIXEL__;
  const s = window.__twSamples || [];
  const firstCursor = s.findIndex((x) => x.cursorExists);
  const seq = firstCursor >= 0 ? s.slice(firstCursor) : [];
  const vis = [];
  let prev = null;
  for (const x of seq) {
    if (x.cursorVisible !== prev) { vis.push({ ms: x.ms, visible: x.cursorVisible, shown: x.shown }); prev = x.cursorVisible }
  }
  const last = [...P.state.streams.voidia].filter((x) => x.type === 'assistant').at(-1);
  return {
    sampleCount: s.length, firstCursorMs: firstCursor >= 0 ? s[firstCursor].ms : null,
    visibilityTransitions: vis,
    highlightedNumbers: [...document.querySelectorAll('.msg-ai .num')].map((x) => x.textContent),
    cursorPresent: !!document.querySelector('.tw-cursor'),
    typingBodies: document.querySelectorAll('.msg-ai .msg-body.is-typing').length,
    tw: last ? !!last.tw : null,
    msgText: last ? last.text : '',
    badge: document.querySelector('.task-item') ? document.querySelector('.task-item .t-title').textContent : null,
  };
})()`

/** [毫秒, 名字, 截图前执行的页面脚本, 可选：距截图多少毫秒执行（默认 900）] */
const SHOT_BANK = {
  offline: [[400, 'offline-boot'], [5200, 'offline-after']],
  workbench: [
    [220, 'wb-01-boot'],
    [3100, 'wb-02-overview'],
    [4100, 'wb-02a-token-daily', `document.querySelector('.ta-card')?.scrollIntoView({ block: 'center' })`],
    [5300, 'wb-02a-token-weekly', `document.querySelector('.ta-modes button[data-mode=weekly]')?.click()`],
    [6500, 'wb-02a-token-cum', `document.querySelector('.ta-modes button[data-mode=cumulative]')?.click()`],
    [7700, 'wb-02b-tool-inspect', `document.querySelector('.ta-modes button[data-mode=daily]')?.click(); document.querySelector('.tdeck .td-toggle')?.click(); setTimeout(() => { document.querySelectorAll('.td-row')[1]?.click(); document.querySelectorAll('.td-row')[2]?.click(); document.querySelector('.tdeck')?.scrollIntoView({ block: 'start' }) }, 120)`],
    [8800, 'wb-02c-focus-chat', `document.getElementById('btn-focus')?.click(); document.getElementById('rail-toggle')?.click()`],
    [9900, 'wb-02d-transcript', `document.getElementById('btn-focus')?.click(); document.getElementById('rail-toggle')?.click(); setTimeout(() => window.WB.openTranscriptModal('voidia-serve-8832-mx71x7ld', '打包 Word/Excel/PPT 办公工具箱'), 150)`],
    [11000, 'wb-03-tasks', `document.getElementById('modal-no')?.click(); setTimeout(() => document.querySelector('[data-panel=tasks]').click(), 120)`],
    [12100, 'wb-06-priestess', `document.querySelector('[data-persona=priestess]').click()`],
    [13200, 'wb-07-sessions', `document.querySelector('[data-persona=voidia]').click(); setTimeout(() => document.querySelector('[data-panel=sessions]').click(), 180)`],
    [14300, 'wb-10-health', `document.querySelector('[data-panel=health]').click()`],
  ],
  full: [[350, '01-boot'], [1100, '02-boot-ok'], [3200, '03-chat'], [5600, '04-approval'], [7600, '05-after'], [8600, '06-palette']],
  pages: [
    [2600, 'p1-tasks', `document.querySelector('[data-page=tasks]').click()`],
    [3600, 'p2-task-cancel', `[...document.querySelectorAll('.pacts .pbtn')].find(b => b.textContent.includes('取消任务'))?.click()`],
    [4600, 'p3-sessions', `document.getElementById('confirm-no').click(); document.getElementById('page-back').click(); setTimeout(() => document.querySelector('[data-page=sessions]').click(), 450)`],
    [5800, 'p4-memory', `document.getElementById('page-back').click(); setTimeout(() => { document.querySelector('[data-page=memory]').click(); setTimeout(() => { const i = document.querySelector('.psearch input'); i.value = '偏好'; i.form.requestSubmit() }, 100) }, 450)`],
    [7000, 'p5-intents', `document.getElementById('page-back').click(); setTimeout(() => document.querySelector('[data-page=intents]').click(), 450)`],
    [8200, 'p6-after-act', `[...document.querySelectorAll('.prow .pbtn')].find(b => b.textContent.includes('取消'))?.click(); setTimeout(() => document.getElementById('confirm-yes').click(), 200)`],
  ],
  qtimeout: [
    [2400, 'q1-loading', `document.querySelector('[data-page=tasks]').click()`],
    [6400, 'q2-timeout'],
  ],
  'react-topbar': [
    [1300, 'tb-01-topbar'],
    [1600, 'tb-02-probe', `(() => {
      const norm = (el) => {
        if (!el) return null;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return { cls: String(el.className || '').slice(0, 80), region: cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region') || '', rect: { x: Math.round(r.x), w: Math.round(r.width), h: Math.round(r.height) } };
      };
      const header = document.querySelector('header');
      if (!header) return 'no-header';
      const brand = header.children[0];
      const grip = header.querySelector('.window-drag');
      const nav = header.querySelector('nav');
      const tabs = nav ? [...nav.querySelectorAll('button')] : [];
      const lastTab = tabs[tabs.length - 1];
      const right = header.children[header.children.length - 1];
      const navR = nav ? nav.getBoundingClientRect() : null;
      const lastR = lastTab ? lastTab.getBoundingClientRect() : null;
      return { header: norm(header), brand: norm(brand), grip: norm(grip), nav: norm(nav), tab: norm(tabs[0]), right: norm(right), tabs: tabs.length, gapAfterTabs: navR && lastR ? Math.round(navR.right - lastR.right) : null };
    })()`],
  ],
  'react-heatmap': [
    [1200, 'thm-01-overview'],
    [1700, 'thm-02-probe', `(() => {
      const card = document.querySelector('[aria-label="Token 活动"]');
      if (!card) return 'no-card';
      const cells = [...card.querySelectorAll('[role="gridcell"]')];
      const levels = {};
      for (const c of cells) { const lv = c.dataset.level || '?'; levels[lv] = (levels[lv] || 0) + 1; }
      const months = [...card.querySelectorAll('.thm-month')].map((m) => m.textContent);
      const stats = [...card.querySelectorAll('.thm-stat')].map((s) => s.textContent.trim().replace(/\\s+/g, ' '));
      const cache = card.querySelector('.thm-cache-text') ? card.querySelector('.thm-cache-text').textContent : null;
      const badge = card.querySelector('.thm-cache-badge') ? card.querySelector('.thm-cache-badge').textContent : null;
      const before = card.querySelector('.thm-detail-text') ? card.querySelector('.thm-detail-text').textContent : null;
      const target = card.querySelector('[data-day="2026-11-05"]');
      if (target) target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: null }));
      return { cells: cells.length, active: cells.filter((c) => Number(c.dataset.value) > 0).length, levels, months, stats, cache, badge, before };
    })()`],
    [2100, 'thm-03-hover', `(() => {
      const card = document.querySelector('[aria-label="Token 活动"]');
      const after = card && card.querySelector('.thm-detail-text') ? card.querySelector('.thm-detail-text').textContent : null;
      const sel = card && card.querySelector('[data-day="2026-11-05"]');
      return { detailAfter: after, targetLevel: sel ? sel.dataset.level : null, hasSelected: !!(card && card.querySelector('.thm-cell.is-selected')) };
    })()`],
  ],
  pixel: [
    [2700, 'px-01-overview'],
    [3900, 'px-02-tasks', `window.__VOIDIA_PIXEL__.openPanel('tasks')`],
    [5000, 'px-03-memory', `window.__VOIDIA_PIXEL__.state.ui.memTab='memory'; window.__VOIDIA_PIXEL__.state.ui.memQuery='光学'; window.__VOIDIA_PIXEL__.openPanel('memory')`],
    [6100, 'px-04-proactive', `window.__VOIDIA_PIXEL__.openPanel('proactive')`],
    [7200, 'px-05-assets', `window.__VOIDIA_PIXEL__.openPanel('assets')`],
    [8300, 'px-06-devices', `window.__VOIDIA_PIXEL__.openPanel('devices')`],
    [9400, 'px-07-health', `window.__VOIDIA_PIXEL__.openPanel('health')`],
    [10500, 'px-08-sessions', `window.__VOIDIA_PIXEL__.openPanel('sessions')`],
    [11600, 'px-09-explore', `window.__VOIDIA_PIXEL__.openPanel('explore')`],
    [12700, 'px-10-files', `window.__VOIDIA_PIXEL__.openPanel('files')`],
    [13800, 'px-11-priestess', `window.__VOIDIA_PIXEL__.openPanel('overview'); document.querySelector('.persona-switch [data-view=priestess]').click()`],
  ],
  // Wave 5 React 渲染层巡检（--renderer=react --scenario=react）：总览 → 任务 → 溶解中 → 普瑞赛斯 → 普瑞赛斯任务。
  react: [
    [1800, 'rx-01-overview'],
    [3600, 'rx-02-tasks', `[...document.querySelectorAll('nav button')].find(b => b.title.startsWith('任务'))?.click()`],
    [3900, 'rx-03-dissolve-mid', `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      [...document.querySelectorAll('nav button')].find(b => b.title.startsWith('总览'))?.click();
      await wait(150);
      const o = document.querySelector('.dissolve-overlay');
      return o ? { phase: o.dataset.phase, removed: o.dataset.removed, shown: o.dataset.shown, layers: o.querySelectorAll('.dissolve-layer').length } : null;
    })()`, 250],
    [4700, 'rx-04-overview-after-dissolve'],
    [5800, 'rx-05-priestess', `document.querySelector('button[title="切换人格视图"]')?.click()`],
    [6700, 'rx-06-priestess-tasks', `[...document.querySelectorAll('nav button')].find(b => b.title.startsWith('任务'))?.click()`],
    [7800, 'rx-07-sentinel', `document.querySelector('button[title="切换人格视图"]')?.click(); [...document.querySelectorAll('nav button')].find(b => b.title.startsWith('哨兵'))?.click()`],
    [8800, 'rx-08-runs', `[...document.querySelectorAll('nav button')].find(b => b.title.startsWith('运行'))?.click()`],
    [9800, 'rx-09-proactive', `[...document.querySelectorAll('nav button')].find(b => b.title.startsWith('主动'))?.click()`],
    [10800, 'rx-10-evolution', `[...document.querySelectorAll('nav button')].find(b => b.title.startsWith('演进'))?.click()`],
    [11800, 'rx-11-devices', `[...document.querySelectorAll('nav button')].find(b => b.title.startsWith('设备'))?.click()`],
    [12800, 'rx-12-memory', `[...document.querySelectorAll('nav button')].find(b => b.title.startsWith('记忆'))?.click()`],
    [13800, 'rx-13-explore', `[...document.querySelectorAll('nav button')].find(b => b.title.startsWith('探索'))?.click()`],
    [14800, 'rx-14-files', `[...document.querySelectorAll('nav button')].find(b => b.title.startsWith('文件'))?.click()`],
    [15600, 'rx-15-file-preview', `[...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('cleanup.py'))?.click()`, 400],
  ],
  'react-chat': [
    [2600, 'rc-01-stream'],
    [3300, 'rc-02-send', `(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const ta = document.querySelector('textarea[aria-label="消息输入"]');
      if (!ta) return { error: 'no textarea' };
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '请汇报当前工作区状态');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(80);
      const btn = [...document.querySelectorAll('button[type="submit"]')].find(b => (b.textContent || '').includes('发送'));
      if (!btn || btn.disabled) return { error: 'send disabled', disabled: btn ? btn.disabled : null };
      btn.click();
      return { ok: true, value: ta.value };
    })()`],
    [3950, 'rc-03-after-reply'],
    [4700, 'rc-04-approval'],
    [5200, 'rc-05-allow', `[...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('允许一次'))?.click()`],
    [6100, 'rc-06-after-answer'],
  ],
  'react-approval': [
    [1700, 'ra-01-approval'],
    [2800, 'ra-02-probe', `(() => {
      const card = document.querySelector('[role="alertdialog"]');
      if (!card) return 'no-card';
      const timer = card.querySelector('[role="timer"]');
      const h2 = card.querySelector('h2');
      return { timer: timer ? timer.textContent : null, headline: h2 ? h2.textContent : null, consequence: card.textContent.includes('仅批准这一次调用'), meta: card.textContent.includes('7c2f9a10b1e2d3c4'), scope: card.textContent.includes('fs.write:C:\\\\voidia-workspace\\\\verify.txt') };
    })()`],
    [3400, 'ra-03-allow-y', `(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', bubbles: true })); return 'y'; })()`],
    [4400, 'ra-04-after-y', `(() => ({ cards: document.querySelectorAll('[role="alertdialog"]').length, phase: document.querySelector('header') ? document.querySelector('header').textContent.includes('IDLE') : null }))()`],
  ],
  'react-palette': [
    [1200, 'rp-01-type', `(() => { const ta = document.querySelector('textarea[aria-label="消息输入"]'); if (!ta) return 'no-input'; const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(ta, '/sw'); ta.dispatchEvent(new Event('input', { bubbles: true })); return 'typed'; })()`],
    [1600, 'rp-02-palette'],
    [1900, 'rp-03-probe', `(() => { const box = document.querySelector('[role="listbox"]'); return { open: !!box, options: box ? [...box.querySelectorAll('[role="option"]')].map((b) => { const els = b.querySelectorAll('b'); return els[0] ? els[0].textContent : ''; }) : [] }; })()`],
    [3500, 'rp-04-enter', `(() => { const ta = document.querySelector('textarea[aria-label="消息输入"]'); if (!ta) return 'no-input'; ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 'enter'; })()`],
    [3900, 'rp-05-after-pick', `(() => { const ta = document.querySelector('textarea[aria-label="消息输入"]'); return { value: ta ? ta.value : null, palette: !!document.querySelector('[role="listbox"]'), focused: document.activeElement === ta }; })()`],
  ],
  'react-resize': [
    [1200, 'rs-01-base', `(() => { const el = document.querySelector('[aria-label="对话"]'); const d = document.querySelector('[role="separator"][aria-label="调整对话栏宽度"]'); if (!el || !d) return { error: 'missing', aside: !!el, divider: !!d }; window.__rs0 = Math.round(el.getBoundingClientRect().width); return { base: window.__rs0 }; })()`],
    [1500, 'rs-02-key', `(() => { const d = document.querySelector('[role="separator"][aria-label="调整对话栏宽度"]'); if (!d) return 'no-divider'; d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); return 'sent'; })()`],
    [1800, 'rs-03-after-key', `(() => { const el = document.querySelector('[aria-label="对话"]'); return { base: window.__rs0, now: el ? Math.round(el.getBoundingClientRect().width) : null, saved: localStorage.getItem('voidia.grid.commsWidth') }; })()`],
    [2100, 'rs-04-reset', `(() => { const d = document.querySelector('[role="separator"][aria-label="调整对话栏宽度"]'); if (!d) return 'no-divider'; d.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return 'reset'; })()`],
    [2400, 'rs-05-after-reset', `(() => { const el = document.querySelector('[aria-label="对话"]'); return { now: el ? Math.round(el.getBoundingClientRect().width) : null, saved: localStorage.getItem('voidia.grid.commsWidth') }; })()`],
    [2700, 'rs-06-drag', `(() => { const d = document.querySelector('[role="separator"][aria-label="调整对话栏宽度"]'); if (!d) return 'no-divider'; d.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0, clientX: 1000 })); d.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 900 })); d.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 900 })); return 'dragged'; })()`],
    [3100, 'rs-07-after-drag', `(() => { const el = document.querySelector('[aria-label="对话"]'); return { base: window.__rs0, now: el ? Math.round(el.getBoundingClientRect().width) : null, saved: localStorage.getItem('voidia.grid.commsWidth') }; })()`],
  ],
  'react-history': [
    [1500, 'rh-01-history-top', `(() => {
      const el = document.querySelector('[aria-label="消息流"]');
      if (!el) return { error: 'no stream' };
      el.scrollTop = 0;
      return { top: el.scrollTop, children: el.children.length, md: el.querySelectorAll('.md').length, mdCode: el.querySelectorAll('.md code').length, lists: el.querySelectorAll('.md ul, .md ol').length };
    })()`],
  ],
  'pixel-motion': [
    [3000, 'mo-01-overview'],
    [3400, 'mo-02-chart-revealing', `(async () => {
      const P = window.__VOIDIA_PIXEL__;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      P.replayCharts();
      await wait(280);
      const on = [...document.querySelectorAll('.dc-dot.is-on')];
      const latest = document.querySelector('.dc-dot.is-latest');
      const col = latest && latest.closest('.dc-col');
      return { lit: on.length, latest: latest && { col: Number(col.dataset.col), row: Number(latest.dataset.row) }, total: document.querySelectorAll('.dc-dot').length };
    })()`, 280],
    [4900, 'mo-03-chart-complete'],
    [5300, 'mo-04-hover-level4', MOTION_HOVER_IN_JS, 245],
    [5600, 'mo-05-hover-leaving-level2', MOTION_HOVER_OUT_JS, 55],
    [6100, 'mo-06-hover-restored'],
    [6750, 'mo-07-number-rolling', MOTION_NUM_JS, 250],
    [7300, 'mo-08-number-unit-stopped', MOTION_NUM_JS, 50],
    [7800, 'mo-09-number-settled', MOTION_NUM_JS, 50],
    [8400, 'mo-10-loader-early', `(async () => {
      const P = window.__VOIDIA_PIXEL__;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      P.restartLoader();
      await wait(55);
      return { state: P.getLoaderState(), on: document.querySelectorAll('#frameLoader .fl-cells i.is-on').length, pct: document.querySelector('#frameLoader .fl-pct').textContent, checkVisible: getComputedStyle(document.querySelector('#frameLoader .fl-check')).display !== 'none' };
    })()`, 55],
    [9000, 'mo-11-loader-complete', `(async () => {
      const P = window.__VOIDIA_PIXEL__;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      P.completeLoader();
      await wait(100);
      return { state: P.getLoaderState(), on: document.querySelectorAll('#frameLoader .fl-cells i.is-on').length, pct: document.querySelector('#frameLoader .fl-pct').textContent, checkVisible: getComputedStyle(document.querySelector('#frameLoader .fl-check')).display !== 'none', checkBoxes: document.querySelectorAll('#frameLoader .fl-check svg rect').length };
    })()`, 140],
    [9900, 'mo-12-dissolve-out', MOTION_OPEN_TASKS_JS, 180],
    [10220, 'mo-13-dissolve-in', `(() => { const P = window.__VOIDIA_PIXEL__; return { state: P.getDissolveState(), tasks: document.querySelectorAll('.task-item').length, overlays: document.querySelectorAll('.dissolve-overlay').length }; })()`, 30],
    [10620, 'mo-14-tasks-after-dissolve', `(() => { const P = window.__VOIDIA_PIXEL__; return { overlays: document.querySelectorAll('.dissolve-overlay').length, tasks: document.querySelectorAll('.task-item').length, title: document.getElementById('panelTitle').textContent, loader: P.getLoaderState() }; })()`, 30],
    [11370, 'mo-15-cursor-blink', MOTION_SEND_JS, 270],
    [12050, 'mo-16-cursor-typing-digits'],
    [13400, 'mo-17-cursor-gone', MOTION_FINAL_JS, 30],
  ],
  'pixel-projects': [
    [3200, 'projects', "(async()=>{window.__VOIDIA_PIXEL__.openPanel('sessions'); await new Promise(r=>setTimeout(r,650)); return document.querySelector('.project-group summary').innerText})()"],
    [4700, 'assigned', "(async()=>{const picker=document.querySelector('.project-row select'); picker.selectedIndex=1; picker.dispatchEvent(new Event('change')); await new Promise(r=>setTimeout(r,650)); return document.querySelector('.project-group').innerText})()",1100],
    [6200, 'created', "(async()=>{document.querySelector('.project-group .project-head button').click(); await new Promise(r=>setTimeout(r,650)); return document.querySelector('.project-group').innerText})()",1100],
  ],
  'pixel-actions': [
    [2700, 'pa-01-overview'],
    [4000, 'pa-02-task-rejected', `(async()=>{
      const P = window.__VOIDIA_PIXEL__; const wait = ms => new Promise(r => setTimeout(r, ms));
      P.openPanel('tasks'); await wait(500);
      const b = [...document.querySelectorAll('.task-detail .btn')].find(x => x.textContent.trim() === '驳回');
      if (!b) return 'no-reject-button';
      b.click(); await wait(120);
      const ta = document.querySelector('#modalRoot textarea');
      if (!ta) return 'no-modal-textarea';
      ta.value = '验收缺 MTF 汇总与低透过组标注'; ta.dispatchEvent(new Event('input', { bubbles: true }));
      const sub = [...document.querySelectorAll('#modalRoot .dialog-foot .btn')].find(x => x.textContent.trim() === '提交');
      if (!sub) return 'no-submit';
      sub.click(); await wait(900);
      const t = P.state.tasks && P.state.tasks.tasks.find(x => x.id === 'tsk_01JCX3');
      return { phase: t && t.phase, rev: t && t.revision, rejection: t && t.lastRejection, modal: !!document.querySelector('#modalRoot .overlay') };
    })()`],
    [5200, 'pa-03-memory-pinned', `(async()=>{
      const P = window.__VOIDIA_PIXEL__; const wait = ms => new Promise(r => setTimeout(r, ms));
      P.state.ui.memTab = 'memory'; P.state.ui.memQuery = '光学'; P.openPanel('memory'); await wait(500);
      const b = [...document.querySelectorAll('.hit-actions .btn')].find(x => x.textContent.trim() === '永久钉住');
      if (!b) return 'no-pin-button';
      b.click(); await wait(700);
      return { receipts: P.state.receipts.slice(-2).map(x => x.receipt), buttons: [...document.querySelectorAll('.hit-actions .btn')].slice(0, 3).map(x => x.textContent.trim()) };
    })()`],
    [6300, 'pa-04-chat-sent', `(async()=>{
      const P = window.__VOIDIA_PIXEL__; const wait = ms => new Promise(r => setTimeout(r, ms));
      P.openPanel('overview'); await wait(150);
      const inp = document.getElementById('input'); inp.value = '检查当前任务状态';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('sendBtn').click(); await wait(900);
      const last = P.state.streams.voidia.at(-1);
      return { lastType: last && last.type, lastText: (last && last.text || '').slice(0, 80), busy: P.state.busy, turns: P.state.stats.turns };
    })()`],
    [7400, 'pa-05-model-effort', `(async()=>{
      const P = window.__VOIDIA_PIXEL__; const wait = ms => new Promise(r => setTimeout(r, ms));
      P.openPanel('sessions'); await wait(500);
      const b = [...document.querySelectorAll('.effort-row .btn')].find(x => x.textContent.trim() === 'LOW');
      if (!b) return 'no-low-button';
      b.click(); await wait(700);
      return { effort: P.state.model && P.state.model.reasoningEffort, receipt: P.state.receipts.at(-1) && P.state.receipts.at(-1).receipt };
    })()`],
  ],
  'pixel-approval': [
    [2700, 'pa-appr-01-before'],
    [4500, 'pa-appr-02-approval'],
    [6000, 'pa-appr-03-allowed', `(async()=>{
      const P = window.__VOIDIA_PIXEL__; const wait = ms => new Promise(r => setTimeout(r, ms));
      const b = document.querySelector('.approval-card .btn.primary'); if (!b) return 'no-allow-button';
      b.click(); await wait(1000);
      return { approvalCleared: P.state.approval === null, phase: P.state.phase, busy: P.state.busy, lastEvent: P.state.streams.voidia.at(-1) && (P.state.streams.voidia.at(-1).text || P.state.streams.voidia.at(-1).type) };
    })()`],
  ],
  'pixel-wide': [
    [2700, 'pw-01-default'],
    [4000, 'pw-02-chat-wide', `(()=>{
      const comms = document.querySelector('.comms');
      const before = Math.round(comms.getBoundingClientRect().width);
      const divider = document.getElementById('chatDivider');
      const box = divider.getBoundingClientRect();
      const x = Math.round(box.left + box.width / 2);
      const base = { bubbles: true, pointerId: 1, button: 0 };
      divider.dispatchEvent(new PointerEvent('pointerdown', { ...base, clientX: x }));
      divider.dispatchEvent(new PointerEvent('pointermove', { ...base, clientX: x - 96 }));
      divider.dispatchEvent(new PointerEvent('pointerup', { ...base, clientX: x - 96 }));
      const after = Math.round(comms.getBoundingClientRect().width);
      document.getElementById('chatWide').click();
      const P = window.__VOIDIA_PIXEL__;
      return { beforeDrag: before, afterDrag: after, chatWide: P.state.chatWide, shellClass: document.querySelector('.shell').className, commsWidth: Math.round(comms.getBoundingClientRect().width) };
    })()`],
  ],
  'pixel-a1': [
    [2600, 'a1-01-overview'],
    [3800, 'a1-02-xray', `(() => { window.__VOIDIA_PIXEL__.setXrayOpen(true); return 'xray-open'; })()`],
    [5000, 'a1-03-provenance', `(async () => {
      const P = window.__VOIDIA_PIXEL__; const wait = ms => new Promise(r => setTimeout(r, ms));
      P.setXrayOpen(false);
      const t = P.state.tasks && P.state.tasks.tasks.find(x => x.id === 'tsk_01JCX3');
      if (!t) return 'no-task';
      void P.openProvenance(t); await wait(700);
      return { dialog: !!document.querySelector('#modalRoot .dialog'), provItems: document.querySelectorAll('#modalRoot .prov-item').length };
    })()`],
    [6100, 'a1-04-undo-dialog', `(async () => {
      const P = window.__VOIDIA_PIXEL__; const wait = ms => new Promise(r => setTimeout(r, ms));
      const close = [...document.querySelectorAll('#modalRoot .dialog-foot .btn')].find(x => x.textContent.trim() === '关闭');
      if (close) close.click(); await wait(100);
      const t = P.state.tasks && P.state.tasks.tasks.find(x => x.id === 'tsk_01JCX3');
      if (!t) return 'no-task';
      void P.openUndoDialog(t); await wait(700);
      return {
        dialog: !!document.querySelector('#modalRoot .dialog'),
        snapshots: document.querySelectorAll('#modalRoot .undo-snap').length,
        options: document.querySelectorAll('#modalRoot select option').length,
        irreversibleWarn: !!document.querySelector('#modalRoot .undo-warn'),
      };
    })()`],
    [7200, 'a1-05-undo-done', `(async () => {
      const P = window.__VOIDIA_PIXEL__; const wait = ms => new Promise(r => setTimeout(r, ms));
      const submit = [...document.querySelectorAll('#modalRoot .dialog-foot .btn')].find(x => x.textContent.trim() === '确认回退');
      if (!submit) return 'no-undo-submit';
      submit.click(); await wait(900);
      return { dialogClosed: !document.querySelector('#modalRoot .dialog'), receipt: P.state.receipts.at(-1) && P.state.receipts.at(-1).receipt, domain: P.state.receipts.at(-1) && P.state.receipts.at(-1).domain };
    })()`],
    [8400, 'a1-06-approval-card'],
    [9600, 'a1-07-approval-timeout', `(() => {
      const P = window.__VOIDIA_PIXEL__;
      const before = P.state.approval !== null;
      P.state.approvalShownAt = Date.now() - 31000;
      P.renderApproval();
      return { before, stillPending: P.state.approval !== null, countdown: document.querySelector('.approval-countdown') && document.querySelector('.approval-countdown').textContent, primary: !!document.querySelector('.approval-card .btn.primary') };
    })()`],
  ],
}
// Explicit opt-in for the disposable project fixture only.
if (SCENARIO === 'pixel-projects' && process.argv.includes('--test-shelf') &&
    /^voidia-shelf-[a-f0-9-]+$/.test(path.basename(path.dirname(VOIDIA_WORKSPACE)))) {
  SHOT_BANK[SCENARIO].push([11380, 'trash-preview'], [15900, 'shelves', `(async()=>{
    const click = async selector => {
      const b = document.querySelector(selector)
      if (!b || b.disabled) throw Error(selector)
      b.click()
      await new Promise(r=>setTimeout(r,400))
    }
    const result = []
    const counts = () => result.push(document.querySelector('.session-views').innerText)
    await click('.project-git button')
    await click('.project-group .project-row:nth-child(2) .session-actions button')
    counts()
    await click('.session-views button:nth-child(2)')
    await click('.session-actions button:last-child')
    await click('#modalRoot .dialog-foot button:last-child')
    counts()
    await click('.session-views button:first-child')
    await click('.project-actions button:first-child')
    counts()
    await click('.session-views button:nth-child(2)')
    await click('.project-actions button:last-child')
    await click('#modalRoot .dialog-foot button:last-child')
    counts()
    await click('.session-views button:nth-child(3)')
    await click('.session-views button.danger')
    const preview = document.querySelector('#modalRoot .dialog-body').innerText
    if (!preview.includes('sample') || !preview.includes('mock-project-')) throw Error('preview missing group members')
    result.push('preview verified')
    await click('#modalRoot .dialog-foot button.ghost')
    await click('.project-actions button:first-child')
    counts()
    await click('.session-actions button')
    counts()
    await click('.session-views button:first-child')
    return result
  })()`,9200])
}
const SHOTS = SHOT_BANK[SCENARIO]
const SHOT_PLAN = IS_PIXEL ? (SHOT_BANK[SCENARIO] ?? SHOT_BANK.pixel ?? []) : SHOTS

// ---------------------------------------------------------------- owner/mutate 模拟执行器

let patchSeq = 0
function handleMockMutate(push, { id, op, args = {} }) {
  const fail = (code, message) => push({ type: 'owner/mutate.result', id, op, ok: false, error: { code, message } })
  const ok = (domain, patch, data, receipt) => {
    const seq = ++patchSeq
    push({ type: 'state/patch', seq, domain, op, patch, receipt, ts: Date.now() })
    push({ type: 'owner/mutate.result', id, op, ok: true, data, receipt })
  }

  const findTask = () => {
    const t = DATA.tasks.tasks.find((x) => x.id === args.taskId)
    if (!t) { fail('bad-request', `任务不存在：${args.taskId}`); return null }
    if (typeof args.expectedRevision === 'number' && args.expectedRevision !== t.revision) {
      fail('conflict', `任务版本冲突：期望 ${args.expectedRevision}，当前 ${t.revision}`)
      return null
    }
    return t
  }

  switch (op) {
    case 'task.activate': { const t = findTask(); if (!t) return; t.phase = 'active'; t.revision += 1; t.updatedAt = Date.now(); return ok('tasks', { task: t }, { task: t }, `任务「${t.title}」(${t.id}) 已激活`) }
    case 'task.pause': { const t = findTask(); if (!t) return; t.phase = 'paused'; t.revision += 1; t.updatedAt = Date.now(); return ok('tasks', { task: t }, { task: t }, `任务「${t.title}」(${t.id}) 已暂停`) }
    case 'task.resume': { const t = findTask(); if (!t) return; t.phase = 'active'; t.revision += 1; t.updatedAt = Date.now(); return ok('tasks', { task: t }, { task: t }, `任务「${t.title}」(${t.id}) 已恢复执行`) }
    case 'task.unblock': { const t = findTask(); if (!t) return; t.phase = 'active'; delete t.blockedReason; t.revision += 1; t.updatedAt = Date.now(); return ok('tasks', { task: t }, { task: t }, `任务「${t.title}」(${t.id}) 已解除阻塞并恢复`) }
    case 'task.cancel': { const t = findTask(); if (!t) return; t.phase = 'cancelled'; t.revision += 1; t.updatedAt = Date.now(); return ok('tasks', { task: t }, { task: t }, `任务「${t.title}」(${t.id}) 已取消`) }
    case 'task.accept': { const t = findTask(); if (!t) return; t.phase = 'done'; t.revision += 1; t.updatedAt = Date.now(); return ok('tasks', { task: t }, { task: t }, `任务「${t.title}」(${t.id}) 已验收通过`) }
    case 'task.reject': { const t = findTask(); if (!t) return; t.phase = 'active'; t.lastRejection = args.reason || '未提供理由'; t.revision += 1; t.updatedAt = Date.now(); return ok('tasks', { task: t }, { task: t }, `任务「${t.title}」(${t.id}) 已驳回返工`) }
    case 'task.bind': { const t = findTask(); if (!t) return; DATA.tasks.boundTaskId = t.id; t.revision += 1; return ok('tasks', { task: t, sessionId: SESSION }, { task: t, sessionId: SESSION }, `任务「${t.title}」已绑定至会话 ${SESSION}`) }
    case 'memory.pin': return ok('memory', { factId: args.factId, pinned: true }, { factId: args.factId, pinned: true }, `记忆条目 ${args.factId} 已永久钉住`)
    case 'memory.unpin': return ok('memory', { factId: args.factId, pinned: false }, { factId: args.factId, pinned: false }, `记忆条目 ${args.factId} 已解除钉住`)
    case 'silence.focus': {
      DATA.proactive.silenceBudget.focusSilent = Boolean(args.active)
      const snapshot = DATA.proactive.silenceBudget
      return ok('silence', { focusSilent: snapshot.focusSilent, snapshot }, { focusSilent: snapshot.focusSilent, snapshot }, snapshot.focusSilent ? '专注静默模式已开启' : '专注静默模式已关闭')
    }
    case 'persona.switch': {
      if (!DATA.persona.presets.includes(args.preset)) return fail('bad-request', `未知预设：${args.preset}`)
      DATA.persona.active = args.preset
      return ok('persona', { active: args.preset }, { active: args.preset }, `人格预设已切换为「${args.preset}」`)
    }
    case 'note.read': {
      if (DATA.persona.active !== 'priestess') return fail('forbidden', '需切至普瑞赛斯人格后才能解锁阅读留言')
      const targets = DATA.proactive.notes.filter((n) => !args.noteId || n.noteId === args.noteId)
      const unlocked = targets.map((n) => {
        n.status = 'read'
        n.resolvedAtMs = Date.now()
        return { ...n, content: NOTE_BODIES[n.noteId] || '（示例留言正文）' }
      })
      const next = DATA.proactive.notes.find((n) => n.status === 'pending' || n.status === 'hinted')
      DATA.proactive.pendingHint = next ? { noteId: next.noteId, hint: '普瑞赛斯有留言', triggerReason: next.triggerReason, createdAtMs: next.createdAtMs } : null
      return ok('proactive', { notes: unlocked }, { notes: unlocked }, `已解锁阅读留言 ${unlocked.length} 条`)
    }
    case 'note.dismiss': {
      const n = DATA.proactive.notes.find((x) => x.noteId === args.noteId)
      if (!n) return fail('bad-request', `留言不存在：${args.noteId}`)
      n.status = 'dismissed'
      n.resolvedAtMs = Date.now()
      return ok('proactive', { noteId: n.noteId, status: n.status }, { note: n }, `留言 ${n.noteId} 已忽略`)
    }
    case 'asset.approve': {
      const a = DATA.assets.assets.find((x) => x.id === args.assetId)
      if (!a) return fail('bad-request', `资产不存在：${args.assetId}`)
      a.phase = 'active'; a.revision += 1; a.updatedAtMs = Date.now()
      return ok('skills', { asset: a }, { asset: a }, `演进资产「${a.title}」已批准生效`)
    }
    case 'asset.rollback': {
      const a = DATA.assets.assets.find((x) => x.id === args.assetId)
      if (!a) return fail('bad-request', `资产不存在：${args.assetId}`)
      a.phase = 'retired'; a.retireReason = args.reason || 'owner-rollback'; a.revision += 1; a.updatedAtMs = Date.now()
      return ok('skills', { asset: a }, { asset: a }, `演进资产「${a.title}」已回滚退役`)
    }
    case 'skill.adopt': return ok('skills', { skill: { id: args.skillId, phase: 'active' } }, { skill: { id: args.skillId } }, `技能 ${args.skillId} 已采用`)
    case 'skill.retire': return ok('skills', { skill: { id: args.skillId, phase: 'retired' } }, { skill: { id: args.skillId } }, `技能 ${args.skillId} 已退役`)
    case 'taint.clear': return ok('security', { sessionId: SESSION, cleared: 1, remaining: 0, tainted: false }, { cleared: 1, remaining: 0 }, `会话 ${SESSION} 已清除外部污点标记`)
    case 'device.confirm': {
      const d = DATA.devices.devices.find((x) => x.descriptor.deviceId === args.deviceId)
      if (!d) return fail('bad-request', `设备不存在：${args.deviceId}`)
      const confirmation = { token: `dtok_${Date.now().toString(36)}`, deviceId: args.deviceId, desiredStateHash: 'sha256:mock', issuedAtMs: Date.now(), expiresAtMs: Date.now() + 120000, consumed: false }
      return ok('devices', { deviceId: args.deviceId, token: confirmation.token, expiresAtMs: confirmation.expiresAtMs }, { confirmation }, `已为设备 ${args.deviceId} 签发确认令牌`)
    }
    case 'device.safe-reset': {
      const d = DATA.devices.devices.find((x) => x.descriptor.deviceId === args.deviceId)
      if (!d) return fail('bad-request', `设备不存在：${args.deviceId}`)
      d.desired = { ...d.descriptor.safeState }
      d.observed = { ...d.descriptor.safeState }
      d.status = 'synced'
      d.driftFields = []
      delete d.lastError
      d.observedAtMs = Date.now()
      return ok('devices', { device: d }, { device: d }, `设备 ${args.deviceId} 已安全态复位`)
    }
    case 'model.effort': {
      if (!DATA.model.efforts.includes(args.effort)) return fail('bad-request', `未知思考强度：${args.effort}`)
      DATA.model.reasoningEffort = args.effort
      const payload = {
        profile: DATA.model.profile,
        profileLabel: DATA.model.profileLabel,
        contextWindow: DATA.model.contextWindow,
        model: DATA.model.model,
        reasoningEffort: DATA.model.reasoningEffort,
        needsRestart: false,
        routing: DATA.model.routing,
      }
      return ok('model', payload, payload, `思考强度已切换为 ${args.effort}，下一轮立即生效`)
    }
    case 'model.route': {
      const mode = String(args.mode || '').toLowerCase()
      if (!['auto', 'local', 'cloud'].includes(mode)) return fail('bad-request', `未知路由模式：${args.mode}`)
      const target = mode === 'cloud' ? 'cloud' : 'local'
      DATA.model.routing = {
        ...DATA.model.routing,
        mode,
        activeTarget: target,
        provider: target === 'cloud' ? 'voidia-cloud' : 'voidia-local',
        model: target === 'cloud' ? 'deepseek-flash' : 'qwen4-35b-a3b',
        escalated: false,
        escalatedForTaskId: null,
        lastReason: `manual:${mode}`,
      }
      DATA.model.model = DATA.model.routing.model
      const payload = {
        profile: DATA.model.profile,
        profileLabel: DATA.model.profileLabel,
        contextWindow: DATA.model.contextWindow,
        model: DATA.model.model,
        reasoningEffort: DATA.model.reasoningEffort,
        needsRestart: false,
        routing: DATA.model.routing,
      }
      return ok('model', payload, payload, `路由模式已切换为 ${mode}（当前落点：${target} · ${DATA.model.model}）`)
    }
    case 'model.select': {
      let needsRestart = false
      if (args.profile) {
        const p = DATA.model.profiles.find((x) => x.id === args.profile)
        if (!p) return fail('bad-request', `未知模型预设：${args.profile}`)
        needsRestart = p.id !== DATA.model.profile
        DATA.model.profile = p.id
        DATA.model.profileLabel = p.label
        DATA.model.contextWindow = p.contextWindow
        if (p.model && !args.model) DATA.model.model = p.model
        else if (!p.model && !args.model && DATA.model.model !== 'deepseek-flash' && DATA.model.model !== 'deepseek-v4-pro') DATA.model.model = 'deepseek-flash'
      }
      if (args.model) DATA.model.model = args.model
      if (args.reasoningEffort) DATA.model.reasoningEffort = args.reasoningEffort
      const payload = {
        profile: DATA.model.profile,
        profileLabel: DATA.model.profileLabel,
        contextWindow: DATA.model.contextWindow,
        model: DATA.model.model,
        reasoningEffort: DATA.model.reasoningEffort,
        needsRestart,
        routing: DATA.model.routing,
      }
      return ok('model', payload, payload, needsRestart ? `已切换模型预设为「${DATA.model.profileLabel}」(需重启服务生效)` : `已切换模型路由为 ${DATA.model.model}`)
    }
    case 'run.steer': {
      const snap = DATA.runs.runs.find((x) => x.run.runId === args.runId)
      const br = snap?.branches.find((b) => b.branchId === args.branchId)
      if (!br) return fail('bad-request', '未知探索分支')
      return ok('runs', { steer: { runId: args.runId, branchId: args.branchId, delivered: true, mode: 'live-steer' }, run: snap.run }, { run: snap.run }, `已向探索分支 ${args.runId}/${args.branchId} 发送中段引导`)
    }
    case 'run.prune': {
      const snap = DATA.runs.runs.find((x) => x.run.runId === args.runId)
      const br = snap?.branches.find((b) => b.branchId === args.branchId)
      if (!br) return fail('bad-request', '未知探索分支')
      br.status = 'pruned'
      br.errorCode = args.reason || 'pruned-by-owner'
      return ok('runs', { branch: br, run: snap.run }, { branch: br, run: snap.run }, `已剪枝探索分支 ${args.runId}/${args.branchId}`)
    }
    case 'run.promote': {
      const snap = DATA.runs.runs.find((x) => x.run.runId === args.runId)
      if (!snap) return fail('bad-request', '未知探索运行')
      snap.run.winnerBranchId = args.branchId
      snap.run.phase = 'done'
      const promotion = { runId: args.runId, branchId: args.branchId, sourcePath: args.sourcePath, destPath: args.destRelPath || `out/${path.basename(String(args.sourcePath || 'artifact.json'))}`, evidenceCount: 1 }
      return ok('runs', { promotion }, { promotion }, `已将探索分支 ${args.runId}/${args.branchId} 产物晋升至 ${promotion.destPath}`)
    }
    case 'bg.resume': {
      const job = DATA.background.jobs.find((j) => j.jobId === args.jobId)
      if (!job) return fail('bad-request', '未知后台作业')
      job.status = 'queued'
      delete job.actionCard
      return ok('background', { job }, { job }, `后台作业 ${args.jobId} 已恢复排队执行`)
    }
    case 'bg.cancel': {
      const job = DATA.background.jobs.find((j) => j.jobId === args.jobId)
      if (!job) return fail('bad-request', '未知后台作业')
      job.status = 'cancelled'
      return ok('background', { job }, { job }, `后台作业 ${args.jobId} 已取消`)
    }
    case 'workspace.undo': {
      const d = DATA.snapshots('', args)
      const target = d.snapshots.find((s) => s.snapshotId === args.snapshotId)
      if (!target) return fail('bad-request', `未知快照：${args.snapshotId}`)
      const payload = {
        taskId: target.taskId, targetSnapshot: target, preUndoSnapshotId: 'snap-preundo-mock',
        undoRecord: {
          undoId: `undo-${Date.now().toString(36)}`, taskId: target.taskId, targetSnapshotId: target.snapshotId,
          targetStepNo: target.stepNo, preUndoSnapshotId: 'snap-preundo-mock',
          restoredCount: target.affectedPaths.length, deletedCount: 0, performedAt: Date.now(), reason: args.reason,
        },
        restoredCount: target.affectedPaths.length, deletedCount: 0,
      }
      return ok('workspace', payload, payload, `已回退到 ${target.snapshotId}（恢复 ${target.affectedPaths.length} 项，删除 0 项；已生成 pre-undo 保护快照）`)
    }
    case 'kb.ingest': {
      const rawPath = String(args.path || '').trim()
      if (!rawPath) return fail('bad-request', '缺少非空字符串参数 args.path')
      const title = path.basename(rawPath) || rawPath
      const uri = `kb-dir://${rawPath.replace(/\\/g, '/')}`
      const trust = ['external', 'local', 'owner'].includes(args.sourceTrust) ? args.sourceTrust : 'external'
      const tags = Array.isArray(args.tags) ? args.tags : String(args.tags || '').split(',').map((s) => s.trim()).filter(Boolean)
      const doc = { docId: `kbdoc-${Date.now().toString(36)}`, uri, title, contentSha256: 'mocksha', sourceTrust: trust, tags, chunkCount: 4, byteLength: 2048, updatedAtMs: Date.now() }
      const idx = MOCK_KB_DOCS.findIndex((d) => d.uri === uri)
      if (idx >= 0) MOCK_KB_DOCS[idx] = doc
      else MOCK_KB_DOCS.unshift(doc)
      const totalDocs = MOCK_KB_DOCS.length
      const totalChunks = MOCK_KB_DOCS.reduce((s, d) => s + d.chunkCount, 0)
      const payload = { kind: 'file', resolvedPath: rawPath, sourceTrust: trust, inserted: idx >= 0 ? 0 : 1, updated: idx >= 0 ? 1 : 0, unchanged: 0, removed: 0, doc, totalDocs, totalChunks }
      return ok('kb', payload, payload, `已导入文献「${title}」（${doc.chunkCount} 块 · trust=${trust}）`)
    }
    case 'kb.remove': {
      const uri = String(args.uri || '').trim()
      const idx = MOCK_KB_DOCS.findIndex((d) => d.uri === uri)
      if (idx < 0) return fail('bad-request', `知识库中不存在该文献：${uri}`)
      MOCK_KB_DOCS.splice(idx, 1)
      const totalDocs = MOCK_KB_DOCS.length
      const totalChunks = MOCK_KB_DOCS.reduce((s, d) => s + d.chunkCount, 0)
      const payload = { uri, removed: true, totalDocs, totalChunks }
      return ok('kb', payload, payload, `已从文献库移除：${uri}`)
    }
    default:
      return fail('bad-request', `未知的直操指令：${op}`)
  }
}

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: IS_PIXEL ? 1440 : IS_WORKBENCH ? 1360 : 1120,
    height: IS_PIXEL ? 900 : IS_WORKBENCH ? 840 : 740,
    backgroundColor: IS_PIXEL ? '#eef0f0' : '#07080A',
    title: 'VOIDIA（预览）',
    show: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...require('../theme-chrome.cjs').chromeFor(THEME), height: IS_PIXEL ? 64 : IS_WORKBENCH ? 44 : 38 },
    // 内存会话：每轮 mock 从默认宽度 / 空 localStorage 开始，避免上一轮拖拽宽度污染截图。
    webPreferences: { preload: REACT_RENDERER ? path.join(__dirname, '..', 'out', 'preload', 'index.js') : path.join(__dirname, '..', 'preload.cjs'), partition: SCENARIO === 'pixel-projects' && arg('user-data-dir') ? 'persist:project-test' : 'voidia-mock' },
  })
  win.removeMenu()
  win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) console.log(`[mock:console] ${message} (${sourceId}:${line})`)
  })
  win.webContents.on('did-fail-load', (_event, code, desc) => console.log(`[mock:load-failed] ${code} ${desc}`))
  if (REACT_RENDERER) win.loadFile(path.join(__dirname, '..', 'out', 'renderer', 'index.html'))
  else if (IS_PIXEL) win.loadFile(path.join(__dirname, '..', 'renderer', 'pixel', 'index.html'))
  else if (IS_WORKBENCH) win.loadFile(path.join(__dirname, '..', 'renderer', 'workbench', 'index.html'))
  else win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { query: { theme: THEME } })
  const push = (p) => {
    let frame = p
    // --renderer=react：把 mock 脚本里的 v1 推送形状适配成 v2 直出帧（delta / host / turn.completed / ui / action.card）。
    if (REACT_RENDERER && p && typeof p === 'object') {
      if (p.type === 'event' && p.kind === 'delta') frame = { type: 'delta', text: String(p.text ?? '') }
      else if (p.type === 'event' && p.kind === 'host') frame = { type: 'host', text: String(p.text ?? '') }
      else if (p.type === 'event' && p.kind === 'turn-end') frame = { type: 'event', kind: 'turn.completed', payload: { text: String(p.text ?? '') } }
      else if (p.type === 'tool') frame = { type: 'ui', payload: { ...p, type: 'tool.call' } }
      else if (p.type === 'action.card') frame = { type: 'ui', payload: { ...p } }
    }
    try { win.webContents.send('voidia:push', frame) } catch { /* 已关 */ }
  }

  ipcMain.on('voidia:send', (_e, text) => {
    console.log(`[mock] ⇒ ${text}`)
    if (text.startsWith('/')) {
      const sbMatch = text.match(/^\/sandbox\s+(view|edit|full)/)
      if (sbMatch) DATA.sandbox.mode = sbMatch[1] === 'view' ? 'read-only' : sbMatch[1] === 'edit' ? 'workspace-write' : 'danger-full-access'
      const plan = /^\/forget(-session)? \S+$/.test(text)
      setTimeout(() => push(host(plan
        ? `删除计划（未执行）：\n  ${text.split(' ')[1]}  将删除整个会话目录 / 记忆条目\n加 --yes 执行。\n`
        : sbMatch
          ? `[voidia] 已切到 ${sbMatch[1]}（${DATA.sandbox.mode}）\n`
          : `[voidia] （预览）已执行 ${text}\n`)), 120)
      return
    }
    if (REACT_RENDERER) {
      setTimeout(() => {
        // 先收尾上一轮流式消息（mock 脚本默认分支不推 turn-end），再回显用户输入。
        push({ type: 'event', kind: 'turn.completed', payload: { text: '' } })
        push({ type: 'event', kind: 'input.accepted', payload: { text } })
        push(status('running'))
      }, 20)
    }
    setTimeout(() => push(delta(`（预览模式）已收到：${text}`)), 200)
    setTimeout(() => { push({ type: 'event', kind: 'turn-end', text: '' }); push(status('idle')) }, 500)
  })
  ipcMain.on('voidia:answer', (_e, callId, allow) => {
    console.log(`[mock] ⇒ answer ${callId} ${allow}`)
    if (REACT_RENDERER) setTimeout(() => push({ type: 'approval.resolved', approvalId: '', callId }), 100)
    setTimeout(() => push({ type: 'tool', phase: 'result', callId: `c2-${ts}`, name: 'pwsh', detail: '' }), 150)
    setTimeout(() => push(delta('\n\n命令执行完毕：renderer 下共 3 个文件。')), 300)
    setTimeout(() => { push({ type: 'event', kind: 'turn-end', text: '' }); push(status('idle')) }, 600)
  })
  ipcMain.on('voidia:query', (_e, { id, what, args }) => {
    console.log(`[mock] ⇒ query ${what} ${JSON.stringify(args ?? {})}`)
    if (DROPQUERY) return
    if (NOQUERY) { setTimeout(() => push({ type: 'error', code: 'bad-request', message: '无法识别的请求' }), 30); return }
    const src = DATA[what]
    const data = typeof src === 'function' ? src(args?.query ?? '', args) : what === 'intents' && args?.all !== true
      ? { intents: DATA.intents.intents.filter((i) => i.status === 'pending') } : src
    setTimeout(() => push(data === undefined
      ? { type: 'query.result', id, what, ok: false, error: { code: 'bad-request', message: `未知 what：${what}` } }
      : { type: 'query.result', id, what, ok: true, data }), 50)
  })
  ipcMain.on('voidia:mutate', (_e, req) => {
    console.log(`[mock] ⇒ mutate ${req?.op} ${JSON.stringify(req?.args ?? {})}`)
    setTimeout(() => handleMockMutate(push, req ?? {}), 40)
  })
  ipcMain.on('voidia:abort', () => {
    console.log('[mock] ⇒ abort')
    setTimeout(() => { push({ type: 'event', kind: 'turn-end', text: '' }); push(status('idle')) }, 80)
  })
  ipcMain.on('voidia:chrome', (_e, c) => {
    if (c && typeof c.color === 'string' && typeof c.symbolColor === 'string') {
      try { win.setTitleBarOverlay({ color: c.color, symbolColor: c.symbolColor, height: IS_PIXEL ? 64 : IS_WORKBENCH ? 44 : 38 }) } catch { /* ignore */ }
    }
  })
  ipcMain.handle('voidia:ensure-local-model', async (_e, profileId) => {
    console.log(`[mock] ⇒ ensure-local-model ${profileId}`)
    push({ type: 'local-model', state: 'starting', profile: profileId, message: `（预览）模拟检测/拉起本地模型 ${profileId}` })
    await new Promise((r) => setTimeout(r, 80))
    push({ type: 'local-model', state: 'ready', profile: profileId, message: `（预览）${profileId} 已就绪` })
    return { ok: true, alreadyOnline: false }
  })
  ipcMain.handle('voidia:serve-restart', async () => {
    console.log('[mock] ⇒ serve-restart')
    return { ok: true, killed: true, pid: 99999 }
  })
  ipcMain.handle('voidia:pick-files', async (_e, opts) => {
    const res = await dialog.showOpenDialog(win, { defaultPath: VOIDIA_WORKSPACE, properties: ['openFile', 'multiSelections'] })
    if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true, files: [] }
    return stageFiles(VOIDIA_WORKSPACE, res.filePaths, opts && typeof opts === 'object' ? opts : {})
  })
  ipcMain.handle('voidia:pick-kb-target', async (_e, mode) => {
    const isDir = mode === 'directory'
    const res = await dialog.showOpenDialog(win, {
      defaultPath: VOIDIA_WORKSPACE,
      properties: isDir ? ['openDirectory'] : ['openFile'],
      ...(isDir ? {} : { filters: [{ name: '文献与文档', extensions: ['pdf', 'md', 'txt'] }] }),
    })
    if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true, path: '' }
    return { ok: true, canceled: false, path: res.filePaths[0], kind: isDir ? 'directory' : 'file' }
  })
  ipcMain.handle('voidia:stage-files', async (_e, req) => {
    return stageFiles(VOIDIA_WORKSPACE, Array.isArray(req?.paths) ? req.paths : [], { targetRelDir: req?.targetRelDir })
  })
  ipcMain.handle('voidia:save-clipboard-image', async (_e, payload) => saveClipboardImage(VOIDIA_WORKSPACE, payload ?? {}))
  const { projects, gitSummary, initProjectGit } = require('../projects.cjs')
  // UI fixture: preview only. Never delete files from a mock window.
  ipcMain.handle('voidia:trash-preview', () => ({token:'preview-only',bytes:20480,turns:4,facts:2}))
  ipcMain.handle('voidia:trash-commit', () => false)
  ipcMain.handle('voidia:projects', () => projects(VOIDIA_WORKSPACE))
  ipcMain.handle('voidia:project-init', (_e, name) => initProjectGit(VOIDIA_WORKSPACE, name))
  ipcMain.handle('voidia:project-git', (_e, name) => gitSummary(VOIDIA_WORKSPACE, name))
  ipcMain.handle('voidia:project-new', () => {
    const sessionId = 'mock-project-' + Date.now()
    DATA.sessions.currentSessionId = sessionId
    DATA.sessions.sessions.unshift({ sessionId, title: '新会话', live: true })
    return sessionId
  })
  ipcMain.handle('voidia:workspace-list', async (_e, req) => listDirectory(VOIDIA_WORKSPACE, req?.relPath ?? '', req ?? {}))
  ipcMain.handle('voidia:workspace-preview', async (_e, relPath) => previewFile(VOIDIA_WORKSPACE, relPath ?? ''))
  ipcMain.handle('voidia:workspace-open', async (_e, req) => {
    try {
      const resolved = resolveInsideWorkspace(VOIDIA_WORKSPACE, req?.relPath ?? '')
      if (req?.mode === 'reveal') { shell.showItemInFolder(resolved.absPath); return { ok: true } }
      const err = await shell.openPath(resolved.absPath)
      return err ? { ok: false, error: err } : { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // 与 main.cjs 一致：渲染页订阅完推送才开始播脚本
  ipcMain.once('voidia:ready', () => {
    if (REACT_RENDERER) push({ type: 'link', state: 'up', message: 'mock preview' })
    for (const [t, p] of SCRIPT) setTimeout(() => push(p), t)
    if (SHOT_DIR === undefined) return
    fs.mkdirSync(SHOT_DIR, { recursive: true })
    for (const [t, name, js, before = 900] of SHOT_PLAN) {
      if (js) {
        setTimeout(() => {
          void win.webContents.executeJavaScript(js).then((result) => {
            if (result !== undefined) console.log(`[mock:script] ${name}: ${typeof result === 'string' ? result : JSON.stringify(result)}`)
          }).catch((e) => console.log(`[mock:script-error] ${name}: ${e instanceof Error ? e.message : String(e)}`))
        }, Math.max(0, t - before))
      }
      setTimeout(async () => {
        const img = await win.webContents.capturePage()
        fs.writeFileSync(path.join(SHOT_DIR, `${name}${SHOT_SUFFIX}.png`), img.toPNG())
        console.log(`[mock] shot ${name}`)
      }, t)
    }
    if (SCENARIO === 'full') {
      setTimeout(() => win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'y' }), 6400)
      setTimeout(() => { win.webContents.focus(); win.webContents.insertText('/s') }, 8000)
    }
    if (SHOT_PLAN.length === 0) return
    setTimeout(() => app.exit(0), SHOT_PLAN.at(-1)[0] + 400)
  })
})
