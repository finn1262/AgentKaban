#!/usr/bin/env node
/**
 * Headless preview harness for the AgentKaban Rune panel.
 *
 * Copies rune/view.luau, rune/kanban.luau and the sample fixture in
 * scripts/rune-preview into a temporary Rune plugin, opens the panel in the
 * session scene, and writes:
 *
 *   out/rune-panel-split.png    1000px panel, session mode, split body
 *   out/rune-panel-stacked.png  620px panel, session mode, stacked body
 *   out/rune-panel-all.png      wide panel, all-sessions kanban body
 *   out/rune-panel-*.json       the matching element trees
 *
 * No OpenCode server is needed. The preview plugin supplies its own env.
 */
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "..")
const outDir = join(root, "out")
const previewDir = join(here, "rune-preview")
const viewFile = join(root, "rune", "view.luau")
const kanbanFile = join(root, "rune", "kanban.luau")
const initFile = join(previewDir, "init.luau")
const dataFile = join(previewDir, "data.luau")

const WIDTH_PLACEHOLDER = "local previewWidth = 1000"
const MODE_PLACEHOLDER = 'local previewMode = "session"'

const fail = (message) => {
  console.error("preview-rune-panel: " + message)
  process.exit(1)
}

const findDesktop = () => {
  const local = process.env.LOCALAPPDATA
  const candidates = [
    process.env.OPENCODE_DESKTOP,
    local ? join(local, "Programs", "OpenCode Rune", "opencode-desktop.exe") : undefined,
    "C:/Users/daved/AppData/Local/Programs/OpenCode Rune/opencode-desktop.exe",
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

for (const file of [viewFile, kanbanFile, initFile, dataFile]) {
  if (!existsSync(file)) fail("missing " + file)
}

const desktop = findDesktop()
if (!desktop) {
  fail("opencode-desktop.exe not found; set OPENCODE_DESKTOP to the Rune desktop binary")
}

mkdirSync(outDir, { recursive: true })
const pluginDir = mkdtempSync(join(tmpdir(), "agentkaban-preview-"))
const scriptPath = join(pluginDir, "open.json")
const appData = join(pluginDir, "appdata")
mkdirSync(appData, { recursive: true })
const childEnv = { ...process.env }
if (process.platform === "win32") {
  childEnv.APPDATA = appData
} else if (process.platform === "darwin") {
  childEnv.HOME = appData
} else {
  childEnv.XDG_DATA_HOME = join(appData, "data")
  childEnv.XDG_CONFIG_HOME = join(appData, "config")
  childEnv.XDG_STATE_HOME = join(appData, "state")
}
const dataTemplate = readFileSync(dataFile, "utf8")
const viewSource = readFileSync(viewFile, "utf8")

// Rune's --plugin-dir loader only resolves @self from init.luau; a sibling
// module inside view.luau has to use a relative require in the temp copy. Keep
// the shipped view untouched and rewrite only this preview copy; accept either
// spelling so the harness works while the view module is being integrated.
const KANBAN_SELF_REQUIRE = 'require("@self/kanban")'
const KANBAN_RELATIVE_REQUIRE = 'require("./kanban")'
let previewViewSource = viewSource
if (viewSource.includes(KANBAN_SELF_REQUIRE)) {
  previewViewSource = viewSource.replace(KANBAN_SELF_REQUIRE, KANBAN_RELATIVE_REQUIRE)
} else if (!viewSource.includes(KANBAN_RELATIVE_REQUIRE)) {
  fail("rune/view.luau does not require kanban")
}

for (const placeholder of [WIDTH_PLACEHOLDER, MODE_PLACEHOLDER]) {
  if (!dataTemplate.includes(placeholder)) {
    fail("data.luau is missing the placeholder " + JSON.stringify(placeholder))
  }
}

const cleanup = () => {
  if (process.env.KEEP === "1") {
    console.error("preview-rune-panel: kept " + pluginDir)
    return
  }
  rmSync(pluginDir, { recursive: true, force: true })
}

try {
  writeFileSync(join(pluginDir, "view.luau"), previewViewSource, "utf8")
  copyFileSync(kanbanFile, join(pluginDir, "kanban.luau"))
  copyFileSync(initFile, join(pluginDir, "init.luau"))
  writeFileSync(
    join(pluginDir, "plugin.toml"),
    [
      'id = "agentkaban-preview"',
      'name = "AgentKaban preview"',
      'version = "1.0.0"',
      'contract = "1.15"',
      'description = "Headless preview of the AgentKaban Rune panel"',
      "",
    ].join("\n"),
    "utf8",
  )
  writeFileSync(
    scriptPath,
    JSON.stringify({
      events: [
        { t: 0.5, type: "tap", key: "plugin-titlebar-agentkaban-preview.summary" },
        { t: 2.5, type: "mark", name: "end" },
      ],
    }),
    "utf8",
  )

  const expectInTree = (text, name, needle) => {
    if (!text.includes(needle)) fail(name + ": tree does not contain " + JSON.stringify(needle))
  }

  const run = ({ name, width, mode, size }) => {
    const source = dataTemplate
      .replace(WIDTH_PLACEHOLDER, "local previewWidth = " + width)
      .replace(MODE_PLACEHOLDER, 'local previewMode = "' + mode + '"')
    writeFileSync(join(pluginDir, "data.luau"), source, "utf8")

    const png = join(outDir, "rune-panel-" + name + ".png")
    const tree = join(outDir, "rune-panel-" + name + ".json")
    const result = spawnSync(
      desktop,
      [
        "--plugin-dir",
        pluginDir,
        "--scene",
        "session",
        "--script",
        scriptPath,
        "--tree",
        tree,
        "--snap",
        png,
        "--at",
        "mark:end",
        "--size",
        size,
      ],
      { encoding: "utf8", timeout: 120_000, env: childEnv },
    )
    if (result.error) fail(name + ": " + result.error.message)
    if (result.status !== 0) {
      console.error(result.stdout || "")
      console.error(result.stderr || "")
      fail(name + ": opencode-desktop exited " + result.status)
    }
    if (!existsSync(png)) fail(name + ": no screenshot at " + png)
    const bytes = statSync(png).size
    if (bytes < 40 * 1024) fail(name + ": screenshot is only " + bytes + " bytes")
    if (!existsSync(tree)) fail(name + ": no tree at " + tree)

    const text = readFileSync(tree, "utf8")
    if (name === "all") {
      for (const needle of ["kanban-all", "All sessions"]) expectInTree(text, name, needle)
      for (const lane of ["waiting_lead", "running", "queued", "done", "failed"]) {
        expectInTree(text, name, "column-" + lane)
      }
      for (const card of [
        "kanban-ses_preview_release-T-1",
        "kanban-ses_preview_release-T-2",
        "kanban-ses_preview_release-T-3",
      ]) {
        expectInTree(text, name, card)
      }
    } else {
      const body = name === "split" ? "split-body" : "stacked-body"
      for (const needle of ["Doing now", "Tightening the header", body]) {
        expectInTree(text, name, needle)
      }
    }

    const widthMatch = text.match(/"path": "[^"]*side-column"[\s\S]{0,200}?"rect": \[\s*[\d.]+,\s*[\d.]+,\s*([\d.]+)/)
    const actualWidth = widthMatch ? Number(widthMatch[1]) : undefined
    if (actualWidth === undefined) fail(name + ": could not read the side-panel width from the tree")
    if (name === "split" && (actualWidth < 900 || actualWidth > 1100)) {
      fail(name + ": side panel is " + actualWidth + "px, expected about 1000px")
    }
    if (name === "stacked" && (actualWidth < 520 || actualWidth > 720)) {
      fail(name + ": side panel is " + actualWidth + "px, expected about 620px")
    }
    if (name === "all" && (actualWidth < 1000 || actualWidth > 1320)) {
      fail(name + ": side panel is " + actualWidth + "px, expected about 1200px")
    }
    console.log(name + " (" + mode + "): " + actualWidth + "px panel, " + png + " (" + Math.round(bytes / 1024) + " KB)")
    console.log(name + ": " + tree)
  }

  run({ name: "split", width: 1024, mode: "session", size: "1424x900" })
  run({ name: "stacked", width: 700, mode: "session", size: "1200x900" })
  run({ name: "all", width: 1200, mode: "all", size: "1600x950" })
} finally {
  cleanup()
}
