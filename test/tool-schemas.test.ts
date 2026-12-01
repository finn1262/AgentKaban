import { describe, expect, it } from "vitest"
import { STATUSES } from "../src/core/types"
import {
  TOOL_NAMES,
  LEAD_TOOL_NAMES,
  WORKER_TOOL_NAMES,
  toolSchemas,
  delegateInput,
  awaitInput,
  statusInput,
  getInput,
  answerInput,
  amendInput,
  messageInput,
  retryInput,
  cancelInput,
  haltInput,
  agentsInput,
  noteInput,
  progressInput,
  doneInput,
  askInput,
  blockInput,
} from "../src/tools/schemas"
import type { DelegateInput, DoneInput } from "../src/tools/schemas"

type Dict = Record<string, any>

const asDict = (value: unknown): Dict => value as Dict
const required = (value: unknown): string[] => asDict(value).required ?? []
const props = (value: unknown): Record<string, Dict> => asDict(value).properties ?? {}
const keys = (value: unknown): string[] => Object.keys(props(value)).sort()

function walkObjects(node: unknown, path: string, missing: string[]): void {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    node.forEach((child, index) => walkObjects(child, path + "[" + index + "]", missing))
    return
  }
  const value = node as Dict
  if (value.type === "object" && value.properties) {
    if (value.additionalProperties !== false) missing.push(path)
    for (const [key, child] of Object.entries(value.properties)) walkObjects(child, path + "." + key, missing)
  }
  if (value.items) walkObjects(value.items, path + ".items", missing)
  if (Array.isArray(value.anyOf)) {
    value.anyOf.forEach((child, index) => walkObjects(child, path + ".anyOf[" + index + "]", missing))
  }
}

const namedSchemas = [
  ["delegate", delegateInput],
  ["await", awaitInput],
  ["status", statusInput],
  ["get", getInput],
  ["answer", answerInput],
  ["amend", amendInput],
  ["message", messageInput],
  ["retry", retryInput],
  ["cancel", cancelInput],
  ["halt", haltInput],
  ["agents", agentsInput],
  ["note", noteInput],
  ["progress", progressInput],
  ["done", doneInput],
  ["ask", askInput],
  ["block", blockInput],
] as const

describe("tool names", () => {
  it("exports all sixteen tool names in lead/worker groups", () => {
    expect([...LEAD_TOOL_NAMES]).toEqual([
      "kaban_delegate",
      "kaban_agents",
      "kaban_await",
      "kaban_status",
      "kaban_get",
      "kaban_answer",
      "kaban_amend",
      "kaban_message",
      "kaban_retry",
      "kaban_cancel",
      "kaban_halt",
    ])
    expect([...WORKER_TOOL_NAMES]).toEqual(["kaban_note", "kaban_progress", "kaban_done", "kaban_ask", "kaban_block"])
    expect([...TOOL_NAMES]).toHaveLength(16)
  })

  it("maps every tool name to its schema", () => {
    expect(Object.keys(toolSchemas).sort()).toEqual([...TOOL_NAMES].sort())
    for (const name of TOOL_NAMES) expect(toolSchemas[name]).toBeDefined()
  })
})

describe("schema structure", () => {
  it("is an object schema with additionalProperties false at every object node", () => {
    for (const [name, value] of namedSchemas) {
      const missing: string[] = []
      walkObjects(value, name, missing)
      expect(missing, name + " allows unknown keys").toEqual([])
      expect(asDict(value).type, name).toBe("object")
      expect(asDict(value).additionalProperties, name).toBe(false)
    }
  })

  it("round-trips through JSON without losing anything", () => {
    for (const [name, value] of namedSchemas) {
      expect(JSON.parse(JSON.stringify(value)), name).toEqual(value)
    }
  })
})

