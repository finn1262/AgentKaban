import YAML from "yaml"
import type { BoardConfig } from "./types"

export const DEFAULT_CONFIG: BoardConfig = {
  version: 1,
  paused: false,
  autonomy: "balanced",
  auto_triage: true,
  max_concurrent: 3,
  max_tasks_per_hour: 12,
  max_depth: 3,
  attempt_cap: 3,
  daily_budget_usd: 20,
  planner_agent: "plan",
  worker_agent: "build",
  review_required_labels: ["review"],
  lease_minutes: 45,
}

export function autonomyPreset(autonomy: BoardConfig["autonomy"]): Pick<
  BoardConfig,
  "auto_triage" | "max_concurrent" | "attempt_cap"
> {
  if (autonomy === "strict") return { auto_triage: false, max_concurrent: 1, attempt_cap: 2 }
  if (autonomy === "autonomous") return { auto_triage: true, max_concurrent: 5, attempt_cap: 4 }
  return { auto_triage: true, max_concurrent: 3, attempt_cap: 3 }
}

const clamp = (value: unknown, fallback: number, min: number, max: number) => {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

const str = (value: unknown, fallback: string) =>
  typeof value === "string" && value.trim() ? value.trim() : fallback

const bool = (value: unknown, fallback: boolean) =>
  typeof value === "boolean" ? value : fallback

const money = (value: unknown, fallback: number): number => {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : fallback
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
  }
  return fallback
}

export function normalizeConfig(raw: unknown): BoardConfig {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const autonomy =
    input.autonomy === "strict" || input.autonomy === "autonomous" || input.autonomy === "balanced"
      ? input.autonomy
      : DEFAULT_CONFIG.autonomy
  const preset = autonomyPreset(autonomy)
  return {
    version: 1,
    paused: bool(input.paused, DEFAULT_CONFIG.paused),
    autonomy,
    auto_triage: bool(input.auto_triage, preset.auto_triage),
    max_concurrent: clamp(input.max_concurrent, preset.max_concurrent, 1, 8),
    max_tasks_per_hour: clamp(input.max_tasks_per_hour, DEFAULT_CONFIG.max_tasks_per_hour, 1, 100),
    max_depth: clamp(input.max_depth, DEFAULT_CONFIG.max_depth, 1, 6),
    attempt_cap: clamp(input.attempt_cap, preset.attempt_cap, 1, 6),
    daily_budget_usd: money(input.daily_budget_usd, DEFAULT_CONFIG.daily_budget_usd),
    planner_agent: str(input.planner_agent, DEFAULT_CONFIG.planner_agent),
    worker_agent: str(input.worker_agent, DEFAULT_CONFIG.worker_agent),
    review_required_labels: Array.isArray(input.review_required_labels)
      ? input.review_required_labels.filter((v): v is string => typeof v === "string")
      : [...DEFAULT_CONFIG.review_required_labels],
    lease_minutes: clamp(input.lease_minutes, DEFAULT_CONFIG.lease_minutes, 5, 240),
  }
}

/**
 * Merge an RPC config patch over the current config. Changing the autonomy dial
 * also moves the soft limits unless the patch sets them explicitly.
 */
export function applyConfigPatch(current: BoardConfig, patch: Record<string, unknown>): BoardConfig {
  const merged: Record<string, unknown> = { ...current, ...patch }
  if (patch.autonomy === "strict" || patch.autonomy === "autonomous" || patch.autonomy === "balanced") {
    const preset = autonomyPreset(patch.autonomy)
    if (!Object.prototype.hasOwnProperty.call(patch, "auto_triage")) merged.auto_triage = preset.auto_triage
    if (!Object.prototype.hasOwnProperty.call(patch, "max_concurrent")) merged.max_concurrent = preset.max_concurrent
    if (!Object.prototype.hasOwnProperty.call(patch, "attempt_cap")) merged.attempt_cap = preset.attempt_cap
  }
  return normalizeConfig(merged)
}

export function parseConfig(raw: string): BoardConfig {
  try {
    const parsed = YAML.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_CONFIG, paused: true }
    }
    return normalizeConfig(parsed)
  } catch {
    // A corrupt config must fail closed so a broken kill switch cannot resume the board.
    return { ...DEFAULT_CONFIG, paused: true }
  }
}

export function serializeConfig(config: BoardConfig): string {
  const ordered: Record<string, unknown> = {
    version: 1,
    autonomy: config.autonomy,
    paused: config.paused,
    auto_triage: config.auto_triage,
    max_concurrent: config.max_concurrent,
    max_tasks_per_hour: config.max_tasks_per_hour,
    max_depth: config.max_depth,
    attempt_cap: config.attempt_cap,
    daily_budget_usd: config.daily_budget_usd,
    lease_minutes: config.lease_minutes,
    planner_agent: config.planner_agent,
    worker_agent: config.worker_agent,
    review_required_labels: config.review_required_labels,
  }
  return [
    "# OpenKaban board settings. Committed to Git.",
    "# autonomy: strict | balanced | autonomous  (soft limits only)",
    YAML.stringify(ordered).trimEnd(),
    "",
  ].join("\n")
}
