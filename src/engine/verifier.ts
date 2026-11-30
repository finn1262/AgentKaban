import { spawn } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import { confinePath } from "../core/paths"
import type { CommandResult, VerifierRunner } from "../core/ports"
import type { Check, Task, VerificationState } from "../core/types"

/** Hard cap on captured child output (stdout + stderr combined). */
export const VERIFY_OUTPUT_CAP = 16 * 1024

/** Exit code reported when a check is killed by the timeout. */
export const VERIFY_TIMEOUT_EXIT = 124

const TIMEOUT_KILL_GRACE_MS = 2_000
const MAX_LABEL = 120
const MAX_NEEDLE = 200

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max) + "..."
}

/**
 * Runs acceptance commands through a shell in the workspace. Output is capped and a
 * timeout kills the whole process tree so a stuck worker command cannot hang the engine.
 */
export function NodeVerifierRunner(): VerifierRunner {
  return {
    run(input) {
      return new Promise<CommandResult>((resolve) => {
        const child = spawn(input.command, [], {
          cwd: input.cwd,
          shell: true,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
        let output = ""
        let bytes = 0
        let timedOut = false
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        let fallback: ReturnType<typeof setTimeout> | undefined

        const append = (chunk: Buffer | string) => {
          if (bytes >= VERIFY_OUTPUT_CAP) return
          const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk
          const take = data.subarray(0, VERIFY_OUTPUT_CAP - bytes)
          output += take.toString("utf8")
          bytes += take.length
        }

        const finish = (code: number) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          if (fallback) clearTimeout(fallback)
          resolve({ code, output, timedOut })
        }

        const killTree = () => {
          const pid = child.pid
          if (process.platform === "win32" && pid !== undefined) {
            try {
              const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
                windowsHide: true,
                stdio: "ignore",
              })
              killer.on("error", () => {
                child.kill()
              })
            } catch {
              child.kill()
            }
            return
          }
          child.kill("SIGKILL")
        }

        child.stdout?.on("data", append)
        child.stderr?.on("data", append)
        child.on("error", (error) => {
          append((output ? "\n" : "") + messageOf(error))
          finish(1)
        })
        child.on("close", (code, signal) => {
          if (timedOut) {
            finish(VERIFY_TIMEOUT_EXIT)
            return
          }
          if (code === null) {
            finish(signal ? 1 : 0)
            return
          }
          finish(code)
        })

        const limit = Number(input.timeout_ms)
        if (Number.isFinite(limit) && limit > 0) {
          timer = setTimeout(() => {
            timedOut = true
            killTree()
            fallback = setTimeout(() => finish(VERIFY_TIMEOUT_EXIT), TIMEOUT_KILL_GRACE_MS)
          }, limit)
        }
      })
    },
  }
}

export function createVerifierRunner(): VerifierRunner {
  return NodeVerifierRunner()
}

interface CheckOutcome {
  ok: boolean
  output?: string
}

async function runCheck(
  check: Check,
  workspace: string,
  runner: VerifierRunner,
  timeout_ms: number,
): Promise<CheckOutcome> {
  switch (check.kind) {
    case "command": {
      const result = await runner.run({ command: check.spec, cwd: workspace, timeout_ms })
      if (!result.timedOut && result.code === 0) return { ok: true }
      const reason = result.timedOut ? "timed out after " + timeout_ms + "ms" : "exit code " + result.code
      return {
        ok: false,
        output: "check command failed (" + reason + ")\n$ " + check.spec + "\n" + clip(result.output, VERIFY_OUTPUT_CAP),
      }
    }
    case "file_exists": {
      const target = confinePath(workspace, check.spec)
      const info = await stat(target)
      return { ok: true, output: info.isDirectory() ? "directory" : "file" }
    }
    case "assert": {
      const separator = check.spec.indexOf("::")
      if (separator === -1) {
        return { ok: false, output: "check assert needs \"path::substring\": " + check.spec }
      }
      const rawPath = check.spec.slice(0, separator)
      const needle = check.spec.slice(separator + 2)
      if (!rawPath) {
        return { ok: false, output: "check assert has an empty path: " + check.spec }
      }
      const target = confinePath(workspace, rawPath)
      const content = await readFile(target, "utf8")
      if (content.includes(needle)) return { ok: true }
      return {
        ok: false,
        output: "check assert failed: " + rawPath + " does not contain " + JSON.stringify(clip(needle, MAX_NEEDLE)),
      }
    }
    default: {
      const kind = (check as { kind?: unknown }).kind
      return { ok: false, output: "unknown check kind: " + String(kind) }
    }
  }
}

/**
 * Runs the task's acceptance checks in order. Every failure writes its diagnostic through
 * writeOutput and records the returned artifact ref. An empty accept list passes.
 */
export async function verifyTask(input: {
  task: Task
  workspace: string
  runner: VerifierRunner
  timeout_ms: number
  writeOutput(text: string): Promise<string>
}): Promise<VerificationState> {
  const checks: VerificationState["checks"] = []
  for (const check of input.task.accept) {
    let outcome: CheckOutcome
    try {
      outcome = await runCheck(check, input.workspace, input.runner, input.timeout_ms)
    } catch (error) {
      outcome = {
        ok: false,
        output: "check " + check.kind + " errored: " + messageOf(error) + "\n" + check.spec,
      }
    }
    const entry: VerificationState["checks"][number] = {
      check: check.kind + ": " + check.spec,
      ok: outcome.ok,
    }
    if (!outcome.ok) {
      entry.output_ref = await input.writeOutput(outcome.output ?? entry.check)
    }
    checks.push(entry)
  }
  return {
    attempted: 1,
    passed: checks.every((check) => check.ok),
    checks,
    last_run_at: Date.now(),
  }
}

/**
 * One compact line for notices and the task drawer.
 * Pass: "VERIFY pass 3/3". Fail: "VERIFY fail 2/3: <check> (artifact <ref>); ...".
 */
export function formatVerification(state: VerificationState): string {
  const total = state.checks.length
  const passed = state.checks.filter((check) => check.ok).length
  if (state.passed) return "VERIFY pass " + passed + "/" + total
  const failed = state.checks.filter((check) => !check.ok)
  if (!failed.length) return "VERIFY fail " + passed + "/" + total
  const details = failed.map((check) => {
    const label = clip(check.check.replace(/\s+/g, " ").trim(), MAX_LABEL) || "check"
    return check.output_ref ? label + " (artifact " + check.output_ref + ")" : label
  })
  return "VERIFY fail " + passed + "/" + total + ": " + details.join("; ")
}
