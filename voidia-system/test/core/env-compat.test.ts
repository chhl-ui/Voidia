import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmp } from '../support/tmp.ts'
import {
  VOIDIA_BRAND,
  credentialTargetCandidates,
  deleteVoidiaEnv,
  isVoidiaProtectedFormat,
  readVoidiaEnv,
  resolveVoidiaConfigPath,
} from '../../src/core/env-compat.ts'
import { loadApiKey } from '../../src/runtime/guards/secret-store.ts'

test('VOIDIA_BRAND exposes 中文「空想」与英文「Voidia」', () => {
  assert.equal(VOIDIA_BRAND.zh, '空想')
  assert.equal(VOIDIA_BRAND.en, 'Voidia')
})

test('readVoidiaEnv prefers VOIDIA_* over PRTS_*, falls back when unset, respects explicit empty string', () => {
  assert.equal(readVoidiaEnv({ VOIDIA_MODEL: 'new', PRTS_MODEL: 'old' }, 'VOIDIA_MODEL'), 'new')
  assert.equal(readVoidiaEnv({ PRTS_MODEL: 'old' }, 'VOIDIA_MODEL'), 'old')
  assert.equal(readVoidiaEnv({ VOIDIA_MODEL: '', PRTS_MODEL: 'old' }, 'VOIDIA_MODEL'), '')
  assert.equal(readVoidiaEnv({}, 'VOIDIA_MODEL'), undefined)
})

test('deleteVoidiaEnv removes both VOIDIA_* and PRTS_*', () => {
  const env: Record<string, string | undefined> = {
    VOIDIA_CONTROL_TOKEN: 'a',
    PRTS_CONTROL_TOKEN: 'b',
    OTHER: 'c',
  }
  deleteVoidiaEnv(env, 'VOIDIA_CONTROL_TOKEN')
  assert.equal(env.VOIDIA_CONTROL_TOKEN, undefined)
  assert.equal(env.PRTS_CONTROL_TOKEN, undefined)
  assert.equal(env.OTHER, 'c')
})

test('resolveVoidiaConfigPath prefers voidia.config.json and falls back to prts.config.json', () => {
  const t = makeTmp('voidia-cfg-compat-')
  try {
    const d = t.dir
    mkdirSync(d, { recursive: true })
    assert.equal(resolveVoidiaConfigPath(d), undefined)
    const legacy = join(d, 'prts.config.json')
    writeFileSync(legacy, '{}', 'utf8')
    assert.equal(resolveVoidiaConfigPath(d), legacy)
    const primary = join(d, 'voidia.config.json')
    writeFileSync(primary, '{}', 'utf8')
    assert.equal(resolveVoidiaConfigPath(d), primary)
    assert.equal(resolveVoidiaConfigPath(d, 'C:/custom.json'), 'C:/custom.json')
  } finally {
    t.cleanup()
  }
})

test('credentialTargetCandidates and loadApiKey fallback from Voidia/DeepSeek to PRTS/DeepSeek', () => {
  assert.deepEqual(credentialTargetCandidates('Voidia/DeepSeek'), ['Voidia/DeepSeek', 'PRTS/DeepSeek'])
  assert.deepEqual(credentialTargetCandidates('Custom/Key'), ['Custom/Key'])
  const seen: string[] = []
  const loaded = loadApiKey({
    target: 'Voidia/DeepSeek',
    envName: 'DEEPSEEK_API_KEY',
    keyFile: '',
    deps: {
      readCredential: (target) => {
        seen.push(target)
        return target === 'PRTS/DeepSeek' ? 'legacy-key' : undefined
      },
      readEnv: () => undefined,
      clearEnv: () => {},
      readFile: () => undefined,
    },
  })
  assert.deepEqual(seen, ['Voidia/DeepSeek', 'PRTS/DeepSeek'])
  assert.equal(loaded.source, 'credential')
  assert.equal(loaded.key, 'legacy-key')
})

test('isVoidiaProtectedFormat accepts voidia-protected/1 and legacy prts-protected/1', () => {
  assert.equal(isVoidiaProtectedFormat('voidia-protected/1'), true)
  assert.equal(isVoidiaProtectedFormat('prts-protected/1'), true)
  assert.equal(isVoidiaProtectedFormat('other/1'), false)
})
