/**
 * 强类型配置（voidia.config.json，兼容旧 prts.config.json）路径选择（§5.3）。
 *
 * 强类型配置是可选 JSON：优先用调用方给出的存在文件（VOIDIA_CONFIG* 优先，回退 PRTS_CONFIG*），
 * 其次 <dataRoot>\voidia.config.json，再回退 <dataRoot>\prts.config.json。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface ConfigPickEnv {
  VOIDIA_CONFIG?: string
  VOIDIA_CONFIG_PATH?: string
  PRTS_CONFIG?: string
  PRTS_CONFIG_PATH?: string
}

/** 按优先级挑第一个「非空且存在」的配置路径；都不存在返回 ''。 */
export function pickConfigPath(
  env: ConfigPickEnv,
  dataRoot: string,
  exists: (p: string) => boolean = fs.existsSync,
): string {
  return [
    env.VOIDIA_CONFIG,
    env.VOIDIA_CONFIG_PATH,
    env.PRTS_CONFIG,
    env.PRTS_CONFIG_PATH,
    path.join(dataRoot, 'voidia.config.json'),
    path.join(dataRoot, 'prts.config.json'),
  ]
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .find((p) => p !== '' && exists(p)) || ''
}
