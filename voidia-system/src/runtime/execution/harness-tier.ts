import { readVoidiaEnv } from '../../core/env-compat.ts'
/**
 * Wave 5A · 按模型能力分层的运行时档位解析（零 Cordis/DSH 依赖）。
 *
 * 借鉴 `microsoft/FreeHand`（arXiv:2612.02442 / commit 8606c8c9）的「拐杖 vs 枷锁」能力反转边界：
 * - `guided`（默认）：面向本地 35B MoE 及中等能力模型，保留完整阶段引导、工作台纪律与教学型注入链；
 * - `thin`（显式开启）：面向云端前沿旗舰模型，保留 100% 底层硬护栏（K1/K2a/K3/K4/U3/LoopGuard/诚实停工契约）
 *   与 45 工具注册契约，仅收窄动态可见工具面并剥离教学/情绪型辅助注入，减少 Tier 0 Schema 与提示干扰。
 */

export type HarnessTier = 'guided' | 'thin'

export function resolveHarnessTier(raw: string | undefined = readVoidiaEnv(process.env, 'VOIDIA_HARNESS_TIER')): HarnessTier {
  return (raw ?? '').trim().toLowerCase() === 'thin' ? 'thin' : 'guided'
}
