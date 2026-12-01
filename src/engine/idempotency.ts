/** Default number of completed idempotent calls kept for replay. */
export const DEFAULT_IDEMPOTENCY_LIMIT = 500

interface Entry<T> {
  boardID: string
  value: T
}

/**
 * Bounded LRU for idempotent manager calls. Map insertion order is the recency order:
 * reads re-insert the key and writes evict the oldest entry above the limit.
 * Entries remember their board so archiving one board leaves the other boards replayable.
 */
export class IdempotencyCache<T = unknown> {
  private readonly entries = new Map<string, Entry<T>>()
  private readonly limit: number

  constructor(limit = DEFAULT_IDEMPOTENCY_LIMIT) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("idempotency cache limit must be a positive integer")
    }
    this.limit = limit
  }

  get size(): number {
    return this.entries.size
  }

  get capacity(): number {
    return this.limit
  }

  has(key: string): boolean {
    return this.entries.has(key)
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, boardID: string, value: T): void {
    this.entries.delete(key)
    this.entries.set(key, { boardID, value })
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next()
      if (oldest.done) return
      this.entries.delete(oldest.value)
    }
  }

  count(boardID?: string): number {
    if (boardID === undefined) return this.entries.size
    let total = 0
    for (const entry of this.entries.values()) {
      if (entry.boardID === boardID) total += 1
    }
    return total
  }

  /** Remove every key owned by one board; other boards keep replaying normally. */
  clearBoard(boardID: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.boardID === boardID) this.entries.delete(key)
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
