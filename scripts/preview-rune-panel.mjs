#!/usr/bin/env node
/**
 * Headless preview harness for the AgentKaban Rune panel.
 *
 * Copies rune/view.luau plus the sample fixture in scripts/rune-preview into a
 * temporary Rune plugin, opens the panel in the session scene, and writes:
 *
 *   out/rune-panel-split.png    1000px panel, split body
 *   out/rune-panel-stacked.png  620px panel, stacked body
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
const initFile = join(previewDir, "init.luau")
const dataFile = join(previewDir, "data.luau")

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

for (const file of [viewFile, initFile, dataFile]) {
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

const cleanup = () => {
  if (process.env.KEEP === "1") {
    console.error("preview-rune-panel: kept " + pluginDir)
    return
  }
  rmSync(pluginDir, { recursive: true, force: true })
}

try {
  copyFileSync(viewFile, join(pluginDir, "view.luau"))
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

  const run = ({ name, width, size }) => {
    if (!dataTemplate.includes("local previewWidth = 1000")) {
      fail("data.luau is missing the previewWidth placeholder line")
    }
    writeFileSync(
      join(pluginDir, "data.luau"),
      dataTemplate.replace("local previewWidth = 1000", "local previewWidth = " + width),
      "utf8",
    )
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
    for (const needle of ["Doing now", "Tightening the header", name === "split" ? "split-body" : "stacked-body"]) {
      if (!text.includes(needle)) fail(name + ": tree does not contain " + JSON.stringify(needle))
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
    console.log(name + ": " + actualWidth + "px panel, " + png + " (" + Math.round(bytes / 1024) + " KB)")
    console.log(name + ": " + tree)
  }

  run({ name: "split", width: 1024, size: "1424x900" })
  run({ name: "stacked", width: 700, size: "1200x900" })
} finally {
  cleanup()
}
