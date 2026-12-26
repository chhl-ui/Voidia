/** Owner input only. Bundled files are flat UTF-8 snapshots, never paths into the owner's filesystem. */
import { isAbsolute } from 'node:path'
import { isBuiltinPlugin } from '../config/plugin-catalog.ts'

export type CliInput = { input: string; type: 'number' | 'word' }
export type PackageCli = { name: string; command: string; args: (string | CliInput)[]; description: string }
export type PackageMcp = { ref: string } | { serverName: string; command: string; args: string[] }
export type PackageSkill = { name: string; markdown: string; triggers: string[] }
export interface ToolPackage {
  format: 'voidia-package/1'
  id: string
  name: string
  version: string
  description: string
  requiresTools: string[]
  files: Record<string, string>
  cli: PackageCli[]
  mcp: PackageMcp[]
  skills: PackageSkill[]
}

export const PACKAGE_LIMIT = 256 * 1024
export const PACKAGE_ID = /^[a-z0-9][a-z0-9-]{2,29}$/
export const cliName = (id: string, name: string) => 'voidia_ext_cli_' + id.replaceAll('-', '_') + '_' + name
export const serverName = (m: PackageMcp) => 'ref' in m ? m.ref : m.serverName

function object(value: unknown, keys?: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('需要 JSON 对象')
  if (keys) for (const k of Object.keys(value)) if (!keys.includes(k)) throw Error('不支持的字段 ' + k)
  return value as Record<string, unknown>
}
function string(value: unknown, max: number, label: string, re?: RegExp): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max || (re && !re.test(value))) {
    throw Error('无效的 ' + label)
  }
  return value
}
function list(value: unknown, max = 16): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > max) throw Error('需要数组，最多 ' + max + ' 项')
  return value
}
function unique(keys: string[]) {
  if (new Set(keys.map(k => k.toLowerCase())).size !== keys.length) throw Error('组件、文件或参数重名')
}
function executable(value: unknown) {
  const cmd = string(value, 512, 'command')
  if (cmd === 'node') return cmd
  if (!isAbsolute(cmd) || !/^[a-z]:[\\/][^:*?"<>|]+\.exe$/i.test(cmd)) throw Error('请指定 node 或本地 exe 绝对路径')
  return cmd
}
function fixedArg(value: unknown) {
  const s = string(value, 1024, 'arg')
  // The MCP transport can grant read ACLs for external script paths. Packages cannot request these.
  if (/[\\/:\r\n]/.test(s) || s === '..' || /@latest\b/i.test(s)) throw Error('参数只允许固定值和包内文件名')
  return s
}

export function parseToolPackage(raw: unknown): ToolPackage {
  const p = object(raw, ['format','id','name','version','description','files','cli','mcp','skills','requiresTools'])
  if (p.format !== 'voidia-package/1') throw Error('需要 voidia-package/1')
  if (Buffer.byteLength(JSON.stringify(raw)) > PACKAGE_LIMIT) throw Error('组合插件超过 256 KiB')
  const id = string(p.id, 30, 'id', PACKAGE_ID)
  if (isBuiltinPlugin(id)) throw Error('名称与内置插件冲突')
  const name = string(p.name, 100, 'name')
  const version = string(p.version, 32, 'version', /^\d+\.\d+\.\d+$/)
  const description = p.description === undefined || p.description === '' ? '' : string(p.description, 1024, 'description')
  const requiresTools = list(p.requiresTools).map(t => string(t,64,'requiresTools',/^(?:voidia_[a-z0-9_]+|zemax_readonly|zemax_design)$/))
  unique(requiresTools)
  const files: Record<string,string> = Object.create(null)
  for (const [file, src] of Object.entries(object(p.files === undefined ? {} : p.files))) {
    if (!/^[a-z0-9][a-z0-9_.-]{0,79}\.[a-z0-9]{1,10}$/i.test(file)
        || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(file)) throw Error('无效的包内文件名 ' + file)
    files[file] = string(src, 65536, file)
  }
  unique(Object.keys(files))
  if (Object.keys(files).length > 32) throw Error('最多 32 个文件')
  const cli = list(p.cli).map((entry): PackageCli => {
    const c = object(entry,['name','command','args','description'])
    const args = list(c.args, 48).map((arg): string | CliInput => {
      if (typeof arg === 'string') return fixedArg(arg)
      const a = object(arg,['input','type'])
      if (a.type !== 'number' && a.type !== 'word') throw Error('CLI 参数类型只支持 number / word')
      return { input:string(a.input,32,'input',/^[a-z][a-z0-9_]*$/),type:a.type }
    })
    unique(args.flatMap(a => typeof a === 'string' ? [] : [a.input]))
    return {name:string(c.name,18,'CLI name',/^[a-z][a-z0-9_]*$/), command:executable(c.command), args,
      description:string(c.description,512,'CLI description')}
  })
  const mcp = list(p.mcp, 8).map((entry): PackageMcp => {
    const m = object(entry, Object.hasOwn(object(entry),'ref') ? ['ref'] : ['serverName','command','args'])
    const re = /^[A-Za-z0-9_-]{1,32}$/
    if (m.ref !== undefined) return {ref:string(m.ref,32,'MCP ref',re)}
    const serverName = string(m.serverName,32,'serverName',re)
    if (serverName.includes('__')) throw Error('MCP 名称不能含双下划线')
    return {serverName, command:executable(m.command),args:list(m.args,48).map(fixedArg)}
  })
  const skills = list(p.skills).map((entry): PackageSkill => {
    const s = object(entry,['name','markdown','triggers'])
    return {name:string(s.name,64,'Skill name',/^[a-zA-Z0-9_-]+$/),markdown:string(s.markdown,65536,'SKILL.md'),
      triggers:list(s.triggers).map(t => string(t,64,'trigger'))}
  })
  if (!cli.length && !mcp.length && !skills.length) throw Error('组合插件缺少 CLI、MCP 或 Skill')
  unique(cli.map(c => c.name))
  unique(mcp.map(serverName))
  unique(skills.map(s => s.name))
  const pkg: ToolPackage = {format:p.format,id,name,version,description,requiresTools,files,cli,mcp,skills}
  if (Buffer.byteLength(JSON.stringify(pkg)) > PACKAGE_LIMIT) throw Error('组合插件超过 256 KiB')
  return pkg
}
