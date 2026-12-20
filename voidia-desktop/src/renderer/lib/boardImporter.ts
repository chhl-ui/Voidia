/**
 * One-time read-only importer for legacy IndexedDB Free Whiteboard boards (`voidia.whiteboards.<scope>`).
 * Strictly read-only: NEVER mutates, clears, or deletes the original IndexedDB database.
 */
import type { Board } from './whiteboard.ts'

export interface LegacyImportOp {
  op: 'node.upsert' | 'wire.upsert'
  node?: {
    nodeId: string
    nodeKind: 'note'
    x: number
    y: number
    w: number
    h: number
    locked: boolean
    color: number
    title: string
    bodyJson: string
    sensitivity: 'normal'
  }
  wire?: {
    wireId: string
    fromNodeId: string
    toNodeId: string
    wireKind: 'visual-only'
    enabled: boolean
    label: string | null
    sensitivity: 'normal'
  }
}

export function convertLegacyBoardsToPatchOps(
  boards: readonly Board[],
  workspaceKey: string,
): LegacyImportOp[] {
  const ops: LegacyImportOp[] = []
  void workspaceKey
  for (const board of boards) {
    if (!board || !board.scene) continue
    const boardId = String(board.id || 'unnamed')
    const boardName = String(board.name || '旧白板')
    const noteIdMap = new Map<string, string>()

    for (const note of board.scene.notes ?? []) {
      const targetId = `note:legacy:${boardId}:${note.id}`
      noteIdMap.set(note.id, targetId)
      const text = String(note.text ?? '')
      const firstLine = text.split(/\r?\n/, 1)[0]?.trim().slice(0, 80) || boardName
      ops.push({
        op: 'node.upsert',
        node: {
          nodeId: targetId,
          nodeKind: 'note',
          x: Number.isFinite(note.x) ? note.x : 0,
          y: Number.isFinite(note.y) ? note.y : 0,
          w: 208,
          h: Number.isFinite(note.h) ? Math.max(80, note.h) : 116,
          locked: true,
          color: Number.isInteger(note.color) ? Math.max(0, Math.min(32, note.color)) : 0,
          title: firstLine.slice(0, 200),
          bodyJson: JSON.stringify({
            text,
            importedFromBoard: boardName,
            legacyBoardId: boardId,
            legacyNoteId: note.id,
          }).slice(0, 30000),
          sensitivity: 'normal',
        },
      })
    }

    for (const link of board.scene.links ?? []) {
      const fromId = noteIdMap.get(link.from)
      const toId = noteIdMap.get(link.to)
      if (!fromId || !toId || fromId === toId) continue
      ops.push({
        op: 'wire.upsert',
        wire: {
          wireId: `wire:legacy:${boardId}:${link.id}`,
          fromNodeId: fromId,
          toNodeId: toId,
          wireKind: 'visual-only',
          enabled: true,
          label: null,
          sensitivity: 'normal',
        },
      })
    }

    if (Array.isArray(board.scene.strokes) && board.scene.strokes.length > 0) {
      let minX = Infinity
      let minY = Infinity
      for (const s of board.scene.strokes) {
        for (const p of s.points ?? []) {
          if (p.x < minX) minX = p.x
          if (p.y < minY) minY = p.y
        }
      }
      if (Number.isFinite(minX) && Number.isFinite(minY)) {
        const strokePayload = JSON.stringify({
          text: `导入草图（${board.scene.strokes.length} 笔）`,
          importedFromBoard: boardName,
          legacyBoardId: boardId,
          strokeCount: board.scene.strokes.length,
        })
        ops.push({
          op: 'node.upsert',
          node: {
            nodeId: `note:legacy-strokes:${boardId}`,
            nodeKind: 'note',
            x: minX,
            y: minY,
            w: 240,
            h: 120,
            locked: true,
            color: 5,
            title: `${boardName} · 草图`.slice(0, 200),
            bodyJson: strokePayload.slice(0, 30000),
            sensitivity: 'normal',
          },
        })
      }
    }
  }
  return ops
}

export function readLegacyIndexedDbBoards(scope: string): Promise<Board[]> {
  if (!scope || typeof indexedDB === 'undefined') return Promise.resolve([])
  return new Promise((resolve) => {
    let settled = false
    const finish = (boards: Board[]) => {
      if (settled) return
      settled = true
      resolve(boards)
    }
    try {
      const req = indexedDB.open('voidia.whiteboards.' + scope)
      let createdFresh = false
      req.onupgradeneeded = () => {
        createdFresh = true
        try { req.transaction?.abort() } catch { /* do not create empty DB */ }
      }
      req.onerror = () => finish([])
      req.onsuccess = () => {
        const db = req.result
        if (createdFresh || !db.objectStoreNames.contains('boards')) {
          db.close()
          finish([])
          return
        }
        try {
          const tx = db.transaction('boards', 'readonly')
          const getAll = tx.objectStore('boards').getAll()
          getAll.onsuccess = () => {
            const list = Array.isArray(getAll.result) ? (getAll.result as Board[]) : []
            db.close()
            finish(list)
          }
          getAll.onerror = () => {
            db.close()
            finish([])
          }
        } catch {
          db.close()
          finish([])
        }
      }
    } catch {
      finish([])
    }
  })
}
