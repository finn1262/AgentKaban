import { isAbsolute } from "node:path"
import { enforceRisk } from "../core/config"
import { globMatches } from "../core/glob"
import { formatTaskID, normalizeTaskRef, resolveTaskRef } from "../core/ids"
import { assertConfinedGlob, confinePath, isUrl, looksLikePath } from "../core/paths"
import { isTerminal } from "../core/types"
import type {
  Autonomy,
  Board,
  Check,
  Isolation,
  ModelTier,
  Priority,
  Result,
  ReviewGate,
  Risk,
  Task,
  TaskBudget,
} from "../core/types"

/** The kaban_delegate input shape. The tool schema mirrors this type. */
export interface DraftTask {
  title: string
  description?: string
  goal: string
  alias?: string
  context_refs?: string[]
  accept?: Check[]
  depends_on?: string[]
  touches?: { read?: string[]; write?: string[] }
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

interface DraftError {
  index?: number
  field?: string
  message: string
}

const ALIAS_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const TITLE_LIMIT = 80
const DESCRIPTION_LIMIT = 500
const STEP_LIMIT = 120
const PROGRESS_WORD_LIMIT = 80
const DIGEST_WORD_LIMIT = 60
const SUMMARY_WORD_LIMIT = 300
const GOAL_LIMIT = 20_000
const ANSWER_LIMIT = 20_000
const NOTE_WORD_LIMIT = 500
const NOTE_LIMIT = 4000
const EVIDENCE_LIMIT = 4000
const RETRY_NOTE_LIMIT = 2000
const STRING_LIMIT = 4000
const PATH_LIMIT = 1000
const CHANGES_LIMIT = 500
const ARTIFACTS_LIMIT = 500
const VERIFICATION_LIMIT = 100
const ASSUMPTIONS_LIMIT = 50
const FOLLOWUPS_LIMIT = 50
const DEFAULT_PRIORITY: Priority = 2
const MODEL_TIERS: readonly ModelTier[] = ["fast", "standard", "deep"]
const ISOLATIONS: readonly Isolation[] = ["shared", "worktree"]
const AUTONOMIES: readonly Autonomy[] = ["assume", "ask"]
const RISKS: readonly Risk[] = ["normal", "high"]
const BUDGET_KEYS = ["max_turns", "max_tokens", "max_minutes"] as const

/** Fields the lead may change through kaban_amend. Everything else is read-only. */
const AMENDABLE_FIELDS = [
  "title",
  "description",
  "goal",
  "context_refs",
  "accept",
  "depends_on",
  "touches",
  "budget",
  "priority",
  "agent",
  "assume_policy",
  "review",
] as const

const AMENDABLE = new Set<string>(AMENDABLE_FIELDS)

/**
 * Fields that decide how a task executes, what it may write, or how it is accepted.
 * Changing them under a live worker would invalidate locks or its brief.
 */
const RUNNING_STRUCTURAL = new Set<string>(["accept", "depends_on", "touches", "agent", "review"])

type Fail = (message: string, index?: number, field?: string) => void
type FieldFail = (field: string, message: string) => void

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const wordCount = (value: string): number => {
  const trimmed = value.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
}

const startingCounter = (board: Board): number => {
  const value = Math.floor(board.next_task)
  return Number.isFinite(value) && value > 0 ? value : 1
}

const stringList = (value: string[] | undefined): string[] => {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
}

function relativePathProblem(value: string): string | undefined {
  if (!value.trim()) return "must be a non-empty project-relative path"
  if (isUrl(value)) return "must be a project-relative path, not a URL"
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return "must be relative to the project root"
  if (value.replace(/\\/g, "/").split("/").includes("..")) return "must not contain .. path segments"
  return undefined
}

function globProblem(value: string): string | undefined {
  if (!value.trim()) return "must be a non-empty glob"
  if (isUrl(value)) return "must be a glob, not a URL"
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return "must be relative to the project root"
  if (value.replace(/\\/g, "/").split("/").includes("..")) return "must not contain .. path segments"
  return undefined
}

function confinedPathProblem(root: string | undefined, value: string): string | undefined {
  if (isUrl(value)) return "must be a project-relative path, not a URL"
  if (root) {
    try {
      confinePath(root, value)
      return undefined
    } catch (error) {
      return messageOf(error)
    }
  }
  return relativePathProblem(value)
}

function confinedGlobProblem(root: string | undefined, value: string): string | undefined {
  if (isUrl(value)) return "must be a glob, not a URL"
  if (root) {
    try {
      assertConfinedGlob(root, value)
      return undefined
    } catch (error) {
      return messageOf(error)
    }
  }
  return globProblem(value)
}

function contextRefProblem(root: string | undefined, value: string): string | undefined {
  if (isUrl(value)) return undefined
  if (!looksLikePath(value)) return undefined
  return confinedPathProblem(root, value)
}

function validateCheck(
  value: unknown,
  root: string | undefined,
  fail: FieldFail,
  base: string,
): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(base, "must be an object with kind and spec")
    return
  }
  const check = value as { kind?: unknown; spec?: unknown }
  if (check.kind !== "command" && check.kind !== "file_exists" && check.kind !== "assert") {
    fail(base + ".kind", "must be \"command\", \"file_exists\", or \"assert\"")
    return
  }
  if (typeof check.spec !== "string" || !check.spec.trim()) {
    fail(base + ".spec", "must be a non-empty string")
    return
  }
  const spec = check.spec.trim()
  if (check.kind === "command") return
  if (check.kind === "file_exists") {
    const problem = confinedPathProblem(root, spec)
    if (problem) fail(base + ".spec", problem)
    return
  }
  const separator = spec.indexOf("::")
  if (separator <= 0) {
    fail(base + ".spec", "must be \"path::substring\" for an assert check")
    return
  }
  const path = spec.slice(0, separator).trim()
  const needle = spec.slice(separator + 2)
  if (!path) fail(base + ".spec", "must start with a non-empty file path before ::")
  else {
    const problem = confinedPathProblem(root, path)
    if (problem) fail(base + ".spec", problem)
  }
  if (!needle) fail(base + ".spec", "must include a non-empty substring after ::")
}

