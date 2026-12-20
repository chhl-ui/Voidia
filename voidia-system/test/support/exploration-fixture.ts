/** Shared base fixture for exploration-stage integration tests. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Authority } from '../../src/authority/index.ts'
import { createExplorationBlackboard, ExplorationStore } from '../../src/exploration/index.ts'
import { Ledger } from '../../src/ledger/index.ts'
import type { TmpDir } from './tmp.ts'

export function setupBase(t: TmpDir) {
  const workspace = join(t.dir, 'ws')
  const dataRoot = join(t.dir, 'data')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  const ledger = Ledger.open(t.db('core.sqlite'))
  const authority = Authority.open(t.db('audit.sqlite'), {
    workspaceRoots: [workspace],
    protectedRoots: [dataRoot],
  })
  const store = ExplorationStore.open(join(dataRoot, 'exploration.sqlite'))
  const blackboard = createExplorationBlackboard({ store, authority })
  return { workspace, dataRoot, ledger, authority, store, blackboard }
}
