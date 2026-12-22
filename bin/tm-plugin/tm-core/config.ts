// tm-core/config.ts — settings shared by /tm-config and `tm config`

import { AUTONOMY_LEVELS } from "./types.ts"
import type { Autonomy } from "./types.ts"
import { isAutonomy } from "./spec.ts"
import { DEFAULT_PROVIDERS, DEFAULT_ROUTING, STEP_KINDS, formatRoute, parseProviders, parseRouteSetting, tableRoute } from "./routing.ts"
import type { Route } from "./routing.ts"

export const CONFIG_DEFAULTS = {
  adhdMode:           "on"     as "on" | "off",
  workRules:          "on"     as "on" | "off",
  warnAt:             70,
  proposeAt:          85,
  blockAt:            95,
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

export function formatConfig(cfg: TmConfig, edit: string): string {
  return [
    `tm config  (edit: ${edit} <key> <value>)`,
        "",
        `  adhdMode           ${cfg.adhdMode}`,
        `  workRules          ${cfg.workRules}`,
        `  warnAt             ${cfg.warnAt}%`,
        `  proposeAt          ${cfg.proposeAt}%`,
        `  blockAt            ${cfg.blockAt}%`,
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
        `  stored at ~/.claude/tasks/.tm-config.json`,
  ].join("\n")
}

// value is for display, stored is what goes into .tm-config.json under the key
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
  if (typeof def === "number") value = Number(raw)
  if (typeof def === "boolean") value = raw === "true" || raw === "1" || raw === "on"
  if (Number.isNaN(value)) return { ok: false, error: `${key} must be a number` }
  if (key === "autonomy" && !isAutonomy(raw)) return { ok: false, error: `autonomy must be one of: ${AUTONOMY_LEVELS.join(", ")}` }
  return { ok: true, value, stored: value, cfg: { ...cfg, [key]: value } as TmConfig }
}
