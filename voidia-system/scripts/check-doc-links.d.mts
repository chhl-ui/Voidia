export function checkDocLinks(root?: string): {
  checked: number
  files: number
  broken: Array<{ file: string; line: number; target: string }>
}
