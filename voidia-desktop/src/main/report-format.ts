// Format only the structured report. No renderer HTML, URLs, filenames or
// external resources are accepted. DOCX media are in-package PNGs.
type Part={title:string;body:string;refs:string[];image?:string}
type Report={title:string;sections:Part[]}
type Zip=(files:{name:string;data:Buffer}[])=>Buffer
const xml=(s:string)=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
const markdown=(s:string)=>xml(s).replace(/([\\\x60*_{}[\]()#+.!|~-])/g,'\\$1').replace(/\n/g,'  \n')
const png='data:image/png;base64,'
function validate(report:Report){
  const text=(v:string,n:number)=>typeof v==='string'&&v.length<=n&&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v)
  const name=(v:string)=>text(v,160)&&!!v.trim()
  if(!name(report?.title)||!Array.isArray(report.sections)||!report.sections.length||report.sections.length>24)
    throw Error('报告格式有误')
  let total=0
  for(const s of report.sections){
    if(!name(s?.title)||!text(s.body,30000)||!Array.isArray(s.refs)||s.refs.length>500||s.refs.some(v=>!text(v,9000)))
      throw Error('章节内容或引用过长')
    total+=s.body.length+s.refs.reduce((n,v)=>n+v.length,0)
    if(s.image!==undefined){
      if(!text(s.image,900000)||!s.image.startsWith(png)||!/^[A-Za-z0-9+/]+=*$/.test(s.image.slice(png.length)))throw Error('图表数据格式有误')
      const bytes=Buffer.from(s.image.slice(png.length),'base64')
      if(bytes.length<33||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||
        bytes.readUInt32BE(16)!==1200||bytes.readUInt32BE(20)!==540)throw Error('图表尺寸无效')
      total+=s.image.length
    }
    if(total>1400000)throw Error('报告过大，请减少图表或引用数量')
  }
}
function html(report:Report){
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">'+
    '<style>body{font:11pt/1.7 "Microsoft YaHei",sans-serif;color:#19372f}h1{font-size:22pt;border-bottom:3px solid #236957;padding-bottom:12pt}h2{margin:21pt 0 7pt;font-size:14pt;color:#236957;break-after:avoid}p,small{white-space:pre-wrap;overflow-wrap:anywhere}figure{margin:10pt 0;break-inside:avoid}img{width:100%}small{display:block;color:#516861;font-size:8pt;background:#f4f7f6;padding:2pt 6pt}</style>'+
    '<body><h1>'+xml(report.title)+'</h1>'+report.sections.map((s,i)=>
      '<h2>'+(i+1)+'　'+xml(s.title)+'</h2><p>'+xml(s.body)+'</p>'+(s.image?'<figure><img src="'+s.image+'"></figure>':'')+
      s.refs.map(r=>'<small>'+xml(r)+'</small>').join('')).join('')+'</body></html>'
}
function docx(report:Report,zip:Zip){
  const ns='http://schemas.openxmlformats.org/',rel=ns+'officeDocument/2006/relationships'
  const parts:{name:string;data:Buffer}[]=[]
  const add=(name:string,content:string)=>parts.push({name,data:Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+content)})
  const rels=(s:string)=>'<Relationships xmlns="'+ns+'package/2006/relationships">'+s+'</Relationships>'
  add('[Content_Types].xml','<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/>'+
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/>'+
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  add('_rels/.rels',rels('<Relationship Id="rId1" Type="'+rel+'/officeDocument" Target="word/document.xml"/>'))
  const para=(text:string,size:number,color:string,bold=false)=>text.split(/\r\n?|\n/).map(line=>
    '<w:p><w:pPr>'+(bold?'<w:keepNext/>':'')+'<w:spacing w:before="'+(bold?240:0)+'" w:after="100"/></w:pPr>'+
    '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="Microsoft YaHei"/>'+(bold?'<w:b/>':'')+
    '<w:color w:val="'+color+'"/><w:sz w:val="'+size+'"/></w:rPr><w:t xml:space="preserve">'+xml(line)+'</w:t></w:r></w:p>').join('')
  let images='',body=para(report.title,38,'18372F',true)
  const extent='cx="5688000" cy="2559600"'
  report.sections.forEach((s,i)=>{
    body+=para(i+1+'　'+s.title,28,'236957',true)+para(s.body,22,'223F37')
    if(s.image){
      const id=i+1,file='media/chart'+id+'.png'
      parts.push({name:'word/'+file,data:Buffer.from(s.image.slice(png.length),'base64')})
      images+='<Relationship Id="rId'+id+'" Type="'+rel+'/image" Target="'+file+'"/>'
      body+='<w:p><w:r><w:drawing><wp:inline><wp:extent '+extent+'/><wp:docPr id="'+id+'" name="Chart '+id+'"/><a:graphic>'+
        '<a:graphicData uri="'+ns+'drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="'+id+'" name="Chart"/><pic:cNvPicPr/></pic:nvPicPr>'+
        '<pic:blipFill><a:blip r:embed="rId'+id+'"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'+
        '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext '+extent+'/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'+
        '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
    }
    body+=s.refs.map(v=>para(v,16,'536E65')).join('')
  })
  add('word/_rels/document.xml.rels',rels(images))
  add('word/document.xml','<w:document xmlns:w="'+ns+'wordprocessingml/2006/main" xmlns:r="'+rel+'" xmlns:wp="'+ns+
    'drawingml/2006/wordprocessingDrawing" xmlns:a="'+ns+'drawingml/2006/main" xmlns:pic="'+ns+'drawingml/2006/picture"><w:body>'+
    body+'<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1080" w:right="1320" w:bottom="1080" w:left="1320"/></w:sectPr></w:body></w:document>')
  return zip(parts)
}
export async function formatReport(report:Report,format:string,zip:Zip,print?:(html:string)=>Promise<Buffer>){
  validate(report)
  if(format==='md'){
    const content=report.sections.map((s,i)=>['## '+(i+1)+'　'+markdown(s.title),markdown(s.body),
      s.image?'![图 '+(i+1)+']('+s.image+')':'',s.refs.map(v=>'> '+markdown(v).replace(/\n/g,'\n> ')).join('  \n')].filter(Boolean).join('\n\n'))
    return Buffer.from('# '+markdown(report.title)+'\n\n'+content.join('\n\n')+'\n')
  }
  if(format==='docx')return docx(report,zip)
  if(format==='pdf' && print)return print(html(report))
  throw Error('请选择 Markdown、Word 或 PDF')
}
