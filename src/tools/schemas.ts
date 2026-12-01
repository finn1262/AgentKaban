import type { JsonSchema } from "effect"
import { PRESETS } from "../core/config"
import { STATUSES } from "../core/types"
import type {
  Autonomy,
  Check,
  Isolation,
  ModelTier,
  Preset,
  Priority,
  Result,
  ReviewGate,
  Risk,
  Status,
  TaskBudget,
  Touches,
} from "../core/types"

/**
 * JSON Schema inputs for the kaban_* tools, plus the matching TypeScript types.
 *
 * The schemas are deliberately plain JSON Schema objects so both the host tool
 * registry (Tool.ValueSchema) and the tests can consume them without an extra
 * schema runtime. Everything the model can send is snake_case, matching the
 * tool names and the on-disk event log.
 */

type Schema = JsonSchema.JsonSchema

/** Shared input caps. Policy mirrors these so direct manager calls stay safe. */
const PATH_LIMIT = 1000
const STRING_LIMIT = 4000
const GOAL_LIMIT = 20_000
const ANSWER_LIMIT = 20_000
const NOTE_LIMIT = 4000
const EVIDENCE_LIMIT = 4000
const RETRY_NOTE_LIMIT = 2000
const CHANGES_LIMIT = 500
const ARTIFACTS_LIMIT = 500
const VERIFICATION_LIMIT = 100
const ASSUMPTIONS_LIMIT = 50
const FOLLOWUPS_LIMIT = 50

/** Tool names owned by the lead session. */
export const LEAD_TOOL_NAMES = [
  "kaban_delegate",
  "kaban_agents",
  "kaban_await",
  "kaban_status",
  "kaban_get",
  "kaban_answer",
  "kaban_amend",
  "kaban_message",
  "kaban_retry",
  "kaban_cancel",
  "kaban_halt",
] as const

/** Tool names owned by a worker session holding a lease. */
export const WORKER_TOOL_NAMES = [
  "kaban_note",
  "kaban_progress",
  "kaban_done",
  "kaban_ask",
  "kaban_block",
] as const

export const TOOL_NAMES = [...LEAD_TOOL_NAMES, ...WORKER_TOOL_NAMES] as const

export type ToolName = (typeof TOOL_NAMES)[number]

export type AwaitWaitFor = "any" | "all"
export type AwaitInclude = "digests" | "status"
export type GetField = "result" | "question" | "progress" | "log_tail" | "verification" | "brief"

/** A task as the lead sends it to kaban_delegate. Defaults are filled by policy. */
export interface DelegateTaskInput {
  title: string
  description?: string
  goal: string
  alias?: string
  context_refs?: string[]
  accept?: Check[]
  depends_on?: string[]
  touches?: Partial<Touches>
  agent?: string
  model_tier?: ModelTier
  isolation?: Isolation
  autonomy?: Autonomy
  assume_policy?: string
  priority?: Priority
  budget?: TaskBudget
  review?: ReviewGate
  continue_in?: string
  risk?: Risk
  parent_task?: string
}

export interface DelegateInput {
  preset?: Preset
  tasks: DelegateTaskInput[]
  share_findings?: boolean
  idempotency_key?: string
}

export interface AwaitInput {
  wait_for: AwaitWaitFor
  tasks?: string[]
  timeout_s?: number
  include?: AwaitInclude
}

export interface StatusInput {
  statuses?: Status[]
  limit?: number
  cursor?: number
  verbose?: boolean
}

export interface GetInput {
  task: string
  fields?: GetField[]
  cursor?: number
}

export interface AnswerAmend {
  goal?: string
  touches?: Partial<Touches>
  budget?: TaskBudget
  accept?: Check[]
}

export interface AnswerInput {
  task: string
  answer: string
  amend?: AnswerAmend
  idempotency_key?: string
}

