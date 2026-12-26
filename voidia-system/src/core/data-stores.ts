/**
 * 数据根 SQLite 存储的唯一清单。
 *
 * 备份、归档、链校验、M4 试用基线与运行时打开都从这里派生，禁止再在别处手抄库名清单
 * （此前 `ALL_BACKUP_DBS` / `BASELINE_DATA_FILES` / 各报表与导入导出各自列名，新增库已出现漏项）。
 */
import { join } from 'node:path'
import { readVoidiaEnv } from './env-compat.ts'

export interface DataStoreSpec {
  /** 数据根下的文件名。 */
  readonly file: string
  /** 覆盖路径的环境变量名（经 `readVoidiaEnv` 读取，兼容 PRTS_* 旧名）。 */
  readonly env?: string
  /** 是否有只追加哈希链（verifyChain）。 */
  readonly chained: boolean
  /** 是否纳入全量加密备份与归档自检。 */
  readonly backup: boolean
  /** 是否纳入 M4 试用起点基线快照。 */
  readonly trialBaseline: boolean
}

export const DATA_STORES: readonly DataStoreSpec[] = Object.freeze([
  { file: 'core.sqlite', env: 'VOIDIA_DB', chained: true, backup: true, trialBaseline: true },
  { file: 'memory.sqlite', env: 'VOIDIA_MEMORY_DB', chained: true, backup: true, trialBaseline: true },
  { file: 'persona.sqlite', env: 'VOIDIA_PERSONA_DB', chained: true, backup: true, trialBaseline: false },
  { file: 'skills.sqlite', env: 'VOIDIA_SKILLS_DB', chained: true, backup: true, trialBaseline: true },
  { file: 'emotion.sqlite', env: 'VOIDIA_EMOTION_DB', chained: true, backup: true, trialBaseline: false },
  { file: 'kb.sqlite', env: 'VOIDIA_KB_DB', chained: false, backup: true, trialBaseline: true },
  { file: 'proactive.sqlite', env: 'VOIDIA_PROACTIVE_DB', chained: false, backup: true, trialBaseline: true },
  { file: 'reminders.sqlite', env: 'VOIDIA_REMINDER_DB', chained: false, backup: true, trialBaseline: false },
  { file: 'cost.sqlite', env: 'VOIDIA_COST_DB', chained: false, backup: true, trialBaseline: true },
  { file: 'meta-assets.sqlite', env: 'VOIDIA_META_ASSETS_DB', chained: true, backup: true, trialBaseline: false },
  { file: 'exploration.sqlite', chained: false, backup: true, trialBaseline: true },
  { file: 'episodes.sqlite', env: 'VOIDIA_EPISODES_DB', chained: false, backup: true, trialBaseline: true },
  { file: 'owner-v2.sqlite', chained: false, backup: true, trialBaseline: false },
  { file: 'canvas-layout.sqlite', env: 'VOIDIA_CANVAS_LAYOUT_DB', chained: false, backup: true, trialBaseline: false },
])

/** 原生会话日志目录：每会话一个 SQLite，与 owner-v2 事件互相引用，随备份/归档走。 */
export const NATIVE_SESSIONS_DIR = 'native-sessions'

export const DATA_STORE_FILES: readonly string[] = DATA_STORES.map((s) => s.file)
export const BACKUP_DB_FILES: readonly string[] = DATA_STORES.filter((s) => s.backup).map((s) => s.file)
export const TRIAL_BASELINE_FILES: readonly string[] = DATA_STORES.filter((s) => s.trialBaseline).map((s) => s.file)

export function dataStoreSpec(file: string): DataStoreSpec | undefined {
  return DATA_STORES.find((s) => s.file === file)
}

/** 解析某存储库在数据根下的路径；`VOIDIA_*_DB`（或旧 `PRTS_*_DB`）覆写优先。 */
export function resolveDataStorePath(
  dataRoot: string,
  file: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const spec = dataStoreSpec(file)
  const override = spec?.env === undefined ? undefined : readVoidiaEnv(env, spec.env)?.trim()
  return override !== undefined && override !== '' ? override : join(dataRoot, file)
}