describe("kaban_delegate", () => {
  it("requires one to twenty tasks with a title and goal", () => {
    const root = asDict(delegateInput)
    expect(required(root)).toEqual(["tasks"])
    const tasks = props(root).tasks
    expect(tasks.type).toBe("array")
    expect(tasks.minItems).toBe(1)
    expect(tasks.maxItems).toBe(20)
    expect(required(tasks.items).sort()).toEqual(["goal", "title"])
    expect(asDict(tasks.items).additionalProperties).toBe(false)
  })

  it("carries presets, enums, budgets and review gates", () => {
    const root = asDict(delegateInput)
    expect(props(root).preset.enum).toEqual(["strict", "balanced", "autonomous"])
    const task = asDict(props(root).tasks.items)
    const fields = props(task)
    expect(fields.model_tier.enum).toEqual(["fast", "standard", "deep"])
    expect(fields.isolation.enum).toEqual(["shared", "worktree"])
    expect(fields.autonomy.enum).toEqual(["assume", "ask"])
    expect(fields.risk.enum).toEqual(["normal", "high"])
    expect(fields.priority.type).toBe("integer")
    expect(fields.priority.enum).toEqual([0, 1, 2, 3])
    expect(fields.priority.minimum).toBe(0)
    expect(fields.priority.maximum).toBe(3)
    expect(fields.description.type).toBe("string")
    expect(fields.description.minLength).toBe(1)
    expect(fields.description.maxLength).toBe(500)
    expect(fields.goal.maxLength).toBe(20000)
    expect(required(asDict(props(root).tasks.items)).sort()).toEqual(["goal", "title"])
    expect(fields.alias.pattern).toBe("^[A-Za-z0-9_-]{1,32}$")
    expect(fields.budget.properties.max_turns.type).toBe("integer")
    expect(fields.budget.properties.max_minutes.type).toBe("number")
    expect(fields.accept.items.properties.kind.enum).toEqual(["command", "file_exists", "assert"])
    expect(required(fields.accept.items)).toEqual(["kind", "spec"])
    expect(fields.review.anyOf[0].enum).toEqual(["none", "verify"])
    expect(required(fields.review.anyOf[1])).toEqual(["agent"])
    expect(fields.review.anyOf[1].additionalProperties).toBe(false)
    expect(fields.touches.additionalProperties).toBe(false)
    expect(fields.touches.properties.read.type).toBe("array")
    expect(fields.touches.properties.write.type).toBe("array")
  })

  it("accepts a representative typed draft", () => {
    const input: DelegateInput = {
      preset: "balanced",
      share_findings: true,
      idempotency_key: "batch-1",
      tasks: [
        {
          title: "Add response helpers",
          description: "Add capText, paginate and table helpers.",
          goal: "Cap tool output and add cursors.",
          alias: "response",
          context_refs: ["src/tools/response.ts"],
          accept: [{ kind: "command", spec: "npm test" }],
          touches: { write: ["src/tools/**"] },
          model_tier: "fast",
          isolation: "worktree",
          autonomy: "assume",
          assume_policy: "Prefer the existing helper style.",
          priority: 1,
          budget: { max_tokens: 20000, max_minutes: 10 },
          review: "verify",
          risk: "normal",
        },
      ],
    }
    expect(input.tasks[0].alias).toBe("response")
  })
})

describe("kaban_agents", () => {
  it("lists agents with an optional include_hidden flag and no idempotency key", () => {
    const root = asDict(agentsInput)
    expect(root.type).toBe("object")
    expect(root.required ?? []).toEqual([])
    expect(keys(root)).toEqual(["include_hidden"])
    expect(props(root).include_hidden.type).toBe("boolean")
    expect(props(root).idempotency_key).toBeUndefined()
  })
})

