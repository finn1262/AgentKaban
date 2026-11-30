import { constants } from "node:fs"
import { access, rename, unlink } from "node:fs/promises"

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])

export async function renameWithRetry(from: string, to: string): Promise<void> {
  let last: unknown
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      last = error
      const code = (error as NodeJS.ErrnoException).code
      if (!code || !RETRYABLE.has(code)) break
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)))
    }
  }
  throw last
}

export async function unlinkQuiet(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch {
    /* ignore */
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