/** Fields the lead may patch before a task runs again. */
export interface AmendPatch {
  title?: string
  description?: string
  goal?: string
  context_refs?: string[]
  accept?: Check[]
  depends_on?: string[]
  touches?: Partial<Touches>
  budget?: TaskBudget
  priority?: Priority
  agent?: string
  assume_policy?: string
  review?: ReviewGate
}

export interface AmendInput {
  task: string
  patch: AmendPatch
  idempotency_key?: string
}

export interface MessageInput {
  task: string
  text: string
  idempotency_key?: string
}

export interface RetryInput {
  task: string
  note?: string
  changes?: string[]
  continue_in?: string
  idempotency_key?: string
}

export interface CancelInput {
  task: string
  cascade?: boolean
  idempotency_key?: string
}

export interface HaltInput {
  reason?: string
  idempotency_key?: string
}

export interface NoteInput {
  text: string
  /** Mark the note as a reusable finding for other workers. */
  finding?: boolean
  idempotency_key?: string
}

export interface ProgressInput {
  /** At most 80 words: what this worker is doing now. */
  summary: string
  /** Optional short phase or next step. */
  step?: string
  /** Optional 0-100 completion estimate. */
  percent?: number
  idempotency_key?: string
}

export interface AgentsInput {
  include_hidden?: boolean
}

export interface DoneInput {
  result: Result
  idempotency_key?: string
}

export interface AskInput {
  question: string
  options?: string[]
  recommended?: string
  idempotency_key?: string
}

export interface BlockInput {
  reason: string
  evidence?: string
  idempotency_key?: string
}

export interface ToolInputMap {
  kaban_delegate: DelegateInput
  kaban_agents: AgentsInput
  kaban_await: AwaitInput
  kaban_status: StatusInput
  kaban_get: GetInput
  kaban_answer: AnswerInput
  kaban_amend: AmendInput
  kaban_message: MessageInput
  kaban_retry: RetryInput
  kaban_cancel: CancelInput
  kaban_halt: HaltInput
  kaban_note: NoteInput
  kaban_progress: ProgressInput
  kaban_done: DoneInput
  kaban_ask: AskInput
  kaban_block: BlockInput
}

export type ToolInput<T extends ToolName> = ToolInputMap[T]

const idempotencyKey = {
  type: "string",
  minLength: 1,
  maxLength: 200,
  description: "Opaque replay key. A second call with the same key is a no-op.",
} as const satisfies Schema

const taskRef = {
  type: "string",
  minLength: 1,
  description: "Task id (for example T-7) or a board-local alias.",
} as const satisfies Schema

const stringList = {
  type: "array",
  items: { type: "string", minLength: 1 },
} as const satisfies Schema

const touches = {
  type: "object",
  description: "Project-relative globs the task may read and write. Paths must stay inside the board root.",
  properties: {
    read: {
      type: "array",
      items: { type: "string", minLength: 1 },
      description: "Globs held shared; read/read overlap is allowed.",
    },
    write: {
      type: "array",
      items: { type: "string", minLength: 1 },
      description: "Globs held exclusively; any overlap serializes dispatch.",
    },
  },
  additionalProperties: false,
} as const satisfies Schema

const budget = {
  type: "object",
  description: "Per-task budget. Omitted values inherit the board policy.",
  properties: {
    max_turns: { type: "integer", minimum: 0 },
    max_tokens: { type: "integer", minimum: 0 },
    max_minutes: { type: "number", minimum: 0 },
  },
  additionalProperties: false,
} as const satisfies Schema

const acceptCheck = {
  type: "object",
  description: "One acceptance check run by the verifier after the worker submits a result.",
  properties: {
    kind: {
      type: "string",
      enum: ["command", "file_exists", "assert"],
      description:
        "command runs with exit 0 == pass; file_exists checks a confined path; assert checks path::substring.",
    },
    spec: {
      type: "string",
      minLength: 1,
      description: "Command text, project-relative path, or path::substring for assert.",
    },
  },
  required: ["kind", "spec"],
  additionalProperties: false,
} as const satisfies Schema

