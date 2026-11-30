/**
 * Conservative glob reasoning for the lock table. False positives are safe: they serialize
 * work that might overlap. Read/read conflicts are never reported.
 */

export interface LockSets {
  read: string[]
  write: string[]
}

export function normalizeGlob(glob: string): string {
  return glob.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

export function globStaticPrefix(glob: string): string {
  const normalized = normalizeGlob(glob)
  const index = normalized.search(/[*?[\]{}!]/)
  return index === -1 ? normalized : normalized.slice(0, index)
}

/**
 * True when two globs may select at least one common path. Uses static-prefix
 * intersection: "src/a/**" and "src/b/**" do not overlap, "src/**" overlaps both.
 */
export function globsMayOverlap(a: string, b: string): boolean {
  const left = normalizeGlob(a)
  const right = normalizeGlob(b)
  if (!left || !right) return false
  if (left === right) return true
  const leftPrefix = globStaticPrefix(left)
  const rightPrefix = globStaticPrefix(right)
  if (!leftPrefix || !rightPrefix) return true
  if (leftPrefix === rightPrefix) return true
  const leftSlash = leftPrefix.endsWith("/") ? leftPrefix : leftPrefix + "/"
  const rightSlash = rightPrefix.endsWith("/") ? rightPrefix : rightPrefix + "/"
  return leftSlash.startsWith(rightSlash) || rightSlash.startsWith(leftSlash)
}

/** Convert a glob into an anchored RegExp. Supports **, *, ? and character classes. */
export function globToRegExp(glob: string): RegExp {
  const source = normalizeGlob(glob)
  let out = "^"
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === "*") {
      if (source[index + 1] === "*") {
        index += 1
        if (source[index + 1] === "/") {
          index += 1
          out += "(?:.*/)?"
        } else {
          out += ".*"
        }
      } else {
        out += "[^/]*"
      }
    } else if (char === "?") {
      out += "[^/]"
    } else if (char === "[") {
      const end = source.indexOf("]", index + 1)
      if (end === -1) out += "\\["
      else {
        out += source.slice(index, end + 1)
        index = end
      }
    } else {
      out += char.replace(/[.+^$()|\\{}]/g, "\\$&")
    }
  }
  out += "$"
  return new RegExp(out)
}

export function globMatches(glob: string, path: string): boolean {
  return globToRegExp(glob).test(normalizeGlob(path))
}

/** Returns a human-readable conflict, or undefined when the sets are compatible. */
export function conflictBetween(a: LockSets, b: LockSets): string | undefined {
  for (const left of a.write) {
    for (const right of [...b.write, ...b.read]) {
      if (globsMayOverlap(left, right)) return "write " + left + " conflicts with " + right
    }
  }
  for (const left of a.read) {
    for (const right of b.write) {
      if (globsMayOverlap(left, right)) return "read " + left + " conflicts with write " + right
    }
  }
  return undefined
}
