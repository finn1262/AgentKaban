import { isAbsolute, relative, resolve, sep } from "node:path"

/** URLs are allowed in context_refs and are not confined to the project. */
export function isUrl(value: string): boolean {
  return /^(https?|wss?):\/\//i.test(value.trim())
}

/** A git ref, symbol or free-form reference is not a path. */
export function looksLikePath(value: string): boolean {
  const text = value.trim()
  if (!text || isUrl(text)) return false
  return text.includes("/") || text.includes("\\") || text.startsWith(".") || /\.[a-z0-9]+$/i.test(text)
}

export class PathConfinementError extends Error {
  constructor(readonly value: string, readonly root: string) {
    super("Path escapes the project root: " + value)
    this.name = "PathConfinementError"
  }
}

/** Resolve a task path inside root, rejecting anything that escapes it. */
export function confinePath(root: string, value: string): string {
  const absoluteRoot = resolve(root)
  const absolute = isAbsolute(value) ? resolve(value) : resolve(absoluteRoot, value)
  const rel = relative(absoluteRoot, absolute)
  if (rel === "" ) return absoluteRoot
  if (rel.startsWith(".." + sep) || rel === ".." || isAbsolute(rel)) throw new PathConfinementError(value, root)
  return absolute
}

/** Globs are project-relative and may not walk upward. Absolute globs are rejected. */
export function assertConfinedGlob(root: string, glob: string): void {
  const normalized = glob.replace(/\\/g, "/").trim()
  if (!normalized) throw new PathConfinementError(glob, root)
  if (isAbsolute(normalized)) throw new PathConfinementError(glob, root)
  const parts = normalized.split("/")
  if (parts.includes("..")) throw new PathConfinementError(glob, root)
}

/** Display path relative to root, using forward slashes. */
export function displayPath(root: string, absolute: string): string {
  const rel = relative(root, absolute)
  return (rel || ".").replace(/\\/g, "/")
}
