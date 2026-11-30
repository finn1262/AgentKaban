import type { Plugin } from "@opencode/plugin"
import type { OpenKabanEngine } from "./engine"
import type { Priority, Status } from "../core/types"

type Json = Record<string, unknown>
const string: Json = { type: "string" }
const number: Json = { type: "number" }
const strings: Json = { type: "array", items: string }
const object = (properties: Record<string, Json>, required?: string[]): Json => ({
  type: "object",
  properties,
  required: required ?? [],
  additionalProperties: false,
})
const status: Json = {
  type: "string",
  enum: ["inbox", "ready", "in_progress", "needs_review", "blocked", "done", "cancelled"],
}
const priority: Json = { type: "number", enum: [0, 1, 2, 3] }
const risk: Json = { type: "string", enum: ["normal", "high"] }

const content = (value: unknown) => ({
  content: typeof value === "string" ? value : JSON.stringify(value, null, 2),
})

export async function registerTools(ctx: Plugin.Context, engine: OpenKabanEngine) {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "openkaban_list",
      description:
        "List OpenKaban tasks for the current project. Filter by status, label or assignee. Read this before planning or triaging.",
      input: object({ status, label: string, assignee: string }),
      execute: async (input, context) =>
        content(
          await engine.toolList(input as never, {
            sessionID: String(context.sessionID),
            agent: String(context.agent),
          }),
        ),
    })

    editor.add({
      name: "openkaban_get",
      description:
        "Read one task, including its body, review question and lease. Omit id to read the task leased to this worker session.",
      input: object({ id: string }),
      execute: async (input, context) =>
        content(
          await engine.toolGet(input as never, {
            sessionID: String(context.sessionID),
            agent: String(context.agent),
          }),
        ),
    })

    editor.add({
      name: "openkaban_create",
      description:
        "Planner only. Create a new task in Inbox. Include acceptance criteria under ## Goal in the body. Add project-relative file paths in attachments to copy them into the task. The dispatcher or planner promotes it to ready.",
      input: object({
        title: string,
        body: string,
        priority,
        parent: string,
        depends_on: strings,
        touches: strings,
        labels: strings,
        risk,
        assignee: string,
        kind: { type: "string", enum: ["task", "goal"] },
        attachments: strings,
      }, ["title"]),
      execute: async (input, context) =>
        content(
          await engine.toolCreate(input as never, {
            sessionID: String(context.sessionID),
            agent: String(context.agent),
          }),
        ),
    })

    editor.add({
      name: "openkaban_update",
      description:
        "Update a task. The planner may change any field and promote inbox tasks to ready. A worker may edit its own leased task and move it to a status the worker state machine allows (for example blocked or done); use complete, ask or block for their dedicated result/reason/question payloads.",
      input: object({
        id: string,
        revision: number,
        title: string,
        body: string,
        status,
        priority,
        assignee: string,
        depends_on: strings,
        touches: strings,
        labels: strings,
        risk,
      }, ["id"]),
      execute: async (input, context) =>
        content(
          await engine.toolUpdate(input as never, {
            sessionID: String(context.sessionID),
            agent: String(context.agent),
          }),
        ),
    })

    editor.add({
      name: "openkaban_ask",
      description:
        "Move the task to Needs Review with a question for the user. Include clear options, a recommended default, and risk high when the decision is destructive or ambiguous. The task pauses until answered or the default applies.",
      input: object({
        id: string,
        question: string,
        options: strings,
        default: string,
        risk,
        kind: { type: "string", enum: ["question", "approval", "failure"] },
      }, ["question"]),
      execute: async (input, context) =>
        content(
          await engine.toolAsk(input as never, {
            sessionID: String(context.sessionID),
            agent: String(context.agent),
          }),
        ),
    })

    editor.add({
      name: "openkaban_complete",
      description:
        "Finish the task leased to this worker. Put what changed, where, and how to verify it in result. This is one of the three required terminal calls.",
      input: object({ id: string, result: string }, ["result"]),
      execute: async (input, context) =>
        content(
          await engine.toolComplete(input as never, {
            sessionID: String(context.sessionID),
            agent: String(context.agent),
          }),
        ),
    })

    editor.add({
      name: "openkaban_block",
      description:
        "Mark the task blocked when another task or an external dependency must happen first. Explain the blocker and optionally list depends_on task ids.",
      input: object({ id: string, reason: string, depends_on: strings }, ["reason"]),
      execute: async (input, context) =>
        content(
          await engine.toolBlock(input as never, {
            sessionID: String(context.sessionID),
            agent: String(context.agent),
          }),
        ),
    })

    editor.add({
      name: "openkaban_comment",
      description: "Append a short note to a task and the activity log without changing its status.",
      input: object({ id: string, text: string }, ["text"]),
      execute: async (input, context) =>
        content(
          await engine.toolComment(input as never, {
            sessionID: String(context.sessionID),
            agent: String(context.agent),
          }),
        ),
    })
  })
}

export type { Priority, Status }