const accept = {
  type: "array",
  items: acceptCheck,
  description: "Acceptance checks. An empty list means verification passes immediately.",
} as const satisfies Schema

const review = {
  description:
    "Review gate: none skips review, verify runs accept checks against the workspace, or {agent} asks a reviewer agent.",
  anyOf: [
    {
      type: "string",
      enum: ["none", "verify"],
    },
    {
      type: "object",
      properties: {
        agent: { type: "string", minLength: 1 },
      },
      required: ["agent"],
      additionalProperties: false,
    },
  ],
} as const satisfies Schema

const priority = {
  type: "integer",
  enum: [0, 1, 2, 3],
  minimum: 0,
  maximum: 3,
  description: "0 is most urgent.",
} as const satisfies Schema

const modelTier = {
  type: "string",
  enum: ["fast", "standard", "deep"],
  description: "Model tier resolved from the board config.",
} as const satisfies Schema

const isolation = {
  type: "string",
  enum: ["shared", "worktree"],
  description: "shared uses the project with locks; worktree gets a private git worktree.",
} as const satisfies Schema

const autonomy = {
  type: "string",
  enum: ["assume", "ask"],
  description: "assume lets the worker pick from assume_policy; ask requires a kaban_ask.",
} as const satisfies Schema

const risk = {
  type: "string",
  enum: ["normal", "high"],
  description: "High risk forces autonomy=ask and review=verify.",
} as const satisfies Schema

const delegateTask = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1, maxLength: 80 },
    description: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description: "Short lead-facing summary of the task, distinct from the goal.",
    },
    goal: { type: "string", minLength: 1, maxLength: GOAL_LIMIT },
    alias: {
      type: "string",
      pattern: "^[A-Za-z0-9_-]{1,32}$",
      description: "Short board-local name used by depends_on in this same batch.",
    },
    context_refs: {
      ...stringList,
      description: "Project-relative paths, git refs, symbols or URLs. Never inline bulk text.",
    },
    accept,
    depends_on: {
      ...stringList,
      description: "Task ids or aliases from this batch. The task waits until all are done.",
    },
    touches,
    agent: { type: "string", minLength: 1, description: "Worker agent type; defaults to board config." },
    model_tier: modelTier,
    isolation,
    autonomy,
    assume_policy: {
      type: "string",
      minLength: 1,
      description: "Defaults the worker may pick when autonomy is assume.",
    },
    priority,
    budget,
    review,
    continue_in: {
      ...taskRef,
      description: "Finished task whose worker session should be reused.",
    },
    risk,
    parent_task: {
      ...taskRef,
      description: "Parent task when this task belongs to a sub-lead board.",
    },
  },
  required: ["title", "goal"],
  additionalProperties: false,
} as const satisfies Schema

export const delegateInput = {
  type: "object",
  description:
    "Create 1-20 tasks on this lead's delegation board in one call. Use aliases and depends_on to describe the DAG; the engine dispatches runnable tasks.",
  properties: {
    preset: {
      type: "string",
      enum: [...PRESETS],
      description: "Board preset for this batch; omitted keeps the current preset.",
    },
    tasks: {
      type: "array",
      items: delegateTask,
      minItems: 1,
      maxItems: 20,
      description: "Tasks to create in input order. Depends_on may reference aliases defined later in this list.",
    },
    share_findings: {
      type: "boolean",
      default: false,
      description: "Share worker findings across sibling tasks on this board.",
    },
    idempotency_key: idempotencyKey,
  },
  required: ["tasks"],
  additionalProperties: false,
} as const satisfies Schema

