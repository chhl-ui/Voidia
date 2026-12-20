import { tmpdir } from 'node:os'
import { parse } from 'node:path'
import { makeTmp } from '../support/tmp.ts'

/** Shallow AppContainer root. Only change the worker's temp path during synchronous mkdtemp. */
export function platformTmp(backend: 'local' | 'appcontainer') {
  const previous = process.env.TEMP
  if (backend === 'appcontainer') process.env.TEMP = parse(tmpdir()).root
  try { return makeTmp('voidia-g09-') } finally {
    if (previous === undefined) delete process.env.TEMP
    else process.env.TEMP = previous
  }
}
