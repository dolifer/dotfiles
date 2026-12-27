// tm-core/plan.ts — the planning brief shared by /tm-plan and `tm plan`

import type { Step } from "./types.ts"
import { DEFAULT_PROVIDERS, STEP_KINDS, formatRoute, tableRoute } from "./routing.ts"
import type { RoutingConfig } from "./routing.ts"

// The routing table as the planner sees it: kind -> agent model, for enabled providers only
export function routingTable(cfg: RoutingConfig = {}): string {
  const on = cfg.providers ?? DEFAULT_PROVIDERS
  return STEP_KINDS.map(k => {
    const r = tableRoute(k, cfg)
    return `${k} -> ${formatRoute(r)}${r.agent === "claude" || on.includes(r.agent) ? "" : " (provider disabled: runs as claude)"}`
  }).join("; ")
}

export const PLAN_SYSTEM = `You plan or refine the steps for a task. Output a numbered step list in this exact format:

Steps for: <task title>

1. <step title> — <1-line description of what done looks like>
   deps: <step numbers this needs first, or "none">
   owns: <paths or globs this step edits>
   checks: <commands that prove it works, in backticks>
   gate: <none | review | human>
   kind: <plan | review | security | infra | implement | test | docs | search | other>
   route: <agent model [effort], from the routing table below>
2. ...

Open questions:
1. <decision only the user can make, or "none">

Then:
Estimated complexity: <X steps, ~Y hours>
Highest-risk step: <N> — <reason>

Rules: 3–10 steps. Imperative titles (3–8 words). "Done looks like" is concrete and testable. Order by dependency. Steps whose owns overlap must depend on each other. Use gate human only for irreversible or taste decisions. Open questions list only what the user must decide (secrets, spending, irreversible steps, product choices); never questions you can answer from the repo. Choose the smallest plan that meets the goal. Flag the highest-risk step. Give every step a kind and propose its route from the routing table: use the table's agent and model for that kind, and deviate only with a one-line reason. Infra and production changes stay on claude. Use haiku only for simple tasks and small edits, never for a long step: it ignores the context wrap-up message. Claude effort: low is the default. Use high only for a step that needs hard reasoning or calculation (design, concurrency, security, a bug with no known cause) and give a one-line reason. Do not propose xhigh, max or fable: they cost more time and money for no better result. The user approves kinds and routes together with the plan.`

export function planRequest(taskId: string, title: string, steps: readonly Step[], notes: string, cfg: RoutingConfig = {}): string {
  const existing = steps.length ? steps.map(s => `${s.n}. [${s.status}] ${s.title}`).join("\n") : "(none yet)"
  return `Task: ${taskId}${title ? ` — ${title}` : ""}
Existing steps:
${existing}

Routing table (kind -> agent model): ${routingTable(cfg)}
${notes ? `\nExtra context: ${notes}` : ""}

Propose the full step list (replace or refine existing steps as needed).`
}
