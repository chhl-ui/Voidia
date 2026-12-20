export interface R4Check { id: string; ok: boolean; detail: string }
export interface R4Exchange { id: string; callId: string; name: string; args: Record<string, unknown>; outcome: string; receipt: string }
export interface R4Invocation { id: string; callId: string; name: string; args: Record<string, unknown> }

export function r4RunId(lensId: string, now?: Date): string
export function r4Prompt(descriptor: 'flat-convex' | 'thick-biconvex' | string): string
export function extractToolExchanges(dbPath: string, toolName?: string): { exchanges: R4Exchange[]; allInvocations: R4Invocation[] }
export function summarizeToolUse(exchanges: R4Exchange[], allInvocations?: R4Invocation[]): {
  firstOrderCalls: number; firstOrderSuccess: number; statusCalls: number; releaseCalls: number; releaseConfirmed: boolean; bypassAttempts: number
}
export function checkReceiptBoundary(receipts: string[], secretValue?: string): { ok: boolean; receipts: number; forbiddenKeys: number; secretHits: number }
export function recoverSpilledReceipt(receipt: unknown, spillRoot: string): { path: string; text: string } | undefined
export function checkModelResult(result: unknown, baseline: Record<string, any>, receipt: Record<string, any>, oracle: Record<string, any>): { ok: boolean; checks: R4Check[] }
export function checkModelReport(text: unknown, receipt: Record<string, any>): { ok: boolean; checks: R4Check[] }
export function assessR4Report(report: unknown, ctx?: Record<string, any>): { ok: boolean; failures: string[] }
export function summarizeOwnerTurn(dbPath: string): {
  events: number; kinds: Record<string, number>; finalKind: 'turn.completed' | 'turn.interrupted' | null
  finalText: string; finalReason: string | null
}
export function assessR4Negative(report: unknown, ctx?: Record<string, any>): { ok: boolean; failures: string[] }
