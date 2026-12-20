/**
 * 永恒内核 vs 可卸载代际拐杖显式分层登记表（M2-4a）：
 *
 * - **永恒内核（L0 / L1 / L2）**：K1 任务账本、K2a 同步权限守卫、K3 独立停止、K4 审计链、
 *   K5 启动完整性、U3 OS 沙箱、L0 local-only 隐私硬闸、`src/engine/` 声明式编译与 Actor、
 *   `src/memory/` + `src/persona/` + `src/emotion/` 持久化状态机——绝不随模型升级退场。
 * - **可卸载代际拐杖（本目录）**：为当前一代模型补齐执行纪律、认知诚实、防空转与状态感知的
 *   提示层脚手架。每个拐杖都带有明确的退出判据，可通过 `voidia.config.json` 的 `scaffolds.enabled: false`
 *   或应急环境变量 `VOIDIA_SCAFFOLDS=off` 一键关闭，用于下一代更强模型的无拐杖对照组实验。
 */
import type { VoidiaScaffoldsConfig } from '../config/voidia-config.ts'

export type ScaffoldId =
  | 'task-workbench'
  | 'epistemic-contract'
  | 'loop-hint'
  | 'runtime-meter'
  | 'harness-tier'

export interface ScaffoldDescriptor {
  readonly id: ScaffoldId
  readonly modulePath: string
  readonly purpose: string
  readonly removalCriterion: string
}

export const REMOVABLE_SCAFFOLDS: readonly ScaffoldDescriptor[] = Object.freeze([
  Object.freeze({
    id: 'task-workbench',
    modulePath: 'src/runtime/context/task-workbench-inject.ts',
    purpose: '向模型实时注入绑定任务阶段、账本进度、工作区输入/产物与收尾纪律。',
    removalCriterion: '新一代主力模型仅凭工具调用与任务查询即可稳定达成 100% 证据闭环且不盲猜路径。',
  }),
  Object.freeze({
    id: 'epistemic-contract',
    modulePath: 'src/runtime/context/persona-section.ts',
    purpose: '在系统提示静态区注入一手实证、诚实停工与 30 秒审查面认知契约。',
    removalCriterion: '新一代主力模型在无显式认知契约下零编造数值、主动暴露盲区与风险边界。',
  }),
  Object.freeze({
    id: 'loop-hint',
    modulePath: 'src/runtime/context/loop-hint-inject.ts',
    purpose: '检测到连续重复失败工具调用时，在下一步注入 [防空转提示] 引导换路。',
    removalCriterion: '新一代主力模型在单次报错后自发换路，GAIA / 真实科研基准空转率 < 1%。',
  }),
  Object.freeze({
    id: 'runtime-meter',
    modulePath: 'src/runtime/context/runtime-meter-inject.ts',
    purpose: '注入步数/token/剩余预算仪表盘与长静默进度提醒。',
    removalCriterion: '模型原生具备稳定步数预算控制与阶段性进展汇报能力。',
  }),
  Object.freeze({
    id: 'harness-tier',
    modulePath: 'src/runtime/execution/harness-tier.ts',
    purpose: '区分 guided（全脚手架）与 thin（瘦脚手架）两档运行模式。',
    removalCriterion: '全部代际拐杖退役后，guided/thin 分档自然收口为单一极简模式。',
  }),
])

export interface EffectiveScaffoldFlags {
  readonly masterEnabled: boolean
  readonly taskWorkbench: boolean
  readonly epistemicContract: boolean
  readonly loopHint: boolean
  readonly runtimeMeter: boolean
  readonly harnessTier: 'guided' | 'thin'
  readonly activeIds: readonly ScaffoldId[]
}

/** 根据强类型配置计算本进程生效的代际拐杖开关；`enabled: false` 一键关闭全部拐杖并强制切至 `thin`。 */
export function resolveEffectiveScaffolds(cfg: VoidiaScaffoldsConfig): EffectiveScaffoldFlags {
  if (!cfg.enabled) {
    return {
      masterEnabled: false,
      taskWorkbench: false,
      epistemicContract: false,
      loopHint: false,
      runtimeMeter: false,
      harnessTier: 'thin',
      activeIds: [],
    }
  }
  const activeIds: ScaffoldId[] = []
  if (cfg.taskWorkbench) activeIds.push('task-workbench')
  if (cfg.epistemicContract) activeIds.push('epistemic-contract')
  if (cfg.loopHint) activeIds.push('loop-hint')
  if (cfg.runtimeMeter) activeIds.push('runtime-meter')
  if (cfg.harnessTier === 'guided') activeIds.push('harness-tier')
  return {
    masterEnabled: true,
    taskWorkbench: cfg.taskWorkbench,
    epistemicContract: cfg.epistemicContract,
    loopHint: cfg.loopHint,
    runtimeMeter: cfg.runtimeMeter,
    harnessTier: cfg.harnessTier,
    activeIds,
  }
}
