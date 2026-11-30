import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const css = readFileSync("src/gui/styles.css", "utf8")
const ui = readFileSync("docs/agentkaban/UI.md", "utf8")
const core = readFileSync("src/core/types.ts", "utf8")

const classes = [
  "akb-root",
  "akb-header",
  "akb-brand",
  "akb-title",
  "akb-subtitle",
  "akb-chips",
  "akb-chip",
  "akb-chip--waiting",
  "akb-chip--running",
  "akb-chip--budget",
  "akb-actions",
  "akb-btn",
  "akb-btn--primary",
  "akb-btn--danger",
  "akb-btn--ghost",
  "akb-body",
  "akb-rail",
  "akb-rail-title",
  "akb-board-item",
  "akb-board-item--active",
  "akb-board-name",
  "akb-board-meta",
  "akb-dot",
  "akb-main",
  "akb-graph",
  "akb-graph-toolbar",
  "akb-graph-canvas",
  "akb-node",
  "akb-node--lead",
  "akb-node--pending",
  "akb-node--ready",
  "akb-node--running",
  "akb-node--waiting_lead",
  "akb-node--done",
  "akb-node--failed",
  "akb-node--cancelled",
  "akb-node-title",
  "akb-node-meta",
  "akb-edge",
  "akb-edge--active",
  "akb-side",
  "akb-section",
  "akb-section-title",
  "akb-event",
  "akb-event--immediate",
  "akb-event-time",
  "akb-event-text",
  "akb-drawer",
  "akb-drawer-head",
  "akb-drawer-body",
  "akb-field",
  "akb-label",
  "akb-value",
  "akb-question",
  "akb-options",
  "akb-option",
  "akb-option--recommended",
  "akb-answer",
  "akb-textarea",
  "akb-result",
  "akb-digest",
  "akb-code",
  "akb-list",
  "akb-empty",
  "akb-error",
  "akb-loading",
  "akb-scroll",
  "akb-split",
  "akb-divider",
  "akb-badge",
  "akb-kbd",
  "akb-tooltip"
]

const isNameChar = (char: string | undefined): boolean =>
  char !== undefined && /[A-Za-z0-9_-]/.test(char)

const hasSelector = (source: string, name: string): boolean => {
  const token = "." + name
  let from = 0
  while (true) {
    const at = source.indexOf(token, from)
    if (at === -1) return false
    if (!isNameChar(source[at + token.length])) return true
    from = at + token.length
  }
}

const hasMention = (source: string, name: string): boolean => {
  let from = 0
  while (true) {
    const at = source.indexOf(name, from)
    if (at === -1) return false
    const before = at === 0 ? undefined : source[at - 1]
    const after = source[at + name.length]
    if (!isNameChar(before) && !isNameChar(after)) return true
    from = at + name.length
  }
}

const structuralErrors = (source: string): string[] => {
  const errors: string[] = []
  let braces = 0
  let parens = 0
  let comment = false
  let quote: string | undefined

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    const next = source[index + 1]

    if (comment) {
      if (char === "*" && next === "/") {
        comment = false
        index += 1
      }
      continue
    }

    if (quote) {
      if (char === quote) quote = undefined
      continue
    }

    if (char === "/" && next === "*") {
      comment = true
      index += 1
      continue
    }

    if (char === "\"" || char === "'") {
      quote = char
      continue
    }

    if (char === "{") braces += 1
    if (char === "}") braces -= 1
    if (char === "(") parens += 1
    if (char === ")") parens -= 1
    if (braces < 0 || parens < 0) {
      errors.push("negative nesting at index " + index)
      return errors
    }
  }

  if (quote) errors.push("unterminated string")
  if (comment) errors.push("unterminated comment")
  if (braces !== 0) errors.push("unbalanced braces: " + braces)
  if (parens !== 0) errors.push("unbalanced parentheses: " + parens)
  return errors
}

