import type { Autonomy, Board, Task, TaskBudget } from "../core/types"

/**
 * Stable worker contract for every AgentKaban brief. This text must never contain
 * task-specific values: the manager may reuse it as a cached prompt prefix.
 */
export const BRIEF_PREFIX = [
  "# AgentKaban worker brief",
  "",
  "You are the worker for exactly one AgentKaban task. Do only that task; do not delegate, spawn agents, or touch other tasks.",
  "",
  "Allowed tools:",
  "- kaban_note: short progress notes; may be called repeatedly.",
  "- kaban_progress: replace the live \"doing now\" summary; call it after starting and at meaningful milestones.",
  "- kaban_done: submit the result.",
  "- kaban_ask: ask one blocking question with concrete options and a recommended option.",
  "- kaban_block: report a blocker with evidence.",
  "",
  "Terminal rule: make exactly one terminal call (kaban_done, kaban_ask, or kaban_block), then stop. Never finish without a terminal call.",
  "",
  "Path confinement: file paths in refs, touches, changes, and artifacts are project-relative and must stay inside the project root; URLs are allowed only as context_refs. Never use absolute paths or \"..\" to escape. Read only within touches.read; write only within touches.write.",
  "Reported changes: every changes[].path must match a touches.write glob. This is reported-change enforcement, not a filesystem or symlink sandbox. Artifacts are refs; only project-root confinement applies.",
  "",
  "Result schema (kaban_done):",
  "- digest: string, <=60 words. The only completion text the lead receives.",
  "- summary: string, <=300 words.",
  "- changes: { path, op: \"add\" | \"mod\" | \"del\" }[]",
  "- artifacts: project-relative string[]",
  "- verification: { check, ok, output_ref? }[]",
  "- assumptions: string[]; mandatory ([] only if none).",
  "- followups: { title, why }[]; proposals for the lead, not work to execute.",
  "",
  "Log every assumption. Never silently guess. Followups are proposals only.",
].join("\n")

const DEFAULT_DEPENDENCY_LIMIT = 8
const MAX_BRIEF_CHARS = 4000

interface BriefInput {
  board: Board
  task: Task
  deps: Task[]
  dependencyLimit?: number
}

interface RenderLimits {
  contextRefs: number
  accept: number
  read: number
  write: number
  deps: number
  goal: number
}

const clean = (value: string | undefined): string => (value ?? "").replace(/\s+/g, " ").trim()

const normalizeDependencyLimit = (value: number | undefined): number => {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_DEPENDENCY_LIMIT
  return Math.max(0, Math.floor(value))
}

const effectiveAutonomy = (board: Board, task: Task): Autonomy => {
  if (task.risk === "high") return "ask"
  if (task.autonomy === "ask" || task.autonomy === "assume") return task.autonomy
  return board.config?.default_autonomy === "ask" ? "ask" : "assume"
}

const renderGoal = (goal: string | undefined, limit: number): string => {
  const text = clean(goal) || "(none)"
  if (!Number.isFinite(limit) || text.length <= limit) return text
  const keep = Math.max(0, Math.floor(limit) - " [truncated]".length)
  return (text.slice(0, keep).trimEnd() + " [truncated]").trim()
}

const renderRefs = (refs: string[], keep: number): string[] => {
  if (!refs.length) return ["- (none)"]
  const shown = refs.slice(0, Math.max(0, keep))
  const lines = shown.map((ref) => "- " + clean(ref)).filter((line) => line !== "-")
  const omitted = refs.length - shown.length
  if (omitted > 0) lines.push("- [truncated: " + omitted + " more context refs omitted]")
  return lines.length ? lines : ["- (none)"]
}

const renderChecks = (checks: Task["accept"], keep: number): string[] => {
  if (!checks.length) return ["- (none declared; self-check your work)"]
  const shown = checks.slice(0, Math.max(0, keep))
  const lines = shown.map((check) => "- " + clean(check.kind) + ": " + clean(check.spec))
  const omitted = checks.length - shown.length
  if (omitted > 0) lines.push("- [truncated: " + omitted + " more acceptance checks omitted]")
  return lines
}

const renderGlobs = (globs: string[], keep: number): string => {
  if (!globs.length) return "(none)"
  const shown = globs.slice(0, Math.max(0, keep))
  const parts = shown.map((glob) => clean(glob)).filter(Boolean)
  const omitted = globs.length - shown.length
  const base = parts.length ? parts.join(", ") : "(none shown)"
  return base + (omitted > 0 ? " [truncated: " + omitted + " more]" : "")
}

const renderBudget = (budget: TaskBudget | undefined): string => {
  const parts: string[] = []
  if (budget && typeof budget.max_turns === "number" && Number.isFinite(budget.max_turns)) {
    parts.push(budget.max_turns + " turns")
  }
  if (budget && typeof budget.max_tokens === "number" && Number.isFinite(budget.max_tokens)) {
    parts.push(budget.max_tokens + " tokens")
  }
  if (budget && typeof budget.max_minutes === "number" && Number.isFinite(budget.max_minutes)) {
    parts.push(budget.max_minutes + " minutes")
  }
  return parts.length ? parts.join(", ") : "board defaults"
}

const renderRisk = (risk: Task["risk"]): string => {
  if (risk === "high") {
    return "high — high risk: always ask the lead before proceeding with risky or irreversible work; verification is required"
  }
  return "normal"
}

