#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises"

const oldVersion = process.argv[2]
const newVersion = process.argv[3]

if (!oldVersion || !newVersion) {
  console.error("usage: node .github/scripts/bump-version.mjs <old> <new>")
  process.exit(2)
}

if (!/^\d+\.\d+\.\d+$/.test(newVersion)) {
  console.error("new version must be semver: " + newVersion)
  process.exit(2)
}

async function readText(path) {
  try {
    return await readFile(path, "utf8")
  } catch {
    return undefined
  }
}

async function writeTextIfChanged(path, before, after) {
  if (before !== undefined && before !== after) {
    await writeFile(path, after)
    console.log("updated " + path)
  }
}

const packageText = await readText("package.json")
if (packageText) {
  const pkg = JSON.parse(packageText)
  pkg.version = newVersion
  await writeFile("package.json", JSON.stringify(pkg, null, 2) + "\n")
}

const lockText = await readText("package-lock.json")
if (lockText) {
  const lock = JSON.parse(lockText)
  lock.version = newVersion
  if (lock.packages?.[""]) lock.packages[""].version = newVersion
  await writeFile("package-lock.json", JSON.stringify(lock, null, 2) + "\n")
}

const runeText = await readText("rune/plugin.toml")
if (runeText) {
  await writeTextIfChanged(
    "rune/plugin.toml",
    runeText,
    runeText.replace(/^version\s*=\s*"[^"]*"/m, 'version = "' + newVersion + '"'),
  )
}

const oldEscaped = oldVersion
  .split("")
  .map((char) => ("\\^$.*+?()[]{}|".includes(char) ? "\\" + char : char))
  .join("")
const tick = String.fromCharCode(96)
const textTargets = ["README.md", "docs/agentmessage/channels.md"]

for (const file of textTargets) {
  const before = await readText(file)
  if (before === undefined) continue
  let after = before
  after = after.replace(new RegExp("(Status:\\s*)" + oldEscaped, "g"), "$1" + newVersion)
  after = after.replace(new RegExp("(version\\s+" + tick + ")" + oldEscaped + "(" + tick + ")", "g"), "$1" + newVersion + "$2")
  await writeTextIfChanged(file, before, after)
}

console.log("bumped " + oldVersion + " -> " + newVersion)
