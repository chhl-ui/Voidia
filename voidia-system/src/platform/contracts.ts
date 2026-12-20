export interface Policy {
  readonly backend: 'local' | 'appcontainer'
  readonly mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly workspace: string
  readonly sessionId: string
  readonly identity: string
  readonly extraEnv?: Readonly<Record<string, string>>
  /**
   * Additional absolute directories appended to PATH for this child only.
   * The sandbox keeps its minimal system PATH and never inherits the caller's
   * full user PATH; toolchain roots must be granted explicitly by the owner.
   */
  readonly pathAppend?: readonly string[]
  readonly readOnlyFiles?: readonly string[]
}
export interface ManagedProcess {
  readonly pid: number
  members(): number[]
  write(data: Buffer): void
  read(channel: 'stdout' | 'stderr'): Buffer
  exitCode(): number | undefined
  stop(): Promise<void>
}
export type Launch = (policy: Policy, program: string, args: string[]) => ManagedProcess
