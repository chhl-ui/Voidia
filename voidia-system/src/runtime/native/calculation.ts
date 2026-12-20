/** Isolated trial only. No model-selected host, input path, or credentials. The host injects a
 * synchronous pure calculator over already admitted data. Never evaluate model text in Node. */
export const calculationLimit = 2
const calculationCodeBytes = 8192
export class CalculationSizeError extends Error {}
export const calculationTool = {
  type: 'function', function: {
    name: 'calculate',
    description: 'Run a JavaScript function body on the attachment. Use return for a compact JSON result. ' +
      'Globals: text = attachment string, tables[sheet][row][column] = cell string without fill annotations, ' +
      'fills[sheet][row][column] = numeric fill ID or 0. Zero-based; headers included. ' +
      'No files, modules, timers, console or network. Fresh state per call. Up to two calls.',
    parameters: { type: 'object', properties: { code: { type: 'string', maxLength: calculationCodeBytes } },
      required: ['code'], additionalProperties: false },
  },
}
export const calculationSchema = JSON.stringify(calculationTool)
export function calculation(value: unknown) {
  const args = value as { code?: unknown }
  if (!args || Array.isArray(args) || Object.keys(args).join() !== 'code' ||
      typeof args.code !== 'string' || !args.code.trim()) throw Error('invalid tool')
  if (Buffer.byteLength(args.code) > calculationCodeBytes) throw new CalculationSizeError('invalid tool')
  return { code: args.code }
}
