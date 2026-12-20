/**
 * 诊断输出收口：stdout 被父进程关掉（EPIPE / ERR_STREAM_DESTROYED）或流已销毁时，
 * 日志写入必须安静退化，不能把 UI 主进程带崩。
 */

export interface StdoutLike {
  destroyed?: boolean
  writableEnded?: boolean
  writable?: boolean
  write(text: string): unknown
  on?(event: string, listener: () => void): unknown
}

const isBrokenPipe = (e: any): boolean => e?.code === 'EPIPE' || e?.code === 'ERR_STREAM_DESTROYED'

/** stdout 是否仍可写（被销毁 / 已结束 / 已 EPIPE 后为 false）。 */
export function stdoutAlive(stream: StdoutLike | undefined = process.stdout as any): boolean {
  return !!stream && !stream.destroyed && !stream.writableEnded && stream.writable !== false
}

/** 给 stdout/stderr 挂 error 监听，把管道错误降级为「诊断无输出」而非崩溃。 */
export function guardStdStreams(streams: Array<{ on?(event: string, listener: () => void): unknown } | undefined> = [process.stdout, process.stderr]): void {
  for (const stream of streams) {
    if (stream && typeof stream.on === 'function') {
      stream.on('error', () => { /* stdout/stderr 是诊断通道，不把它的错误升级为 UI 崩溃 */ })
    }
  }
}

/** 写 stdout（delta 流式文本等）；流不健康或 EPIPE 时直接丢弃。 */
export function writeStdout(text: string, stream: StdoutLike | undefined = process.stdout as any): void {
  if (!stdoutAlive(stream)) return
  try {
    stream!.write(String(text))
  } catch (e) {
    if (!isBrokenPipe(e)) throw e
  }
}

/** 构造带前缀的日志函数；stdout 不可写时静默跳过。单测可注入 sink。 */
export function createLog(prefix = '[voidia-ui]', sink: Pick<Console, 'log'> = console): (...args: any[]) => void {
  return (...args: any[]) => {
    if (!stdoutAlive()) return
    try {
      sink.log(prefix, ...args)
    } catch (e) {
      if (!isBrokenPipe(e)) throw e
    }
  }
}