describe("read-only inputs", () => {
  it("await requires wait_for and bounds the timeout", () => {
    const root = asDict(awaitInput)
    expect(required(root)).toEqual(["wait_for"])
    expect(props(root).wait_for.enum).toEqual(["any", "all"])
    expect(props(root).timeout_s.type).toBe("integer")
    expect(props(root).timeout_s.minimum).toBe(1)
    expect(props(root).timeout_s.maximum).toBe(900)
    expect(props(root).include.enum).toEqual(["digests", "status"])
    expect(props(root).tasks.items.type).toBe("string")
  })

  it("status exposes status filters, limits and cursors", () => {
    const root = asDict(statusInput)
    expect(props(root).statuses.items.enum).toEqual([...STATUSES])
    expect(props(root).limit.minimum).toBe(1)
    expect(props(root).limit.maximum).toBe(100)
    expect(props(root).cursor.type).toBe("integer")
    expect(props(root).verbose.type).toBe("boolean")
  })

  it("get requires a task and enumerates sections", () => {
    const root = asDict(getInput)
    expect(required(root)).toEqual(["task"])
    expect(props(root).fields.items.enum).toEqual(["result", "question", "progress", "log_tail", "verification", "brief"])
    expect(props(root).cursor.type).toBe("integer")
  })

  it("read-only schemas have no idempotency key", () => {
    for (const value of [awaitInput, statusInput, getInput, agentsInput]) {
      expect(props(value).idempotency_key).toBeUndefined()
    }
  })
})

describe("lead mutations", () => {
  it("answer requires task and answer, with a narrow amend object", () => {
    const root = asDict(answerInput)
    expect(required(root)).toEqual(["task", "answer"])
    expect(props(root).answer.minLength).toBe(1)
    expect(props(root).answer.maxLength).toBe(20000)
    expect(props(root).amend.properties.goal.maxLength).toBe(20000)
    expect(keys(props(root).amend)).toEqual(["accept", "budget", "goal", "touches"])
    expect(props(root).idempotency_key.type).toBe("string")
  })

  it("amend requires a patch and restricts it to policy-allowed fields", () => {
    const root = asDict(amendInput)
    expect(required(root)).toEqual(["task", "patch"])
    expect(keys(props(root).patch)).toEqual([
      "accept",
      "agent",
      "assume_policy",
      "budget",
      "context_refs",
      "depends_on",
      "description",
      "goal",
      "priority",
      "review",
      "title",
      "touches",
    ])
    expect(props(root).patch.properties.description.maxLength).toBe(500)
    expect(props(root).patch.properties.goal.maxLength).toBe(20000)
  })

  it("message caps text at 2000 characters", () => {
    const root = asDict(messageInput)
    expect(required(root)).toEqual(["task", "text"])
    expect(props(root).text.maxLength).toBe(2000)
  })

  it("retry takes optional feedback, changes and a session to continue", () => {
    const root = asDict(retryInput)
    expect(required(root)).toEqual(["task"])
    expect(props(root).note.type).toBe("string")
    expect(props(root).note.maxLength).toBe(2000)
    expect(props(root).changes.items.type).toBe("string")
    expect(props(root).continue_in.type).toBe("string")
  })

  it("cancel makes cascade a boolean", () => {
    const root = asDict(cancelInput)
    expect(required(root)).toEqual(["task"])
    expect(props(root).cascade.type).toBe("boolean")
  })

  it("halt pauses the board and only accepts a reason plus replay key", () => {
    const root = asDict(haltInput)
    expect(root.required).toBeUndefined()
    expect(keys(root)).toEqual(["idempotency_key", "reason"])
    expect(props(root).reason.maxLength).toBe(4000)
    expect(props(root).idempotency_key.type).toBe("string")
  })
})