function validateTouches(value: unknown, root: string | undefined, fail: FieldFail): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("touches", "must be an object with read and write glob arrays")
    return
  }
  const touches = value as { read?: unknown; write?: unknown }
  for (const side of ["read", "write"] as const) {
    const list = touches[side]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      fail("touches." + side, "must be an array of globs")
      continue
    }
    list.forEach((glob, index) => {
      const field = "touches." + side + "[" + index + "]"
      if (typeof glob !== "string" || !glob.trim()) {
        fail(field, "must be a non-empty glob")
        return
      }
      const problem = confinedGlobProblem(root, glob.trim())
      if (problem) fail(field, problem)
    })
  }
}

function validateBudget(value: unknown, fail: FieldFail): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("budget", "must be an object with max_turns, max_tokens, or max_minutes")
    return
  }
  const budget = value as Record<string, unknown>
  for (const key of Object.keys(budget)) {
    if (!(BUDGET_KEYS as readonly string[]).includes(key)) {
      fail("budget." + key, "is not a budget field (max_turns, max_tokens, max_minutes)")
    }
  }
  for (const key of BUDGET_KEYS) {
    const raw = budget[key]
    if (raw === undefined) continue
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      fail("budget." + key, "must be a non-negative number")
    }
  }
}

function reviewProblem(value: unknown): string | undefined {
  if (value === "none" || value === "verify") return undefined
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const agent = (value as { agent?: unknown }).agent
    if (typeof agent === "string" && agent.trim()) return undefined
    return "review.agent must be a non-empty string"
  }
  return "review must be \"none\", \"verify\", or { agent: string }"
}

function copyBudget(input: TaskBudget | undefined): TaskBudget {
  const budget: TaskBudget = {}
  if (!input || typeof input !== "object") return budget
  if (typeof input.max_turns === "number") budget.max_turns = input.max_turns
  if (typeof input.max_tokens === "number") budget.max_tokens = input.max_tokens
  if (typeof input.max_minutes === "number") budget.max_minutes = input.max_minutes
  return budget
}

function materializeTask(
  board: Board,
  draft: DraftTask,
  now: number,
  id: string,
  depends_on: string[],
  parent_task: string | undefined,
  continue_in: string | undefined,
): Task {
  const risk: Risk = draft.risk ?? "normal"
  const autonomy = draft.autonomy ?? board.config.default_autonomy
  const review = draft.review ?? board.config.review_default
  const effective = enforceRisk(risk, autonomy, review)
  const effectiveReview: ReviewGate =
    typeof effective.review === "object" ? { agent: effective.review.agent } : effective.review
  const alias = typeof draft.alias === "string" ? draft.alias.trim() : ""
  const configuredAgent =
    typeof draft.agent === "string" && draft.agent.trim() ? draft.agent.trim() : board.config.worker_agent
  return {
    id,
    alias: alias || undefined,
    title: typeof draft.title === "string" ? draft.title.trim() : "",
    description:
      typeof draft.description === "string" && draft.description.trim()
        ? draft.description.trim()
        : undefined,
    goal: typeof draft.goal === "string" ? draft.goal.trim() : "",
    context_refs: stringList(draft.context_refs),
    accept: Array.isArray(draft.accept)
      ? draft.accept.map((check) => ({ kind: check.kind, spec: check.spec }))
      : [],
    depends_on: [...depends_on],
    touches: {
      read: stringList(draft.touches?.read),
      write: stringList(draft.touches?.write),
    },
    agent: configuredAgent,
    model_tier: draft.model_tier,
    isolation: draft.isolation ?? "shared",
    autonomy: effective.autonomy,
    assume_policy:
      typeof draft.assume_policy === "string" && draft.assume_policy.trim()
        ? draft.assume_policy.trim()
        : undefined,
    priority: draft.priority ?? DEFAULT_PRIORITY,
    budget: copyBudget(draft.budget),
    review: effectiveReview,
    continue_in,
    risk,
    status: "pending",
    attempt: 0,
    parent_task,
    created_at: now,
    updated_at: now,
    version: 0,
  }
}

