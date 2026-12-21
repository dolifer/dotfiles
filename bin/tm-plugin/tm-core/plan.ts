// tm-core/plan.ts — the planning brief shared by /tm-plan and `tm plan`

import type { Step } from "./types.ts"

export const PLAN_SYSTEM = `You plan or refine the steps for a task. Output a numbered step list in this exact format:

Steps for: <task title>

1. <step title> — <1-line description of what done looks like>
   deps: <step numbers this needs first, or "none">
   owns: <paths or globs this step edits>
   checks: <commands that prove it works, in backticks>
   gate: <none | review | human>
2. ...

Open questions:
1. <decision only the user can make, or "none">

Then:
Estimated complexity: <X steps, ~Y hours>
Highest-risk step: <N> — <reason>

Rules: 3–10 steps. Imperative titles (3–8 words). "Done looks like" is concrete and testable. Order by dependency. Steps whose owns overlap must depend on each other. Use gate human only for irreversible or taste decisions. Open questions list only what the user must decide (secrets, spending, irreversible steps, product choices); never questions you can answer from the repo. Choose the smallest plan that meets the goal. Flag the highest-risk step.`

export function planRequest(taskId: string, title: string, steps: readonly Step[], notes: string): string {
  const existing = steps.length ? steps.map(s => `${s.n}. [${s.status}] ${s.title}`).join("\n") : "(none yet)"
  return `Task: ${taskId}${title ? ` — ${title}` : ""}
Existing steps:
${existing}
${notes ? `\nExtra context: ${notes}` : ""}

Propose the full step list (replace or refine existing steps as needed).`
}
