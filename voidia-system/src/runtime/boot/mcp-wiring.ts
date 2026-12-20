/**
 * 受管外部 MCP 运行态共享类型契约（零 Cordis / 零 DSH）。
 * 生产实现位于 `src/runtime/native/native-mcp.ts`（基于官方 `@modelcontextprotocol/sdk`）。
 */
import type {
  McpPreset,
  McpServerEntry,
  McpTrustLevel,
} from '../guards/mcp-registry.ts'

export type McpServerRuntimeState = 'disabled' | 'connected' | 'error'

export interface McpServerStatusView {
  serverName: string
  enabled: boolean
  transport: McpServerEntry['transport']
  trust: McpTrustLevel
  state: McpServerRuntimeState
  tools: string[]
  readOnlyTools?: string[]
  description?: string
  command?: string
  url?: string
  error?: string
  missingSecrets?: string[]
}

export interface McpRuntimeSnapshot {
  servers: McpServerStatusView[]
  presets: readonly McpPreset[]
  totalConnected: number
  totalTools: number
}

export interface PackageServer {
  entry: McpServerEntry
  allowed(sessionId?: string): boolean
}

export interface McpRuntimeHandle {
  liveServer?(name: string): {state:McpServerRuntimeState; tools:string[]} | undefined
  stopPackageServer?(name: string): Promise<void>
  snapshot(): McpRuntimeSnapshot
  toolNames(): string[]
  isReadOnlyTool(toolName: string): boolean
  trustOfTool(toolName: string): { serverName: string; trust: McpTrustLevel; taintOnHit: boolean } | undefined
  dispose(): Promise<void>
}
