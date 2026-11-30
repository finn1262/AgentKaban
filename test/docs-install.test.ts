import { spawnSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const script = join(root, "scripts", "install.mjs")
const tmpRoot = join(root, "test", ".tmp")
const created: string[] = []

const run = (args: string[], cwd = root) =>
  spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, XDG_CONFIG_HOME: "" },
  })

const project = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpRoot, "docs-install-"))
  created.push(dir)
  return dir
}

const count = (text: string, value: string): number => text.split(value).length - 1

beforeAll(async () => {
  await mkdir(tmpRoot, { recursive: true })
})

afterAll(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("AgentKaban installer", () => {
  it("prints usage without touching a config", () => {
    const result = run(["--help"])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("--project")
    expect(result.stdout).toContain("--uninstall")
    expect(result.stdout).toContain("--no-build")
  })

  it("adds, deduplicates, and removes the checkout in a JSONC project config", async () => {
    const dir = await project()
    const other = join(dir, "other-plugin")
    const source =
      "{\n" +
      "  // keep this comment\n" +
      '  "plugins": [\n' +
      "    " + JSON.stringify(other) + " // existing plugin\n" +
      "  ],\n" +
      '  "theme": "system"\n' +
      "}\n"
    await writeFile(join(dir, "opencode.jsonc"), source, "utf8")

    const installed = run(["--project", dir, "--no-build"])
    expect(installed.status).toBe(0)

    const configPath = join(dir, "opencode.jsonc")
    let text = await readFile(configPath, "utf8")
    expect(text).toContain("// keep this comment")
    expect(text).toContain("// existing plugin")
    expect(text).toContain(JSON.stringify(other))
    expect(count(text, JSON.stringify(root))).toBe(1)

    const again = run(["--project=" + dir, "--no-build"])
    expect(again.status).toBe(0)
    text = await readFile(configPath, "utf8")
    expect(count(text, JSON.stringify(root))).toBe(1)

    const removed = run(["--project", dir, "--uninstall", "--no-build"])
    expect(removed.status).toBe(0)
    text = await readFile(configPath, "utf8")
    expect(text).not.toContain(JSON.stringify(root))
    expect(text).toContain(JSON.stringify(other))
    expect(text).toContain("// keep this comment")
  })

  it("creates opencode.json when the project has no config", async () => {
    const dir = await project()
    const result = run(["--project", dir, "--no-build"])
    expect(result.status).toBe(0)

    const text = await readFile(join(dir, "opencode.json"), "utf8")
    const json = JSON.parse(text) as { plugins: string[] }
    expect(json.plugins).toContain(root)
  })

  it("refuses a checkout whose package is not agentkaban", async () => {
    const dir = await project()
    await mkdir(join(dir, "scripts"), { recursive: true })
    await copyFile(script, join(dir, "scripts", "install.mjs"))
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "not-agentkaban", version: "0.0.0" }), "utf8")

    const result = spawnSync(process.execPath, [join(dir, "scripts", "install.mjs"), "--project", dir, "--no-build"], {
      cwd: dir,
      encoding: "utf8",
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("agentkaban")
  })

  it("keeps a config with a non-array plugins field untouched", async () => {
    const dir = await project()
    const configPath = join(dir, "opencode.json")
    const source = '{\n  "plugins": "not-an-array"\n}\n'
    await writeFile(configPath, source, "utf8")

    const result = run(["--project", dir, "--no-build"])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("non-array")
    expect(await readFile(configPath, "utf8")).toBe(source)
  })
})
