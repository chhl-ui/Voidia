/**
 * Stateless/per-session host services extracted from `native-host.ts`:
 * jobs registry, web search registry, sandbox policy, working directory,
 * and ordered systemPrompt section assembler.
 */
import type { WebSearchProvider } from '../tools/web-search-free.ts'
import type { BranchRuntimePolicy } from './native-host-types.ts'
import type { NativeJobsRegistry, NativeWebService } from './native-tools.ts'

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface NativeHostServicesDeps {
  workspace: string
  resolveBranchPolicyFor(sessionId: string, branchIdRaw?: string): BranchRuntimePolicy | null
}

interface PromptSection {
  id: string
  order: number
  render(ctx: unknown): string | Promise<string>
}

export function createNativeHostServices(deps: NativeHostServicesDeps) {
  const { workspace, resolveBranchPolicyFor } = deps

  const activeJobs = new Map<string, () => Promise<void> | void>()
  const jobsService: NativeJobsRegistry = {
    register(id, stop) {
      activeJobs.set(id, stop)
      return () => { activeJobs.delete(id) }
    },
    list() {
      return [...activeJobs.keys()].map((id) => ({ id }))
    },
    kill(id) {
      const stop = activeJobs.get(id)
      if (!stop) return 'already-finished'
      activeJobs.delete(id)
      try { void Promise.resolve(stop()).catch(() => {}) } catch { /* ignore */ }
      return 'requested'
    },
  }

  const searchProviders: WebSearchProvider[] = []
  const webService: NativeWebService = {
    registerSearchProvider(provider) {
      searchProviders.push(provider)
      return () => {
        const idx = searchProviders.indexOf(provider)
        if (idx >= 0) searchProviders.splice(idx, 1)
      }
    },
    async fetchReady() { return true },
    async searchReady() { return searchProviders.some((p) => p.available()) },
    async search(query, maxResults = 8, signal) {
      const provider = searchProviders.find((p) => p.available())
      if (!provider) throw new Error('no web search provider registered')
      return await provider.search({ query, maxResults }, signal)
    },
  }

  const sandboxModes = new Map<string, SandboxMode>()
  const sandboxPolicyService = {
    resolve(req: { session?: unknown }): { mode: SandboxMode } {
      const s = req?.session as { id?: string; activeBranch?: string } | undefined
      const sid = s?.id ?? ''
      const policy = resolveBranchPolicyFor(sid, s?.activeBranch)
      if (policy?.forkMode === 'readonly-think') {
        return { mode: 'read-only' }
      }
      return { mode: sandboxModes.get(sid) ?? 'workspace-write' }
    },
    setMode(sessionId: string, mode: SandboxMode) {
      sandboxModes.set(sessionId, mode)
    },
  }

  const sessionCwds = new Map<string, string>()
  const workingDirectoryService = {
    get(session: unknown): string {
      const s = session as { id?: string; activeBranch?: string } | undefined
      const sid = s?.id ?? ''
      const policy = resolveBranchPolicyFor(sid, s?.activeBranch)
      if (policy?.worktreePath) return policy.worktreePath
      return sessionCwds.get(sid) ?? workspace
    },
    set(session: unknown, cwd: string) {
      const s = session as { id?: string; activeBranch?: string } | undefined
      const sid = s?.id ?? ''
      const policy = resolveBranchPolicyFor(sid, s?.activeBranch)
      if (policy?.worktreePath) return
      if (sid) sessionCwds.set(sid, cwd)
    },
  }

  const promptSections = new Map<string, PromptSection>()
  const systemPromptService = {
    registerSection(sec: PromptSection): () => void {
      if (!Number.isFinite(sec.order)) throw new Error(`systemPrompt section "${sec.id}" requires finite order`)
      promptSections.set(sec.id, sec)
      return () => {
        if (promptSections.get(sec.id) === sec) promptSections.delete(sec.id)
      }
    },
    section(sec: { name: string; order: number; text: string | ((context: unknown) => string) }): () => void {
      if (!Number.isFinite(sec.order)) throw new Error(`systemPrompt section "${sec.name}" requires finite order`)
      const entry: PromptSection = {
        id: sec.name,
        order: sec.order,
        render: (renderCtx) => (typeof sec.text === 'function' ? sec.text(renderCtx) : sec.text),
      }
      promptSections.set(entry.id, entry)
      return () => {
        if (promptSections.get(entry.id) === entry) promptSections.delete(entry.id)
      }
    },
    async render(renderCtx?: unknown): Promise<string> {
      const ordered = [...promptSections.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      const parts: string[] = []
      for (const s of ordered) {
        try {
          const text = await s.render(renderCtx)
          if (typeof text === 'string' && text.trim() !== '') parts.push(text.trim())
        } catch { /* isolate section error */ }
      }
      return parts.join('\n\n')
    },
    async assemble(renderCtx?: unknown): Promise<string> {
      return await systemPromptService.render(renderCtx)
    },
  }

  return {
    jobsService,
    webService,
    sandboxModes,
    sandboxPolicyService,
    sessionCwds,
    workingDirectoryService,
    systemPromptService,
  }
}
