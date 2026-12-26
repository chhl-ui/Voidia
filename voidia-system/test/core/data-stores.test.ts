/**
 * 数据根存储清单单一来源守卫：
 * - 清单覆盖 `src/` 中出现的全部生产 sqlite 库名；
 * - 备份、归档、试用基线、链校验都从清单派生，不再各自手写；
 * - SQLite 连接只能经 `src/chain/sqlite-util.ts` 打开，`sha256File` 只有 `chain/canonical.ts` 一份实现。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BACKUP_DB_FILES,
  DATA_STORES,
  DATA_STORE_FILES,
  NATIVE_SESSIONS_DIR,
  TRIAL_BASELINE_FILES,
  resolveDataStorePath,
} from '../../src/core/data-stores.ts'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SRC = join(REPO_ROOT, 'src')

function walk(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else if (e.name.endsWith('.ts')) out.push(p)
  }
  return out
}

const srcFiles = walk(SRC).map((path) => ({
  rel: relative(SRC, path).split(sep).join('/'),
  text: readFileSync(path, 'utf8'),
}))

test('DS1 存储清单覆盖全部生产 sqlite 库名且无重复', () => {
  assert.equal(new Set(DATA_STORE_FILES).size, DATA_STORE_FILES.length, '清单内文件名不得重复')
  assert.ok(DATA_STORES.length >= 14, `清单数量异常偏低：${DATA_STORES.length}`)
  const found = new Map<string, string>()
  for (const { rel, text } of srcFiles) {
    for (const m of text.matchAll(/['"]([\w-]+\.sqlite)['"]/g)) {
      if (!found.has(m[1]!)) found.set(m[1]!, rel)
    }
  }
  const missing = [...found].filter(([name]) => !DATA_STORE_FILES.includes(name))
  assert.deepEqual(missing.map(([n, f]) => `${n}（${f}）`), [], '存在未登记到 DATA_STORES 的 sqlite 库')
})

test('DS2 备份/试用基线/会话目录都从清单派生', () => {
  assert.deepEqual(BACKUP_DB_FILES, DATA_STORES.filter((s) => s.backup).map((s) => s.file))
  assert.deepEqual(TRIAL_BASELINE_FILES, DATA_STORES.filter((s) => s.trialBaseline).map((s) => s.file))
  assert.equal(NATIVE_SESSIONS_DIR, 'native-sessions')
  assert.deepEqual(
    [...TRIAL_BASELINE_FILES].sort(),
    ['core.sqlite', 'cost.sqlite', 'episodes.sqlite', 'exploration.sqlite', 'kb.sqlite', 'memory.sqlite', 'proactive.sqlite', 'skills.sqlite'],
  )
  // 未登记库名走默认路径；带 env 的条目允许覆写到任意路径，并沿用 VOIDIA_/PRTS_ 双读。
  assert.equal(resolveDataStorePath('D:\\data', 'cost.sqlite', {}), join('D:\\data', 'cost.sqlite'))
  assert.equal(resolveDataStorePath('D:\\data', 'core.sqlite', { VOIDIA_DB: 'E:\\custom.sqlite' }), 'E:\\custom.sqlite')
  assert.equal(resolveDataStorePath('D:\\data', 'core.sqlite', { PRTS_DB: 'E:\\legacy.sqlite' }), 'E:\\legacy.sqlite')
})

test('DS3 SQLite 连接只允许经 chain/sqlite-util.ts 打开', () => {
  const offenders = srcFiles
    .filter(({ rel }) => rel !== 'chain/sqlite-util.ts')
    .filter(({ text }) => /\bnew\s+DatabaseSync\s*\(/.test(text))
    .map(({ rel }) => rel)
  assert.deepEqual(offenders, [], '存在绕过统一打开策略的裸 DatabaseSync 连接')
})

test('DS4 sha256File 只有 chain/canonical.ts 一份实现', () => {
  const defs = srcFiles
    .filter(({ text }) => /(?:^|\n)\s*(?:export\s+)?function\s+sha256File\s*\(/.test(text))
    .map(({ rel }) => rel)
  assert.deepEqual(defs, ['chain/canonical.ts'], 'sha256File 出现多份实现')
})

test('DS5 归档链校验与试用事件链复用共享原语', () => {
  const archiveCli = srcFiles.find(({ rel }) => rel === 'cli/archive.ts')?.text ?? ''
  assert.match(archiveCli, /verifyChainForDb/, 'cli/archive.ts 应复用 archive/backup.ts 的链校验')
  assert.doesNotMatch(archiveCli, /CHAINED_STORE_OPENERS/, 'cli/archive.ts 不应自建链校验表')
  const m4Trial = srcFiles.find(({ rel }) => rel === 'runtime/owner/m4-trial.ts')?.text ?? ''
  assert.match(m4Trial, /jsonlChainHash/, 'm4-trial.ts 应复用 chain 的 JSONL 链哈希原语')
  assert.doesNotMatch(m4Trial, /\bfunction\s+eventHash\s*\(/, 'm4-trial.ts 不应自持一份事件哈希实现')
  const backup = srcFiles.find(({ rel }) => rel === 'archive/backup.ts')?.text ?? ''
  assert.doesNotMatch(backup, /\bfunction\s+sha256Bytes\s*\(/, 'backup.ts 应复用 chain.sha256hex')
})
