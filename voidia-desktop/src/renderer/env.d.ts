/// <reference types="vite/client" />

export {}
import type { QuickState, QuickRequest, QuickForm, QuickResult } from '../shared/quick'

export interface VoidiaApi {
  readonly boardScope: string
  readonly canvasBenchMode?: boolean
  quickState(state:QuickState):void
  quickHotkey():Promise<string>
  showQuick():void
  alertDue(count:number):void
  onQuick(fn:(r:QuickRequest)=>Promise<QuickResult>):()=>void
  send(text: string, attachments?: unknown[]): void
  submit(text: string, attachments?: unknown[], opts?: { branch?: string;expectedSession?:string }): Promise<{ok:boolean;data?:unknown;error?:string;code?:string;details?:Record<string,any>}>
  steer(text: string): Promise<{ok:boolean;data?:any;error?:string;code?:string}>
  forkSession(req: { sessionId?: string; sourceBranch: string; atSeq: number; newBranchId?: string; mode?: 'readonly-think' | 'workspace-write'; anchorNodeId?: string; quoteText?: string; initialPrompt?: string }): Promise<{ok:boolean;data?:any;error?:string;code?:string;details?:Record<string,any>}>
  sessionGraph(req?: { sessionId?: string; branchFilter?: string }): Promise<{ok:boolean;data?:any;error?:string;code?:string}>
  sessionBodies(req: { sessionId?: string; selectors: Array<{ branchId: string; seq: number }>; cursor?: number; limit?: number }): Promise<{ok:boolean;data?:any;error?:string;code?:string}>
  synthesizeBranch(req: { sessionId?: string; sourceBranch: string; sourceSeqs: number[]; targetBranch: string; summary: string; evidenceRefs?: string[] }): Promise<{ok:boolean;data?:any;error?:string;code?:string}>
  serverCapabilities(): Promise<string[]>
  canvasLayoutGet(req: { workspaceKey: string; sessionId?: string }): Promise<{ok:boolean;supported?:boolean;data?:any;error?:string;code?:string}>
  canvasLayoutPatch(req: { workspaceKey: string; expectedUpdatedAtMs?: number; ops: any[] }): Promise<{ok:boolean;supported?:boolean;data?:any;error?:string;code?:string}>
  canvasLayoutReset(req: { workspaceKey: string; scope: 'positions' | 'view' | 'all' }): Promise<{ok:boolean;supported?:boolean;data?:any;error?:string;code?:string}>
  resolveBranchDrift(req: { sessionId?: string; branchId: string; action: 'upgrade-to-write' | 'adopt-current' | 'spawn-worktree' | 'undo-to-base'; createWorktree?: boolean; reason?: string }): Promise<{ok:boolean;data?:any;error?:string;code?:string;details?:Record<string,any>}>
  cleanupBranchWorktree(req: { sessionId?: string; branchId: string }): Promise<{ok:boolean;data?:any;error?:string;code?:string}>
  lineageImpact(req?: { taskId?: string; workspaceKey?: string; currentParams?: Record<string, any> }): Promise<{ok:boolean;supported?:boolean;data?:any;error?:string;code?:string}>
  lineageRecompute(req: { target: string; command: string; taskId?: string; keepIsolated?: boolean; timeoutMs?: number }): Promise<{ok:boolean;data?:any;error?:string;code?:string}>
  draftPropose(req: { sessionId?: string; workspaceKey?: string; sourceBranch?: string; atSeq?: number; goal: string; contextHint?: string }): Promise<{ok:boolean;data?:any;error?:string;code?:string;details?:Record<string,any>}>
  draftConfirm(req: { sessionId?: string; workspaceKey?: string; nodeId: string; forkMode?: 'readonly-think' | 'workspace-write'; promptOverride?: string }): Promise<{ok:boolean;data?:any;error?:string;code?:string;details?:Record<string,any>}>
  draftDismiss(req: { workspaceKey?: string; nodeId: string; reason?: string }): Promise<{ok:boolean;data?:any;error?:string;code?:string;details?:Record<string,any>}>
  answer(callId: string, decision: boolean | 'allow-once' | 'allow-session' | 'allow-grant' | 'deny', options?: { ttlMs?: number; feedback?: string; narrowedScope?: string }): void
  query(id: string, what: string, args?: Record<string, unknown>): void
  mutate(id: string, op: string, args?: Record<string, unknown>): void
  abort(): void
  chrome(c: { color: string; symbolColor: string }): void
  restartServe(): Promise<unknown>
  getPathForFile(file: unknown): string
  pickFiles(opts?: Record<string, unknown>): Promise<any>
  pickKbTarget(mode: 'file' | 'directory'): Promise<any>
  stageFiles(paths: string[], opts?: Record<string, unknown>): Promise<any>
  saveClipboardImage(payload: Record<string, unknown>): Promise<any>
  previewTrash(items: unknown): Promise<any>
  commitTrash(token: string): Promise<boolean>
  projects(): Promise<any>
  createProject(name: string): Promise<{ok: boolean; name?: string; error?: string}>
  initProjectGit(name: string): Promise<any>
  projectGit(name: string): Promise<any>
  projectNew(): Promise<any>
  listWorkspace(relPath?: string, opts?: Record<string, unknown>): Promise<any>
  projectFile(req:Record<string,unknown>):Promise<any>
  changeWorkspace(req:
    | {op:'mkdir'|'create';dir:string;name:string;text?:string}
    | {op:'rename';path:string;name:string}
    | {op:'move';path:string;dir:string;stamp?:string}
    | {op:'save';path:string;version:string;text:string}
  ): Promise<{ok:boolean;error?:string;relPath?:string;stamp?:string}>
  previewWorkspaceFile(relPath: string, evidence?:boolean): Promise<any>
  openWorkspacePath(relPath: string, mode?: 'open' | 'reveal'): Promise<any>
  ready(): void
  onPush(cb: (push: any) => void): () => void
}

declare global {
  interface Window {
    voidia?: VoidiaApi
    quick?:{
      onState(cb:(state:QuickState)=>void):()=>void
      onFocus(cb:()=>void):()=>void
      control(action:'hide'|'home'|'agenda'):void
      submit(r:QuickForm,files:File[]):Promise<QuickResult>
    }
  }
}
