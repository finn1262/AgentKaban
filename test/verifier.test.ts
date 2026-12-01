import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { CommandResult, VerifierRunner } from "../src/core/ports"
import type { Check, Task } from "../src/core/types"
import {
  createVerifierRunner,
  formatVerification,
  NodeVerifierRunner,
  verifyTask,
} from "../src/engine/verifier"

const runner = NodeVerifierRunner()

function makeTask(accept: Check[]): Task {
  return {
    id: "T-1",
    title: "verification target",
    goal: "prove the verifier works",
    context_refs: [],
    accept,
    depends_on: [],
    touches: { read: [], write: [] },
    agent: "build",
    isolation: "shared",
    autonomy: "assume",
    priority: 1,
    budget: {},
    review: "verify",
    risk: "normal",
    status: "running",
    attempt: 1,
    created_at: 1,
    updated_at: 1,
    version: 1,
  }
}

function recorder() {
  const outputs: string[] = []
  return {
    outputs,
    writeOutput: async (text: string) => {
      outputs.push(text)
      return "artifacts/T-1/verify-" + outputs.length + ".log"
    },
  }
}

function fakeRunner(
  result: CommandResult | ((command: string) => CommandResult),
): { calls: { command: string; cwd: string; timeout_ms: number }[]; runner: VerifierRunner } {
  const calls: { command: string; cwd: string; timeout_ms: number }[] = []
  return {
    calls,
    runner: {
      run: async (input) => {
        calls.push(input)
        return typeof result === "function" ? result(input.command) : result
      },
    },
  }
}

let workspace = ""

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "agentkaban-verifier-"))
})

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true })
})

describe("NodeVerifierRunner", () => {
  it("captures stdout, stderr and the exit code", async () => {
    const result = await runner.run({
      command: 'node -e "console.log(\'out\'); console.error(\'err\'); process.exit(7)"',
      cwd: workspace,
      timeout_ms: 10_000,
    })
    expect(result.code).toBe(7)
    expect(result.timedOut).toBe(false)
    expect(result.output).toContain("out")
    expect(result.output).toContain("err")
  })

  it("runs the command inside the requested cwd", async () => {
    await writeFile(join(workspace, "note.txt"), "from-cwd", "utf8")
    const result = await runner.run({
      command: 'node -e "process.stdout.write(require(\'fs\').readFileSync(\'note.txt\', \'utf8\'))"',
      cwd: workspace,
      timeout_ms: 10_000,
    })
    expect(result.code).toBe(0)
    expect(result.output).toBe("from-cwd")
  })

  it("caps captured output at 16 KiB", async () => {
    const result = await runner.run({
      command: 'node -e "process.stdout.write(\'x\'.repeat(20000))"',
      cwd: workspace,
      timeout_ms: 10_000,
    })
    expect(result.code).toBe(0)
    expect(result.output.length).toBeLessThanOrEqual(16 * 1024)
    expect(result.output).toContain("x")
  })

  it("kills a command that exceeds the timeout", async () => {
    const started = Date.now()
    const result = await runner.run({
      command: 'node -e "setTimeout(function () {}, 10000)"',
      cwd: workspace,
      timeout_ms: 300,
    })
    expect(result.timedOut).toBe(true)
    expect(result.code).toBe(124)
    expect(Date.now() - started).toBeLessThan(8_000)
  })

  it("returns a usable runner through createVerifierRunner", async () => {
    const created = createVerifierRunner()
    const result = await created.run({
      command: 'node -e "process.exit(0)"',
      cwd: workspace,
      timeout_ms: 10_000,
    })
    expect(result).toEqual({ code: 0, output: "", timedOut: false })
  })
})

