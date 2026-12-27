// tm-core/config.ts — settings shared by /tm-config and `tm config`

import { AUTONOMY_LEVELS } from "./types.ts"
import type { Autonomy } from "./types.ts"
import { isAutonomy } from "./spec.ts"
import { storePaths } from "./store.ts"
import { DEFAULT_PROVIDERS, DEFAULT_ROUTING, STEP_KINDS, formatRoute, parseProviders, parseRouteSetting, tableRoute } from "./routing.ts"
import type { Route } from "./routing.ts"

const STRING_OPTIONS: Partial<Record<keyof TmConfig, readonly string[]>> = {
  adhdMode: ["on", "off"],
  workRules: ["on", "off"],
  stepModel: ["haiku", "sonnet", "opus"],
  governor: ["on", "off"],
  auditMode: ["silent", "badge", "full"],
  reviewAgent: ["claude", "codex"],
}

export const CONFIG_DEFAULTS = {
  adhdMode:           "on"     as "on" | "off",
  workRules:          "on"     as "on" | "off",
  governor:           "on"     as "on" | "off",
  softAt:             40,
  hardAt:             60,
  softTokens:         120000,
  hardTokens:         180000,
  autoAdvance:        false,
  stopOnStepComplete: true,
  stepModel:          "sonnet" as "haiku" | "sonnet" | "opus",
  auditMode:          "badge"  as "silent" | "badge" | "full",
  ghIssues:           false,
  autonomy:           "guided" as Autonomy,
  maxParallel:        3,
  reviewAgent:        "claude" as "claude" | "codex",
  prNoToolNames:      true,
  commitSteps:        true,
  providers:          [...DEFAULT_PROVIDERS],
  routing:            { ...DEFAULT_ROUTING } as Record<string, Route>,
}
export type TmConfig = typeof CONFIG_DEFAULTS

// Build the plugin seed from the same key/default registry used by the CLI.
export function configFromPluginOptions(options: Readonly<Record<string, unknown>>): TmConfig {
  let cfg: TmConfig = { ...CONFIG_DEFAULTS }
  for (const [key, fallback] of Object.entries(CONFIG_DEFAULTS)) {
    const option = options[key]
    if (option === undefined || option === null || typeof fallback === "object") continue
    const result = setConfig(cfg, key, String(option))
    if (!result.ok) throw new Error(`Invalid plugin option ${key}: ${result.error}`)
    cfg = result.cfg
  }
  return cfg
}

export function formatConfig(cfg: TmConfig, edit: string): string {
  return [
    `tm config  (edit: ${edit} <key> <value>)`,
        "",
        `  adhdMode           ${cfg.adhdMode}`,
        `  workRules          ${cfg.workRules}`,
        `  governor           ${cfg.governor}  (hand off before the context fills; the lower of % and tokens wins)`,
        `  softAt             ${cfg.softAt}%  (finish the step, then hand off)`,
        `  hardAt             ${cfg.hardAt}%  (stop mid-step)`,
        `  softTokens         ${cfg.softTokens}`,
        `  hardTokens         ${cfg.hardTokens}`,
        `  autoAdvance        ${cfg.autoAdvance}`,
        `  stopOnStepComplete ${cfg.stopOnStepComplete}`,
        `  stepModel          ${cfg.stepModel}`,
        `  auditMode          ${cfg.auditMode}`,
        `  ghIssues           ${cfg.ghIssues}`,
        `  autonomy           ${cfg.autonomy}  (guided | auto-step | auto-task; a task's spec can override)`,
        `  maxParallel        ${cfg.maxParallel}  (steps tm run starts at once)`,
        `  reviewAgent        ${cfg.reviewAgent}  (claude | codex: reviews before the first push)`,
        `  prNoToolNames      ${cfg.prNoToolNames}  (tm pr open refuses tool names and attribution lines)`,
        `  commitSteps        ${cfg.commitSteps}  (a step that closes with passing checks commits the files it owns)`,
        `  providers          ${cfg.providers.join(",")}  (agents tm may route steps to; claude is always the fallback)`,
        `  routing            step kind -> agent model [effort]  (edit: ${edit} routing <kind> <agent> <model> [effort] | <kind> default)`,
        ...STEP_KINDS.map(k => `    ${k.padEnd(10)} ${formatRoute(tableRoute(k, cfg))}`),
        "",
        `  stored at ${storePaths("~").configJson}`,
  ].join("\n")
}

// value is for display, stored is what goes into config.json under the key
export function setConfig(cfg: TmConfig, key: string, raw: string): { ok: true; cfg: TmConfig; value: string | number | boolean; stored: unknown } | { ok: false; error: string } {
  const keys = Object.keys(CONFIG_DEFAULTS)
  if (!keys.includes(key)) return { ok: false, error: `Unknown key: ${key}\nValid: ${keys.join(", ")}` }
  if (key === "providers") {
    const p = parseProviders(raw)
    return p.ok ? { ok: true, value: p.value.join(","), stored: p.value, cfg: { ...cfg, providers: p.value } } : p
  }
  if (key === "routing") {
    const r = parseRouteSetting(raw)
    if (!r.ok) return r
    const next = { ...cfg.routing }
    if (r.value.route) next[r.value.kind] = r.value.route
    else delete next[r.value.kind]
    return { ok: true, value: `${r.value.kind} -> ${formatRoute(tableRoute(r.value.kind, { routing: next }))}`, stored: next, cfg: { ...cfg, routing: next } }
  }
  const def = CONFIG_DEFAULTS[key as keyof TmConfig]
  let value: string | number | boolean = raw
  if (typeof def === "number") {
    const number = Number(raw)
    if (!raw.trim() || !Number.isFinite(number)) return { ok: false, error: `${key} must be a finite number` }
    if (key === "maxParallel" && (!Number.isSafeInteger(number) || number < 1)) {
      return { ok: false, error: "maxParallel must be a positive integer" }
    }
    if ((key === "softAt" || key === "hardAt") && (number < 0 || number > 100)) {
      return { ok: false, error: `${key} must be between 0 and 100` }
    }
    if ((key === "softTokens" || key === "hardTokens") && (!Number.isSafeInteger(number) || number < 1)) {
      return { ok: false, error: `${key} must be a positive integer` }
    }
    value = number
  }
  if (typeof def === "boolean") {
    const boolean = raw.trim().toLowerCase()
    if (["true", "1", "on"].includes(boolean)) value = true
    else if (["false", "0", "off"].includes(boolean)) value = false
    else return { ok: false, error: `${key} must be true or false` }
  }
  const choices = STRING_OPTIONS[key as keyof TmConfig]
  if (choices && !choices.includes(raw)) return { ok: false, error: `${key} must be one of: ${choices.join(", ")}` }
  if (key === "autonomy" && !isAutonomy(raw)) return { ok: false, error: `autonomy must be one of: ${AUTONOMY_LEVELS.join(", ")}` }
  return { ok: true, value, stored: value, cfg: { ...cfg, [key]: value } as TmConfig }
}
