/**
 * Lead notification bus. Engine events are coalesced per board into a single
 * <kaban_event> block and either delivered when the lead is idle or buffered for
 * piggybacking on the next kaban_* tool result (drain).
 *
 * No OpenCode imports here: the host supplies now(), idle detection and delivery.
 */

export interface Notice {
  boardID: string
  at: number
  priority: "immediate" | "deferred"
  text: string
}

export interface NotifierOptions {
  now(): number
  debounce_ms: number
  isLeadIdle(boardID: string): boolean
  deliver(boardID: string, text: string): Promise<void>
}

interface Pending {
  seq: number
  notice: Notice
}

interface BoardState {
  immediate: Pending[]
  deferred: Pending[]
  buffered: Pending[]
  immediateTimer?: ReturnType<typeof setTimeout>
  deferredTimer?: ReturnType<typeof setTimeout>
  delivery: Promise<void>
}

const unrefTimer = (timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> => {
  const handle = timer as unknown as { unref?: () => void }
  if (typeof handle.unref === "function") handle.unref()
  return timer
}

const bySequence = (a: Pending, b: Pending): number => a.seq - b.seq

export class Notifier {
  private readonly boards = new Map<string, BoardState>()
  private readonly options: NotifierOptions
  private sequence = 0
  private disposed = false

  constructor(options: NotifierOptions) {
    this.options = options
  }

  push(notice: Notice): void {
    if (this.disposed) return
    const state = this.state(notice.boardID)
    const pending: Pending = { seq: this.sequence, notice }
    this.sequence += 1

    if (notice.priority === "immediate") {
      state.immediate.push(pending)
      if (!state.immediateTimer) {
        state.immediateTimer = unrefTimer(
          setTimeout(() => {
            state.immediateTimer = undefined
            void this.emit(state, notice.boardID, state.immediate.splice(0)).catch(() => undefined)
          }, 0),
        )
      }
      return
    }

    state.deferred.push(pending)
    if (!state.deferredTimer) {
      state.deferredTimer = unrefTimer(
        setTimeout(() => {
          state.deferredTimer = undefined
          void this.emit(state, notice.boardID, state.deferred.splice(0)).catch(() => undefined)
        }, Math.max(0, this.options.debounce_ms)),
      )
    }
  }

  drain(boardID: string): Notice[] {
    const state = this.boards.get(boardID)
    if (!state) return []
    this.cancelTimers(state)
    const pending = this.take(state)
    return pending.map((item) => item.notice)
  }

  async flush(boardID: string): Promise<void> {
    if (this.disposed) return
    const state = this.boards.get(boardID)
    if (!state) return
    this.cancelTimers(state)
    const pending = this.take(state)
    if (!pending.length) {
      await state.delivery
      return
    }
    await this.send(state, boardID, pending)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.boards.values()) {
      this.cancelTimers(state)
      state.immediate = []
      state.deferred = []
      state.buffered = []
    }
    this.boards.clear()
  }

  private state(boardID: string): BoardState {
    let state = this.boards.get(boardID)
    if (!state) {
      state = { immediate: [], deferred: [], buffered: [], delivery: Promise.resolve() }
      this.boards.set(boardID, state)
    }
    return state
  }

  private emit(state: BoardState, boardID: string, pending: Pending[]): Promise<void> {
    if (!pending.length) return state.delivery
    pending.sort(bySequence)
    if (!this.options.isLeadIdle(boardID)) {
      state.buffered.push(...pending)
      return state.delivery
    }
    return this.send(state, boardID, pending)
  }

  private send(state: BoardState, boardID: string, pending: Pending[]): Promise<void> {
    const text = this.format(boardID, pending)
    const next = state.delivery.then(() => this.options.deliver(boardID, text))
    state.delivery = next.catch(() => undefined)
    return next
  }

  private format(boardID: string, pending: Pending[]): string {
    const started = pending[0].notice.at
    const elapsed_ms = Math.max(0, this.options.now() - started)
    const seconds = Math.round((elapsed_ms / 1000) * 10) / 10
    const lines = pending.map((item) => item.notice.text)
    return "<kaban_event board=" + boardID + " t=+" + seconds + "s>\n" + lines.join("\n") + "\n</kaban_event>"
  }

  private take(state: BoardState): Pending[] {
    const pending = [...state.buffered, ...state.immediate, ...state.deferred]
    state.buffered = []
    state.immediate = []
    state.deferred = []
    return pending.sort(bySequence)
  }

  private cancelTimers(state: BoardState): void {
    if (state.immediateTimer) {
      clearTimeout(state.immediateTimer)
      state.immediateTimer = undefined
    }
    if (state.deferredTimer) {
      clearTimeout(state.deferredTimer)
      state.deferredTimer = undefined
    }
  }
}
