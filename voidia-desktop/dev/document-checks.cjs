const assert = require('node:assert/strict')
const zip = require('./stored-zip.cjs')
const ns = 'http://schemas.openxmlformats.org/'
const rel = ns+'officeDocument/2006/relationships'
const main = name=>ns+name+'ml/2006/main'
const links = (type,targets)=>'<Relationships xmlns="'+ns+'package/2006/relationships">'+targets.map((to,i)=>
  '<Relationship Id="rId'+(i+1)+'" Type="'+rel+'/'+type+'" Target="'+to+'"/>').join('')+'</Relationships>'
const packageOf = (entry,parts)=>zip({
  '[Content_Types].xml':'<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>',
  '_rels/.rels':links('officeDocument',[entry]),...parts,
})

function fixtures(write) {
  write('记录.docx',packageOf('word/document.xml',{
    'word/document.xml':`<w:document xmlns:w="${main('wordprocessing')}"><w:body>
      <w:p><w:r><w:rPr><w:b/><w:color w:val="236957"/><w:sz w:val="38"/></w:rPr><w:t>光学设计报告</w:t></w:r></w:p>
      <w:p><w:r><w:t>测量方案与样品对照</w:t></w:r></w:p>
      <w:p><w:r><w:t>在 532 nm 和 632 nm 下分别测量三组样品的透过率。</w:t></w:r></w:p>
    </w:body></w:document>`,
  }))
  const sheet = value=>`<worksheet xmlns="${main('spreadsheet')}"><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>样品</t></is></c><c r="B1" t="inlineStr"><is><t>透过率</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>样品 A</t></is></c><c r="B2"><v>${value}</v></c></row>
    </sheetData></worksheet>`
  write('测量.xlsx',packageOf('xl/workbook.xml',{
    'xl/styles.xml':`<styleSheet xmlns="${main('spreadsheet')}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><cellXfs count="1"><xf numFmtId="0" fontId="0"/></cellXfs></styleSheet>`,
    'xl/workbook.xml':`<workbook xmlns="${main('spreadsheet')}" xmlns:r="${rel}"><sheets>
      <sheet name="原始数据" sheetId="1" r:id="rId1"/><sheet name="标定结果" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':links('worksheet',['worksheets/sheet1.xml','worksheets/sheet2.xml']),
    'xl/worksheets/sheet1.xml':sheet(0.962),'xl/worksheets/sheet2.xml':sheet(0.947),
  }))
  const ppt = `xmlns:p="${main('presentation')}" xmlns:a="${main('drawing')}" xmlns:r="${rel}"`
  const slide = title=>`<p:sld ${ppt}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="E4F2EF"/></a:solidFill></p:bgPr></p:bg><p:spTree>
    <p:sp><p:nvSpPr><p:cNvPr id="2" name="标题"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="900000" y="1600000"/><a:ext cx="8500000" cy="1200000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>
    <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="4200" b="1"><a:solidFill><a:srgbClr val="236957"/></a:solidFill></a:rPr><a:t>${title}</a:t></a:r></a:p></p:txBody>
    </p:sp></p:spTree></p:cSld></p:sld>`
  write('方案.pptx',packageOf('ppt/presentation.xml',{
    'ppt/presentation.xml':`<p:presentation ${ppt}><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>
      <p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels':links('slide',['slides/slide1.xml','slides/slide2.xml']),
    'ppt/slides/slide1.xml':slide('测量方案'),'ppt/slides/slide2.xml':slide('实验结果'),
  }))
}

module.exports = async ({js,wait,click,shot,win,write,tile,exists,key,fits,workspace})=>{
  fixtures(write)
  await key('F5')
  await wait(exists(tile('方案.pptx')))
  for (const [file,kind] of [['方案.pptx','pptx'],['记录.docx','docx'],['测量.xlsx','xlsx']]) {
    await click(tile(file))
    await wait("!!document.querySelector('.office-view[data-ready] canvas, .office-error')")
    assert.equal(await js("document.querySelector('.office-error')?.title || ''"),'')
    assert.ok(await js("document.querySelector('.office-view canvas').width>100"))
    if (kind==='pptx') {
      await click('[aria-label="下一页"]')
      await wait("document.querySelector('.office-view').dataset.page==='2'")
    }
    if (kind==='xlsx') {
      await wait("document.querySelector('.office-view').textContent.includes('标定结果')")
      await js("Array.from(document.querySelectorAll('.office-view *')).find(e=>e.textContent==='标定结果' && !e.children.length).click()")
      await wait("document.querySelector('.office-view').dataset.page==='2'")
    }
    await click('[aria-label=查找正文]')
    const query = {pptx:'测量方案',docx:'样品',xlsx:'透过率'}[kind]
    await js(`{const input=document.querySelector('.reader-find input');input.value='${query}';input.form.requestSubmit()}`)
    await wait("document.querySelector('.reader-find output')?.textContent.includes('处')")
    if (kind==='pptx') await wait("document.querySelector('.office-view').dataset.page==='1'")
    await click('[aria-label=关闭查找]')
    await fits()
    win.setContentSize(1440,900)
    await shot('desk-'+kind)
    await click('[aria-label="关闭预览"]')
  }
  // Optional smoke against local Office 97–2003 samples. Never commit their bytes.
  if (process.env.VOIDIA_TEST_OFFICE_SAMPLES) {
    const fs = require('node:fs'), path = require('node:path')
    for (const ext of ['ppt','doc','xls']) {
      const file = '样例.'+ext
      write(file,fs.readFileSync(path.join(process.env.VOIDIA_TEST_OFFICE_SAMPLES,'PROTTPLN.'+ext)))
      await key('F5')
      await wait(exists(tile(file)))
      await click(tile(file))
      await wait("!!document.querySelector('.office-view[data-ready] canvas, .office-error')")
      const error = await js("document.querySelector('.office-error')?.title || ''")
      console.log('Legacy '+ext+' • '+(error || 'rendered'))
      assert.equal(error,'')
      await click('[aria-label="关闭预览"]')
    }
  }
  win.setContentSize(960,600)
  await wait('innerWidth<=960')
  console.log('PASS • Word, PowerPoint pages and Excel sheet selection')
}
module.exports.fixtures = fixtures
