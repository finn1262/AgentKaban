import type { ModelRef, Task, Result, Question, WaitingReason } from "./types"

/** A project agent as the host sees it. Safe to serialize to the board view. */
export interface AgentDescriptor {
  id: string
  name: string
  description?: string
  mode: string
  hidden: boolean
  model?: ModelRef
}

/** Narrow host port for the project agent catalog. */
export interface AgentCatalog {
  list(directory?: string): Promise<AgentDescriptor[]> | AgentDescriptor[]
}

/** Narrow host port so every engine module can be tested with a fake. */
export interface SessionHost {
  create(input: {
    title: string
    agent: string
    directory: string
    /** Lead session that owns the board; used as the child session parent. */
    parentID?: string
    model?: ModelRef
  }): Promise<{ id: string }>
  /**
   * Current model of a session. The manager uses the lead's model as the default for
   * workers so a board runs on the same model the user chose for the lead.
   */
  model?(sessionID: string): Promise<ModelRef | undefined>
  prompt(input: { sessionID: string; text: string }): Promise<void>
  synthetic(input: { sessionID: string; text: string }): Promise<void>
  interrupt(input: { sessionID: string }): Promise<void>
  remove(input: { sessionID: string }): Promise<void>
  exists(sessionID: string): Promise<boolean>
}

export interface WorktreeHandle {
  directory: string
  remove(force?: boolean): Promise<void>
}

export interface WorktreeHost {
  create(input: { projectID?: string; directory: string; name: string; source?: string }): Promise<WorktreeHandle>
}

export interface CommandResult {
  code: number
  output: string
  timedOut: boolean
}

/** Runs acceptance checks. Implementations must enforce a timeout and never interpolate worker text. */
export interface VerifierRunner {
  run(input: { command: string; cwd: string; timeout_ms: number }): Promise<CommandResult>
}

export interface Clock {
  now(): number
}

export const systemClock: Clock = { now: () => Date.now() }

export interface WorkerTerminal {
  kind: "done" | "ask" | "block"
  result?: Result
  question?: Question
  reason?: WaitingReason
  evidence?: string
}

/** The engine's view of one worker session while it holds a lease. */
export interface WorkerBinding {
  sessionID: string
  boardID: string
  taskID: string
  token: string
  bound_at: number
}

export interface BoardEventSink {
  changed(boardID: string, kind: string): void
}

/** Optional session metadata for model tier and brief sizing. */
export interface SpawnOptions {
  task: Task
  boardDirectory: string
  model?: ModelRef
  continueFrom?: string
}
