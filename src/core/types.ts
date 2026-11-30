export const STATUSES = [
  "inbox",
  "ready",
  "in_progress",
  "needs_review",
  "blocked",
  "done",
  "cancelled",
] as const

export type Status = (typeof STATUSES)[number]

export type Priority = 0 | 1 | 2 | 3
export type Risk = "normal" | "high"
export type Kind = "task" | "goal"
export type ReviewKind = "question" | "approval" | "signoff" | "failure"
export type Actor = "user" | "dispatcher" | "worker" | "planner" | "system"

export interface Review {
  kind: ReviewKind
  question: string
  options?: string[]
  default?: string
  proceed_after?: string
  risk: Risk
  asked_by?: string
  answer?: string
  answered_by?: string
  answered_at?: string
}

export interface Lease {
  session: string
  expires: number
  attempt: number
  nudged?: boolean
  started?: string
}

export interface Attachment {
  name: string
  path: string
  size?: number
  mime?: string
}

export interface AttachmentSource {
  path: string
  name?: string
}

export interface Task {
  id: string
  title: string
  status: Status
  priority: Priority
  priority_locked: boolean
  kind: Kind
  created_by: string
  assignee?: string
  parent?: string
  depends_on: string[]
  touches: string[]
  labels: string[]
  attachments: Attachment[]
  risk: Risk
  revision: number
  lease?: Lease
  review?: Review
  blocked_reason?: string
  created: string
  updated: string
  body: string
  file?: string
}

export interface TaskSummary extends Omit<Task, "body" | "file"> {
  body: string
  file: string
  goal: string
  result?: string
}

export interface Counts {
  inbox: number
  ready: number
  in_progress: number
  needs_review: number
  blocked: number
  done: number
  cancelled: number
}

export interface BoardError {
  file: string
  message: string
}

export interface BoardConfig {
  version: number
  paused: boolean
  autonomy: "strict" | "balanced" | "autonomous"
  auto_triage: boolean
  max_concurrent: number
  max_tasks_per_hour: number
  max_depth: number
  attempt_cap: number
  daily_budget_usd: number
  planner_agent: string
  worker_agent: string
  review_required_labels: string[]
  lease_minutes: number
}

export interface BoardSnapshot {
  directory: string
  name: string
  exists: boolean
  paused: boolean
  config: BoardConfig
  tasks: TaskSummary[]
  counts: Counts
  errors: BoardError[]
  revision: string
}

export interface CreateTaskInput {
  title: string
  body?: string
  priority?: Priority
  kind?: Kind
  parent?: string
  depends_on?: string[]
  touches?: string[]
  labels?: string[]
  attachments?: AttachmentSource[]
  risk?: Risk
  assignee?: string
  created_by?: string
}

export interface ProjectInfo {
  directory: string
  name: string
  exists: boolean
  paused: boolean
  counts: Counts
  needsReview: number
}

export const emptyCounts = (): Counts => ({
  inbox: 0,
  ready: 0,
  in_progress: 0,
  needs_review: 0,
  blocked: 0,
  done: 0,
  cancelled: 0,
})
