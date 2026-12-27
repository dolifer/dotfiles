// tm-core/governor.ts — when a context is full enough to hand off; one decision for every provider

import type { TmConfig } from "./config.ts"
import type { Usage } from "./usage.ts"

// Restarts allowed with no step closed in between
export const MAX_RESTARTS = 2

export type GovernorConfig = Pick<TmConfig, "governor" | "softAt" | "hardAt" | "softTokens" | "hardTokens">
export type Limits = { soft: number; hard: number }
export type Decision =
  | { state: "off" | "unknown" }
  | { state: "ok" | "soft" | "hard" | "pause"; tokens: number; limits: Limits }

// The lower of percent and tokens wins. An unknown window leaves the token limits.
export function contextLimits(window: number | null, cfg: GovernorConfig): Limits {
  const limit = (percent: number, tokens: number) =>
    window ? Math.min(Math.floor(window * percent / 100), tokens) : tokens
  return { soft: limit(cfg.softAt, cfg.softTokens), hard: limit(cfg.hardAt, cfg.hardTokens) }
}

// restarts: how many the caller made since a step last closed
export function decide(usage: Usage, cfg: GovernorConfig, restarts = 0): Decision {
  if (cfg.governor === "off") return { state: "off" }
  const { tokens, window } = usage
  if (tokens === null) return { state: "unknown" }
  const limits = contextLimits(window, cfg)
  const state = tokens >= limits.hard ? "hard" : tokens >= limits.soft ? "soft" : "ok"
  return { state: state !== "ok" && restarts >= MAX_RESTARTS ? "pause" : state, tokens, limits }
}
