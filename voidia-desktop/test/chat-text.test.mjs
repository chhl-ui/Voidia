import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(),'voidia-chat-'))
const path = join(dir,'chatText.mts')
let chat
try {
  copyFileSync(new URL('../src/renderer/lib/chatText.ts',import.meta.url),path)
  chat = await import(pathToFileURL(path).href)
} finally { rmSync(dir,{recursive:true,force:true}) }

test('联网状态只显示服务或主机名，旧版标题不带入聊天',()=>{
  assert.equal(chat.webActivityLabel('web_search','web_search · private-query'),'搜索网页 · DuckDuckGo')
  assert.equal(chat.webActivityLabel('web_fetch','读取网页 · docs.example'),'读取网页 · docs.example')
  assert.equal(chat.webActivityLabel('web_fetch','web_fetch · https://example.com/?secret=1'),'读取网页')
  assert.equal(chat.webActivityLabel('voidia_web_fetch','anything'),'读取网页 · Firecrawl')
  assert.equal(chat.webActivityLabel('voidia_academic_search','检索文献 · Crossref'),'检索文献 · Crossref')
  assert.equal(chat.webActivityLabel('voidia_kb_search','search'),undefined)
})

test('引用逐行添加前缀，保留缩进和空行，引用的斜杠命令始终是正文',()=>{
  const raw = chat.composeReply('  为什么？  ','/new\r\n\r\n   第一行\r> 另一层')
  assert.equal(raw,'> /new\n> \n>    第一行\n> > 另一层\n\n为什么？')
  assert.deepEqual(chat.readReply(raw),{quote:'/new\n\n   第一行\n> 另一层',body:'为什么？'})
})

test('普通草稿和未标记的段落保持原样',()=>{
  assert.equal(chat.composeReply('  /new  '),'/new')
  for (const body of ['','1 > 2','> 只有一行','> 甲\n乙\n\n丙','> 甲\n\n','>未加空格\n\n正文']) {
    assert.deepEqual(chat.readReply(body),{body})
  }
})

test('查找按字面量和 Unicode 大小写匹配，偏移以 DOM 使用的 UTF-16 为准',()=>{
  const text = '☀️🔬 光圈 F/4.0 (a+b)? F/4x0 (aab)? [x] ^$ \\'
  for (const term of ['🔬','f/4.0','(a+b)?','[x]','^$','\\']) {
    const matches = [...text.matchAll(chat.literalPattern(term))]
    assert.equal(matches.length,1)
    assert.equal(matches[0].index,text.toLowerCase().indexOf(term))
  }
})

test('全工具单行标签覆盖常用内建/VOIDIA/联网工具且不改 webActivityLabel',()=>{
  assert.equal(chat.toolActivityLabel('read',''),'读取文件')
  assert.equal(chat.toolActivityLabel('write',''),'修改文件')
  assert.equal(chat.toolActivityLabel('edit',''),'修改文件')
  assert.equal(chat.toolActivityLabel('grep',''),'检索代码')
  assert.equal(chat.toolActivityLabel('pwsh',''),'执行命令')
  assert.equal(chat.toolActivityLabel('voidia_memory_search',''),'记忆操作')
  assert.equal(chat.toolActivityLabel('voidia_kb_read_chunk',''),'知识库检索')
  assert.equal(chat.toolActivityLabel('voidia_task_add_evidence',''),'任务账本')
  assert.equal(chat.toolActivityLabel('voidia_fanout',''),'探索编排')
  assert.equal(chat.toolActivityLabel('web_search','private'),'搜索网页 · DuckDuckGo')
  assert.equal(chat.toolActivityLabel('custom_tool',''),'调用 custom_tool')
  assert.equal(chat.toolActivityLabel('weird name with spaces',''),'调用工具')
})
