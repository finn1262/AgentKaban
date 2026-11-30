import { Rpc } from "@opencode/plugin/rpc"
import type { JsonSchema } from "effect"
import type { BoardConfig, Priority, Status } from "./core/types"

type Json = JsonSchema.JsonSchema

const string: Json = { type: "string" }
const number: Json = { type: "number" }
const boolean: Json = { type: "boolean" }
const strings: Json = { type: "array", items: string }

const object = (properties: Record<string, Json>, required?: string[]): Json & { type: "object" } => ({
  type: "object",
  properties,
  required: required ?? Object.keys(properties),
  additionalProperties: false,
})

const optional = (properties: Record<string, Json>, required: string[] = []): Json & { type: "object" } => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

const array = (items: Json): Json => ({ type: "array", items })

const attachmentSchema = optional({
  name: string,
  path: string,
  size: number,
  mime: string,
}, ["name", "path"])

const attachmentSourceSchema = object({
  path: string,
  name: string,
}, ["path"])

const reviewSchema = object({
  kind: { type: "string", enum: ["question", "approval", "signoff", "failure"] },
  question: string,
  options: strings,
  default: string,
  proceed_after: string,
  risk: { type: "string", enum: ["normal", "high"] },
  asked_by: string,
  answer: string,
  answered_by: string,
  answered_at: string,
}, ["kind", "question", "risk"])

const leaseSchema = object({
  session: string,
  expires: number,
  attempt: number,
  nudged: boolean,
  started: string,
}, ["session", "expires", "attempt"])

const taskSchema = optional({
  id: string,
  title: string,
  status: { type: "string", enum: ["inbox", "ready", "in_progress", "needs_review", "blocked", "done", "cancelled"] },
  priority: { type: "number", enum: [0, 1, 2, 3] },
  priority_locked: boolean,
  kind: { type: "string", enum: ["task", "goal"] },
  created_by: string,
  assignee: string,
  parent: string,
  depends_on: strings,
  touches: strings,
  labels: strings,
  attachments: array(attachmentSchema),
  risk: { type: "string", enum: ["normal", "high"] },
  revision: number,
  lease: leaseSchema,
  review: reviewSchema,
  blocked_reason: string,
  created: string,
  updated: string,
  body: string,
  file: string,
  goal: string,
  result: string,
}, ["id", "title", "status", "priority", "priority_locked", "kind", "created_by", "depends_on", "touches", "labels", "attachments", "risk", "revision", "created", "updated", "body", "file", "goal"])

const countsSchema = object({
  inbox: number,
  ready: number,
  in_progress: number,
  needs_review: number,
  blocked: number,
  done: number,
  cancelled: number,
})

const configSchema = object({
  version: number,
  paused: boolean,
  autonomy: { type: "string", enum: ["strict", "balanced", "autonomous"] },
  auto_triage: boolean,
  max_concurrent: number,
  max_tasks_per_hour: number,
  max_depth: number,
  attempt_cap: number,
  daily_budget_usd: number,
  planner_agent: string,
  worker_agent: string,
  review_required_labels: strings,
  lease_minutes: number,
})

const boardSchema = object({
  directory: string,
  name: string,
  exists: boolean,
  paused: boolean,
  config: configSchema,
  tasks: array(taskSchema),
  counts: countsSchema,
  errors: array(object({ file: string, message: string })),
  revision: string,
})

const projectSchema = object({
  directory: string,
  name: string,
  exists: boolean,
  paused: boolean,
  counts: countsSchema,
  needsReview: number,
})

const okSchema = object({ ok: boolean })
const failure = object({ message: string })
const method = (input: Json, output: Json) => ({ input, output, errors: { failed: failure } })

const directoryInput = object({ directory: string })

const configPatchSchema = optional({
  paused: boolean,
  autonomy: { type: "string", enum: ["strict", "balanced", "autonomous"] },
  auto_triage: boolean,
  max_concurrent: number,
  max_tasks_per_hour: number,
  max_depth: number,
  attempt_cap: number,
  daily_budget_usd: number,
  planner_agent: string,
  worker_agent: string,
  review_required_labels: strings,
  lease_minutes: number,
})

const taskPatchSchema = optional({
  title: string,
  priority: { type: "number", enum: [0, 1, 2, 3] },
  priority_locked: boolean,
  kind: { type: "string", enum: ["task", "goal"] },
  assignee: string,
  parent: string,
  touches: strings,
  labels: strings,
  depends_on: strings,
  risk: { type: "string", enum: ["normal", "high"] },
  body: string,
})

