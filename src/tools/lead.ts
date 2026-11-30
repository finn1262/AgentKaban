import type { Plugin } from "@opencode/plugin"
import type { KabanManagerApi } from "../engine/manager-types"
import type {
  AgentsInput,
  AmendInput,
  AnswerInput,
  AwaitInput,
  CancelInput,
  DelegateInput,
  GetInput,
  HaltInput,
  MessageInput,
  RetryInput,
  StatusInput,
} from "./schemas"
import {
  agentsInput,
  amendInput,
  answerInput,
  awaitInput,
  cancelInput,
  delegateInput,
  getInput,
  haltInput,
  messageInput,
  retryInput,
  statusInput,
} from "./schemas"
import { content, errorContent } from "./response"
import type { ToolResponse } from "./response"

/**
 * The ten lead tools. Identity is always the calling session; the manager owns
 * role checks, board lookup and the final response text.
 */

const HINTS = {
  kaban_delegate: "Send 1-20 tasks with title, description and goal; use aliases and depends_on for the DAG.",
  kaban_agents: "Call kaban_agents without hidden agents first; use the returned id or name when delegating.",
  kaban_await: "Use kaban_status to inspect the board instead of polling.",
  kaban_status: "Confirm this session owns an active board, then retry.",
  kaban_get: "Call kaban_status to find a valid task id.",
  kaban_answer: "Read the waiting question with kaban_get and answer it exactly once.",
  kaban_amend: "Only not-started or waiting-lead tasks accept structural edits; use kaban_answer or kaban_cancel otherwise.",
  kaban_message: "kaban_message only reaches a running worker; use kaban_answer for a waiting task.",
  kaban_retry: "Inspect the task with kaban_get before retrying.",
  kaban_cancel: "Call kaban_status to confirm the task id.",
  kaban_halt: "Call kaban_status to inspect the paused board.",
} as const

type HintKey = keyof typeof HINTS
type ActionCall = (sessionID: string) => Promise<{ ok: boolean; text: string }>
type TextCall = (sessionID: string) => Promise<{ text: string }>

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
  /\b(role|lead)\b/i.test(message)
    ? hint + " Lead tools run only in the lead session that owns the board."
    : hint

const failure = (tool: string, error: unknown, hint: string): ToolResponse => {
  const message = cleanMessage(error)
  const response = errorContent(tool + " (lead tool): " + message, nextStep(message, hint))
  // The host tool result has no isError flag, so the text must carry the failure.
  return { ...response, content: response.content.replace(/^error:\s*/, "ERROR: ") }
}

async function run(
  tool: HintKey,
  context: unknown,
  call: TextCall,
): Promise<ToolResponse> {
  const sessionID = sessionOf(context)
  if (!sessionID) return failure(tool, "missing session id in tool context", HINTS[tool])
  try {
    return content((await call(sessionID)).text)
  } catch (error) {
    return failure(tool, error, HINTS[tool])
  }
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

export async function registerLeadTools(
  ctx: Plugin.Context,
  manager: KabanManagerApi,
): Promise<unknown> {
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "kaban_delegate",
      description:
        "Create this lead's batch of tasks, one call per delegation wave. Send the whole DAG with aliases and depends_on; the engine dispatches runnable tasks.",
      input: delegateInput,
      execute: async (input, context) =>
        run("kaban_delegate", context, (sessionID) =>
          manager.delegate(sessionID, input as DelegateInput),
        ),
    })

    editor.add({
      name: "kaban_agents",
      description:
        "List the project's available agents with id, name, mode, model and description. Use it before delegating when the choice of sub-agent matters.",
      input: agentsInput,
      execute: async (input, context) =>
        run("kaban_agents", context, (sessionID) =>
          manager.agents(sessionID, input as AgentsInput),
        ),
    })

    editor.add({
      name: "kaban_await",
      description:
        "Wait for delegated tasks to finish, fail, or need the lead. Prefer kaban_await over polling kaban_status, and ask for digests when you only need outcomes.",
      input: awaitInput,
      execute: async (input, context) =>
        run("kaban_await", context, (sessionID) => manager.await(sessionID, input as AwaitInput)),
    })

    editor.add({
      name: "kaban_status",
      description:
        "Inspect the board with compact task rows, counts, and waiting questions. Use it to plan or diagnose, not to wait for running work.",
      input: statusInput,
      execute: async (input, context) =>
        run("kaban_status", context, (sessionID) =>
          manager.status(sessionID, input as StatusInput),
        ),
    })

    editor.add({
      name: "kaban_get",
      description:
        "Read one task's full result, question, verification, brief, or log tail. Use kaban_await for digests and this tool only when you need the detail.",
      input: getInput,
      execute: async (input, context) =>
        run("kaban_get", context, (sessionID) => manager.get(sessionID, input as GetInput)),
    })

    editor.add({
      name: "kaban_answer",
      description:
        "Answer a waiting worker so the task can resume, optionally amending it first. Read the question with kaban_get before answering.",
      input: answerInput,
      execute: async (input, context) =>
        runAction("kaban_answer", context, (sessionID) =>
          manager.answer(sessionID, input as AnswerInput),
        ),
    })

    editor.add({
      name: "kaban_amend",
      description:
        "Change a task that has not started or is waiting for the lead. Running tasks reject structural edits, so answer or cancel them instead.",
      input: amendInput,
      execute: async (input, context) =>
        runAction("kaban_amend", context, (sessionID) =>
          manager.amend(sessionID, input as AmendInput),
        ),
    })

    editor.add({
      name: "kaban_message",
      description:
        "Send a short steering note to the worker running a task. This does not change the task; use kaban_answer or kaban_amend for changes.",
      input: messageInput,
      execute: async (input, context) =>
        runAction("kaban_message", context, (sessionID) =>
          manager.message(sessionID, input as MessageInput),
        ),
    })

    editor.add({
      name: "kaban_retry",
      description:
        "Requeue a failed, cancelled, or waiting task with optional feedback and a fresh session. Inspect the task with kaban_get first so the retry is specific.",
      input: retryInput,
      execute: async (input, context) =>
        runAction("kaban_retry", context, (sessionID) =>
          manager.retry(sessionID, input as RetryInput),
        ),
    })

    editor.add({
      name: "kaban_cancel",
      description:
        "Cancel a task that should not run. Set cascade=true to also cancel its unfinished dependents.",
      input: cancelInput,
      execute: async (input, context) =>
        runAction("kaban_cancel", context, (sessionID) =>
          manager.cancel(sessionID, input as CancelInput),
        ),
    })

    editor.add({
      name: "kaban_halt",
      description:
        "Pause the whole board when dispatch must stop for intervention. Running workers are not interrupted and their results are kept unless keep_results is false.",
      input: haltInput,
      execute: async (input, context) =>
        runAction("kaban_halt", context, (sessionID) => manager.halt(sessionID, input as HaltInput)),
    })
  })
}