const renderAutonomy = (autonomy: Autonomy, task: Task): string => {
  if (autonomy === "assume") {
    const policy = clean(task.assume_policy) || "choose the most conventional, least destructive option"
    const policyLine = "- Decide using assume_policy: " + policy + (/[.!?]$/.test(policy) ? "" : ".")
    return [
      "## Autonomy: assume",
      policyLine,
      "- Never ask the lead for preferences; proceed and record every assumption.",
      "- assumptions are mandatory: list each assumption in the result, or [] only if none were made.",
    ].join("\n")
  }
  return [
    "## Autonomy: ask",
    "- If a material ambiguity blocks progress, call kaban_ask with the question, concrete options, and a recommended option.",
    "- Do not guess the lead's preferences; wait for the lead's answer.",
    "- For high risk, ask before any irreversible or destructive action.",
  ].join("\n")
}

const renderDependencies = (deps: Task[], keep: number, dependencyLimit: number): string => {
  const lines = ["## Dependencies"]
  if (!deps.length) {
    lines.push("(none)")
    return lines.join("\n")
  }
  const limit = Math.max(0, Math.min(dependencyLimit, keep))
  const shown = deps.slice(0, limit)
  for (const dep of shown) lines.push(renderDependency(dep))
  const omitted = deps.length - shown.length
  if (omitted > 0) lines.push("[truncated: " + omitted + " more dependencies omitted]")
  return lines.join("\n")
}

/**
 * One dependency line. Only the digest and path lists are included; summaries are
 * deliberately excluded because they are fetched with kaban_get instead.
 */
export function renderDependency(task: Task): string {
  const result = task.result
  const digest = clean(result?.digest) || "(no digest)"
  const artifacts = (result?.artifacts ?? []).map((artifact) => clean(artifact)).filter(Boolean)
  const changes = result?.changes ?? []
  const artifactText = artifacts.length ? artifacts.join(", ") : "(none)"
  const changeText = changes.length
    ? changes
        .map((change) => (change.op || "mod") + " " + (clean(change.path) || "(unknown)"))
        .join(", ")
    : "(none)"
  const id = clean(task.id) || "(unknown)"
  const title = clean(task.title) || "(untitled)"
  return id + " " + title + " — digest: " + digest + " | artifacts: " + artifactText + " | changes: " + changeText
}

function render(input: BriefInput, limits: RenderLimits, dependencyLimit: number): string {
  const board = input.board
  const task = input.task
  const deps = (input.deps ?? []).filter((dep) => !!dep)
  const autonomy = effectiveAutonomy(board, task)
  const blocks: string[] = [BRIEF_PREFIX]
  blocks.push(
    [
      "## Assignment",
      "board: " + (clean(board.id) || "(unknown board)"),
      "task: " + (clean(task.id) || "(unknown task)") + " " + (clean(task.title) || "(untitled)"),
      "agent: " + (clean(task.agent) || "default"),
      "autonomy: " + autonomy,
    ].join("\n"),
  )
  blocks.push(
    [
      "## Task",
      ...(clean(task.description) ? ["description: " + clean(task.description)] : []),
      "goal: " + renderGoal(task.goal, limits.goal),
      "context_refs:",
      ...renderRefs(task.context_refs ?? [], limits.contextRefs),
      "accept:",
      ...renderChecks(task.accept ?? [], limits.accept),
      "touches:",
      "- read: " + renderGlobs(task.touches?.read ?? [], limits.read),
      "- write: " + renderGlobs(task.touches?.write ?? [], limits.write),
      "budget: " + renderBudget(task.budget),
      "risk: " + renderRisk(task.risk),
    ].join("\n"),
  )
  blocks.push(renderDependencies(deps, limits.deps, dependencyLimit))
  blocks.push(renderAutonomy(autonomy, task))
  return blocks.join("\n\n")
}

/**
 * Compile the worker prompt for one task. The stable prefix is never truncated;
 * task-specific lists are shortened first and marked with an explicit [truncated]
 * note, keeping a normal brief near 4 KB.
 */
export function compileBrief(input: BriefInput): string {
  const dependencyLimit = normalizeDependencyLimit(input.dependencyLimit)
  const task = input.task
  const deps = input.deps ?? []
  const limits: RenderLimits = {
    contextRefs: (task.context_refs ?? []).length,
    accept: (task.accept ?? []).length,
    read: (task.touches?.read ?? []).length,
    write: (task.touches?.write ?? []).length,
    deps: deps.length,
    goal: Number.POSITIVE_INFINITY,
  }
  const max = Math.max(MAX_BRIEF_CHARS, BRIEF_PREFIX.length + "\n[truncated]".length + 1)
  let text = render(input, limits, dependencyLimit)
  if (text.length <= max) return text

  const shrink = (key: keyof RenderLimits, size: number): void => {
    if (text.length <= max || size <= 0) return
    let low = 0
    let high = size
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      limits[key] = mid
      text = render(input, limits, dependencyLimit)
      if (text.length <= max) low = mid
      else high = mid - 1
    }
    limits[key] = low
    text = render(input, limits, dependencyLimit)
  }

  shrink("contextRefs", limits.contextRefs)
  shrink("accept", limits.accept)
  shrink("read", limits.read)
  shrink("write", limits.write)
  shrink("goal", Math.max(1, clean(task.goal).length))
  shrink("deps", limits.deps)

  if (text.length > max) {
    const marker = "\n[truncated]"
    text = text.slice(0, Math.max(0, max - marker.length)).trimEnd() + marker
  }
  return text
}