describe("worker mutations", () => {
  it("note caps text and flags findings", () => {
    const root = asDict(noteInput)
    expect(required(root)).toEqual(["text"])
    expect(props(root).text.type).toBe("string")
    expect(props(root).text.maxLength).toBe(4000)
    expect(props(root).finding.type).toBe("boolean")
    expect(props(root).idempotency_key.type).toBe("string")
  })

  it("progress requires a summary and bounds step and percent", () => {
    const root = asDict(progressInput)
    expect(required(root)).toEqual(["summary"])
    expect(props(root).summary.type).toBe("string")
    expect(props(root).summary.minLength).toBe(1)
    expect(props(root).step.type).toBe("string")
    expect(props(root).step.minLength).toBe(1)
    expect(props(root).percent.type).toBe("integer")
    expect(props(root).percent.minimum).toBe(0)
    expect(props(root).percent.maximum).toBe(100)
    expect(props(root).idempotency_key.type).toBe("string")
    expect(root.additionalProperties).toBe(false)
  })

  it("done requires a complete result", () => {
    const root = asDict(doneInput)
    expect(required(root)).toEqual(["result"])
    const result = props(root).result
    expect(required(result).sort()).toEqual([
      "artifacts",
      "assumptions",
      "changes",
      "digest",
      "followups",
      "summary",
      "verification",
    ])
    expect(result.properties.changes.items.properties.op.enum).toEqual(["add", "mod", "del"])
    expect(required(result.properties.changes.items).sort()).toEqual(["op", "path"])
    expect(required(result.properties.verification.items).sort()).toEqual(["check", "ok"])
    expect(result.properties.verification.items.properties.ok.type).toBe("boolean")
    expect(required(result.properties.followups.items).sort()).toEqual(["title", "why"])

    expect(result.properties.digest.maxLength).toBe(4000)
    expect(result.properties.summary.maxLength).toBe(4000)
    expect(result.properties.changes.maxItems).toBe(500)
    expect(result.properties.changes.items.properties.path.maxLength).toBe(1000)
    expect(result.properties.artifacts.maxItems).toBe(500)
    expect(result.properties.artifacts.items.maxLength).toBe(1000)
    expect(result.properties.verification.maxItems).toBe(100)
    expect(result.properties.verification.items.properties.check.maxLength).toBe(4000)
    expect(result.properties.verification.items.properties.output_ref.maxLength).toBe(1000)
    expect(result.properties.assumptions.maxItems).toBe(50)
    expect(result.properties.assumptions.items.maxLength).toBe(4000)
    expect(result.properties.followups.maxItems).toBe(50)
    expect(result.properties.followups.items.properties.title.maxLength).toBe(4000)
    expect(result.properties.followups.items.properties.why.maxLength).toBe(4000)
  })

  it("accepts a representative typed result", () => {
    const input: DoneInput = {
      idempotency_key: "done-1",
      result: {
        digest: "Added response helpers and tests.",
        summary: "Implemented capText, paginate and table.",
        changes: [{ path: "src/tools/response.ts", op: "add" }],
        artifacts: ["artifacts/report.md"],
        verification: [{ check: "npm test", ok: true }],
        assumptions: [],
        followups: [{ title: "Add integration tests", why: "Wire helpers into tools." }],
      },
    }
    expect(input.result.changes[0].op).toBe("add")
  })

  it("ask bounds options to two through five and caps its text", () => {
    const root = asDict(askInput)
    expect(required(root)).toEqual(["question"])
    expect(props(root).question.maxLength).toBe(4000)
    expect(props(root).options.minItems).toBe(2)
    expect(props(root).options.maxItems).toBe(5)
    expect(props(root).options.items.maxLength).toBe(4000)
    expect(props(root).recommended.type).toBe("string")
    expect(props(root).recommended.maxLength).toBe(4000)
  })

  it("block requires a reason and caps evidence without a dead dependency option", () => {
    const root = asDict(blockInput)
    expect(required(root)).toEqual(["reason"])
    expect(props(root).reason.maxLength).toBe(4000)
    expect(props(root).evidence.type).toBe("string")
    expect(props(root).evidence.maxLength).toBe(4000)
    expect(props(root).depends_on).toBeUndefined()
  })
})

describe("idempotency", () => {
  it("every mutating schema accepts an idempotency key", () => {
    const mutating = [
      delegateInput,
      answerInput,
      amendInput,
      messageInput,
      retryInput,
      cancelInput,
      haltInput,
      noteInput,
      progressInput,
      doneInput,
      askInput,
      blockInput,
    ]
    for (const value of mutating) {
      const key = props(value).idempotency_key
      expect(key).toBeDefined()
      expect(key.type).toBe("string")
      expect(key.minLength).toBe(1)
    }
  })
})
