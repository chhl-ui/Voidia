/**
 * Pure spatial canvas caching & bounded lazy-loading engine (zero DOM dependency).
 * Adapted from dsh-synapse's proven `RegionIndex`, `ByteLru`, and priority `BodyLoader`.
 */

export const REGION_CELL_SIZE = 1024
export const BODY_CACHE_MAX_BYTES = 16 * 1024 * 1024
export const MARKDOWN_CACHE_MAX_BYTES = 4 * 1024 * 1024
export const BODY_LOADER_MAX_BATCH = 12

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

export class RegionIndex {
  readonly cellSize: number
  private readonly rects = new Map<string, Rect>()
  private readonly cellKeysById = new Map<string, string[]>()
  private readonly cells = new Map<string, Set<string>>()

  constructor(cellSize = REGION_CELL_SIZE) {
    this.cellSize = cellSize
  }

  private keysFor(r: Rect): string[] {
    const minX = Math.floor(r.x / this.cellSize)
    const maxX = Math.floor((r.x + Math.max(0, r.w)) / this.cellSize)
    const minY = Math.floor(r.y / this.cellSize)
    const maxY = Math.floor((r.y + Math.max(0, r.h)) / this.cellSize)
    const out: string[] = []
    for (let cx = minX; cx <= maxX; cx++) {
      for (let cy = minY; cy <= maxY; cy++) {
        out.push(`${cx}:${cy}`)
      }
    }
    return out
  }

  set(id: string, rect: Rect): void {
    this.delete(id)
    const copy: Rect = { x: rect.x, y: rect.y, w: rect.w, h: rect.h }
    this.rects.set(id, copy)
    const keys = this.keysFor(copy)
    this.cellKeysById.set(id, keys)
    for (const k of keys) {
      let bucket = this.cells.get(k)
      if (!bucket) {
        bucket = new Set()
        this.cells.set(k, bucket)
      }
      bucket.add(id)
    }
  }

  delete(id: string): void {
    const prev = this.cellKeysById.get(id)
    if (prev) {
      for (const k of prev) {
        const bucket = this.cells.get(k)
        if (!bucket) continue
        bucket.delete(id)
        if (bucket.size === 0) this.cells.delete(k)
      }
      this.cellKeysById.delete(id)
    }
    this.rects.delete(id)
  }

  clear(): void {
    this.rects.clear()
    this.cellKeysById.clear()
    this.cells.clear()
  }

  get(id: string): Rect | undefined {
    return this.rects.get(id)
  }

  get size(): number {
    return this.rects.size
  }

  query(viewport: Rect): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const k of this.keysFor(viewport)) {
      const bucket = this.cells.get(k)
      if (!bucket) continue
      for (const id of bucket) {
        if (seen.has(id)) continue
        seen.add(id)
        const r = this.rects.get(id)
        if (r && rectsOverlap(r, viewport)) out.push(id)
      }
    }
    return out
  }

  findOverlaps(rect: Rect, excludeId?: string): string[] {
    const hits = this.query(rect)
    return excludeId === undefined ? hits : hits.filter((id) => id !== excludeId)
  }
}

export class ByteLru<T> {
  readonly maxBytes: number
  private readonly sizeOf: (value: T) => number
  private readonly map = new Map<string, { value: T; bytes: number }>()
  private totalBytes = 0

  constructor(maxBytes: number, sizeOf: (value: T) => number) {
    this.maxBytes = Math.max(0, maxBytes)
    this.sizeOf = sizeOf
  }

  get bytes(): number {
    return this.totalBytes
  }

  get size(): number {
    return this.map.size
  }

  has(key: string): boolean {
    return this.map.has(key)
  }

  get(key: string): T | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  set(key: string, value: T): void {
    const bytes = Math.max(0, this.sizeOf(value))
    if (this.map.has(key)) this.delete(key)
    if (bytes > this.maxBytes) return
    this.map.set(key, { value, bytes })
    this.totalBytes += bytes
    while (this.totalBytes > this.maxBytes && this.map.size > 0) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.delete(oldest)
    }
  }

  delete(key: string): void {
    const entry = this.map.get(key)
    if (!entry) return
    this.totalBytes -= entry.bytes
    this.map.delete(key)
  }

  clear(): void {
    this.map.clear()
    this.totalBytes = 0
  }
}

export interface BodySelector {
  key: string
  branchId: string
  seq: number
  priority: 0 | 1
}

export interface BodyLoaderOptions<TPayload> {
  cache: ByteLru<TPayload>
  fetchBatch: (items: Array<{ branchId: string; seq: number }>, signal: AbortSignal) => Promise<Record<string, TPayload>>
  maxConcurrent?: number
  batchSize?: number
  onLoaded?: (key: string, payload: TPayload) => void
  onError?: (key: string, error: unknown) => void
}

/**
 * Priority body loader with strict loop prevention (`attempted` + `failures`).
 * Priority 0 (selected inspector card) always preempts priority 1 (visible detail cards).
 */
