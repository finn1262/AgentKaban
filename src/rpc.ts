import { Rpc } from "@opencode/plugin/rpc"
import type { JsonSchema } from "effect"
import type { BoardConfig, Preset, Status, Task } from "./core/types"

type Json = JsonSchema.JsonSchema

const string: Json = { type: "string" }
const number: Json = { type: "number" }
const boolean: Json = { type: "boolean" }
const strings: Json = { type: "array", items: string }

const object = (properties: Record<string, Json>, required: string[] = [], extra = false): Json => ({
  type: "object",
  properties,
  required,
  additionalProperties: extra,
})

const anyObject: Json = { type: "object", additionalProperties: true }
const array = (items: Json): Json => ({ type: "array", items })
const method = (input: Json, output: Json) => ({ input, output, errors: { failed: object({ message: string }, ["message"]) } })

const status: Json = {
  type: "string",
  enum: ["pending", "ready", "running", "waiting_lead", "done", "failed", "cancelled"],
}

/** ReviewGate is "none", "verify", or { agent } — not only an object. */
const reviewGate: Json = {
  anyOf: [
    { type: "string", enum: ["none", "verify"] },
    { type: "object", properties: { agent: string }, required: ["agent"], additionalProperties: true },
  ],
}

const taskSchema: Json = object(
  {
    id: string,
    alias: string,
    title: string,
    description: string,
    goal: string,
    status,
    priority: number,
    risk: { type: "string", enum: ["normal", "high"] },
    isolation: { type: "string", enum: ["shared", "worktree"] },
    autonomy: { type: "string", enum: ["assume", "ask"] },
    agent: string,
    version: number,
    attempt: number,
    depends_on: strings,
    context_refs: strings,
    accept: array(anyObject),
    touches: anyObject,
    budget: anyObject,
    review: reviewGate,
    result: anyObject,
    progress: anyObject,
    question: anyObject,
    lease: anyObject,
    verification: anyObject,
    waiting_reason: string,
    session: string,
    created_at: number,
    updated_at: number,
    started_at: number,
    ended_at: number,
  },
  ["id", "title", "status", "priority", "version", "attempt", "depends_on", "created_at", "updated_at"],
  true,
)

const summarySchema: Json = object(
  {
    id: string,
    directory: string,
    project: string,
    status: { type: "string", enum: ["active", "paused", "archived"] },
    preset: { type: "string", enum: ["strict", "balanced", "autonomous"] },
    counts: anyObject,
    running: number,
    waitingLead: number,
    pending: number,
    done: number,
    failed: number,
    createdAt: number,
    updatedAt: number,
    budget: anyObject,
    eventCount: number,
    pausedReason: string,
    archivedAt: number,
    readOnly: boolean,
    ownerPid: number,
  },
  ["id", "directory", "project", "status", "preset", "counts", "running", "waitingLead", "createdAt", "updatedAt"],
  true,
)

const eventSchema: Json = object(
  {
    seq: number,
    at: number,
    type: string,
    actor: string,
    task: string,
    text: string,
  },
  ["seq", "at", "type", "actor", "text"],
  true,
)

const lockSchema: Json = object(
  { taskID: string, session: string, read: strings, write: strings, isolation: string },
  ["taskID", "read", "write"],
  true,
)

const agentSchema: Json = object(
  {
    id: string,
    name: string,
    description: string,
    mode: string,
    hidden: boolean,
    model: anyObject,
  },
  ["id", "name", "mode", "hidden"],
  true,
)

const boardDetailSchema: Json = object(
  {
    board: summarySchema,
    config: anyObject,
    agents: array(agentSchema),
    tasks: array(taskSchema),
    events: array(eventSchema),
    locks: array(lockSchema),
    critical_path: strings,
  },
  ["board", "config", "agents", "tasks", "events", "locks", "critical_path"],
  true,
)

const okSchema = object({ ok: boolean }, ["ok"])