/** Build one task from one draft. Batch alias references cannot be resolved here. */
export function buildTask(board: Board, draft: DraftTask, now: number): Task {
  const depends_on = stringList(draft.depends_on).map(
    (ref) => resolveTaskRef(board.tasks, ref) ?? normalizeTaskRef(ref),
  )
  const parentRef = typeof draft.parent_task === "string" ? draft.parent_task.trim() : ""
  const parent_task = parentRef
    ? resolveTaskRef(board.tasks, parentRef) ?? normalizeTaskRef(parentRef)
    : undefined
  const continueRef = typeof draft.continue_in === "string" ? draft.continue_in.trim() : ""
  const continue_in = continueRef
    ? resolveTaskRef(board.tasks, continueRef) ?? normalizeTaskRef(continueRef)
    : undefined
  const id = formatTaskID(startingCounter(board))
  return materializeTask(board, draft, now, id, [...new Set(depends_on)], parent_task, continue_in)
}

function resolveDraftRef(
  board: Board,
  aliases: Map<string, number>,
  ids: string[],
  ref: string,
): string | undefined {
  const trimmed = ref.trim()
  if (!trimmed) return undefined
  const normalized = normalizeTaskRef(trimmed)
  if (board.tasks[normalized]) return normalized
  const batchIndex = aliases.get(trimmed)
  if (batchIndex !== undefined) return ids[batchIndex]
  if (ids.includes(normalized)) return normalized
  return resolveTaskRef(board.tasks, trimmed)
}

/** Return one cycle path (start repeated at the end), or undefined. */
function findCycle(start: string, graph: Map<string, string[]>, done: Set<string>): string[] | undefined {
  const visiting = new Set<string>()
  const path: string[] = []
  const visit = (id: string): string[] | undefined => {
    if (visiting.has(id)) {
      const at = path.indexOf(id)
      return [...path.slice(at), id]
    }
    if (done.has(id)) return undefined
    visiting.add(id)
    path.push(id)
    for (const dependency of graph.get(id) ?? []) {
      const cycle = visit(dependency)
      if (cycle) return cycle
    }
    path.pop()
    visiting.delete(id)
    done.add(id)
    return undefined
  }
  return visit(start)
}

function parentDepth(
  id: string,
  stack: string[],
  parentOf: Map<string, string>,
  cache: Map<string, number>,
): { depth?: number; cycle?: string[] } {
  const at = stack.indexOf(id)
  if (at !== -1) return { cycle: [...stack.slice(at), id] }
  const cached = cache.get(id)
  if (cached !== undefined) return { depth: cached }
  const parent = parentOf.get(id)
  if (!parent) {
    cache.set(id, 0)
    return { depth: 0 }
  }
  const result = parentDepth(parent, [...stack, id], parentOf, cache)
  if (result.cycle) return result
  const depth = (result.depth ?? 0) + 1
  cache.set(id, depth)
  return { depth }
}

/**
 * Validate a delegation batch against the board and return the tasks that would be
 * created. Nothing is written here; the manager appends task.created events afterwards.
 */
