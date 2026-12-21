// tm-core/config.ts — settings shared by /tm-config and `tm config`

import { AUTONOMY_LEVELS } from "./types.ts"
import type { Autonomy } from "./types.ts"
import { isAutonomy } from "./spec.ts"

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
        "",
        `  stored at ~/.claude/tasks/.tm-config.json`,
  ].join("\n")
}

export function setConfig(cfg: TmConfig, key: string, raw: string): { ok: true; cfg: TmConfig; value: string | number | boolean } | { ok: false; error: string } {
  const keys = Object.keys(CONFIG_DEFAULTS)
  if (!keys.includes(key)) return { ok: false, error: `Unknown key: ${key}\nValid: ${keys.join(", ")}` }
  const def = CONFIG_DEFAULTS[key as keyof TmConfig]
  let value: string | number | boolean = raw
  if (typeof def === "number") value = Number(raw)
  if (typeof def === "boolean") value = raw === "true" || raw === "1" || raw === "on"
  if (Number.isNaN(value)) return { ok: false, error: `${key} must be a number` }
  if (key === "autonomy" && !isAutonomy(raw)) return { ok: false, error: `autonomy must be one of: ${AUTONOMY_LEVELS.join(", ")}` }
  return { ok: true, value, cfg: { ...cfg, [key]: value } as TmConfig }
}