export const OpenKabanRpc = Rpc.define({
  id: "openkaban.board",
  methods: {
    projects: method(object({ directories: strings }), object({ projects: array(projectSchema) })),
    board: method(directoryInput, boardSchema),
    boards: method(object({ directories: strings }), object({ boards: array(boardSchema) })),
    task: method(object({ directory: string, id: string }), object({ task: taskSchema })),
    create: method(
      optional({
        directory: string,
        title: string,
        body: string,
        priority: { type: "number", enum: [0, 1, 2, 3] },
        kind: { type: "string", enum: ["task", "goal"] },
        risk: { type: "string", enum: ["normal", "high"] },
        assignee: string,
        labels: strings,
        touches: strings,
        depends_on: strings,
        attachments: array(attachmentSourceSchema),
      }, ["directory", "title"]),
      object({ id: string, revision: number }),
    ),
    update: method(
      object({ directory: string, id: string, revision: number, patch: taskPatchSchema }),
      object({ ok: boolean, revision: number }),
    ),
    move: method(
      optional({ directory: string, id: string, status: string, revision: number }, ["directory", "id", "status"]),
      object({ ok: boolean }),
    ),
    attach: method(
      object({ directory: string, id: string, path: string, name: string, revision: number }, ["directory", "id", "path"]),
      object({ attachment: attachmentSchema, revision: number }),
    ),
    detach: method(
      object({ directory: string, id: string, path: string, revision: number }, ["directory", "id", "path"]),
      object({ ok: boolean, revision: number }),
    ),
    answer: method(
      optional({ directory: string, id: string, answer: string, revision: number }, ["directory", "id", "answer"]),
      object({ ok: boolean }),
    ),
    comment: method(object({ directory: string, id: string, text: string }), object({ ok: boolean })),
    run: method(object({ directory: string, id: string }), object({ ok: boolean })),
    triage: method(directoryInput, object({ started: boolean })),
    pause: method(object({ directory: string, paused: boolean }), object({ paused: boolean })),
    config: method(directoryInput, object({ config: configSchema })),
    updateConfig: method(object({ directory: string, patch: configPatchSchema }), object({ config: configSchema })),
    enable: method(directoryInput, object({ ok: boolean })),
    summary: method(object({}), object({ needsReview: number, running: number, boards: number })),
  },
  events: {
    changed: {
      schema: object({ directory: string, kind: string }),
    },
  },
})

export const RPC_ID = "openkaban.board"

export interface TaskView {
  id: string
  title: string
  status: Status
  priority: Priority
  priority_locked: boolean
  kind: "task" | "goal"
  created_by: string
  assignee?: string
  parent?: string
  depends_on: string[]
  touches: string[]
  labels: string[]
  risk: "normal" | "high"
  revision: number
  lease?: { session: string; expires: number; attempt: number; nudged?: boolean; started?: string }
  attachments: {
    name: string
    path: string
    size?: number
    mime?: string
  }[]
  review?: {
    kind: "question" | "approval" | "signoff" | "failure"
    question: string
    options?: string[]
    default?: string
    proceed_after?: string
    risk: "normal" | "high"
    asked_by?: string
    answer?: string
    answered_by?: string
    answered_at?: string
  }
  blocked_reason?: string
  created: string
  updated: string
  body: string
  file: string
  goal: string
  result?: string
}

export interface BoardView {
  directory: string
  name: string
  exists: boolean
  paused: boolean
  config: BoardConfig
  tasks: TaskView[]
  counts: Record<Status, number>
  errors: { file: string; message: string }[]
  revision: string
}

export interface ProjectView {
  directory: string
  name: string
  exists: boolean
  paused: boolean
  counts: Record<Status, number>
  needsReview: number
}

export type BoardRpcClient = {
  projects(input: { directories: string[] }): Promise<{ projects: ProjectView[] }>
  board(input: { directory: string }): Promise<BoardView>
  boards(input: { directories: string[] }): Promise<{ boards: BoardView[] }>
  task(input: { directory: string; id: string }): Promise<{ task: TaskView }>
  create(input: {
    directory: string
    title: string
    body?: string
    priority?: Priority
    kind?: "task" | "goal"
    risk?: "normal" | "high"
    assignee?: string
    labels?: string[]
    touches?: string[]
    depends_on?: string[]
    attachments?: { path: string; name?: string }[]
  }): Promise<{ id: string; revision: number }>
  update(input: {
    directory: string
    id: string
    revision: number
    patch: Record<string, unknown>
  }): Promise<{ ok: boolean; revision: number }>
  move(input: { directory: string; id: string; status: Status; revision?: number }): Promise<{ ok: boolean }>
  attach(input: { directory: string; id: string; path: string; name?: string; revision?: number }): Promise<{ attachment: TaskView["attachments"][number]; revision: number }>
  detach(input: { directory: string; id: string; path: string; revision?: number }): Promise<{ ok: boolean; revision: number }>
  answer(input: { directory: string; id: string; answer: string; revision?: number }): Promise<{ ok: boolean }>
  comment(input: { directory: string; id: string; text: string }): Promise<{ ok: boolean }>
  run(input: { directory: string; id: string }): Promise<{ ok: boolean }>
  triage(input: { directory: string }): Promise<{ started: boolean }>
  pause(input: { directory: string; paused: boolean }): Promise<{ paused: boolean }>
  config(input: { directory: string }): Promise<{ config: BoardConfig }>
  updateConfig(input: { directory: string; patch: Partial<BoardConfig> }): Promise<{ config: BoardConfig }>
  enable(input: { directory: string }): Promise<{ ok: boolean }>
  summary(input: Record<string, never>): Promise<{ needsReview: number; running: number; boards: number }>
  events: {
    on(name: "changed", listener: (event: { type: string; data: { directory: string; kind: string } }) => void): () => void
  }
}
