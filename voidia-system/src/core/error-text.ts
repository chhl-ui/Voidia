/** Return a displayable message for an unknown thrown value. */
export function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
