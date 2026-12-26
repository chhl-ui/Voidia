import {dayKey,minuteOf,shift,monthShift,weekIndex,monday,validDay,weekend,validateDraft,type Draft,type Repeat} from './life.ts'

function number(raw:string){
  if(/^\d+$/.test(raw))return Number(raw)
  const digit=(s:string)=>'零一二三四五六七八九'.indexOf(s.replace('两','二'))
  if(!raw.includes('十'))return digit(raw)
  const [a,b]=raw.split('十')
  return (a?digit(a):1)*10+(b?digit(b):0)
}
function time(h:number,m:number,period:string){
  if(h<0||h>23||m>59||m<0)throw Error('请核对时间')
  if(/下午|晚|傍晚/.test(period)&&h<12)h+=12
  else if(period==='中午'&&h<7)h+=12
  else if(h===12&&/凌晨|早|上午/.test(period))h=0
  return h*60+m
}
function spoken(h:string,m:string,period:string){
  return time(number(h),!m?0:m==='半'?30:m==='一刻'?15:m==='三刻'?45:number(m.replace('分','')),period)
}
const pad=(n:number)=>String(n).padStart(2,'0')
function monthDay(y:number,m:number,d:number){
  return y+'-'+pad(m)+'-'+pad(d)
}
function nextMonthDay(start:string,d:number){
  for(let i=0;i<14;i++){
    const day=monthShift(start,i).slice(0,8)+pad(d)
    if(day>=start&&validDay(day))return day
  }
  throw Error('请核对日期')
}
// Deliberately local grammar. Never send private text to resolve a date.
// The review form always shows the interpreted date, time and repeat rule.
export function parsePlan(input:string,now=new Date()):Draft{
  let text=input.trim().replaceAll('：',':').replace(/每晚(?:上)?/,'每天晚上').replace(/每早(?:上)?/,'每天早上')
  const today=dayKey(now),year=now.getFullYear()
  let day=today,minute:number=null,duration=30,repeat:Repeat='none',explicit=false
  const take=(pattern:RegExp)=>{
    const m=text.match(pattern)
    if(m)text=(text.slice(0,m.index)+' '+text.slice(m.index+m[0].length)).trim()
    return m
  }
  const after=take(/(\d{1,4}|半)\s*(小时|分钟|分)后/)
  if(after){
    const delay=(after[1]==='半' ? .5 : Number(after[1]))*(after[2]==='小时'?60:1)
    if(delay<1)throw Error('请核对提醒间隔')
    const at=new Date(+now+delay*60000)
    day=dayKey(at);minute=minuteOf(at);explicit=true
  }
  const full=take(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})[日号]?/)
  const month=!full&&take(/每月\s*(\d{1,2})[号日]/)
  const annual=!full&&!month&&take(/(每年)?(\d{1,2})月(\d{1,2})[日号]/)
  const weekday=!full&&!month&&!annual&&take(/(每个?|下个?|本|这)?(?:周|星期|礼拜)([一二三四五六日天])/)
  const relative=!full&&!month&&!annual&&!weekday&&take(/大后天|后天|明天|明早|明晚|今天|今日|今晚|今早|每个?周末|周末/)
  if(full){
    day=monthDay(+full[1],+full[2],+full[3]);explicit=true
  }else if(month){
    repeat='monthly';day=nextMonthDay(today,+month[1])
  }else if(annual){
    if(annual[1])repeat='yearly'
    for(let y=year;y<=year+8;y++){
      day=monthDay(y,+annual[2],+annual[3])
      if(day>=today&&validDay(day))break
    }
  }else if(weekday){
    const prefix=weekday[1]??''
    const n='一二三四五六日'.indexOf(weekday[2].replace('天','日'))
    if(prefix.startsWith('每'))repeat='weekly'
    explicit=/下|本|这/.test(prefix)
    day=shift(monday(today),n+(prefix.startsWith('下')||(!explicit&&n<weekIndex(today))?7:0))
  }else if(relative){
    const s=relative[0]
    explicit=true
    day=s.endsWith('周末')?weekend(today):shift(today,s.startsWith('明')?1:s==='后天'?2:s==='大后天'?3:0)
    if(s.startsWith('每')){repeat='weekends';explicit=false}
  }
  if(take(/每个?工作日|工作日/))repeat='workdays'
  else if(take(/每天|每日/))repeat='daily'
  else if(take(/每周|每星期/))repeat='weekly'
  else if(take(/每月/))repeat='monthly'
  else if(take(/每年/))repeat='yearly'
  if(!validDay(day))throw Error('日期不存在，请重新填写')
  const part=take(/凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|早晨/)
  const period=part?.[0]??(relative?.[0]?.endsWith('晚')?'晚上':relative?.[0]?.endsWith('早')?'早上':'')
  const span=take(/(\d{1,2}):(\d\d)\s*[-~至到–]\s*(\d{1,2}):(\d\d)/)
  if(span){
    minute=time(+span[1],+span[2],period)
    duration=time(+span[3],+span[4],period)-minute
  }else{
    const at=take(/(\d{1,2}):(\d{1,2})(?!\d)/)
    const chinese=!at&&take(/([零一二两三四五六七八九十\d]{1,3})[点时](半|一刻|三刻|[零一二两三四五六七八九十\d]{1,3}分?)?/)
    if(at)minute=time(+at[1],+at[2],period)
    else if(chinese){
      minute=spoken(chinese[1],chinese[2],period)
      const end=take(/(?:到|至|[-~–])\s*(凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|早晨)?([零一二两三四五六七八九十\d]{1,3})[点时](半|一刻|三刻|[零一二两三四五六七八九十\d]{1,3}分?)?/)
      if(end)duration=spoken(end[2],end[3],end[1]||period)-minute
    }else if(period)minute=period==='中午'?720:period==='下午'?900:period==='傍晚'?1080:period==='晚上'?1140:480
    const length=take(/(?:持续|用时|约)?\s*(半|[一二两三四五六七八九十\d]{1,4})(?:个)?\s*(小时|分钟)/)
    if(length)duration=(length[1]==='半' ? .5 : number(length[1]))*(length[2]==='小时'?60:1)
  }
  if(!explicit&&day===today&&minute!==null&&minute<=minuteOf(now)){
    if(repeat==='monthly')day=nextMonthDay(shift(today,1),dateNumber(day))
    else if(repeat==='yearly'||annual){
      do day=String(Number(day.slice(0,4))+1)+day.slice(4)
      while(!validDay(day)&&Number(day.slice(0,4))<year+9)
    }else day=shift(today,repeat==='weekly'||weekday?7:1)
  }
  if(repeat==='workdays'&&weekIndex(day)>4)day=shift(monday(day),7)
  if(repeat==='weekends'&&weekIndex(day)<5)day=weekend(day)
  const todo=!!take(/^(?:添加)?待办[ :]?/)
  text=text.replace(/提醒我|请提醒|记得/g,' ').replace(/\s+/g,' ').replace(/^[,，、。 ]+|[,，、。 ]+$/g,'')
  if(!text)throw Error('请输入要做的事')
  const d:Draft={title:text,day,minute,duration,repeat,kind:minute===null||todo?'todo':'event',remind:minute!==null}
  validateDraft(d)
  return d
}
const dateNumber=(s:string)=>Number(s.slice(8))