export const awaitInput = {
  type: "object",
  description:
    "Wait for delegated work. Returns when any or all selected tasks finish, fail, or need the lead. Prefer this over polling kaban_status.",
  properties: {
    wait_for: {
      type: "string",
      enum: ["any", "all"],
      description: "any returns on the first event; all waits for every selected task.",
    },
    tasks: {
      type: "array",
      items: taskRef,
      minItems: 1,
      description: "Task ids or aliases. Omit to wait on every active task.",
    },
    timeout_s: {
      type: "integer",
      minimum: 1,
      maximum: 900,
      description: "Seconds to wait before returning a status snapshot.",
    },
    include: {
      type: "string",
      enum: ["digests", "status"],
      description: "digests returns result digests; status returns live progress. Omit for both.",
    },
  },
  required: ["wait_for"],
  additionalProperties: false,
} as const satisfies Schema

export const statusInput = {
  type: "object",
  description:
    "List tasks on the board with compact rows, counts, running leases and waiting questions. Paginated by cursor.",
  properties: {
    statuses: {
      type: "array",
      items: { type: "string", enum: [...STATUSES] },
      minItems: 1,
      uniqueItems: true,
      description: "Filter to these statuses; omit for every status.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 100,
      default: 20,
      description: "Maximum task rows to return.",
    },
    cursor: {
      type: "integer",
      minimum: 0,
      description: "Opaque offset from a previous more cursor.",
    },
    verbose: {
      type: "boolean",
      default: false,
      description: "Include lease, budget and verification fields.",
    },
  },
  additionalProperties: false,
} as const satisfies Schema

export const getInput = {
  type: "object",
  description:
    "Read one task: result, question, verification, the worker brief, or a page of its log tail.",
  properties: {
    task: taskRef,
    fields: {
      type: "array",
      items: {
        type: "string",
        enum: ["result", "question", "progress", "log_tail", "verification", "brief"],
      },
      minItems: 1,
      uniqueItems: true,
      description: "Sections to return. Omit for a compact task row.",
    },
    cursor: {
      type: "integer",
      minimum: 0,
      description: "Opaque offset for a paginated log tail.",
    },
  },
  required: ["task"],
  additionalProperties: false,
} as const satisfies Schema

const answerAmend = {
  type: "object",
  description: "Optional task changes applied with the answer before the worker resumes.",
  properties: {
    goal: { type: "string", minLength: 1, maxLength: GOAL_LIMIT },
    touches,
    budget,
    accept,
  },
  additionalProperties: false,
} as const satisfies Schema

export const answerInput = {
  type: "object",
  description:
    "Answer a waiting worker's question and optionally amend the task before it resumes.",
  properties: {
    task: taskRef,
    answer: { type: "string", minLength: 1, maxLength: ANSWER_LIMIT },
    amend: answerAmend,
    idempotency_key: idempotencyKey,
  },
  required: ["task", "answer"],
  additionalProperties: false,
} as const satisfies Schema

const amendPatch = {
  type: "object",
  description: "Structural fields to change before the task runs again.",
  properties: {
    title: { type: "string", minLength: 1, maxLength: 80 },
    description: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description: "Replacement short summary of the task.",
    },
    goal: { type: "string", minLength: 1, maxLength: GOAL_LIMIT },
    context_refs: {
      ...stringList,
      description: "Replacement context refs; confined paths or URLs.",
    },
    accept,
    depends_on: {
      ...stringList,
      description: "Replacement dependency ids or aliases.",
    },
    touches,
    budget,
    priority,
    agent: { type: "string", minLength: 1 },
    assume_policy: { type: "string", minLength: 1 },
    review,
  },
  additionalProperties: false,
} as const satisfies Schema

export const amendInput = {
  type: "object",
  description: "Patch a task that has not started or is waiting for the lead. Running tasks reject structural edits.",
  properties: {
    task: taskRef,
    patch: amendPatch,
    idempotency_key: idempotencyKey,
  },
  required: ["task", "patch"],
  additionalProperties: false,
} as const satisfies Schema

export const messageInput = {
  type: "object",
  description: "Send a short note to the worker currently running a task. Do not use this to change the task.",
  properties: {
    task: taskRef,
    text: { type: "string", minLength: 1, maxLength: 2000 },
    idempotency_key: idempotencyKey,
  },
  required: ["task", "text"],
  additionalProperties: false,
} as const satisfies Schema

