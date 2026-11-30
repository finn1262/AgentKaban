/** Conservative overlap test for task `touches` globs. False positives are safe: they serialize work. */
export function globsMayOverlap(a: string, b: string): boolean {
  const left = normalize(a)
  const right = normalize(b)
  if (!left || !right) return false
  if (left === right) return true
  const leftPrefix = prefix(left)
  const rightPrefix = prefix(right)
  if (!leftPrefix || !rightPrefix) return true
  return leftPrefix.startsWith(rightPrefix) || rightPrefix.startsWith(leftPrefix)
}

function normalize(glob: string): string {
  return glob.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

function prefix(glob: string): string {
  const index = glob.search(/[*?[\]{}!]/)
  if (index === -1) return glob
  return glob.slice(0, index)
}

export function overlapsAny(touches: string[], running: string[]): string | undefined {
  for (const a of touches) {
    for (const b of running) {
      if (globsMayOverlap(a, b)) return a + " overlaps " + b
    }
  }
  return undefined
}
