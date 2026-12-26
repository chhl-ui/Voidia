import type { SessionRow } from './projects'
import { sessionName } from './workspace'

interface Command {
  cmd:string
  desc:string
  args?:string
  values?:string[]
}

const commands:Command[] = [
  {cmd:'/new', desc:'新建会话'},
  {cmd:'/switch', args:'<会话>', desc:'切换到其他活跃会话'},
  {cmd:'/sessions', args:'[prune [天数] [--yes]]', desc:'列出会话 / 按保留期清理空闲会话'},
  {cmd:'/task', args:'<目标>', desc:'新建任务并绑定当前会话'},
  {cmd:'/task-approve', args:'[任务ID]', desc:'批准 draft 任务并绑定本会话'},
  {cmd:'/task-bind', args:'<任务ID>', desc:'把任务绑定到当前会话'},
  {cmd:'/tasks', args:'[--all]', desc:'列出任务'},
  {cmd:'/accept', args:'[任务ID]', desc:'验收当前或指定任务'},
  {cmd:'/reject', args:'<理由>', desc:'驳回当前绑定任务，退回继续'},
  {cmd:'/cancel', args:'[任务ID]', desc:'取消当前或指定任务'},
  {cmd:'/budget', args:'<JSON>', desc:'设置当前任务预算'},
  {cmd:'/step-retry', args:'<任务ID> <步骤号>', desc:'重开结果未知的步骤'},
  {cmd:'/step-end', args:'<任务ID> <步骤号> <succeeded|failed>', desc:'人工结束一个步骤'},
  {cmd:'/verify-clean', args:'[任务ID] [--deny ...] [--bench ...] [--no-repro] [--apply]', desc:'Clean-Room 独立盲验'},
  {cmd:'/undo', args:'[步骤号|快照ID] [原因]', desc:'查看或回退工作区快照'},
  {cmd:'/dispatch', args:'[--bg|--relay] [--task <id>] <任务>', desc:'派给 worker / 后台提交 / 长程接力'},
  {cmd:'/bg', args:'[list | cancel <jobId>]', desc:'查看或取消后台作业'},
  {cmd:'/model', desc:'查看或切换模型预设', values:['deepseek','strata']},
  {cmd:'/route', desc:'查看或切换路由', values:['auto','local','cloud']},
  {cmd:'/effort', desc:'查看或切换思考强度', values:['off','low','high','max']},
  {cmd:'/mode', desc:'查看或切换权限模式', values:['plan','standard','auto','host-full']},
  {cmd:'/policy', desc:'查看有效策略、安全锁与出网白名单'},
  {cmd:'/grants', desc:'列出活跃授权'},
  {cmd:'/revoke', args:'<grantId>', desc:'吊销一条活跃授权'},
  {cmd:'/sandbox', desc:'查看或切换沙箱档位（/mode 兼容别名）', values:['view','edit','full']},
  {cmd:'/persona', args:'[预设名]', desc:'查看或切换人格频道'},
  {cmd:'/memory', args:'<关键词>', desc:'检索长期记忆'},
  {cmd:'/correct', args:'<事实ID> <新内容>', desc:'更正一条长期记忆事实'},
  {cmd:'/forget', args:'<id,...> --yes', desc:'删除长期记忆（需 --yes 确认）'},
  {cmd:'/forget-session', args:'<会话ID,...> [--yes]', desc:'清理会话历史（含记忆级联）'},
  {cmd:'/intent', args:'[list [--all] | cancel <id,...>]', desc:'查看或取消前瞻意图'},
  {cmd:'/skill', args:'[list|show|eval|adopt|reject|retire|restore]', desc:'技能库评估与采用'},
  {cmd:'/clock', args:'[status|tick|log]', desc:'自主性时钟状态 / 推进 / 历史'},
  {cmd:'/cost', desc:'查看费用与闸门'},
  {cmd:'/mcp', desc:'查看受管 MCP 工具'},
  {cmd:'/abort', desc:'中止当前回合'},
]

export interface Suggestion {
  value:string
  label:string
  detail:string
  args?:string
}

export function suggestions(text:string, sessions:SessionRow[], current:string):Suggestion[] {
  if (!text.startsWith('/') || /[\r\n]/.test(text)) return []
  const space = text.indexOf(' ')
  if (space<0) return commands.filter(c=>c.cmd.startsWith(text)).map(c=>({
    value:c.cmd+' ', label:c.cmd, detail:c.desc, args:c.args || (c.values && '['+c.values.join('|')+']'),
  }))
  const cmd = text.slice(0,space)
  const q = text.slice(space+1).trim().toLowerCase()
  if (cmd==='/switch') {
    if (sessions.some(s=>s.sessionId===text.slice(space+1).trim())) return []
    return sessions.filter(s=>(s.live || s.resumable) && s.sessionId!==current &&
      (sessionName(s)+' '+s.sessionId).toLowerCase().includes(q)).slice(0,12).map(s=>({
        value:'/switch '+s.sessionId, label:sessionName(s), detail:s.sessionId,
      }))
  }
  // An empty optional argument queries the current setting. Leave Enter available for that.
  if (!q) return []
  const values = commands.find(c=>c.cmd===cmd)?.values ?? []
  return values.filter(v=>v.startsWith(q) && v!==q).map(v=>({
    value:cmd+' '+v, label:cmd, detail:v,
  }))
}