export function validateDrafts(
  board: Board,
  drafts: DraftTask[],
  now: number,
): { ok: boolean; errors: DraftError[]; tasks?: Task[] } {
  const errors: DraftError[] = []
  const fail: Fail = (message, index, field) => {
    errors.push({ index, field, message })
  }

  if (!Array.isArray(drafts) || drafts.length === 0) {
    fail("drafts must be a non-empty array")
    return { ok: false, errors }
  }

  const base = startingCounter(board)
  const ids = drafts.map((_, index) => formatTaskID(base + index))
  const batchAliases = new Map<string, number>()
  const existingAliases = new Map<string, string>()
  for (const task of Object.values(board.tasks)) {
    if (typeof task.alias === "string" && task.alias) existingAliases.set(task.alias, task.id)
  }

  const rawDependencies: (string[] | undefined)[] = drafts.map(() => undefined)
  const parentRefs: (string | undefined)[] = drafts.map(() => undefined)
  const continueRefs: (string | undefined)[] = drafts.map(() => undefined)

  drafts.forEach((draft, index) => {
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) {
      fail("draft must be an object", index)
      return
    }
    const failAt: FieldFail = (field, message) => fail(message, index, field)

    if (draft.alias !== undefined) {
      const alias = typeof draft.alias === "string" ? draft.alias.trim() : ""
      if (!alias || !ALIAS_PATTERN.test(alias)) {
        failAt("alias", "must match /^[A-Za-z0-9_-]{1,32}$/")
      } else {
        const previous = batchAliases.get(alias)
        const existing = existingAliases.get(alias)
        if (previous !== undefined) {
          failAt("alias", "alias \"" + alias + "\" is already used by draft " + previous + " in this batch")
        } else if (existing) {
          failAt("alias", "alias \"" + alias + "\" is already used by " + existing)
        } else {
          batchAliases.set(alias, index)
        }
      }
    }

    if (typeof draft.title !== "string" || !draft.title.trim()) {
      failAt("title", "title is required")
    } else if (draft.title.trim().length > TITLE_LIMIT) {
      failAt(
        "title",
        "title is " + draft.title.trim().length + " characters; cap is " + TITLE_LIMIT,
      )
    }

    if (draft.description !== undefined) {
      if (typeof draft.description !== "string" || !draft.description.trim()) {
        failAt("description", "must be a non-empty string when provided")
      } else if (draft.description.trim().length > DESCRIPTION_LIMIT) {
        failAt(
          "description",
          "description is " + draft.description.trim().length + " characters; cap is " + DESCRIPTION_LIMIT,
        )
      }
    }

    if (typeof draft.goal !== "string" || !draft.goal.trim()) {
      failAt("goal", "goal is required and must not be empty")
    } else if (draft.goal.trim().length > GOAL_LIMIT) {
      failAt(
        "goal",
        "goal is " + draft.goal.trim().length + " characters; cap is " + GOAL_LIMIT,
      )
    }

    if (draft.context_refs !== undefined) {
      if (!Array.isArray(draft.context_refs)) {
        failAt("context_refs", "must be an array of paths, symbols, or URLs")
      } else {
        draft.context_refs.forEach((ref, refIndex) => {
          const field = "context_refs[" + refIndex + "]"
          if (typeof ref !== "string" || !ref.trim()) {
            failAt(field, "must be a non-empty path, symbol, or URL")
            return
          }
          const problem = contextRefProblem(board.directory, ref.trim())
          if (problem) failAt(field, problem)
        })
      }
    }

    if (draft.accept !== undefined) {
      if (!Array.isArray(draft.accept)) {
        failAt("accept", "must be an array of checks")
      } else {
        draft.accept.forEach((check, checkIndex) => {
          validateCheck(check, board.directory, failAt, "accept[" + checkIndex + "]")
        })
      }
    }

    if (draft.depends_on !== undefined) {
      if (!Array.isArray(draft.depends_on)) {
        failAt("depends_on", "must be an array of task ids or aliases")
      } else {
        const refs: string[] = []
        draft.depends_on.forEach((ref, refIndex) => {
          if (typeof ref !== "string" || !ref.trim()) {
            failAt("depends_on[" + refIndex + "]", "must be a non-empty task id or alias")
          } else {
            refs.push(ref.trim())
          }
        })
        rawDependencies[index] = refs
      }
    }

    if (draft.touches !== undefined) {
      validateTouches(draft.touches, board.directory, failAt)
    }

    if (draft.agent !== undefined) {
      if (typeof draft.agent !== "string" || !draft.agent.trim()) {
        failAt("agent", "must be a non-empty agent name")
      }
    }

    if (
      draft.model_tier !== undefined &&
      !(MODEL_TIERS as readonly string[]).includes(draft.model_tier as string)
    ) {
      failAt("model_tier", "must be \"fast\", \"standard\", or \"deep\"")
    }

    if (
      draft.isolation !== undefined &&
      !(ISOLATIONS as readonly string[]).includes(draft.isolation as string)
    ) {
      failAt("isolation", "must be \"shared\" or \"worktree\"")
    }

    if (
      draft.autonomy !== undefined &&
      !(AUTONOMIES as readonly string[]).includes(draft.autonomy as string)
    ) {
      failAt("autonomy", "must be \"assume\" or \"ask\"")
    }

    if (draft.assume_policy !== undefined) {
      if (typeof draft.assume_policy !== "string" || !draft.assume_policy.trim()) {
        failAt("assume_policy", "must be a non-empty string when provided")
      }
    }

    if (
      draft.priority !== undefined &&
      (!Number.isInteger(draft.priority) || draft.priority < 0 || draft.priority > 3)
    ) {
      failAt("priority", "must be an integer from 0 to 3")
    }

    if (draft.budget !== undefined) {
      validateBudget(draft.budget, failAt)
    }

    if (draft.review !== undefined) {
      const problem = reviewProblem(draft.review)
      if (problem) failAt("review", problem)
    }

    if (draft.continue_in !== undefined) {
      if (typeof draft.continue_in !== "string" || !draft.continue_in.trim()) {
        failAt("continue_in", "must be a non-empty task id or alias")
      } else {
        continueRefs[index] = draft.continue_in.trim()
      }
    }

    if (draft.parent_task !== undefined) {
      if (typeof draft.parent_task !== "string" || !draft.parent_task.trim()) {
        failAt("parent_task", "must be a non-empty task id or alias")
      } else {
        parentRefs[index] = draft.parent_task.trim()
      }
    }

    if (
      draft.risk !== undefined &&
      !(RISKS as readonly string[]).includes(draft.risk as string)
    ) {
      failAt("risk", "must be \"normal\" or \"high\"")
    }
  })

  const resolvedDependencies: string[][] = drafts.map(() => [])
  const resolvedParents: (string | undefined)[] = drafts.map(() => undefined)
  const resolvedContinue: (string | undefined)[] = drafts.map(() => undefined)

  drafts.forEach((draft, index) => {
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) return
    const failAt: FieldFail = (field, message) => fail(message, index, field)

    const dependencies: string[] = []
    for (const [refIndex, ref] of (rawDependencies[index] ?? []).entries()) {
      const id = resolveDraftRef(board, batchAliases, ids, ref)
      if (!id) {
        failAt(
          "depends_on[" + refIndex + "]",
          "unknown dependency \"" + ref + "\"; use an existing task id or an alias from this batch",
        )
      } else if (!dependencies.includes(id)) {
        dependencies.push(id)
      }
    }
    resolvedDependencies[index] = dependencies

    const parentRef = parentRefs[index]
    if (parentRef) {
      const id = resolveDraftRef(board, batchAliases, ids, parentRef)
      if (!id) {
        failAt(
          "parent_task",
          "unknown parent_task \"" + parentRef + "\"; use an existing task id or an alias from this batch",
        )
      } else {
        resolvedParents[index] = id
      }
    }

    const continueRef = continueRefs[index]
    if (continueRef) {
      const id = resolveTaskRef(board.tasks, continueRef)
      if (!id) {
        failAt("continue_in", "continue_in \"" + continueRef + "\" does not match an existing task")
      } else {
        const existing = board.tasks[id]
        if (!existing || !isTerminal(existing.status)) {
          failAt(
            "continue_in",
            "continue_in \"" +
              continueRef +
              "\" must reference a terminal task (done, failed, or cancelled); " +
              id +
              " is " +
              (existing?.status ?? "missing"),
          )
        } else {
          resolvedContinue[index] = id
        }
      }
    }
  })

  const graph = new Map<string, string[]>()
  for (const task of Object.values(board.tasks)) {
    graph.set(
      task.id,
      (Array.isArray(task.depends_on) ? task.depends_on : []).map(
        (dependency) => resolveTaskRef(board.tasks, dependency) ?? normalizeTaskRef(dependency),
      ),
    )
  }
  drafts.forEach((draft, index) => {
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) return
    graph.set(ids[index], resolvedDependencies[index])
  })

  const finished = new Set<string>()
  for (let index = 0; index < drafts.length; index += 1) {
    const cycle = findCycle(ids[index], graph, finished)
    if (!cycle) continue
    fail("dependency cycle: " + cycle.join(" -> "), index, "depends_on")
    for (const id of cycle) finished.add(id)
  }

  const parentOf = new Map<string, string>()
  for (const task of Object.values(board.tasks)) {
    if (typeof task.parent_task === "string" && task.parent_task.trim()) {
      const parent = resolveTaskRef(board.tasks, task.parent_task)
      if (parent) parentOf.set(task.id, parent)
    }
  }
  drafts.forEach((draft, index) => {
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) return
    const parent = resolvedParents[index]
    if (parent) parentOf.set(ids[index], parent)
  })

  const depthCache = new Map<string, number>()
  for (let index = 0; index < drafts.length; index += 1) {
    const result = parentDepth(ids[index], [], parentOf, depthCache)
    if (result.cycle) {
      fail("parent_task cycle: " + result.cycle.join(" -> "), index, "parent_task")
      continue
    }
    const depth = result.depth ?? 0
    if (depth > board.config.max_depth) {
      fail(
        "parent_task puts this task at depth " +
          depth +
          ", above max_depth " +
          board.config.max_depth,
        index,
        "parent_task",
      )
    }
  }

  if (errors.length) return { ok: false, errors }

  const tasks = drafts.map((draft, index) =>
    materializeTask(
      board,
      draft,
      now,
      ids[index],
      resolvedDependencies[index],
      resolvedParents[index],
      resolvedContinue[index],
    ),
  )
  return { ok: true, errors, tasks }
}

