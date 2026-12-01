import { describe, expect, it } from "vitest"
import { PRESETS, presetConfig, presetPatch } from "../src/core/config"

describe("presetPatch", () => {
  it("returns the strict behavior fields", () => {
    expect(presetPatch("strict")).toEqual({
      max_concurrent: 2,
      max_tasks_per_hour: 30,
      attempt_cap: 2,
      default_autonomy: "ask",
      review_default: "verify",
    })
  })

  it("returns the autonomous behavior fields", () => {
    expect(presetPatch("autonomous")).toEqual({
      max_concurrent: 8,
      max_tasks_per_hour: 100,
      attempt_cap: 4,
      default_autonomy: "assume",
      review_default: "none",
    })
  })

  it("matches the preset-controlled fields of presetConfig for every preset", () => {
    for (const preset of PRESETS) {
      const config = presetConfig(preset)
      expect(presetPatch(preset)).toEqual({
        max_concurrent: config.max_concurrent,
        max_tasks_per_hour: config.max_tasks_per_hour,
        attempt_cap: config.attempt_cap,
        default_autonomy: config.default_autonomy,
        review_default: config.review_default,
      })
    }
  })
})
