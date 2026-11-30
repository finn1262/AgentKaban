#!/usr/bin/env node
import { copyFile, mkdir, readFile, readdir, rm, writeFile, access } from "node:fs/promises"
import { constants } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const { parse, modify, applyEdits, printParseErrorCode } = require("jsonc-parser")

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, "..")
const args = process.argv.slice(2)

let project
let uninstall = false
let noBuild = false
let noRune = false
let help = false

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === "--project") {
    const value = args[index + 1]
    if (!value) fail("--project needs a directory")
    project = value
    index += 1
  } else if (arg.startsWith("--project=")) {
    project = arg.slice("--project=".length)
    if (!project) fail("--project needs a directory")
  } else if (arg === "--uninstall") {
    uninstall = true
  } else if (arg === "--no-build") {
    noBuild = true
  } else if (arg === "--no-rune") {
    noRune = true
  } else if (arg === "--global") {
    // Global is the default; accepted for compatibility with older instructions.
  } else if (arg === "--help" || arg === "-h") {
    help = true
  } else {
    fail("unknown option: " + arg)
  }
}

function fail(message) {
  console.error("error: " + message)
  process.exit(1)
}

function usage() {
  console.log(
    [
      "Usage: node scripts/install.mjs [options]",
      "",
      "Registers this AgentKaban checkout as an OpenCode plugin.",
      "",
      "Options:",
      "  --global             install into the global OpenCode config (default)",
      "  --project <dir>      install into <dir>/opencode.json(c) instead",
      "  --uninstall          remove the AgentKaban entry",
      "  --no-build           skip npm install and npm run build checks",
      "  --no-rune            skip installing the native OpenCode (Rune) UI",
      "  -h, --help           show this help",
    ].join("\n"),
  )
}

if (help) {
  usage()
  process.exit(0)
}

const exists = async (path) => {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

const run = (command, commandArgs, cwd) => {
  const result = spawnSync(command, commandArgs, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  })
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

const packagePath = join(repoRoot, "package.json")
const packageSource = await readFile(packagePath, "utf8")
let pkg
try {
  pkg = JSON.parse(packageSource)
} catch {
  fail("cannot parse " + packagePath)
}
if (pkg.name !== "agentkaban") {
  fail("expected package.json name \"agentkaban\", found \"" + String(pkg.name) + "\"")
}

const configDir = project
  ? resolve(project)
  : process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "opencode")
    : join(homedir(), ".config", "opencode")

const jsoncPath = join(configDir, "opencode.jsonc")
const jsonPath = join(configDir, "opencode.json")
const configPath = (await exists(jsoncPath)) ? jsoncPath : jsonPath
const scope = project ? "project" : "global"

console.log("AgentKaban installer")
console.log("  package: " + pkg.name + " " + (pkg.version ?? ""))
console.log("  plugin:  " + repoRoot)
console.log("  config:  " + configPath + " (" + scope + ")")

if (!noBuild && !uninstall) {
  if (!(await exists(join(repoRoot, "node_modules")))) {
    console.log("\nInstalling dependencies...")
    run("npm", ["install", "--no-audit", "--no-fund"], repoRoot)
  }
  if (!(await exists(join(repoRoot, "dist", "gui-experimental.cjs")))) {
    console.log("\nBuilding the AgentKaban GUI bundle...")
    run("npm", ["run", "build"], repoRoot)
  }
}

if (noBuild && !(await exists(join(repoRoot, "dist", "gui-experimental.cjs")))) {
  console.log("\nNote: dist/gui-experimental.cjs is missing; run npm run build before using the GUI.")
}

await mkdir(configDir, { recursive: true })
const source = (await exists(configPath)) ? await readFile(configPath, "utf8") : "{}\n"
const errors = []
const json = parse(source, errors, { allowTrailingComma: true, disallowComments: false })
if (errors.length > 0) {
  for (const error of errors) {
    console.error(
      "Cannot parse " + configPath + ": " + printParseErrorCode(error.error) + " at offset " + error.offset,
    )
  }
  process.exit(1)
}
if (json === undefined || json === null || typeof json !== "object" || Array.isArray(json)) {
  fail("cannot parse " + configPath + " as an object")
}
if (json.plugins !== undefined && !Array.isArray(json.plugins)) {
  fail(configPath + " has a non-array plugins field; refusing to edit it")
}

