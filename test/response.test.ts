import { describe, expect, it } from "vitest"
import {
  MAX_CONTENT_CHARS,
  TRUNCATION_MARKER,
  capText,
  content,
  errorContent,
  paginate,
  table,
  withMore,
  wordCount,
} from "../src/tools/response"

describe("capText", () => {
  it("leaves text at or under the limit untouched", () => {
    expect(capText("short", 10)).toBe("short")
    expect(capText("exactly10!", 10)).toBe("exactly10!")
  })

  it("truncates over the limit and marks the cut", () => {
    const text = "a".repeat(100)
    const capped = capText(text, 20)
    expect(capped.length).toBeLessThanOrEqual(20)
    expect(capped.endsWith(TRUNCATION_MARKER)).toBe(true)
    expect(capped.startsWith("a")).toBe(true)
  })

  it("defaults to the 24k content cap", () => {
    const text = "x".repeat(MAX_CONTENT_CHARS + 50)
    const capped = capText(text)
    expect(MAX_CONTENT_CHARS).toBe(24_000)
    expect(capped.length).toBe(MAX_CONTENT_CHARS)
    expect(capped.endsWith(TRUNCATION_MARKER)).toBe(true)
  })

  it("handles zero and tiny limits without growing the text", () => {
    expect(capText("anything", 0)).toBe("")
    expect(capText("anything", 4).length).toBeLessThanOrEqual(4)
  })
})

describe("content", () => {
  it("passes strings through", () => {
    expect(content("hello")).toEqual({ content: "hello" })
  })

  it("pretty-prints objects", () => {
    expect(content({ ok: true, count: 2 })).toEqual({
      content: '{\n  "ok": true,\n  "count": 2\n}',
    })
  })

  it("caps large output at 24k", () => {
    const response = content("y".repeat(MAX_CONTENT_CHARS + 1))
    expect(response.content.length).toBeLessThanOrEqual(MAX_CONTENT_CHARS)
    expect(response.content).toContain("[truncated]")
  })

  it("caps pretty JSON too", () => {
    const response = content({ text: "z".repeat(60_000) })
    expect(response.content.length).toBeLessThanOrEqual(MAX_CONTENT_CHARS)
    expect(response.content.endsWith(TRUNCATION_MARKER)).toBe(true)
  })

  it("does not set isError for normal content", () => {
    expect(content("ok").isError).toBeUndefined()
  })
})

describe("errorContent", () => {
  it("formats an error with a next step and marks isError", () => {
    expect(errorContent("bad task id", "call kaban_status")).toEqual({
      content: "error: bad task id\nnext: call kaban_status",
      isError: true,
    })
  })

  it("omits the next line when there is no hint", () => {
    expect(errorContent("nope")).toEqual({ content: "error: nope", isError: true })
  })

  it("does not double the error prefix", () => {
    expect(errorContent("error: already prefixed").content).toBe("error: already prefixed")
  })
})

describe("wordCount", () => {
  it("counts whitespace-delimited words", () => {
    expect(wordCount("one two three")).toBe(3)
    expect(wordCount("  one\n\ttwo  ")).toBe(2)
    expect(wordCount("")).toBe(0)
    expect(wordCount("   ")).toBe(0)
  })
})

describe("paginate", () => {
  const items = ["a", "b", "c", "d", "e"]

  it("returns the first page with a next cursor", () => {
    expect(paginate(items, undefined, 2)).toEqual({ items: ["a", "b"], next: 2 })
    expect(paginate(items, 0, 2)).toEqual({ items: ["a", "b"], next: 2 })
  })

  it("walks a middle page", () => {
    expect(paginate(items, 2, 2)).toEqual({ items: ["c", "d"], next: 4 })
  })

  it("omits next on the final page", () => {
    expect(paginate(items, 4, 2)).toEqual({ items: ["e"] })
    expect(paginate(items, 0, 10)).toEqual({ items: [...items] })
  })

  it("returns an empty page for an out-of-range cursor", () => {
    expect(paginate(items, 10, 2)).toEqual({ items: [] })
    expect(paginate([], undefined, 3)).toEqual({ items: [] })
  })

  it("clamps a non-positive page size to one item", () => {
    expect(paginate(items, 0, 0)).toEqual({ items: ["a"], next: 1 })
  })
})

describe("table", () => {
  it("renders a markdown table with a separator row", () => {
    expect(table([["T-1", "First"], ["T-2", "Second"]], ["ID", "Title"])).toBe(
      "| ID | Title |\n| --- | --- |\n| T-1 | First |\n| T-2 | Second |",
    )
  })

  it("escapes pipes and flattens newlines", () => {
    expect(table([["a|b", "line1\nline2"]], ["Cell", "Note"])).toBe(
      "| Cell | Note |\n| --- | --- |\n| a\\|b | line1 line2 |",
    )
  })

  it("renders empty cells for null and undefined", () => {
    expect(table([[null, undefined, false, 0]])).toBe("|  |  | false | 0 |")
  })

  it("renders headers with no rows", () => {
    expect(table([], ["ID", "Title"])).toBe("| ID | Title |\n| --- | --- |")
  })

  it("renders rows with no headers", () => {
    expect(table([["only"]])).toBe("| only |")
    expect(table([])).toBe("")
  })
})

describe("withMore", () => {
  it("appends a cursor line", () => {
    expect(withMore("body", 4)).toBe("body\nmore: 4")
    expect(withMore("body", "cursor-2")).toBe("body\nmore: cursor-2")
  })

  it("does not duplicate trailing whitespace", () => {
    expect(withMore("body\n\n", 4)).toBe("body\nmore: 4")
  })

  it("returns the text untouched without a cursor", () => {
    expect(withMore("body", undefined)).toBe("body")
    expect(withMore("body", "")).toBe("body")
  })

  it("works with an empty body", () => {
    expect(withMore("", 2)).toBe("more: 2")
  })
})