export const AgentKabanRpc = Rpc.define({
  id: "agentkaban.board",
  methods: {
    boards: method(object({ directory: string }), object({ boards: array(summarySchema) }, ["boards"])),
    board: method(object({ boardID: string }, ["boardID"]), boardDetailSchema),
    task: method(object({ boardID: string, taskID: string }, ["boardID", "taskID"]), object({ task: taskSchema, events: array(eventSchema) }, ["task", "events"])),
    // @ts-expect-error "events" is a valid method name at runtime; Definition reserves the key.
    events: method(
      object({ boardID: string, cursor: number, limit: number }, ["boardID"]),
      object({ events: array(eventSchema), next: number }, ["events"]),
    ),
    answer: method(
      object({ boardID: string, taskID: string, answer: string, idempotency_key: string }, ["boardID", "taskID", "answer"]),
      object({ ok: boolean, task: taskSchema }, ["ok"]),
    ),
    retry: method(
      object({ boardID: string, taskID: string, note: string, idempotency_key: string }, ["boardID", "taskID"]),
      okSchema,
    ),
    cancel: method(
      object({ boardID: string, taskID: string, cascade: boolean, idempotency_key: string }, ["boardID", "taskID"]),
      okSchema,
    ),
    halt: method(object({ boardID: string, keep_results: boolean }, ["boardID"]), okSchema),
    resume: method(object({ boardID: string }, ["boardID"]), okSchema),
    setPreset: method(
      object({ boardID: string, preset: { type: "string", enum: ["strict", "balanced", "autonomous"] } }, ["boardID", "preset"]),
      okSchema,
    ),
    summary: method(object({ directory: string }), object({ boards: number, running: number, waitingLead: number, done: number, failed: number }, ["boards", "running", "waitingLead", "done", "failed"])),
  },
  events: {
    // @ts-expect-error JSON-schema event definitions are accepted at runtime; host types expect Effect schemas
    changed: { schema: object({ boardID: string, kind: string }, ["boardID", "kind"]) },
  },
})

export const RPC_ID = "agentkaban.board"

export interface BoardSummaryView {
  id: string
  directory: string
  project: string
  status: "active" | "paused" | "archived"
  preset: Preset
  counts: Record<Status, number>
  running: number
  waitingLead: number
  pending: number
  done: number
  failed: number
  createdAt: number
  updatedAt: number
  budget: { tokens: number; cost_usd: number; tasks: number }
  eventCount: number
  pausedReason?: string
  archivedAt?: number
  /** True when this board is archived or was read from a snapshot without being opened. */
  readOnly?: boolean
  /** Process holding the board lock when another window owns it. */
  ownerPid?: number
}

export interface EventView {
  seq: number
  at: number
  type: string
  actor: string
  task?: string
  text: string
}

export interface LockView {
  taskID: string
  session: string
  read: string[]
  write: string[]
  isolation: string
}

export interface AgentView {
  id: string
  name: string
  description?: string
  mode: string
  hidden: boolean
  model?: { providerID: string; id: string; variant?: string }
}

export interface BoardDetailView {
  board: BoardSummaryView
  config: BoardConfig
  agents: AgentView[]
  tasks: Task[]
  events: EventView[]
  locks: LockView[]
  critical_path: string[]
}

export type AgentKabanRpcClient = {
  boards(input: { directory?: string }): Promise<{ boards: BoardSummaryView[] }>
  board(input: { boardID: string }): Promise<BoardDetailView>
  task(input: { boardID: string; taskID: string }): Promise<{ task: Task; events: EventView[] }>
  events(input: { boardID: string; cursor?: number; limit?: number }): Promise<{ events: EventView[]; next?: number }>
  answer(input: { boardID: string; taskID: string; answer: string; idempotency_key?: string }): Promise<{ ok: boolean; task: Task }>
  retry(input: { boardID: string; taskID: string; note?: string; idempotency_key?: string }): Promise<{ ok: boolean }>
  cancel(input: { boardID: string; taskID: string; cascade?: boolean; idempotency_key?: string }): Promise<{ ok: boolean }>
  halt(input: { boardID: string; keep_results?: boolean }): Promise<{ ok: boolean }>
  resume(input: { boardID: string }): Promise<{ ok: boolean }>
  setPreset(input: { boardID: string; preset: Preset }): Promise<{ ok: boolean }>
  summary(input: { directory?: string }): Promise<{ boards: number; running: number; waitingLead: number; done: number; failed: number }>
} & {
  events: ((input: { boardID: string; cursor?: number; limit?: number }) => Promise<{ events: EventView[]; next?: number }>) & {
    on(name: "changed", listener: (event: { type: string; data: { boardID: string; kind: string } }) => void): () => void
  }
}