function checkResultPath(fail: FieldFail, field: string, value: unknown): void {
  if (typeof value !== "string" || !value.trim()) {
    fail(field, "must be a non-empty project-relative path")
    return
  }
  if (value.trim().length > PATH_LIMIT) {
    fail(field, "is " + value.trim().length + " characters; cap is " + PATH_LIMIT)
    return
  }
  const problem = relativePathProblem(value.trim())
  if (problem) fail(field, problem)
}


function checkTextLength(fail: FieldFail, field: string, value: unknown, limit: number): void {
  if (typeof value === "string" && value.length > limit) {
    fail(field, "is " + value.length + " characters; cap is " + limit)
  }
}

function checkItemCount(fail: FieldFail, field: string, value: unknown[], limit: number): void {
  if (value.length > limit) fail(field, "has " + value.length + " items; cap is " + limit)
}

/**
 * Result changes are reported paths, not filesystem writes. Match them textually
 * against the declared write globs; this is not a symlink sandbox.
 */
function checkReportedChange(
  fail: FieldFail,
  field: string,
  task: Task,
  value: unknown,
): void {
  if (typeof value !== "string" || !value.trim()) return
  const path = value.trim()
  if (relativePathProblem(path)) return
  const allowed = Array.isArray(task.touches?.write)
    ? task.touches.write.filter((glob): glob is string => typeof glob === "string" && Boolean(glob.trim()))
    : []
  if (allowed.length > 0 && allowed.some((glob) => globMatches(glob, path))) return
  fail(
    field,
    "reported change \"" +
      path +
      "\" is outside declared write touches (allowed: " +
      (allowed.length > 0 ? allowed.join(", ") : "none") +
      ")",
  )
}

