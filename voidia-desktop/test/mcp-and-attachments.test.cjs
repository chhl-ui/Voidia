'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')

test('MA1 pipe-client/preload/main/core 完整贯通 PromptAttachment 透传且向后兼容纯文本', () => {
  const pipeSrc = fs.readFileSync(path.join(ROOT, 'pipe-client.cjs'), 'utf8')
  assert.match(pipeSrc, /sendPrompt\(text,\s*attachments\)/)
  assert.match(pipeSrc, /Array\.isArray\(attachments\)/)

  const preloadSrc = fs.readFileSync(path.join(ROOT, 'preload.cjs'), 'utf8')
  assert.match(preloadSrc, /send\(text,\s*attachments\)/)

  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.cjs'), 'utf8')
  assert.match(mainSrc, /ipcMain\.on\('voidia:send',\s*\(_e,\s*text,\s*attachments\)/)

  const coreSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'workbench', 'core.js'), 'utf8')
  assert.match(coreSrc, /window\.voidia\.send\(wireText,\s*wireAttachments\)/)
  assert.match(coreSrc, /cmd:\s*'\/mcp'/)
})

test('MA2 工作台运行控制面板接入 MCP 查询与启停/预置直操', () => {
  const panelsSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'workbench', 'panels.js'), 'utf8')
  assert.match(panelsSrc, /query\('mcp'\)/)
  assert.match(panelsSrc, /mutate\('mcp\.toggle'/)
  assert.match(panelsSrc, /mutate\('mcp\.remove'/)
  assert.match(panelsSrc, /mutate\('mcp\.add-preset'/)
})
