/**
 * Response helpers shared by the lead and worker tools.
 *
 * Every tool returns { content } (plus isError for model-fixable failures).
 * Content is compact, token-capped and carries a "more: <cursor>" line when a
 * page is only a slice of the requested list.
 */

export const MAX_CONTENT_CHARS = 24_000
export const TRUNCATION_MARKER = "\n[truncated]"

export interface ToolResponse {
  content: string
  isError?: boolean
}

export interface Page<T> {
  items: T[]
  next?: number
}

export type Cursor = number | string

/** Hard-cap text so a single tool result can never flood the context window. */
export function capText(text: string, maxChars: number = MAX_CONTENT_CHARS): string {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : MAX_CONTENT_CHARS
  if (text.length <= limit) return text
  if (limit === 0) return ""
  if (limit <= TRUNCATION_MARKER.length) return TRUNCATION_MARKER.slice(0, limit)
  const head = text.slice(0, limit - TRUNCATION_MARKER.length).trimEnd()
  return head + TRUNCATION_MARKER
}

/** Strings pass through; everything else is pretty JSON. Both are capped. */
export function content(value: unknown, maxChars: number = MAX_CONTENT_CHARS): ToolResponse {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value)
  return { content: capText(text, maxChars) }
}

/** A model-fixable failure. The hint becomes the "next:" line. */
export function errorContent(message: string, hint?: string): ToolResponse {
  const head = message.startsWith("error: ") ? message : "error: " + message
  const text = hint ? head + "\nnext: " + hint : head
  return { content: capText(text), isError: true }
}

/** Whitespace-delimited word count used by digest/summary/note caps. */
export function wordCount(text: string): number {
  const trimmed = text.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
}

/**
 * Slice a list. The cursor is a plain offset so the model can echo the "more"
 * value from a previous result. No next cursor means this was the last page.
 */
export function paginate<T>(
  items: readonly T[],
  cursor: number | undefined,
  pageSize: number,
): Page<T> {
  const total = items.length
  const start = cursor === undefined || !Number.isFinite(cursor) ? 0 : Math.max(0, Math.floor(cursor))
  const size = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : Math.max(1, total)
  if (start >= total) return { items: [] }
  const slice = items.slice(start, start + size)
  const end = start + slice.length
  return end < total ? { items: slice, next: end } : { items: slice }
}

const cell = (value: unknown): string => {
  if (value === null || value === undefined) return ""
  const text =
    typeof value === "string"
      ? value
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value)
  return text.replace(/\r\n|\r|\n/g, " ").replace(/\|/g, "\\|")
}

const tableRow = (values: readonly unknown[]): string => "| " + values.map(cell).join(" | ") + " |"

/** Markdown table with pipes and newlines escaped. Headers are optional. */
export function table(rows: readonly (readonly unknown[])[], headers?: readonly string[]): string {
  const lines: string[] = []
  if (headers && headers.length) {
    lines.push(tableRow(headers))
    lines.push("| " + headers.map(() => "---").join(" | ") + " |")
  }
  for (const row of rows) lines.push(tableRow(row))
  return lines.join("\n")
}

/** Append the pagination cursor line, or return the text untouched when done. */
export function withMore(text: string, next?: Cursor): string {
  if (next === undefined || next === null || next === "") return text
  const trimmed = text.replace(/\s+$/, "")
  return (trimmed ? trimmed + "\n" : "") + "more: " + next
}
