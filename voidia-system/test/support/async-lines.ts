/** Async line generator shared by REPL/session tests. */
export async function* lines(...xs: string[]): AsyncIterable<string> {
  for (const x of xs) yield x
}