export const retryInput = {
  type: "object",
  description: "Requeue a waiting, failed or cancelled task with optional feedback and a new worker session.",
  properties: {
    task: taskRef,
    note: {
      type: "string",
      minLength: 1,
      maxLength: RETRY_NOTE_LIMIT,
      description: "Short feedback shown to the next worker.",
    },
    changes: {
      type: "array",
      items: { type: "string", minLength: 1 },
      description: "Concrete changes the retry must make: paths or short instructions.",
    },
    continue_in: {
      ...taskRef,
      description: "Task whose worker session should run this attempt instead of a new one.",
    },
    idempotency_key: idempotencyKey,
  },
  required: ["task"],
  additionalProperties: false,
} as const satisfies Schema

export const cancelInput = {
  type: "object",
  description: "Cancel a task. With cascade, also cancel unfinished dependents.",
  properties: {
    task: taskRef,
    cascade: {
      type: "boolean",
      default: false,
      description: "Cancel tasks that depend on this one as well.",
    },
    idempotency_key: idempotencyKey,
  },
  required: ["task"],
  additionalProperties: false,
} as const satisfies Schema

export const haltInput = {
  type: "object",
  description:
    "Pause the whole board. Running workers are not interrupted; their results are kept.",
  properties: {
    reason: { type: "string", minLength: 1, maxLength: STRING_LIMIT },
    idempotency_key: idempotencyKey,
  },
  additionalProperties: false,
} as const satisfies Schema

export const agentsInput = {
  type: "object",
  description:
    "List the project's available agents with id, name, mode, model and description. Use this before delegating when agent choice matters.",
  properties: {
    include_hidden: {
      type: "boolean",
      default: false,
      description: "Include hidden agents, which are normally omitted.",
    },
  },
  additionalProperties: false,
} as const satisfies Schema

export const progressInput = {
  type: "object",
  description:
    "Replace the live progress summary for the task leased to this worker. Use it after starting and at meaningful milestones so the lead and board show what is happening now.",
  properties: {
    summary: {
      type: "string",
      minLength: 1,
      maxLength: 600,
      description: "At most 80 words: what you are doing now.",
    },
    step: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "Optional short phase or next step, for example \"running tests\".",
    },
    percent: {
      type: "integer",
      minimum: 0,
      maximum: 100,
      description: "Optional 0-100 completion estimate.",
    },
    idempotency_key: idempotencyKey,
  },
  required: ["summary"],
  additionalProperties: false,
} as const satisfies Schema

export const noteInput = {
  type: "object",
  description:
    "Append a short note to the task leased to this worker. Set finding to share a reusable discovery with the lead.",
  properties: {
    text: {
      type: "string",
      minLength: 1,
      maxLength: NOTE_LIMIT,
      description: "At most 500 words and 4000 characters.",
    },
    finding: {
      type: "boolean",
      description: "Mark the note as a finding the lead may share with other workers.",
    },
    idempotency_key: idempotencyKey,
  },
  required: ["text"],
  additionalProperties: false,
} as const satisfies Schema

const change = {
  type: "object",
  properties: {
    path: { type: "string", minLength: 1, maxLength: PATH_LIMIT },
    op: { type: "string", enum: ["add", "mod", "del"] },
  },
  required: ["path", "op"],
  additionalProperties: false,
} as const satisfies Schema

const verification = {
  type: "object",
  properties: {
    check: { type: "string", minLength: 1, maxLength: STRING_LIMIT },
    ok: { type: "boolean" },
    output_ref: { type: "string", minLength: 1, maxLength: PATH_LIMIT },
  },
  required: ["check", "ok"],
  additionalProperties: false,
} as const satisfies Schema

