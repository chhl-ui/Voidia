export interface TrustedInstallCheck {
  id: string
  ok: boolean
  detail: string
}

export function depsManifestSha256(deps: string[]): string
export function inspectPython(pythonExe: string): { version: string; deps: string[]; depsSha256: string }
export function checkTrustedInstall(manifest: unknown): { passed: boolean; checks: TrustedInstallCheck[] }
