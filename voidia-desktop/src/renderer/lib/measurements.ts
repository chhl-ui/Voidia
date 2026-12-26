// Only numeric cells become measurements. Keep the source row, including
// gaps, so a brush or baseline comparison can always return to the input.
export const modes={line:'折线',scatter:'散点',bar:'柱状',heat:'热力'}
export type Mode=keyof typeof modes
export type Point={x:number;y:number;row:number;baseRow?:number}
export type Series={
  run:string;points:Point[];xColumn?:number;yColumn?:number;sheet:number;tab:string;xName:string;yName:string;xUnit:string;yUnit:string
  missing:number;invalid:number;unmatched:number
}
export type Table={columns:{name:string;unit:string;numeric:number;missing:number;invalid:number}[]
  rows:{row:number;values:(number|null|undefined)[]}[];sheet:number;tab:string;formulas?:number}
export const limitRows=20000
const missing=/^(?:na|n\/a|null|nan|--|—|#n\/a)?$/i
const percent=(v:unknown)=>typeof v==='string' && /[%％]$/.test(v.trim())
function cell(value:unknown,explicitPercent?:boolean):number|null|undefined{
  if(value!=null && typeof value!=='string' && typeof value!=='number')return
  let t=String(value??'').trim()
  if(missing.test(t))return null
  if(explicitPercent!==undefined && percent(value)!==explicitPercent)return
  if(percent(value))t=t.slice(0,-1).trim()
  if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t))return
  const n=Number(t)
  if(Number.isFinite(n))return n
}
function column(label:string,i:number){
  const m=label.match(/^(.*?)[（(\[【]([^()（）【】\[\]]+)[)）\]】]\s*$/)
  const name=(m?.[1]??label).trim()||'列 '+(i+1)
  const unit=m?.[2].trim()??''
  if(name.length>200||unit.length>60)throw Error('列名或单位过长，请检查表头')
  return {name,unit,numeric:0,missing:0,invalid:0}
}
export function makeTable(input:unknown[][],sheet=0,tab='',numbers?:number[],header?:boolean):Table{
  const records=input.map((v,i)=>({v,n:numbers?.[i]??i+1})).filter(r=>r.v.some(t=>String(t??'').trim()))
  if(!records.length)throw Error('没有可用数据')
  const first=records[0].v
  const hasHeader=header??first.some(v=>cell(v)===undefined)
  const width=hasHeader?first.length:records.reduce((n,r)=>Math.max(n,r.v.length),0)
  if(width<1 || width>128 || records.length-Number(hasHeader)>limitRows || records.length*width>500000)
    throw Error('每表最多 2 万行、128 列、50 万个单元格，请分表导入')
  const columns=Array.from({length:width},(_,i)=>column(hasHeader?String(first[i]??''):'',i))
  const body=records.slice(Number(hasHeader))
  const marked=columns.map((c,i)=>{
    const explicit=body.some(r=>percent(r.v[i]) && typeof cell(r.v[i])==='number')
    if(explicit){
      if(c.unit && !/^[%％]$/.test(c.unit))throw Error('百分数与表头单位不一致 · '+c.name)
      c.unit='%'
    }
    return explicit
  })
  const rows=body.map(({v,n})=>{
    if(v.length>width)throw Error('第 '+n+' 行列数超出表头，请检查分隔符')
    const values=columns.map((c,i)=>{
      const x=cell(v[i],marked[i])
      if(x===null)c.missing++
      else if(x===undefined)c.invalid++
      else c.numeric++
      return x
    })
    return {row:n,values}
  })
  if(!columns.some(c=>c.numeric))throw Error('未识别到数值列，请检查表头或工作表')
  return {columns,rows,sheet,tab}
}
function delimited(text:string,delimiter:string){
  const rows:string[][]=[]
  let field='',row:string[]=[],quoted=false,closed=false
  const next=()=>{if(row.length>=128)throw Error('每表最多 128 列');row.push(field);field='';closed=false}
  for(let i=0;i<text.length;i++){
    const ch=text[i]
    if(quoted){
      if(ch!=='"')field+=ch
      else if(text[i+1]==='"'){i++;field+='"'}
      else{quoted=false;closed=true}
    }else if(ch===delimiter)next()
    else if(ch==='\n'){
      next();rows.push(row);row=[]
      if(rows.length>limitRows+1)throw Error('超过 2 万行，请分表导入')
    }else if(ch==='"' && !field && !closed)quoted=true
    else if(closed || ch==='"')throw Error('引号位置异常，请核对数据')
    else field+=ch
  }
  if(quoted)throw Error('有未闭合的引号')
  if(field||row.length||closed){next();rows.push(row)}
  return rows
}
export function parseData(raw:string,path:string):Table{
  const text=raw.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n')
  if(/\.json$/i.test(path)){
    let v
    try{v=JSON.parse(text)}catch{throw Error('JSON 无法解析')}
    const optics=v?.schema==='zemax-frozen-baseline-v1' && v.units?.length==='mm'
    if(optics)v=v.surfaceOrder
    if(!Array.isArray(v)||!v.length||v.length>limitRows)throw Error('请选择 JSON 记录数组或二维数组')
    if(v.every(Array.isArray))return makeTable(v)
    if(!v.every(row=>row && typeof row==='object' && !Array.isArray(row)))throw Error('数据行格式不统一')
    const names=[...new Set<string>(v.flatMap(row=>Object.keys(row)))]
    if(names.length>128||names.length*v.length>500000)throw Error('请减少列数或数据行')
    const header=names.map(k=>optics && /Mm$/.test(k)?k+' (mm)':k)
    return makeTable([header,...v.map(row=>names.map(k=>Object.hasOwn(row,k)?row[k]:null))],0,optics?'surfaceOrder':'',Array.from({length:v.length+1},(_,i)=>i),true)
  }
  const first=text.split('\n',1)[0]
  const d=/\.tsv$/i.test(path)||first.includes('\t')?'\t':first.includes(',')?',':first.includes(';')?';':''
  if(!d && /\.(dat|txt)$/i.test(path))return makeTable(text.split('\n').map(line=>line.trim().split(/\s+/)))
  return makeTable(delimited(text,d||','))
}
export const label=(name:string,unit:string)=>name+(unit?' ('+unit+')':'')
export const format=(n:number)=>String(Number(n.toPrecision(7)))
export function seriesFor(t:Table,run:string,x:number,y:number):Series{
  const a=x===-1?{name:'行号',unit:'',numeric:1}:t.columns[x],b=t.columns[y]
  if(!a?.numeric||!b?.numeric||x===y)throw Error('请选择两个不同的数值列，或以行号作为横轴')
  const s:Series={run,points:[],xColumn:x+1,yColumn:y+1,sheet:t.sheet,tab:t.tab,xName:a.name,xUnit:a.unit,yName:b.name,yUnit:b.unit,missing:0,invalid:0,unmatched:0}
  for(const r of t.rows){
    const u=x===-1?r.row:r.values[x],v=r.values[y]
    if(u===undefined || v===undefined)s.invalid++
    else if(u===null || v===null)s.missing++
    else s.points.push({row:r.row,x:u,y:v})
  }
  if(!s.points.length)throw Error('所选列没有成对的有效数据')
  return s
}
export function compareSeries(series:Series[],difference:boolean){
  if(!series.length || difference && series.length<2)throw Error('差值需要基准和至少一组对照')
  const a=series[0]
  if(series.some(s=>s.xUnit!==a.xUnit || s.yUnit!==a.yUnit))throw Error('坐标单位不一致，请先统一单位')
  if(series.some(s=>s.xName!==a.xName||s.yName!==a.yName))throw Error('列名不一致，请对齐同一测量指标')
  if(!difference)return series
  if(series.some(s=>new Set(s.points.map(p=>p.x)).size!==s.points.length))throw Error('横轴有重复值，无法一一对应，请先汇总重复测量')
  const base=new Map(a.points.map(p=>[p.x,p]))
  return series.slice(1).map(s=>{
    const points=s.points.flatMap(p=>{
      const b=base.get(p.x)
      if(!b)return []
      const y=p.y-b.y
      if(!Number.isFinite(y))throw Error('差值超出可表示范围')
      return [{...p,y,baseRow:b.row}]
    })
    if(!points.length)throw Error('两组数据没有相同的横轴值')
    return {...s,points,unmatched:s.points.length-points.length}
  })
}
export function describe(points:Point[]){
  if(!points.length)throw Error('请先框选数据点')
  const ys=points.map(p=>p.y)
  const max=Math.max(...ys),min=Math.min(...ys)
  const sum=ys.reduce((a,v)=>a+v,0)
  const mean=Number.isFinite(sum)?sum/ys.length:ys.reduce((a,v)=>a+v/ys.length,0)
  return {min,max,mean,count:ys.length}
}
export const selectPoints=(series:Series[],test:(p:Point)=>boolean)=>series.map(s=>({...s,points:s.points.filter(test)})).filter(s=>s.points.length)
export function questionFor(series:Series[],name:(id:string)=>string,mode:Mode,difference:boolean,baseName=''){
  if(!series.length)throw Error('没有选中数据点')
  return ['请分析下列实验数据的变化，指出异常和建议复测的条件。图形为'+modes[mode]+'图。'+(difference?'差值为对照减去基准 '+baseName+'。':''),
    ...series.map(s=>{
      const stats=describe(s.points)
      const rows=s.points.slice(0,12).map(p=>'第 '+p.row+' 行'+(p.baseRow?'（基准第 '+p.baseRow+' 行）':'')+'　'+p.x+'，'+p.y)
      return [name(s.run)+(s.tab?' / '+s.tab:''),'横轴 '+label(s.xName,s.xUnit)+'　纵轴 '+label(s.yName,s.yUnit),
        stats.count+' 点，最小值 '+stats.min+'，最大值 '+stats.max+'，均值 '+format(stats.mean),
        ...rows,...(stats.count>12?['仅列出前 12 点，统计覆盖所选全部数据。']:[])].join('\n')
    })].join('\n\n')
}
