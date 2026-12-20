type ProtectedLeaf = { path: string; flags: number } | undefined
export function localToken(root: string, git: ProtectedLeaf, write: boolean): bigint
export function containerAccess(root: string, git: ProtectedLeaf, sid: bigint, write: boolean, readOnlyFiles?: readonly string[]): () => void
export function createJob(): bigint
export function empty(job: bigint): boolean
export function terminate(job: bigint): void
export function buildCommandLine(program: string, args: string[]): string
export function encodeWindowsEnvironment(env: Record<string, string>): Buffer
export function workspaceWriteSid(workspaceRoot: string): string
export function createStandingWriteGrant(writeSid: string): { add(path: string, standing?: boolean): void; dispose(): void }