describe("verifyTask", () => {
  it("passes a command that exits 0 and stores no output", async () => {
    const sink = recorder()
    const state = await verifyTask({
      task: makeTask([{ kind: "command", spec: 'node -e "process.exit(0)"' }]),
      workspace,
      runner,
      timeout_ms: 10_000,
      writeOutput: sink.writeOutput,
    })
    expect(state.attempted).toBe(1)
    expect(state.passed).toBe(true)
    expect(state.checks).toEqual([{ check: 'command: node -e "process.exit(0)"', ok: true }])
    expect(state.last_run_at).toBeGreaterThan(0)
    expect(sink.outputs).toEqual([])
  })

  it("fails a command with a non-zero exit code and stores its output", async () => {
    const sink = recorder()
    const state = await verifyTask({
      task: makeTask([
        {
          kind: "command",
          spec: 'node -e "console.log(\'out\'); console.error(\'err\'); process.exit(3)"',
        },
      ]),
      workspace,
      runner,
      timeout_ms: 10_000,
      writeOutput: sink.writeOutput,
    })
    expect(state.passed).toBe(false)
    expect(state.checks[0].ok).toBe(false)
    expect(state.checks[0].output_ref).toBe("artifacts/T-1/verify-1.log")
    expect(sink.outputs).toHaveLength(1)
    expect(sink.outputs[0]).toContain("exit code 3")
    expect(sink.outputs[0]).toContain("out")
    expect(sink.outputs[0]).toContain("err")
  })

  it("fails a command that times out and stores the timeout diagnostic", async () => {
    const sink = recorder()
    const state = await verifyTask({
      task: makeTask([{ kind: "command", spec: 'node -e "setTimeout(function () {}, 10000)"' }]),
      workspace,
      runner,
      timeout_ms: 300,
      writeOutput: sink.writeOutput,
    })
    expect(state.passed).toBe(false)
    expect(state.checks[0].ok).toBe(false)
    expect(state.checks[0].output_ref).toBeDefined()
    expect(sink.outputs[0]).toContain("timed out after 300ms")
  })

  it("checks files and directories and rejects paths outside the workspace", async () => {
    await writeFile(join(workspace, "note.txt"), "hi", "utf8")
    await mkdir(join(workspace, "evidence"))
    const sink = recorder()
    const state = await verifyTask({
      task: makeTask([
        { kind: "file_exists", spec: "note.txt" },
        { kind: "file_exists", spec: "evidence" },
        { kind: "file_exists", spec: "missing.txt" },
        { kind: "file_exists", spec: join("..", "outside.txt") },
      ]),
      workspace,
      runner,
      timeout_ms: 10_000,
      writeOutput: sink.writeOutput,
    })
    expect(state.passed).toBe(false)
    expect(state.checks.map((check) => check.ok)).toEqual([true, true, false, false])
    expect(state.checks[2].output_ref).toBe("artifacts/T-1/verify-1.log")
    expect(state.checks[3].output_ref).toBe("artifacts/T-1/verify-2.log")
    expect(sink.outputs[0]).toContain("missing.txt")
    expect(sink.outputs[1]).toContain("escapes the project root")
  })

  it("asserts a literal substring after the first :: separator", async () => {
    await writeFile(join(workspace, "note.txt"), "hello world\nkey::value", "utf8")
    const sink = recorder()
    const state = await verifyTask({
      task: makeTask([
        { kind: "assert", spec: "note.txt::hello" },
        { kind: "assert", spec: "note.txt::key::value" },
        { kind: "assert", spec: "note.txt::absent" },
        { kind: "assert", spec: "note.txt" },
      ]),
      workspace,
      runner,
      timeout_ms: 10_000,
      writeOutput: sink.writeOutput,
    })
    expect(state.checks.map((check) => check.ok)).toEqual([true, true, false, false])
    expect(sink.outputs).toHaveLength(2)
    expect(sink.outputs[0]).toContain("absent")
    expect(sink.outputs[1]).toContain("path::substring")
  })

  it("fails an unknown check kind instead of throwing", async () => {
    const sink = recorder()
    const state = await verifyTask({
      task: makeTask([{ kind: "mystery", spec: "x" } as unknown as Check]),
      workspace,
      runner,
      timeout_ms: 10_000,
      writeOutput: sink.writeOutput,
    })
    expect(state.passed).toBe(false)
    expect(state.checks[0].ok).toBe(false)
    expect(sink.outputs[0]).toContain("unknown check kind: mystery")
  })

  it("passes an empty accept list", async () => {
    const sink = recorder()
    const state = await verifyTask({
      task: makeTask([]),
      workspace,
      runner,
      timeout_ms: 10_000,
      writeOutput: sink.writeOutput,
    })
    expect(state.attempted).toBe(1)
    expect(state.passed).toBe(true)
    expect(state.checks).toEqual([])
    expect(sink.outputs).toEqual([])
    expect(formatVerification(state)).toBe("VERIFY pass 0/0")
  })

  it("runs checks sequentially and keeps going after a failure", async () => {
    const fake = fakeRunner((command) => ({
      code: command === "pass" ? 0 : 1,
      output: "output of " + command,
      timedOut: false,
    }))
    const sink = recorder()
    const state = await verifyTask({
      task: makeTask([
        { kind: "command", spec: "fail" },
        { kind: "command", spec: "pass" },
        { kind: "command", spec: "fail-again" },
      ]),
      workspace,
      runner: fake.runner,
      timeout_ms: 5_000,
      writeOutput: sink.writeOutput,
    })
    expect(fake.calls.map((call) => call.command)).toEqual(["fail", "pass", "fail-again"])
    expect(fake.calls.every((call) => call.cwd === workspace)).toBe(true)
    expect(fake.calls.every((call) => call.timeout_ms === 5_000)).toBe(true)
    expect(state.checks.map((check) => check.ok)).toEqual([false, true, false])
    expect(sink.outputs).toHaveLength(2)
  })

  it("returns the artifact ref written for a failing command", async () => {
    const fake = fakeRunner({ code: 1, output: "boom", timedOut: false })
    const sink = recorder()
    const state = await verifyTask({
      task: makeTask([{ kind: "command", spec: "make test" }]),
      workspace,
      runner: fake.runner,
      timeout_ms: 2_000,
      writeOutput: sink.writeOutput,
    })
    expect(fake.calls).toEqual([{ command: "make test", cwd: workspace, timeout_ms: 2_000 }])
    expect(state.checks[0].output_ref).toBe("artifacts/T-1/verify-1.log")
    expect(sink.outputs[0]).toContain("boom")
    expect(sink.outputs[0]).toContain("make test")
  })
})