const followup = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1, maxLength: STRING_LIMIT },
    why: { type: "string", minLength: 1, maxLength: STRING_LIMIT },
  },
  required: ["title", "why"],
  additionalProperties: false,
} as const satisfies Schema

const doneResult = {
  type: "object",
  description: "Compact terminal result. Digest is the only text pushed to the lead; summary is read with kaban_get.",
  properties: {
    digest: {
      type: "string",
      minLength: 1,
      maxLength: STRING_LIMIT,
      description: "At most 60 words.",
    },
    summary: {
      type: "string",
      minLength: 1,
      maxLength: STRING_LIMIT,
      description: "At most 300 words. Reference artifacts instead of pasting content.",
    },
    changes: {
      type: "array",
      items: change,
      maxItems: CHANGES_LIMIT,
      description: "Files added, modified or deleted. Every path must match a task touches.write glob.",
    },
    artifacts: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: PATH_LIMIT },
      maxItems: ARTIFACTS_LIMIT,
      description: "Project-relative artifact refs, never inline bulk text. Refs are not writes and are not checked against touches.write.",
    },
    verification: {
      type: "array",
      items: verification,
      maxItems: VERIFICATION_LIMIT,
      description: "Acceptance checks run and their outcomes.",
    },
    assumptions: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: STRING_LIMIT },
      maxItems: ASSUMPTIONS_LIMIT,
      description: "Assumptions made under autonomy=assume.",
    },
    followups: {
      type: "array",
      items: followup,
      maxItems: FOLLOWUPS_LIMIT,
      description: "Proposed follow-up work for the lead to schedule.",
    },
  },
  required: ["digest", "summary", "changes", "artifacts", "verification", "assumptions", "followups"],
  additionalProperties: false,
} as const satisfies Schema

export const doneInput = {
  type: "object",
  description:
    "Finish the task leased to this worker. This is a terminal call: send exactly one of kaban_done, kaban_ask or kaban_block.",
  properties: {
    result: doneResult,
    idempotency_key: idempotencyKey,
  },
  required: ["result"],
  additionalProperties: false,
} as const satisfies Schema

export const askInput = {
  type: "object",
  description:
    "Ask the lead a question and pause the task. This is a terminal call for this attempt; the lead answers with kaban_answer.",
  properties: {
    question: { type: "string", minLength: 1, maxLength: STRING_LIMIT },
    options: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: STRING_LIMIT },
      minItems: 2,
      maxItems: 5,
      description: "Two to five concrete choices.",
    },
    recommended: {
      type: "string",
      minLength: 1,
      maxLength: STRING_LIMIT,
      description: "The option the worker recommends. Must be one of options when provided.",
    },
    idempotency_key: idempotencyKey,
  },
  required: ["question"],
  additionalProperties: false,
} as const satisfies Schema

export const blockInput = {
  type: "object",
  description:
    "Report a blocker and pause the task. This is a terminal call for this attempt.",
  properties: {
    reason: { type: "string", minLength: 1, maxLength: STRING_LIMIT },
    evidence: {
      type: "string",
      minLength: 1,
      maxLength: EVIDENCE_LIMIT,
      description: "Short evidence or an artifact ref; never paste large output.",
    },
    idempotency_key: idempotencyKey,
  },
  required: ["reason"],
  additionalProperties: false,
} as const satisfies Schema

/** Tool name -> input schema, for registration and contract tests. */
export const toolSchemas: Record<ToolName, Schema> = {
  kaban_delegate: delegateInput,
  kaban_agents: agentsInput,
  kaban_await: awaitInput,
  kaban_status: statusInput,
  kaban_get: getInput,
  kaban_answer: answerInput,
  kaban_amend: amendInput,
  kaban_message: messageInput,
  kaban_retry: retryInput,
  kaban_cancel: cancelInput,
  kaban_halt: haltInput,
  kaban_note: noteInput,
  kaban_progress: progressInput,
  kaban_done: doneInput,
  kaban_ask: askInput,
  kaban_block: blockInput,
}
