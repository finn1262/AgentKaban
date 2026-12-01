import type { BoardConfig, Preset, ReviewGate } from "./types"

export const PRESETS: readonly Preset[] = ["strict", "balanced", "autonomous"]

/**
 * Hard guardrails. A policy or config edit can never loosen these; normalizeConfig()
 * clamps every value into these bounds.
 */
export const HARD_LIMITS = {
  max_concurrent: { min: 1, max: 8 },
  max_tasks_per_hour: { min: 1, max: 100 },
  max_depth: { min: 0, max: 1 },
  attempt_cap: { min: 1, max: 5 },
  max_fix_rounds: { min: 0, max: 5 },
  lease_ms: { min: 30_000, max: 3_600_000 },
  idle_ms: { min: 10_000, max: 600_000 },
  await_default_s: { min: 1, max: 900 },
  debounce_ms: { min: 0, max: 10_000 },
  budget_tokens: { min: 0, max: 100_000_000 },
  budget_usd: { min: 0, max: 10_000 },
} as const

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Number.isFinite(value) ? value : min))

const PRESET_DEFAULTS: Record<Preset, Pick<BoardConfig,
  "default_autonomy" | "review_default" | "max_concurrent" | "max_tasks_per_hour" | "attempt_cap">> = {
  strict: {
    default_autonomy: "ask",
    review_default: "verify",
    max_concurrent: 2,
    max_tasks_per_hour: 30,
    attempt_cap: 2,
  },
  balanced: {
    default_autonomy: "assume",
    review_default: "verify",
    max_concurrent: 4,
    max_tasks_per_hour: 60,
    attempt_cap: 3,
  },
  autonomous: {
    default_autonomy: "assume",
    review_default: "none",
    max_concurrent: 8,
    max_tasks_per_hour: 100,
    attempt_cap: 4,
  },
}

export const DEFAULT_CONFIG: Readonly<BoardConfig> = Object.freeze({
  preset: "balanced" as Preset,
  max_concurrent: 4,
  max_tasks_per_hour: 60,
  max_depth: 1,
  attempt_cap: 3,
  max_fix_rounds: 2,
  lease_ms: 10 * 60_000,
  idle_ms: 3 * 60_000,
  await_default_s: 120,
  debounce_ms: 2_000,
  budget_tokens: 0,
  budget_usd: 0,
  worker_agent: "build",
  default_autonomy: "assume",
  review_default: "verify",
  share_findings: false,
  model_tiers: {},
})

export function presetConfig(preset: Preset): BoardConfig {
  return normalizeConfig({ ...DEFAULT_CONFIG, ...PRESET_DEFAULTS[preset], preset })
}

/** The behavior fields a preset controls; the label is applied separately with them. */
export type PresetPatch = Pick<
  BoardConfig,
  "max_concurrent" | "max_tasks_per_hour" | "attempt_cap" | "default_autonomy" | "review_default"
>

/**
 * Pure helper for applying a preset: returns exactly the behavior fields the preset owns,
 * so callers can patch the label and behavior in one board.config event.
 */
export function presetPatch(preset: Preset): PresetPatch {
  const config = presetConfig(preset)
  return {
    max_concurrent: config.max_concurrent,
    max_tasks_per_hour: config.max_tasks_per_hour,
    attempt_cap: config.attempt_cap,
    default_autonomy: config.default_autonomy,
    review_default: config.review_default,
  }
}

export function normalizeConfig(input: Partial<BoardConfig> | undefined): BoardConfig {
  const preset = input?.preset && PRESETS.includes(input.preset) ? input.preset : "balanced"
  // Strip the retired option so an old board config cannot keep it alive.
  const sanitized = { ...(input ?? {}) } as Partial<BoardConfig> & Record<string, unknown>
  delete sanitized.auto_retry_on_expiry
  const base = { ...DEFAULT_CONFIG, ...PRESET_DEFAULTS[preset], ...sanitized, preset }
  const review: ReviewGate =
    base.review_default === "none" || base.review_default === "verify" || typeof base.review_default === "object"
      ? base.review_default
      : DEFAULT_CONFIG.review_default
  return {
    ...base,
    max_concurrent: clamp(base.max_concurrent, HARD_LIMITS.max_concurrent.min, HARD_LIMITS.max_concurrent.max),
    max_tasks_per_hour: clamp(base.max_tasks_per_hour, HARD_LIMITS.max_tasks_per_hour.min, HARD_LIMITS.max_tasks_per_hour.max),
    max_depth: clamp(base.max_depth, HARD_LIMITS.max_depth.min, HARD_LIMITS.max_depth.max),
    attempt_cap: clamp(base.attempt_cap, HARD_LIMITS.attempt_cap.min, HARD_LIMITS.attempt_cap.max),
    max_fix_rounds: clamp(base.max_fix_rounds, HARD_LIMITS.max_fix_rounds.min, HARD_LIMITS.max_fix_rounds.max),
    lease_ms: clamp(base.lease_ms, HARD_LIMITS.lease_ms.min, HARD_LIMITS.lease_ms.max),
    idle_ms: clamp(base.idle_ms, HARD_LIMITS.idle_ms.min, HARD_LIMITS.idle_ms.max),
    await_default_s: clamp(base.await_default_s, HARD_LIMITS.await_default_s.min, HARD_LIMITS.await_default_s.max),
    debounce_ms: clamp(base.debounce_ms, HARD_LIMITS.debounce_ms.min, HARD_LIMITS.debounce_ms.max),
    budget_tokens: clamp(base.budget_tokens, HARD_LIMITS.budget_tokens.min, HARD_LIMITS.budget_tokens.max),
    budget_usd: clamp(base.budget_usd, HARD_LIMITS.budget_usd.min, HARD_LIMITS.budget_usd.max),
    model_tiers: base.model_tiers ?? {},
    review_default: review,
  }
}

/**
 * Risk high forces ask + verify regardless of the preset. Called when a task is created.
 */
export function enforceRisk(risk: "normal" | "high", autonomy: "assume" | "ask", review: ReviewGate): {
  autonomy: "assume" | "ask"
  review: ReviewGate
} {
  if (risk !== "high") return { autonomy, review }
  return { autonomy: "ask", review: "verify" }
}