/** Validate a worker result against the caps and path rules. Reported changes must match the task write globs. */

export function validateResult(task: Task, result: Result): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  const fail: FieldFail = (field, message) => errors.push(field + ": " + message)

  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { ok: false, errors: ["result must be an object"] }
  }
  const value = result as unknown as Record<string, unknown>

  if (typeof value.digest !== "string" || !value.digest.trim()) {
    fail("digest", "is required and must not be empty")
  } else {
    const words = wordCount(value.digest)
    if (words > DIGEST_WORD_LIMIT) {
      fail("digest", "is " + words + " words; cap is " + DIGEST_WORD_LIMIT)
    }
    checkTextLength(fail, "digest", value.digest, STRING_LIMIT)
  }

  if (typeof value.summary !== "string" || !value.summary.trim()) {
    fail("summary", "is required and must not be empty")
  } else {
    const words = wordCount(value.summary)
    if (words > SUMMARY_WORD_LIMIT) {
      fail("summary", "is " + words + " words; cap is " + SUMMARY_WORD_LIMIT)
    }
    checkTextLength(fail, "summary", value.summary, STRING_LIMIT)
  }

  if (!Array.isArray(value.changes)) {
    fail("changes", "must be an array (use [] when nothing changed)")
  } else {
    checkItemCount(fail, "changes", value.changes, CHANGES_LIMIT)
    value.changes.forEach((change, index) => {
      if (!change || typeof change !== "object" || Array.isArray(change)) {
        fail("changes[" + index + "]", "must be an object with path and op")
        return
      }
      const entry = change as { path?: unknown; op?: unknown }
      checkResultPath(fail, "changes[" + index + "].path", entry.path)
      checkReportedChange(fail, "changes[" + index + "].path", task, entry.path)
      if (entry.op !== "add" && entry.op !== "mod" && entry.op !== "del") {
        fail("changes[" + index + "].op", "must be \"add\", \"mod\", or \"del\"")
      }
    })
  }

  // Artifacts are opaque refs, often written by the engine or verifier under
  // .agentkaban/. They are not task writes, so only project-root confinement
  // applies; touches.write does not constrain them.
  if (!Array.isArray(value.artifacts)) {
    fail("artifacts", "must be an array of project-relative artifact refs")
  } else {
    checkItemCount(fail, "artifacts", value.artifacts, ARTIFACTS_LIMIT)
    value.artifacts.forEach((artifact, index) => {
      checkResultPath(fail, "artifacts[" + index + "]", artifact)
    })
  }

  if (!Array.isArray(value.verification)) {
    fail("verification", "must be an array of { check, ok, output_ref? }")
  } else {
    checkItemCount(fail, "verification", value.verification, VERIFICATION_LIMIT)
    value.verification.forEach((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        fail("verification[" + index + "]", "must be an object with check and ok")
        return
      }
      const entry = item as { check?: unknown; ok?: unknown; output_ref?: unknown }
      if (typeof entry.check !== "string" || !entry.check.trim()) {
        fail("verification[" + index + "].check", "must be a non-empty string")
      } else {
        checkTextLength(fail, "verification[" + index + "].check", entry.check, STRING_LIMIT)
      }
      if (typeof entry.ok !== "boolean") {
        fail("verification[" + index + "].ok", "must be a boolean (true or false)")
      }
      if (entry.output_ref !== undefined) {
        checkResultPath(fail, "verification[" + index + "].output_ref", entry.output_ref)
      }
    })
  }

  if (!Array.isArray(value.assumptions)) {
    fail("assumptions", "must be an array (use [] when nothing was assumed)")
  } else {
    checkItemCount(fail, "assumptions", value.assumptions, ASSUMPTIONS_LIMIT)
    value.assumptions.forEach((assumption, index) => {
      if (typeof assumption !== "string" || !assumption.trim()) {
        fail("assumptions[" + index + "]", "must be a non-empty string")
      } else {
        checkTextLength(fail, "assumptions[" + index + "]", assumption, STRING_LIMIT)
      }
    })
  }

  if (!Array.isArray(value.followups)) {
    fail("followups", "must be an array of { title, why }")
  } else {
    checkItemCount(fail, "followups", value.followups, FOLLOWUPS_LIMIT)
    value.followups.forEach((followup, index) => {
      if (!followup || typeof followup !== "object" || Array.isArray(followup)) {
        fail("followups[" + index + "]", "must be an object with title and why")
        return
      }
      const entry = followup as { title?: unknown; why?: unknown }
      if (typeof entry.title !== "string" || !entry.title.trim()) {
        fail("followups[" + index + "].title", "must be a non-empty string")
      } else {
        checkTextLength(fail, "followups[" + index + "].title", entry.title, STRING_LIMIT)
      }
      if (typeof entry.why !== "string" || !entry.why.trim()) {
        fail("followups[" + index + "].why", "must be a non-empty string")
      } else {
        checkTextLength(fail, "followups[" + index + "].why", entry.why, STRING_LIMIT)
      }
    })
  }

  void task
  return { ok: errors.length === 0, errors }
}