const canonical = (value) => {
  const absolute = resolve(value).replace(/[\\/]+$/, "")
  return process.platform === "win32" ? absolute.toLowerCase() : absolute
}

const matches = (entry) => {
  if (typeof entry === "string") return canonical(entry) === canonical(repoRoot)
  if (entry && typeof entry === "object" && typeof entry.package === "string") {
    return canonical(entry.package) === canonical(repoRoot)
  }
  return false
}

const current = Array.isArray(json.plugins) ? json.plugins : []
const next = uninstall ? current.filter((entry) => !matches(entry)) : current.some(matches) ? current : [...current, repoRoot]
const changed =
  next.length !== current.length || next.some((entry, index) => entry !== current[index])

if (changed) {
  const formattingOptions = { insertSpaces: true, tabSize: 2 }
  let output = source
  if (uninstall) {
    const indexes = current
      .map((entry, index) => (matches(entry) ? index : -1))
      .filter((index) => index >= 0)
      .sort((left, right) => right - left)
    for (const index of indexes) {
      output = applyEdits(output, modify(output, ["plugins", index], undefined, { formattingOptions }))
    }
  } else if (Array.isArray(json.plugins)) {
    output = applyEdits(output, modify(output, ["plugins", current.length], repoRoot, { formattingOptions }))
  } else {
    output = applyEdits(output, modify(output, ["plugins"], [repoRoot], { formattingOptions }))
  }
  if (await exists(configPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    await copyFile(configPath, configPath + ".bak-" + stamp)
  }
  await writeFile(configPath, output.endsWith("\n") ? output : output + "\n", "utf8")
}

const runeSource = join(repoRoot, "rune")
const runeDataDir =
  process.platform === "win32"
    ? join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "rune-opencode")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "rune-opencode")
      : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "rune-opencode")
const runeTarget = join(runeDataDir, "plugins", "agentkaban")
let runeInstalled = false

if (!project && !noRune && (await exists(runeSource))) {
  if (uninstall) {
    if (await exists(runeTarget)) {
      await rm(runeTarget, { recursive: true, force: true })
      console.log("\nRemoved the AgentKaban Rune UI from " + runeTarget + ".")
    }
  } else {
    await mkdir(runeTarget, { recursive: true })
    for (const entry of await readdir(runeSource, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      if (entry.name !== "plugin.toml" && !entry.name.endsWith(".luau")) continue
      await copyFile(join(runeSource, entry.name), join(runeTarget, entry.name))
    }
    runeInstalled = true
    console.log("\nInstalled the AgentKaban Rune UI in " + runeTarget + ".")
  }
}

if (uninstall) {
  console.log(
    changed
      ? "\nRemoved AgentKaban from " + configPath + "."
      : "\nAgentKaban was not registered in " + configPath + ".",
  )
  console.log("Restart or reload OpenCode Desktop, and restart Rune, to finish.")
} else {
  console.log(
    changed
      ? "\nInstalled AgentKaban in " + configPath + "."
      : "\nAgentKaban is already registered in " + configPath + ".",
  )
  console.log("Next:")
  if (runeInstalled) {
    console.log("  1. Restart OpenCode Desktop and Rune.")
    console.log("  2. In Rune, open Settings > Extensions > Plugins and enable AgentKaban (it asks once).")
    console.log("  3. Open the AgentKaban panel from the session side panel, titlebar, or /kaban.")
    console.log("  4. Give your lead the prompt in docs/agentkaban/lead-prompt.md, then ask it to delegate.")
  } else {
    console.log("  1. Restart or reload OpenCode Desktop.")
    console.log("  2. Open a project session and enable AgentKaban if OpenCode asks.")
    console.log("  3. Open the AgentKaban panel from the session side panel, titlebar, or command palette.")
    console.log("  4. Give your lead the prompt in docs/agentkaban/lead-prompt.md, then ask it to delegate.")
  }
}
