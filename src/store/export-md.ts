import { describeEvent, type KabanEvent } from "../core/events"
import { parseTaskID } from "../core/ids"
import { STATUSES, type Board, type Status, type Task } from "../core/types"

/**
 * Render a board as deterministic Markdown for board.md.
 *
 * The output is a monitoring artifact, not a task store: everything is derived from the
 * Board and (optionally) the recent events. No caller-provided ordering or locale rules
 * leak in, so the same board always renders byte-for-byte identically.
 */

const STATUS_TITLES: Record<Status, string> = {
  pending: "Pending",
  ready: "Ready",
  running: "Running",
  waiting_lead: "Waiting lead",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
}

const MAX_CHANGES = 5
const MAX_EVENTS = 20

function plain(value: unknown, fallback = ""): string {
  if (value === undefined || value === null) return fallback
  const text = String(value).replace(/\s+/g, " ").trim()
  return text || fallback
}

/** Escape text that is placed in a Markdown table cell. */
function cell(value: unknown): string {
  const text = plain(value)
  if (!text) return "-"
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|")
}

/** Inline code span that cannot be broken by a stray backtick. */
function code(value: unknown): string {
  const text = plain(value)
  return text ? "`" + text.replace(/`/g, "'") + "`" : "-"
}

function iso(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "unknown"
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString()
}

function formatUsd(value: unknown): string {
  const safe = typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0
  const fixed = safe.toFixed(4).replace(/0+$/, "")
  const [whole, fraction = ""] = fixed.split(".")
  return "$" + whole + "." + (fraction + "00").slice(0, Math.max(2, fraction.length))
}

function compareTasks(a: Task, b: Task): number {
  const left = parseTaskID(a.id)
  const right = parseTaskID(b.id)
  if (left !== undefined && right !== undefined && left !== right) return left - right
  if (left !== undefined && right === undefined) return -1
  if (left === undefined && right !== undefined) return 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function groupTasks(board: Board): Record<Status, Task[]> {
  const groups = Object.fromEntries(STATUSES.map((status) => [status, [] as Task[]])) as Record<Status, Task[]>
  for (const task of Object.values(board.tasks)) {
    if (!task || !(STATUSES as readonly string[]).includes(task.status)) continue
    groups[task.status].push(task)
  }
  for (const status of STATUSES) groups[status].sort(compareTasks)
  return groups
}

function taskHeading(task: Task): string {
  const id = plain(task.id, "unknown")
  const title = plain(task.title)
  return title ? "### " + id + " " + title : "### " + id
}

function priorityLabel(task: Task): string {
  return typeof task.priority === "number" && Number.isFinite(task.priority) ? "P" + task.priority : "P?"
}

function progressText(task: Task): string {
  const progress = task.progress
  if (!progress || !plain(progress.summary)) return ""
  const percent =
    typeof progress.percent === "number" && Number.isFinite(progress.percent)
      ? " (" + Math.round(progress.percent) + "%)"
      : ""
  const step = plain(progress.step)
  return "now: " + plain(progress.summary) + (step ? " · " + step : "") + percent
}

function leaseOrQuestion(task: Task): string {
  if (task.status === "running") {
    const progress = progressText(task)
    if (task.lease) {
      const lease = "lease until " + iso(task.lease.expires_at)
      return progress ? progress + "; " + lease : lease
    }
    return progress || "-"
  }
  if (task.status === "waiting_lead") {
    const question = plain(task.question?.text)
    if (question) return question
    return plain(task.waiting_reason, "waiting for the lead")
  }
  return "-"
}

function budgetText(board: Board): string {
  const budget = board.budget ?? { tokens: 0, cost_usd: 0, tasks: 0 }
  const tokenLimit = board.config?.budget_tokens ?? 0
  const costLimit = board.config?.budget_usd ?? 0
  const tokens = typeof budget.tokens === "number" && Number.isFinite(budget.tokens) ? budget.tokens : 0
  const cost = typeof budget.cost_usd === "number" && Number.isFinite(budget.cost_usd) ? budget.cost_usd : 0
  const tasks = typeof budget.tasks === "number" && Number.isFinite(budget.tasks) ? budget.tasks : 0
  const tokenText = tokens + " tokens (" + (tokenLimit > 0 ? "limit " + tokenLimit : "no limit") + ")"
  const costText = formatUsd(cost) + " (" + (costLimit > 0 ? "limit " + formatUsd(costLimit) : "no limit") + ")"
  return tokenText + " · " + costText + " · " + tasks + " tasks"
}

function changesText(changes: readonly { path: string; op: string }[]): string {
  if (!changes.length) return ""
  const shown = changes.slice(0, MAX_CHANGES).map((change) => plain(change.op) + " " + plain(change.path))
  const suffix = changes.length > MAX_CHANGES ? ", +" + (changes.length - MAX_CHANGES) + " more" : ""
  return " (" + shown.join(", ") + suffix + ")"
}

function verificationText(task: Task): string {
  const fromResult = task.result?.verification ?? []
  const checks = fromResult.length ? fromResult : task.verification?.checks ?? []
  if (!checks.length) return "none"
  const passed = checks.filter((check) => check.ok).length
  const failed = checks.filter((check) => !check.ok).map((check) => plain(check.check, "check"))
  let text = passed + "/" + checks.length + " passed"
  if (failed.length) text += "; failed: " + failed.join(", ")
  return text
}

function listText(values: readonly string[] | undefined): string {
  const items = (values ?? []).map((value) => plain(value)).filter(Boolean)
  return items.length ? items.join("; ") : "none"
}

function mermaidID(id: string, used: Set<string>): string {
  let base = id.replace(/[^A-Za-z0-9_]/g, "_")
  if (!base) base = "task"
  if (/^[0-9]/.test(base)) base = "n" + base
  if (/^(end|graph|subgraph|flowchart|class|classDef|click|style|linkStyle)$/i.test(base)) base = "n_" + base
  let candidate = base
  let index = 2
  while (used.has(candidate)) {
    candidate = base + "_" + index
    index += 1
  }
  used.add(candidate)
  return candidate
}

function mermaidLabel(value: string): string {
  return plain(value)
    .replace(/"/g, "#quot;")
    .replace(/</g, "#lt;")
    .replace(/>/g, "#gt;")
}

function eventDescription(event: KabanEvent): string {
  try {
    return plain(describeEvent(event), event.type)
  } catch {
    return event.type
  }
}

function eventLine(event: KabanEvent): string {
  const seq = typeof event.seq === "number" && Number.isFinite(event.seq) ? event.seq : 0
  const actor = plain(event.actor, "system")
  const task = plain(event.task)
  const prefix = "- " + iso(event.at) + " · #" + seq + " · " + actor + (task ? " · " + task : "")
  return prefix + " · " + eventDescription(event)
}

/**
 * Render a board as deterministic Markdown. Statuses always appear in the canonical
 * order and tasks inside a status are ordered by their numeric T-id.
 */
export function renderBoardMarkdown(board: Board, events?: readonly KabanEvent[]): string {
  const groups = groupTasks(board)
  const total = STATUSES.reduce((sum, status) => sum + groups[status].length, 0)
  const lines: string[] = []

  lines.push("# AgentKaban board " + plain(board.id, "unknown"), "")
  lines.push("- Directory: " + code(board.directory))
  lines.push("- Status: " + plain(board.status, "unknown") + (board.paused_reason ? " (" + plain(board.paused_reason) + ")" : ""))
  lines.push("- Preset: " + plain(board.preset, "unknown"))
  lines.push("- Created: " + iso(board.created_at))
  lines.push("- Updated: " + iso(board.updated_at))
  lines.push("- Budget: " + budgetText(board))

  lines.push("", "## Counts", "")
  lines.push("| Status | Count |")
  lines.push("| --- | ---: |")
  for (const status of STATUSES) lines.push("| " + status + " | " + groups[status].length + " |")
  lines.push("| **Total** | " + total + " |")

  if (!total) lines.push("", "_No tasks._")

  for (const status of STATUSES) {
    const tasks = groups[status]
    if (!tasks.length) continue
    lines.push("", "## " + STATUS_TITLES[status], "")
    lines.push("| ID | Title | Description | Priority | Agent | Attempt | Now / Lease |")
    lines.push("| --- | --- | --- | --- | --- | ---: | --- |")
    for (const task of tasks) {
      const attempt = typeof task.attempt === "number" && Number.isFinite(task.attempt) ? task.attempt : 0
      const row = [
        cell(task.id),
        cell(task.title),
        cell(task.description),
        cell(priorityLabel(task)),
        cell(task.agent),
        String(attempt),
        cell(leaseOrQuestion(task)),
      ]
      lines.push("| " + row.join(" | ") + " |")
    }
  }

  if (groups.waiting_lead.length) {
    lines.push("", "## Waiting on the lead")
    for (const task of groups.waiting_lead) {
      const question = task.question
      const questionText = plain(question?.text)
      const options = (question?.options ?? []).map((option) => plain(option)).filter(Boolean)
      const recommended = plain(question?.recommended)
      const reason = plain(task.waiting_reason)
      lines.push("", taskHeading(task))
      if (plain(task.description)) lines.push("- Description: " + plain(task.description))
      if (progressText(task)) lines.push("- Progress: " + progressText(task))
      if (questionText) lines.push("- Question: " + questionText)
      if (options.length) lines.push("- Options: " + options.join(", "))
      if (recommended) lines.push("- Recommended: " + recommended)
      lines.push("- Reason: " + (reason || (questionText ? "asked" : "waiting for the lead")))
    }
  }

  if (groups.done.length) {
    lines.push("", "## Results")
    for (const task of groups.done) {
      const result = task.result
      lines.push("", taskHeading(task))
      if (plain(task.description)) lines.push("- Description: " + plain(task.description))
      lines.push("- Digest: " + plain(result?.digest, "none"))
      if (plain(result?.summary)) lines.push("- Summary: " + plain(result?.summary))
      lines.push("- Changes: " + (result?.changes?.length ?? 0) + changesText(result?.changes ?? []))
      lines.push("- Verification: " + verificationText(task))
      lines.push("- Assumptions: " + listText(result?.assumptions))
    }
  }

  lines.push("", "## Dependencies")
  const sortedTasks = [...Object.values(board.tasks)].filter(Boolean).sort(compareTasks)
  const withDeps = sortedTasks.filter((task) => Array.isArray(task.depends_on) && task.depends_on.length > 0)
  if (!withDeps.length) {
    lines.push("", "No dependencies.")
  } else {
    const used = new Set<string>()
    const nodeIDs = new Map<string, string>()
    for (const task of sortedTasks) nodeIDs.set(task.id, mermaidID(task.id, used))
    lines.push("", "```mermaid", "flowchart TD")
    for (const task of sortedTasks) {
      const label = mermaidLabel(task.id + " " + plain(task.title))
      lines.push("  " + (nodeIDs.get(task.id) ?? "task") + "[\"" + label + "\"]")
    }
    const edges = new Set<string>()
    for (const task of sortedTasks) {
      const to = nodeIDs.get(task.id)
      for (const dependency of [...task.depends_on].sort()) {
        const from = nodeIDs.get(dependency)
        if (!from || !to) continue
        const edge = from + " --> " + to
        if (edges.has(edge)) continue
        edges.add(edge)
        lines.push("  " + edge)
      }
    }
    lines.push("```")
    lines.push("")
    for (const task of withDeps) {
      const deps = [...task.depends_on].map((dependency) => plain(dependency)).filter(Boolean)
      lines.push("- " + plain(task.id, "unknown") + " depends on " + deps.join(", "))
    }
  }

  if (events !== undefined) {
    lines.push("", "## Recent events")
    const recent = events
      .map((event, index) => ({ event, index }))
      .sort((a, b) => {
        const left = typeof a.event.seq === "number" && Number.isFinite(a.event.seq) ? a.event.seq : 0
        const right = typeof b.event.seq === "number" && Number.isFinite(b.event.seq) ? b.event.seq : 0
        return left - right || a.index - b.index
      })
      .slice(-MAX_EVENTS)
      .map((entry) => entry.event)
    if (!recent.length) lines.push("", "No events.")
    else {
      lines.push("")
      for (const event of recent) lines.push(eventLine(event))
    }
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n"
}
