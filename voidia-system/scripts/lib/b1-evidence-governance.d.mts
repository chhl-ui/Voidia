export const DEFAULT_B1_EVIDENCE_ROOT: string
export const SYSTEM_SID: string
export const ADMINISTRATORS_SID: string
export const B1_REDACTED_ARTIFACTS: string[]

export interface AclRule {
  sid: string
  type: number
  inherited: boolean
  rights: number
  inheritFlags: number
}
export interface AclItem {
  path: string
  relative: string
  protected: boolean
  owner: string
  rules: AclRule[]
}
export interface AclReport {
  ok: boolean
  root: string
  owner: string | null
  currentUserSid: string
  allowedSids: string[]
  itemCount: number
  rootProtected: boolean
  rootExplicitRules: number
  problems: string[]
  alreadyLocked?: boolean
  lockedAt?: string | null
  before?: unknown
  checks?: Record<string, boolean>
  sourceDigestBefore?: string
  sourceDigestAfter?: string
  [key: string]: unknown
}
export interface SourceFileDigest { path: string; bytes: number; sha256: string }
export interface SecretScan { knownTokenHits: number; patternHits: number }
export interface SecretScanReport extends SecretScan {
  ok: boolean
  filesScanned: number
  knownTokenValuesChecked: number
  knownTokenValueLengths: number[]
  scannedAt: string
  schema: string
  patterns: string[]
}
export interface ExportResult {
  ok: boolean
  outRoot: string
  knownTokenCount: number
  secretScan: SecretScanReport
  sourceDigest: string
  fileCount: number
  missingArtifacts: string[]
}

export function digestSourceTree(root: string): {
  digest: string; fileCount: number; dirCount: number; totalBytes: number; files: SourceFileDigest[]
}
export function collectKnownTokens(root: string): string[]
export function redactWithTokens(text: string, tokens: string[]): string
export function scanForSecrets(text: string, tokens: string[]): SecretScan
export function inspectAclTree(root: string): AclItem[]
export function getCurrentUserSid(): string
export function auditAclLock(root: string, options?: { items?: AclItem[]; userSid?: string }): AclReport
export function lockEvidenceAcl(root: string, options?: { now?: Date; userSid?: string }): AclReport
export function createRedactedEvidenceExport(input: {
  sourceRoot: string
  outRoot: string
  aclReport: AclReport | Record<string, unknown>
  replaySummary?: unknown
  now?: Date
}): ExportResult
