import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { DEFAULT_CONFIG, serializeConfig } from "./config"
import { atomicWriteText, exists } from "./fsutil"

export const boardPaths = (directory: string) => {
  const root = join(directory, ".openkaban")
  return {
    root,
    config: join(root, "config.yml"),
    tasks: join(root, "tasks"),
    attachments: join(root, "attachments"),
    activity: join(root, "activity"),
    ids: join(root, "ids"),
    locks: join(root, "locks"),
    cache: join(root, ".cache"),
    invalid: join(root, "_invalid"),
    gitignore: join(root, ".gitignore"),
  }
}

const GITIGNORE = [
  "# Local OpenKaban state. Task files and config.yml are meant to be committed.",
  "ids/",
  "locks/",
  ".cache/",
  "_invalid/",
  "",
].join("\n")

export async function isEnabled(directory: string): Promise<boolean> {
  return exists(boardPaths(directory).config)
}

export async function scaffold(directory: string): Promise<void> {
  const paths = boardPaths(directory)
  await Promise.all([
    mkdir(paths.tasks, { recursive: true }),
    mkdir(paths.attachments, { recursive: true }),
    mkdir(paths.activity, { recursive: true }),
    mkdir(paths.ids, { recursive: true }),
    mkdir(paths.locks, { recursive: true }),
    mkdir(paths.cache, { recursive: true }),
    mkdir(paths.invalid, { recursive: true }),
  ])
  if (!(await exists(paths.config))) {
    await atomicWriteText(paths.config, serializeConfig(DEFAULT_CONFIG))
  }
  if (!(await exists(paths.gitignore))) {
    await atomicWriteText(paths.gitignore, GITIGNORE)
  }
}