describe("AgentKaban GUI styles", () => {
  it("implements every contracted class in styles.css", () => {
    const missing = classes.filter((name) => !hasSelector(css, name))
    expect(missing).toEqual([])
  })

  it("documents every contracted class in UI.md", () => {
    const missing = classes.filter((name) => !hasMention(ui, name))
    expect(missing).toEqual([])
  })

  it("ships no external assets, imports or fonts", () => {
    expect(css).not.toContain("@import")
    expect(css).not.toContain("@font-face")
    expect(css).not.toContain("url(")
    expect(css).not.toContain("http://")
    expect(css).not.toContain("https://")
  })

  it("has balanced structure outside comments and strings", () => {
    expect(structuralErrors(css)).toEqual([])
  })

  it("reads host theme variables with local fallbacks", () => {
    expect(css).toContain("var(--font-family-sans,")
    expect(css).toContain("var(--font-family-mono,")
    expect(css).toContain("var(--v2-background-bg-base,")
    expect(css).toContain("var(--v2-background-bg-deep,")
    expect(css).toContain("var(--v2-text-text-base,")
    expect(css).toContain("var(--v2-border-border-base,")
    expect(css).toContain("var(--v2-border-border-focus,")
    expect(css).toContain("var(--v2-state-fg-")
    expect(css).toContain("light-dark(")
  })

  it("defines the full status palette and node modifiers", () => {
    for (const status of ["pending", "ready", "running", "waiting_lead", "done", "failed", "cancelled"]) {
      expect(css).toContain(".akb-node--" + status)
      expect(css).toContain("--akb-" + (status === "waiting_lead" ? "waiting" : status))
      expect(core).toContain(status)
    }

    expect(css).toContain("--akb-lead")
    expect(css).toContain(".akb-node--lead")
    expect(css).toContain("animation: akb-node-pulse")
    expect(css).toContain("animation: akb-edge-flow")
  })

  it("covers focus, scrollbars, reduced motion, responsive and SVG text", () => {
    expect(css).toContain(":focus-visible")
    expect(css).toContain("::-webkit-scrollbar")
    expect(css).toContain("scrollbar-color")
    expect(css).toContain("@media (prefers-reduced-motion: reduce)")
    expect(css).toContain("@media (max-width: 1100px)")
    expect(css).toContain("@media (max-width: 900px)")
    expect(css).toContain("@media (max-width: 620px)")
    expect(css).toContain("container-type: inline-size")
    expect(css).toContain("container-name: akb")
    expect(css).toContain("@container akb (max-width: 1100px)")
    expect(css).toContain("@container akb (max-width: 900px)")
    expect(css).toContain("@container akb (max-width: 620px)")
    expect(css).toContain("@media (forced-colors: active)")
    expect(css).toContain(".akb-graph-canvas svg text")
    expect(css).toContain(".akb-drawer::before")
    expect(css).toContain("width: min(430px, 100%)")
  })

  it("keeps the drawer, grid and rail contracts explicit", () => {
    expect(css).toContain(".akb-drawer {")
    expect(css).toContain("position: absolute")
    expect(css).toContain("rail main side")
    expect(css).toContain("rail main")
    expect(css).toContain("side side")
    expect(css).toContain("flex-direction: row")
    expect(ui).toContain("aria-modal")
    expect(ui).toContain("role")
    expect(ui).toContain("log")
  })

  it("documents layout, states, accessibility and the component split", () => {
    for (const heading of [
      "## Layout",
      "## Class inventory",
      "## States",
      "## Accessibility",
      "## Component split"
    ]) {
      expect(ui).toContain(heading)
    }

    for (const file of ["app.tsx", "graph.tsx", "task.tsx", "events.tsx", "styles.css"]) {
      expect(ui).toContain(file)
    }

    for (const term of ["prefers-reduced-motion", "aria-live", "aria-current", "forced-colors", "focus trap"]) {
      expect(ui).toContain(term)
    }
  })
})