/** Validate a live progress update from a worker. */
export function validateProgress(input: {
  summary?: unknown
  step?: unknown
  percent?: unknown
}): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  const fail: FieldFail = (field, message) => errors.push(field + ": " + message)

  if (typeof input.summary !== "string" || !input.summary.trim()) {
    fail("summary", "is required and must not be empty")
  } else {
    const words = wordCount(input.summary)
    if (words > PROGRESS_WORD_LIMIT) {
      fail("summary", "is " + words + " words; cap is " + PROGRESS_WORD_LIMIT + " words")
    }
  }

  if (input.step !== undefined) {
    if (typeof input.step !== "string" || !input.step.trim()) {
      fail("step", "must be a non-empty string when provided")
    } else if (input.step.trim().length > STEP_LIMIT) {
      fail("step", "is " + input.step.trim().length + " characters; cap is " + STEP_LIMIT)
    }
  }

  if (input.percent !== undefined) {
    if (
      typeof input.percent !== "number" ||
      !Number.isInteger(input.percent) ||
      input.percent < 0 ||
      input.percent > 100
    ) {
      fail("percent", "must be a number from 0 to 100")
    }
  }

  return { ok: errors.length === 0, errors }
}

/** Validate the free-text answer sent with kaban_answer. */
export function validateAnswer(answer: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  if (typeof answer !== "string" || !answer.trim()) {
    errors.push("answer: is required and must not be empty")
  } else if (answer.length > ANSWER_LIMIT) {
    errors.push("answer: is " + answer.length + " characters; cap is " + ANSWER_LIMIT)
  }
  return { ok: errors.length === 0, errors }
}

/** Validate a kaban_note update, including the word and character caps. */
export function validateNote(text: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  if (typeof text !== "string" || !text.trim()) {
    errors.push("text: is required and must not be empty")
  } else {
    const words = wordCount(text)
    if (words > NOTE_WORD_LIMIT) {
      errors.push("text: is " + words + " words; cap is " + NOTE_WORD_LIMIT)
    }
    if (text.length > NOTE_LIMIT) {
      errors.push("text: is " + text.length + " characters; cap is " + NOTE_LIMIT)
    }
  }
  return { ok: errors.length === 0, errors }
}

/** Validate a kaban_block report. */
export function validateBlock(input: {
  reason?: unknown
  evidence?: unknown
}): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  const fail: FieldFail = (field, message) => errors.push(field + ": " + message)
  if (typeof input.reason !== "string" || !input.reason.trim()) {
    fail("reason", "is required and must not be empty")
  } else {
    checkTextLength(fail, "reason", input.reason, STRING_LIMIT)
  }
  if (input.evidence !== undefined) {
    if (typeof input.evidence !== "string" || !input.evidence.trim()) {
      fail("evidence", "must be a non-empty string when provided")
    } else {
      checkTextLength(fail, "evidence", input.evidence, EVIDENCE_LIMIT)
    }
  }
  return { ok: errors.length === 0, errors }
}

