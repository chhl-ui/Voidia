/**
 * 数据驱动的分人格主动节奏解析（M2-3 去除双人格硬编码）：
 *
 * 优先级（高 → 低）：
 * 1. `overrides`（调用方显式覆盖）
 * 2. `configuredProfile`（来自 `PersonaPreset.profile?.proactiveProfile` 的数据驱动配置）
 * 3. 内置兼容默认表（`BUILTIN_PACE_DEFAULTS`，仅在人格档案未配置时兜底）
 *
 * 注意：人格差异化节奏始终受全局 `SilenceBudget` 统一沉默预算与专注静默硬闸门约束。
 */

export interface PersonaProactiveProfile {
  persona: string
  maxPerSession: number
  minTurnsBetween: number
  cooldownMs: number
  allowEmotionalCare: boolean
}

const DAY_MS = 86_400_000

const DEFAULT_PACE: Omit<PersonaProactiveProfile, 'persona'> = {
  maxPerSession: 2,
  minTurnsBetween: 2,
  cooldownMs: 7 * DAY_MS,
  allowEmotionalCare: false,
}

const BUILTIN_PACE_DEFAULTS: Readonly<Record<string, Omit<PersonaProactiveProfile, 'persona'>>> = {
  voidia: {
    maxPerSession: 1,
    minTurnsBetween: 4,
    cooldownMs: 14 * DAY_MS,
    allowEmotionalCare: false,
  },
  priestess: {
    maxPerSession: 4,
    minTurnsBetween: 1,
    cooldownMs: 3 * DAY_MS,
    allowEmotionalCare: true,
  },
}

export function resolvePersonaProactiveProfile(
  activePersona: string | undefined,
  overrides: Partial<Omit<PersonaProactiveProfile, 'persona'>> = {},
  configuredProfile?: Partial<Omit<PersonaProactiveProfile, 'persona'>>,
): PersonaProactiveProfile {
  const key = (activePersona ?? '').trim().toLowerCase()
  const base = BUILTIN_PACE_DEFAULTS[key] ?? DEFAULT_PACE
  return {
    persona: key === '' ? 'default' : key,
    maxPerSession: overrides.maxPerSession ?? configuredProfile?.maxPerSession ?? base.maxPerSession,
    minTurnsBetween: overrides.minTurnsBetween ?? configuredProfile?.minTurnsBetween ?? base.minTurnsBetween,
    cooldownMs: overrides.cooldownMs ?? configuredProfile?.cooldownMs ?? base.cooldownMs,
    allowEmotionalCare: overrides.allowEmotionalCare ?? configuredProfile?.allowEmotionalCare ?? base.allowEmotionalCare,
  }
}
