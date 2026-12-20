/**
 * Phase 4B · voidia-desktop RSI 脱敏审批面板与异构探索路由 UI 契约回归（EU1–EU3）。
 */
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const panelsSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'workbench', 'panels.js'), 'utf8')
const coreSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'workbench', 'core.js'), 'utf8')
const cssSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'workbench', 'workbench.css'), 'utf8')

test('EU1 panels.js 面板 #5 接通 query(evolution)、脱敏批准入池与异步反思', () => {
  assert.match(panelsSrc, /query\('evolution'\)/)
  assert.match(panelsSrc, /mutate\('evolution\.capture'/)
  assert.match(panelsSrc, /mutate\('evolution\.reflect'/)
  assert.match(panelsSrc, /mutate\('evolution\.sync-skills'/)
  assert.match(panelsSrc, /待审阅真实经验/)
})

test('EU2 panels.js 面板 #9 展示专才角色、异构路由与自纠轮次徽章', () => {
  assert.match(panelsSrc, /b\.profile/)
  assert.match(panelsSrc, /b\.routeTarget === 'cloud'/)
  assert.match(panelsSrc, /b\.repairRound > 0/)
})

test('EU3 core.js 为 evolution.reflect 配置长超时且 workbench.css 覆盖亮暗双主题', () => {
  assert.match(coreSrc, /EVOLUTION_REFLECT_TIMEOUT\s*=\s*90_000/)
  assert.match(coreSrc, /op === 'evolution\.reflect'/)
  assert.match(cssSrc, /\.rsi-capture-row/)
  assert.match(cssSrc, /body\[data-view="voidia"\] \.rsi-capture-row/)
})

test('EU4 panels.js / core.js / workbench.css 接通 L3 硬能力插件工厂、源码预览与批准/禁用操作', () => {
  assert.match(panelsSrc, /L3 硬能力插件工厂/)
  assert.match(panelsSrc, /mutate\('l3\.draft'/)
  assert.match(panelsSrc, /mutate\('l3\.approve'/)
  assert.match(panelsSrc, /mutate\('l3\.disable'/)
  assert.match(panelsSrc, /sourcePreview/)
  assert.match(coreSrc, /op === 'l3\.draft'/)
  assert.match(cssSrc, /\.l3-plugin-card/)
  assert.match(cssSrc, /\.l3-code-preview/)
})
