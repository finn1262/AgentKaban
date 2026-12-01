import type { AgentDescriptor } from "../core/ports"
import type { Board, BoardConfig, Preset, Task, TaskBudget, VerificationState } from "../core/types"
import type { BoardDetailView, BoardSummaryView, EventView } from "../rpc"
import type {
  AgentsInput, AmendInput, AnswerInput, AskInput, AwaitInput, BlockInput, CancelInput,
  DelegateInput, DoneInput, GetInput, HaltInput, MessageInput, NoteInput, ProgressInput,
  RetryInput, StatusInput,
} from "../tools/schemas"

/**
 * The interface tools and the RPC adapter compile against. KabanManager implements it.
 * Keep this file type-only so tools can import it without pulling the engine.
 */

export type Identity =
  | { role: "lead"; sessionID: string; boardID: string }
  | { role: "worker"; sessionID: string; boardID: string; taskID: string }
  | { role: "none"; sessionID: string; reason?: string }

export interface DelegateTaskResult {
  id: string
  alias?: string
  title: string
  description?: string
  goal: string
  agent: string
  status: string
  priority: number
}

export interface DelegateResult {
  boardID: string
  tasks: DelegateTaskResult[]
  critical_path: string[]
  text: string
}

export interface AwaitItem {
  id: string
  title: string
  status: string
  agent?: string
  digest?: string
  progress?: string
  waiting_reason?: string
}

export interface AwaitResult {
  timed_out: boolean
  items: AwaitItem[]
  waiting: AwaitItem[]
  stats: { running: number; pending: number; waiting_lead: number; done: number; failed: number }
  text: string
}

export interface StatusRow {
  id: string
  title: string
  status: string
  priority: number
  agent: string
  agent_name?: string
  attempt: number
  detail: string
  description?: string
  progress?: string
  /** Present only when kaban_status.verbose is true. */
  lease?: { session: string; expires_at: number; nudges: number }
  /** Present only when kaban_status.verbose is true. */
  budget?: TaskBudget
  /** Present only when kaban_status.verbose is true. */
  verification?: VerificationState
}

export interface StatusResult {
  rows: StatusRow[]
  counts: Record<string, number>
  budget: { tokens: number; cost_usd: number; tasks: number }
  text: string
  next?: number
}

export interface GetResult {
  task: Task
  events: EventView[]
  text: string
  log_tail?: string
  brief?: string
  next?: number
}

export interface ActionResult {
  ok: boolean
  text: string
  task?: Task
}

export interface SummaryResult {
  boards: number
  running: number
  waitingLead: number
  done: number
  failed: number
}

export interface AgentsResult {
  agents: AgentDescriptor[]
  text: string
}

export interface KabanManagerApi {
  identity(sessionID: string): Identity
  start(): Promise<void>
  dispose(): Promise<void>

  delegate(sessionID: string, input: DelegateInput): Promise<DelegateResult>
  agents(sessionID: string, input: AgentsInput): Promise<AgentsResult>
  await(sessionID: string, input: AwaitInput): Promise<AwaitResult>
  status(sessionID: string, input: StatusInput): Promise<StatusResult>
  get(sessionID: string, input: GetInput): Promise<GetResult>
  answer(sessionID: string, input: AnswerInput): Promise<ActionResult>
  amend(sessionID: string, input: AmendInput): Promise<ActionResult>
  message(sessionID: string, input: MessageInput): Promise<ActionResult>
  retry(sessionID: string, input: RetryInput): Promise<ActionResult>
  cancel(sessionID: string, input: CancelInput): Promise<ActionResult>
  halt(sessionID: string, input: HaltInput): Promise<ActionResult>

  note(sessionID: string, input: NoteInput): Promise<ActionResult>
  progress(sessionID: string, input: ProgressInput): Promise<ActionResult>
  done(sessionID: string, input: DoneInput): Promise<ActionResult>
  ask(sessionID: string, input: AskInput): Promise<ActionResult>
  block(sessionID: string, input: BlockInput): Promise<ActionResult>

  boards(directory?: string): Promise<BoardSummaryView[]>
  boardView(boardID: string): Promise<BoardDetailView>
  taskView(boardID: string, taskID: string): Promise<{ task: Task; events: EventView[] }>
  events(boardID: string, cursor?: number, limit?: number): Promise<{ events: EventView[]; next?: number }>

  rpcAnswer(boardID: string, taskID: string, answer: string, idempotency_key?: string): Promise<{ ok: boolean; task: Task }>
  rpcRetry(boardID: string, taskID: string, note?: string, idempotency_key?: string): Promise<{ ok: boolean }>
  rpcCancel(boardID: string, taskID: string, cascade?: boolean, idempotency_key?: string): Promise<{ ok: boolean }>
  rpcHalt(boardID: string): Promise<{ ok: boolean }>
  rpcResume(boardID: string): Promise<{ ok: boolean }>
  rpcSetPreset(boardID: string, preset: Preset, idempotency_key?: string): Promise<{ ok: boolean }>
  summary(directory?: string): Promise<SummaryResult>

  sessionIdle(sessionID: string): Promise<void>
  leadIdle(sessionID: string): Promise<void>
  compactionDigest(sessionID: string): Promise<string | undefined>
  onChanged(listener: (boardID: string, kind: string) => void): () => void
}

export type { Board, BoardConfig, Task }
