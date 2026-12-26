import {makeTable,parseData,type Table} from './measurements'
import type {DocumentSource} from './research'
import type {ProjectModel} from './useResearch'
export type Sheet={index:number;name:string}
export type Dataset={sheets:Sheet[];table?:Table;error?:string;index?:number}
export const dataPath=/\.(csv|tsv|dat|txt|json|xlsx?)$/i

// Read the pinned project revision only. Use the same local workbook parser
// as OfficePreview, retaining raw numbers and cached values, never evaluating expressions.
export async function loadData(request:ProjectModel['fileRequest'],data:DocumentSource,target?:number):Promise<Dataset>{
  const r=await request({op:'dataset',path:data.path,digest:data.digest})
  if(!r.ok)throw Error(r.error||'数据版本不可用')
  const bytes=new Uint8Array(r.bytes)
  if(!/\.xlsx?$/i.test(data.path)){
    let content:string
    try{content=new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch{throw Error('请将文本另存为 UTF-8 后再使用')}
    return {sheets:[],table:parseData(content,data.path)}
  }
  const [{XlsxWorkbook},{legacyXls}]=await Promise.all([import('@silurus/ooxml/xlsx'),import('@silurus/ooxml-legacy-office/xls')])
  const wb=await XlsxWorkbook.load(bytes.buffer,{legacyXls,workerTimeoutMs:30000,
    resourceLimits:{maxArchiveEntryBytes:64*1024*1024,maxTotalInflatedBytes:192*1024*1024,maxArchiveEntries:10000},
    xlsxWorksheetLimits:{maxRows:20001,maxCells:500000,maxOwnedUtf8Bytes:32*1024*1024}})
  try{
    const sheets=wb.sheetNames.map((name,index)=>({index,name})).filter(s=>!wb.isHidden(s.index))
    const sheet=sheets.find(s=>s.index===target)??sheets[0]
    if(!sheet)throw Error('工作簿没有可见的工作表')
    const index=sheet.index
    try{
      const ws=await wb.getWorksheet(index)
      let formulas=0
      const rows=ws.rows.map(row=>{
        const values:unknown[]=[]
        for(const c of row.cells){
          if(c.col<1 || c.col>128)throw Error('工作表列数超过 128 列')
          if(c.formula)formulas++
          const v=c.value
          if(v.type==='empty')continue
          if(v.type==='shared')throw Error('工作表包含无法解析的共享文本，请另存为 CSV')
          values[c.col-1]=v.type==='number'?v.number:v.type==='text'?v.text:v.type==='error'?v.error:v.bool
        }
        return values
      })
      const table=makeTable(rows,index+1,sheet.name,ws.rows.map(row=>row.index))
      table.formulas=formulas
      return {sheets,index,table}
    }catch(e){return {sheets,index,error:e.message||'工作表读取失败'}}
  }finally{wb.destroy()}
}
