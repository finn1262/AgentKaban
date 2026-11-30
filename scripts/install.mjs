#!/usr/bin/env node
import { copyFile, mkdir, readFile, rm, writeFile, access } from "node:fs/promises"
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
const flag = (name) => args.includes(name)
const value = (name) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

const uninstall = flag("--uninstall")
const skipBuild = flag("--no-build")
const project = value("--project")
const forceRune = flag("--rune")
const skipRune = flag("--no-rune")

const exists = async (path) => {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

const configDir = project
  ? resolve(project)
  : process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "opencode")
    : join(homedir(), ".config", "opencode")

const configPath = project
  ? (await exists(join(configDir, "opencode.jsonc")))
    ? join(configDir, "opencode.jsonc")
    : join(configDir, "opencode.json")
  : (await exists(join(configDir, "opencode.jsonc")))
    ? join(configDir, "opencode.jsonc")
    : join(configDir, "opencode.json")

const runeRoot =
  process.platform === "win32"
    ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "rune-opencode")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "rune-opencode")
      : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "rune-opencode")
const runeTarget = join(runeRoot, "plugins", "openkaban")

const installRune = async () => {
  if (skipRune) return false
  if (!forceRune && !(await exists(runeRoot))) return false
  await mkdir(runeTarget, { recursive: true })
  for (const name of ["plugin.toml", "init.luau", ".luaurc", "README.md"]) {
    await copyFile(join(repoRoot, "rune-plugin", name), join(runeTarget, name))
  }
  return true
}

const removeRune = async () => {
  if (!(await exists(runeTarget))) return false
  await rm(runeTarget, { recursive: true, force: true })
  return true
}

console.log("OpenKaban installer")
console.log("  plugin: " + repoRoot)
console.log("  config: " + configPath)

if (!skipBuild) {
  if (!(await exists(join(repoRoot, "node_modules")))) {
    console.log("\nInstalling dependencies...")
    const install = spawnSync("npm", ["install", "--no-audit", "--no-fund"], {
      cwd: repoRoot,
      stdio: "inherit",
      shell: process.platform === "win32",
    })
    if (install.status !== 0) process.exit(install.status ?? 1)
  }
  if (!(await exists(join(repoRoot, "dist", "gui-experimental.cjs")))) {
    console.log("\nBuilding the desktop GUI bundle...")
    const build = spawnSync("npm", ["run", "build"], {
      cwd: repoRoot,
      stdio: "inherit",
      shell: process.platform === "win32",
    })
    if (build.status !== 0) process.exit(build.status ?? 1)
  }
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
if (json === undefined) {
  console.error("Cannot parse " + configPath)
  process.exit(1)
}
if (json.plugins !== undefined && !Array.isArray(json.plugins)) {
  console.error(configPath + " has a non-array plugins field; refusing to edit it.")
  process.exit(1)
}

const matches = (entry) => {
  if (typeof entry === "string") return resolve(entry) === repoRoot
  if (entry && typeof entry === "object" && typeof entry.package === "string") {
    return resolve(entry.package) === repoRoot
  }
  return false
}

const current = Array.isArray(json.plugins) ? json.plugins : []
const next = uninstall ? current.filter((entry) => !matches(entry)) : current.some(matches) ? current : [...current, repoRoot]

const edits = modify(source, ["plugins"], next, {
  formattingOptions: { insertSpaces: true, tabSize: 2 },
})
const output = applyEdits(source, edits)

if (await exists(configPath)) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  await copyFile(configPath, configPath + ".bak-" + stamp)
}
await writeFile(configPath, output.endsWith("\n") ? output : output + "\n", "utf8")

const runeInstalled = uninstall ? await removeRune() : await installRune()

if (uninstall) {
  console.log("\nRemoved OpenKaban from " + configPath + ".")
  if (runeInstalled) console.log("Removed the OpenKaban plugin from " + runeTarget + ".")
} else {
  console.log("\nInstalled OpenKaban in " + configPath + ".")
  if (runeInstalled) {
    console.log("Installed the Rune board in " + runeTarget + ".")
    console.log("Restart Rune, then click Enable when it asks to enable plugin \"OpenKaban\".")
  }
  console.log("Next: restart or reload OpenCode Desktop, then open a project.")
  console.log("The OpenKaban tab appears in the session side panel or the command palette.")
}