/** Validate the optional retry feedback before it is queued for the next worker. */
export function validateRetryNote(note: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  if (note !== undefined) {
    if (typeof note !== "string" || !note.trim()) {
      errors.push("note: must be a non-empty string when provided")
    } else if (note.length > RETRY_NOTE_LIMIT) {
      errors.push("note: is " + note.length + " characters; cap is " + RETRY_NOTE_LIMIT)
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Validate a task patch before kaban_amend appends it. Structural fields cannot change
 * while a worker is running; everything must stay inside the project root.
 */
export function validateAmend(
  task: Task,
  patch: Record<string, unknown>,
  board?: Board,
): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  const fail: FieldFail = (field, message) => errors.push(field + ": " + message)

  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, errors: ["patch must be an object"] }
  }

  const keys = Object.keys(patch).filter((key) => patch[key] !== undefined)
  for (const key of keys) {
    if (!AMENDABLE.has(key)) {
      fail(
        key,
        "is not amendable; allowed fields are " + AMENDABLE_FIELDS.join(", "),
      )
    }
  }

  if (task.status === "running") {
    for (const key of keys) {
      if (RUNNING_STRUCTURAL.has(key)) {
        fail(key, "cannot change while " + task.id + " is running; retry or wait for it to finish")
      }
    }
  }

  const has = (field: string): boolean => keys.includes(field)
  const root = board?.directory

  if (has("title")) {
    const title = patch.title
    if (typeof title !== "string" || !title.trim()) {
      fail("title", "is required")
    } else if (title.trim().length > TITLE_LIMIT) {
      fail("title", "is " + title.trim().length + " characters; cap is " + TITLE_LIMIT)
    }
  }

  if (has("description")) {
    if (typeof patch.description !== "string" || !patch.description.trim()) {
      fail("description", "is required and must not be empty")
    } else if (patch.description.trim().length > DESCRIPTION_LIMIT) {
      fail(
        "description",
        "is " + patch.description.trim().length + " characters; cap is " + DESCRIPTION_LIMIT,
      )
    }
  }

  if (has("goal")) {
    if (typeof patch.goal !== "string" || !patch.goal.trim()) {
      fail("goal", "is required and must not be empty")
    } else if (patch.goal.trim().length > GOAL_LIMIT) {
      fail("goal", "is " + patch.goal.trim().length + " characters; cap is " + GOAL_LIMIT)
    }
  }

  if (has("context_refs")) {
    const refs = patch.context_refs
    if (!Array.isArray(refs)) {
      fail("context_refs", "must be an array of paths, symbols, or URLs")
    } else {
      refs.forEach((ref, index) => {
        const field = "context_refs[" + index + "]"
        if (typeof ref !== "string" || !ref.trim()) fail(field, "must be a non-empty path, symbol, or URL")
        else {
          const problem = contextRefProblem(root, ref.trim())
          if (problem) fail(field, problem)
        }
      })
    }
  }

  if (has("accept")) {
    const checks = patch.accept
    if (!Array.isArray(checks)) {
      fail("accept", "must be an array of checks")
    } else {
      checks.forEach((check, index) => validateCheck(check, root, fail, "accept[" + index + "]"))
    }
  }

  if (has("depends_on")) {
    const refs = patch.depends_on
    if (!Array.isArray(refs)) {
      fail("depends_on", "must be an array of task ids or aliases")
    } else {
      const dependencies: string[] = []
      refs.forEach((ref, index) => {
        const field = "depends_on[" + index + "]"
        if (typeof ref !== "string" || !ref.trim()) {
          fail(field, "must be a non-empty task id or alias")
          return
        }
        if (!board) {
          const normalized = normalizeTaskRef(ref.trim())
          if (normalized === task.id || (task.alias !== undefined && ref.trim() === task.alias)) {
            fail(field, "a task cannot depend on itself")
          }
          dependencies.push(normalized)
          return
        }
        const id = resolveTaskRef(board.tasks, ref.trim())
        if (!id) {
          fail(field, "unknown dependency \"" + ref.trim() + "\"")
          return
        }
        if (!dependencies.includes(id)) dependencies.push(id)
      })

      if (board) {
        const graph = new Map<string, string[]>()
        for (const other of Object.values(board.tasks)) {
          graph.set(
            other.id,
            (Array.isArray(other.depends_on) ? other.depends_on : []).map(
              (dependency) => resolveTaskRef(board.tasks, dependency) ?? normalizeTaskRef(dependency),
            ),
          )
        }
        graph.set(task.id, dependencies)
        const cycle = findCycle(task.id, graph, new Set<string>())
        if (cycle) fail("depends_on", "dependency cycle: " + cycle.join(" -> "))
      }
    }
  }

  if (has("touches")) {
    validateTouches(patch.touches, root, fail)
  }

  if (has("budget")) {
    validateBudget(patch.budget, fail)
  }

  if (has("priority")) {
    const priority = patch.priority
    if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 3) {
      fail("priority", "must be an integer from 0 to 3")
    }
  }

  if (has("agent")) {
    if (typeof patch.agent !== "string" || !patch.agent.trim()) {
      fail("agent", "must be a non-empty agent name")
    }
  }

  if (has("assume_policy")) {
    if (typeof patch.assume_policy !== "string" || !patch.assume_policy.trim()) {
      fail("assume_policy", "must be a non-empty string when provided")
    }
  }

  if (has("review")) {
    const problem = reviewProblem(patch.review)
    if (problem) fail("review", problem)
  }

  return { ok: errors.length === 0, errors }
}