describe("formatVerification", () => {
  it("formats a passing state compactly", () => {
    const text = formatVerification({
      attempted: 1,
      passed: true,
      checks: [
        { check: "command: node -e pass", ok: true },
        { check: "file_exists: out.txt", ok: true },
        { check: "assert: out.txt::done", ok: true },
      ],
      last_run_at: 1,
    })
    expect(text).toBe("VERIFY pass 3/3")
  })

  it("formats failures with labels and artifacts", () => {
    const text = formatVerification({
      attempted: 1,
      passed: false,
      checks: [
        { check: 'command: node -e "pass"', ok: true },
        { check: "assert: note.txt::hello", ok: true },
        { check: "command: npm test", ok: false, output_ref: "artifacts/T-1/verify-1.log" },
      ],
      last_run_at: 1,
    })
    expect(text).toBe("VERIFY fail 2/3: command: npm test (artifact artifacts/T-1/verify-1.log)")
  })

  it("separates multiple failures", () => {
    const text = formatVerification({
      attempted: 1,
      passed: false,
      checks: [
        { check: "command: npm test", ok: false, output_ref: "a.log" },
        { check: "assert: x.txt::y", ok: false },
      ],
      last_run_at: 1,
    })
    expect(text).toBe("VERIFY fail 0/2: command: npm test (artifact a.log); assert: x.txt::y")
  })
})
