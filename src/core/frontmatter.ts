import YAML from "yaml"
import type { Task } from "./types"

export interface ParsedMarkdown {
  data: Record<string, unknown>
  body: string
}

const FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/

export function splitFrontmatter(raw: string): ParsedMarkdown {
  const normalized = raw.replace(/^\uFEFF/, "")
  const match = normalized.match(FRONTMATTER)
  if (!match) return { data: {}, body: normalized }
  const parsed = YAML.parse(match[1])
  const data = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {}
  return { data, body: normalized.slice(match[0].length) }
}

export function serializeTask(task: Task): string {
  const data: Record<string, unknown> = {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    priority_locked: task.priority_locked,
    kind: task.kind,
    created_by: task.created_by,
    assignee: task.assignee ?? null,
    parent: task.parent ?? null,
    depends_on: task.depends_on,
    touches: task.touches,
    labels: task.labels,
    attachments: task.attachments.map((file) => ({
      name: file.name,
      path: file.path,
      size: file.size ?? null,
      mime: file.mime ?? null,
    })),
    risk: task.risk,
    revision: task.revision,
    lease: task.lease ?? null,
    review: task.review ?? null,
    blocked_reason: task.blocked_reason ?? null,
    created: task.created,
    updated: task.updated,
  }
  const yaml = YAML.stringify(data, { lineWidth: 0 }).trimEnd()
  const body = task.body.replace(/^\s*\n/, "")
  return "---\n" + yaml + "\n---\n\n" + body.trimEnd() + "\n"
}

export function goalOf(body: string): string {
  const match = body.match(/^##\s+Goal\s*\r?\n([\s\S]*?)(?=^##\s+|\s*$)/m)
  return (match?.[1] ?? body).trim()
}

export function resultOf(body: string): string | undefined {
  const match = body.match(/^##\s+Result\s*\r?\n([\s\S]*?)(?=^##\s+|\s*$)/m)
  const value = match?.[1]?.trim()
  return value || undefined
}

export function withResult(body: string, result: string): string {
  const without = body.replace(/^##\s+Result\s*\r?\n[\s\S]*?(?=^##\s+|\s*$)/m, "").trimEnd()
  return without + "\n\n## Result\n" + result.trim() + "\n"
}

export function appendBody(body: string, heading: string, text: string): string {
  return body.trimEnd() + "\n\n## " + heading + "\n" + text.trim() + "\n"
}
