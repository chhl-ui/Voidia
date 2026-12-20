export function fmtBytes(n: unknown): string {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return '—'
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KiB`
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MiB`
  return `${(v / 1024 / 1024 / 1024).toFixed(1)} GiB`
}

export function fmtWhen(ms: unknown): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const diff = Date.now() - n
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`
  return `${Math.floor(diff / 86400_000)} 天前`
}

// Only a drag started by this window may move an existing workspace entry.
// A foreign drop can supply File objects for import, never a source path for a move.
const dragType = 'application/x-voidia-workspace'
let dragging:{path:string;absolute:string;folder:boolean}

export function startDrag(transfer:DataTransfer,root:string,path:string,folder:boolean) {
  dragging = {path,absolute:root+'/'+path,folder}
  transfer.effectAllowed = folder ? 'move' : 'copyMove'
  transfer.setData(dragType,path)
}
export function endDrag() { dragging = undefined }
export function workspaceDrag(transfer:DataTransfer) {
  return transfer.types.includes(dragType) ? dragging : undefined
}
export function droppedPaths(transfer:DataTransfer) {
  return [...transfer.files].map(f=>window.voidia.getPathForFile(f)).filter(Boolean)
}