export class BodyLoader<TPayload = unknown> {
  private readonly cache: ByteLru<TPayload>
  private readonly fetchBatch: BodyLoaderOptions<TPayload>['fetchBatch']
  private readonly maxConcurrent: number
  private readonly batchSize: number
  private readonly onLoaded?: BodyLoaderOptions<TPayload>['onLoaded']
  private readonly onError?: BodyLoaderOptions<TPayload>['onError']

  private readonly queue: BodySelector[] = []
  private readonly queuedKeys = new Set<string>()
  private readonly inFlightKeys = new Set<string>()
  private readonly attempted = new Set<string>()
  private readonly failures = new Map<string, string>()
  private activeCount = 0
  private paused = false
  private generation = 0
  private controllers = new Set<AbortController>()

  constructor(opts: BodyLoaderOptions<TPayload>) {
    this.cache = opts.cache
    this.fetchBatch = opts.fetchBatch
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 2)
    this.batchSize = Math.max(1, Math.min(BODY_LOADER_MAX_BATCH, opts.batchSize ?? BODY_LOADER_MAX_BATCH))
    this.onLoaded = opts.onLoaded
    this.onError = opts.onError
  }

  get isPaused(): boolean {
    return this.paused
  }

  get pendingCount(): number {
    return this.queue.length
  }

  get activeRequests(): number {
    return this.activeCount
  }

  hasFailed(key: string): boolean {
    return this.failures.has(key)
  }

  failureReason(key: string): string | undefined {
    return this.failures.get(key)
  }

  enqueue(items: readonly BodySelector[]): void {
    let added = false
    for (const item of items) {
      if (this.cache.has(item.key)) continue
      if (this.inFlightKeys.has(item.key)) continue
      if (this.attempted.has(item.key) || this.failures.has(item.key)) continue
      if (this.queuedKeys.has(item.key)) {
        // Upgrade priority if inspector asks for an already-queued item
        if (item.priority === 0) {
          const idx = this.queue.findIndex((q) => q.key === item.key)
          if (idx >= 0 && this.queue[idx].priority > 0) {
            this.queue[idx] = { ...this.queue[idx], priority: 0 }
          }
        }
        continue
      }
      this.queuedKeys.add(item.key)
      this.queue.push(item)
      added = true
    }
    if (added) {
      this.queue.sort((a, b) => a.priority - b.priority)
      this.pump()
    }
  }

  retry(item: BodySelector): void {
    this.attempted.delete(item.key)
    this.failures.delete(item.key)
    this.enqueue([item])
  }

  pause(): void {
    this.paused = true
    this.generation++
    for (const ctrl of this.controllers) {
      try { ctrl.abort() } catch { /* ignore */ }
    }
    this.controllers.clear()
    this.queue.length = 0
    this.queuedKeys.clear()
    this.inFlightKeys.clear()
    this.activeCount = 0
  }

  resume(): void {
    this.paused = false
    this.pump()
  }

  clear(): void {
    this.pause()
    this.attempted.clear()
    this.failures.clear()
    this.paused = false
  }

  private pump(): void {
    if (this.paused) return
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      this.queue.sort((a, b) => a.priority - b.priority)
      const first = this.queue[0]
      // Priority 0 runs solo immediately when requested so inspector feels instant
      const takeCount = first.priority === 0 ? 1 : this.batchSize
      const batch = this.queue.splice(0, takeCount)
      for (const b of batch) {
        this.queuedKeys.delete(b.key)
        this.inFlightKeys.add(b.key)
        this.attempted.add(b.key)
      }
      const gen = this.generation
      const ctrl = new AbortController()
      this.controllers.add(ctrl)
      this.activeCount++
      void this.runBatch(batch, gen, ctrl)
    }
  }

  private async runBatch(batch: BodySelector[], gen: number, ctrl: AbortController): Promise<void> {
    try {
      const res = await this.fetchBatch(
        batch.map((b) => ({ branchId: b.branchId, seq: b.seq })),
        ctrl.signal,
      )
      if (gen !== this.generation || ctrl.signal.aborted) return
      for (const item of batch) {
        const hit = res?.[item.key] ?? res?.[`${item.branchId}:${item.seq}`]
        if (hit !== undefined) {
          this.cache.set(item.key, hit)
          this.failures.delete(item.key)
          this.onLoaded?.(item.key, hit)
        } else {
          this.failures.set(item.key, 'missing-body')
        }
      }
    } catch (err) {
      if (gen !== this.generation || ctrl.signal.aborted) return
      const msg = err instanceof Error ? err.message : String(err)
      for (const item of batch) {
        this.failures.set(item.key, msg)
        this.onError?.(item.key, err)
      }
    } finally {
      this.controllers.delete(ctrl)
      if (gen === this.generation) {
        for (const item of batch) this.inFlightKeys.delete(item.key)
        this.activeCount = Math.max(0, this.activeCount - 1)
        this.pump()
      }
    }
  }
}
