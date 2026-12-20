export const sleep: (ms: number) => Promise<void>
export function argValue(name: string, fallback: string, argv?: string[]): string
export function argValue<T>(name: string, fallback: T, argv?: string[]): T | string
export function commandResult(cmd: string, args: string[], timeout?: number): { status: number | null; stdout: string; stderr: string }
export function killTree(pid: number | undefined): void
export function waitUntil<T>(fn: () => T | Promise<T | undefined | false | null>, timeoutMs: number, label: string, stepMs?: number): Promise<T>
