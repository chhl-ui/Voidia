/**
 * CLI arguments never name host files. The owner selects a local executable,
 * never a model-supplied path. Arguments are fixed text, numbers or single words.
 * Only verified package files are copied into a disposable read-only sandbox.
 */
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isWithin, realpathBestEffort, type Authority } from '../../authority/index.ts'
import { openRuntimeProcess } from '../../platform/win32/index.ts'
import type { RuntimeToolRegistry } from '../boot/host-seam.ts'
import { cliName, type PackageCli, type ToolPackage } from './manifest.ts'

export function resolveProgram(command: string, forbidden: string[]) {
  const filename = command === 'node' ? process.execPath : command
  if (process.platform !== 'win32' || !existsSync(filename) || !lstatSync(filename).isFile()) throw Error('程序不可用 ' + command)
  const exe = realpathSync.native(filename)
  if (!/\.exe$/i.test(exe) || forbidden.some(p => isWithin(exe,realpathBestEffort(p)))) {
    throw Error('程序不能位于工作区、数据根或受保护目录')
  }
  return exe
}
export function sandboxFiles(pkg: ToolPackage) {
  const dir = mkdtempSync(join(tmpdir(),'voidia-pkg-'))
  const cleanup = () => rmSync(dir,{recursive:true,force:true,maxRetries:3})
  try {
    for (const [file,text] of Object.entries(pkg.files)) writeFileSync(join(dir,file),text,{flag:'wx'})
    return {dir:realpathSync.native(dir),cleanup}
  } catch (err) { cleanup(); throw err }
}
export function primary(authority: Authority, sid?: string) {
  return !!sid && !sid.startsWith('voidia-clock-') && authority.hasSessionScope(sid) && !authority.isSubagentSession(sid)
}

async function runCli(pkg: ToolPackage, c: PackageCli, exe: string, input: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('CLI 参数必须是对象')
  const data = input as Record<string,unknown>
  const keys = new Set(Object.keys(data))
  const args = c.args.map(a => {
    if (typeof a === 'string') return a
    const value = data[a.input]
    if (!keys.delete(a.input) || (a.type === 'number' ? !Number.isFinite(value)
      : typeof value !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,127}$/u.test(value))) throw Error('无效的 CLI 参数 ' + a.input)
    return String(value)
  })
  if (keys.size) throw Error('多余的 CLI 参数')
  const sandbox = sandboxFiles(pkg)
  try {
    const proc = openRuntimeProcess({workspace:sandbox.dir,identity:'voidia-pkg-cli',sessionId:'voidia-pkg-cli',
      backend:'appcontainer',mode:'read-only'},exe,c.command === 'node' ? ['--preserve-symlinks-main',...args] : args)
    try {
      const output: Buffer[] = []
      let size = 0
      const deadline = performance.now()+15000
      while (true) {
        signal.throwIfAborted()
        if (performance.now()>deadline) throw Error('CLI 超时')
        const code = proc.exitCode()
        const data = proc.read('stdout')
        const error = proc.read('stderr')
        size += data.length + error.length
        if (size > 256*1024) throw Error('CLI 输出过大')
        if (data.length) output.push(data)
        if (data.length || error.length) continue
        if (code !== undefined) {
          if (code !== 0) throw Error('CLI 退出码 ' + code)
          return Buffer.concat(output).toString()
        }
        await delay(5,undefined,{signal})
      }
    } finally { await proc.stop() }
  } finally { sandbox.cleanup() }
}

export function attachCli(pkg: ToolPackage, registry: RuntimeToolRegistry, authority: Authority,
  forbidden: string[], names: string[], ready: () => boolean) {
  const shutdown = new AbortController()
  const pending = new Set<Promise<string>>()
  const offs: Array<() => void> = []
  const stop = async () => {
    shutdown.abort()
    for (const off of offs.splice(0)) off()
    await Promise.allSettled(pending)
  }
  try {
    for (const c of pkg.cli) {
      const name = cliName(pkg.id,c.name)
      if (registry.list?.().includes(name)) throw Error('工具名冲突 ' + name)
      const fields = c.args.flatMap(a => typeof a === 'string' ? [] : [[a.input,{type:a.type === 'number'?'number':'string'}]])
      const properties = Object.fromEntries(fields)
      const off = registry.register({
        name, description:c.description, parameters:{type:'object',properties,required:Object.keys(properties),additionalProperties:false},
        async execute(args: unknown,ctx: {sessionId:string;signal?:AbortSignal}) {
          if (!primary(authority,ctx.sessionId) || !ready()) throw Error('组合插件不可用')
          const signal = ctx.signal ? AbortSignal.any([ctx.signal,shutdown.signal]) : shutdown.signal
          const call = runCli(pkg,c,resolveProgram(c.command,forbidden),args,signal)
          pending.add(call)
          try {
            const result = await call
            signal.throwIfAborted()
            authority.markSessionTainted(ctx.sessionId,{source:name,taintId:pkg.id})
            return result
          } finally { pending.delete(call) }
        },
      }, {when(context) {
        return primary(authority,(context as {agent?:{session?:{id?:string}}})?.agent?.session?.id) && ready()
      }})
      names.push(name)
      offs.push(() => { off(); const index=names.indexOf(name); if(index!==-1) names.splice(index,1) })
    }
    return stop
  } catch (e) { void stop(); throw e }
}
