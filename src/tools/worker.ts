import type { Plugin } from "@opencode/plugin"
import type { KabanManagerApi } from "../engine/manager-types"
import type { AskInput, BlockInput, DoneInput, NoteInput, ProgressInput } from "./schemas"
import { askInput, blockInput, doneInput, noteInput, progressInput } from "./schemas"
import { content, errorContent } from "./response"
import type { ToolResponse } from "./response"

/**
 * The four worker tools. The manager resolves the leased task from the calling
 * session; no tool accepts an identity argument.
 */

const HINTS = {
  kaban_note: "kaban_note only applies to the task leased to this session.",
  kaban_progress: "kaban_progress only applies to the task leased to this session.",
  kaban_done: "Fix the reported issue and call kaban_done again; use kaban_ask or kaban_block if blocked.",
  kaban_ask: "Ask exactly one question and stop; the lead answers with kaban_answer.",
  kaban_block: "Report the blocker and stop; the lead must resolve it before the task resumes.",
} as const

type HintKey = keyof typeof HINTS
type ActionCall = (sessionID: string) => Promise<{ ok: boolean; text: string }>

const sessionOf = (context: unknown): string | undefined => {
  const sessionID = (context as { sessionID?: unknown } | undefined)?.sessionID
  return typeof sessionID === "string" && sessionID.length > 0 ? sessionID : undefined
}

const cleanMessage = (error: unknown): string => {
  let text: string
  if (error instanceof Error) text = error.message
  else if (typeof error === "string") text = error
  else {
    try {
      text = JSON.stringify(error) ?? String(error)
    } catch {
      text = String(error)
    }
  }
  const clean = text.replace(/^error:\s*/i, "").replace(/\s+/g, " ").trim()
  return clean.length > 800 ? clean.slice(0, 797) + "..." : clean || "unknown error"
}

const nextStep = (message: string, hint: string): string =>
  /\b(role|worker|lease|leaseholder)\b/i.test(message)
    ? hint + " Worker tools run only in a session that holds a task lease."
    : hint

const failure = (tool: string, error: unknown, hint: string): ToolResponse => {
  const message = cleanMessage(error)
  const response = errorContent(tool + " (worker tool): " + message, nextStep(message, hint))
  // The host tool result has no isError flag, so the text must carry the failure.
  return { ...response, content: response.content.replace(/^error:\s*/, "ERROR: ") }
}

async function runAction(
  tool: HintKey,
  context: unknown,
  call: ActionCall,
): Promise<ToolResponse> {
  const sessionID = sessionOf(context)
  if (!sessionID) return failure(tool, "missing session id in tool context", HINTS[tool])
  try {
    const result = await call(sessionID)
    if (!result.ok) return failure(tool, result.text || "the board rejected the change", HINTS[tool])
    return content(result.text)
  } catch (error) {
    return failure(tool, error, HINTS[tool])
  }
}

export async function registerWorkerTools(
  ctx: Plugin.Context,
  manager: KabanManagerApi,
): Promise<unknown> {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "kaban_note",
      description:
        "Append a short progress note to the task leased to this worker. Set finding=true only for a reusable discovery the lead may share with other workers.",
      input: noteInput,
      execute: async (input, context) =>
        runAction("kaban_note", context, (sessionID) =>
          manager.note(sessionID, input as NoteInput),
        ),
    })

    editor.add({
      name: "kaban_progress",
      description:
        "Replace the live progress summary for the task leased to this worker. Call it after starting and at milestones so the lead and board show what is happening now.",
      input: progressInput,
      execute: async (input, context) =>
        runAction("kaban_progress", context, (sessionID) =>
          manager.progress(sessionID, input as ProgressInput),
        ),
    })

    editor.add({
      name: "kaban_done",
      description:
        "Finish the task leased to this worker with a compact result. This is terminal: send exactly one of kaban_done, kaban_ask, or kaban_block.",
      input: doneInput,
      execute: async (input, context) =>
        runAction("kaban_done", context, (sessionID) =>
          manager.done(sessionID, input as DoneInput),
        ),
    })

    editor.add({
      name: "kaban_ask",
      description:
        "Ask the lead for a decision and pause the task. This is terminal for this attempt; give 2-5 options and a recommendation when possible.",
      input: askInput,
      execute: async (input, context) =>
        runAction("kaban_ask", context, (sessionID) => manager.ask(sessionID, input as AskInput)),
    })

    editor.add({
      name: "kaban_block",
      description:
        "Report a blocker and pause the task. This is terminal for this attempt; use kaban_ask when you need a decision rather than an external dependency.",
      input: blockInput,
      execute: async (input, context) =>
        runAction("kaban_block", context, (sessionID) =>
          manager.block(sessionID, input as BlockInput),
        ),
    })
  })
}
