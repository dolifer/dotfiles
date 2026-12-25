// tm-core/graph.ts — which steps can start now, and why the others wait.
// Pure: the CLI (`tm next`), the plugin and the coordinator all decide readiness here.

import type { Autonomy, Gate, Spec, StepDetail, Task } from "./types.ts"
import type { PickedRoute, StepKind } from "./routing.ts"
import { formatRoute } from "./routing.ts"
import { effectiveDeps, specState } from "./spec.ts"
import type { Claim } from "./checkout.ts"

export type ReadyStep = {
  readonly n: number
  readonly title: string
  readonly deps: readonly number[]
  readonly owns: readonly string[]
  readonly checks: readonly string[]
  readonly gate: Gate
  readonly model?: string
  readonly agent?: string
  readonly kind: StepKind
  readonly effort?: string
  readonly route?: PickedRoute  // filled in by the caller that knows the providers
}

export type WaitingStep = { readonly n: number; readonly title: string; readonly reason: string; readonly otherTask?: string }

export type NextResult = {
  readonly task: string
  readonly specState: "draft" | "approved" | "stale" | "missing"
  readonly stopLine: string
  readonly ready: readonly ReadyStep[]
  readonly waiting: readonly WaitingStep[]
  readonly inProgress: readonly number[]
  readonly done: boolean
  readonly notes: readonly string[]
  readonly blocker?: string     // task-level reason nothing can start
}

const FINISHED = new Set(["done", "skipped"])
const IN_FLIGHT = new Set(["running", "review"])

// "bin/tm-plugin/**" and "bin/tm-plugin/tm-core/x.ts" overlap; "docs/*" and "bin/*" do not.
// Globs are compared by their literal prefix, which errs on the side of overlap.
function prefix(glob: string): string {
  const cut = glob.search(/[*?[{]/)
  return (cut === -1 ? glob : glob.slice(0, cut)).replace(/^\.\//, "")
}

export function ownsOverlap(a: readonly string[], b: readonly string[]): boolean {
  // a step that does not say what it edits could touch anything
  if (!a.length || !b.length) return true
  return a.some(x => b.some(y => {
    const px = prefix(x), py = prefix(y)
    return px.startsWith(py) || py.startsWith(px)
  }))
}

export function nextSteps(
  task: Task,
  details: ReadonlyMap<number, StepDetail | null>,
  spec: Spec | null,
  claims: readonly Claim[] = [],   // steps in progress in this checkout (checkout.ts)
): NextResult {
  const state = spec ? specState(spec) : "missing"
  const base = {
    task: task.id,
    specState: state,
    stopLine: spec?.stopLine ?? "pr",
    inProgress: task.steps.filter(s => IN_FLIGHT.has(s.status)).map(s => s.n),
    done: task.steps.length > 0 && task.steps.every(s => FINISHED.has(s.status)),
  } as const

  const blocker =
    !spec ? "no spec.md: run tm spec to create one"
    : spec.openQuestions.length ? `${spec.openQuestions.length} open question(s) in the spec`
    : state !== "approved" ? (state === "stale" ? "spec edited after approval: re-approve it" : "spec not approved")
    : undefined

  const status = new Map(task.steps.map(s => [s.n, s.status]))
  const running = task.steps.filter(s => IN_FLIGHT.has(s.status))
  const ready: ReadyStep[] = []
  const waiting: WaitingStep[] = []
  const others = claims.filter(c => c.task !== task.id)

  for (const s of task.steps) {
    if (FINISHED.has(s.status) || IN_FLIGHT.has(s.status)) continue
    const d = details.get(s.n) ?? null
    const deps = effectiveDeps(s.n, d)
    const owns = d?.owns ?? []
    const wait = (reason: string) => waiting.push({ n: s.n, title: s.title, reason })

    if (s.status === "blocked") { wait("blocked: waiting on an answer"); continue }
    if (s.status === "failed")  { wait("failed: needs a retry or a fix"); continue }
    if (blocker) { wait(blocker); continue }
    const open = deps.filter(n => !FINISHED.has(status.get(n) ?? "pending"))
    if (open.length) { wait(`waiting on step ${open.join(", ")}`); continue }
    const clash = running.find(r => ownsOverlap(owns, details.get(r.n)?.owns ?? []))
    if (clash) { wait(`edits overlap running step ${clash.n}`); continue }
    // a step that names no paths neither blocks another task nor is blocked by one
    const other = owns.length ? others.find(c => c.owns.length && ownsOverlap(owns, c.owns)) : undefined
    if (other) {
      waiting.push({ n: s.n, title: s.title, otherTask: other.task, reason:
        `edits overlap ${other.task} step ${other.n}, in progress in this checkout; wait for it, or give this task its own checkout: tm worktree ${task.id}` })
      continue
    }
    // two ready steps with overlapping paths: the first one wins, the next waits for it
    const sibling = ready.find(r => ownsOverlap(owns, r.owns))
    if (sibling) { wait(`edits overlap step ${sibling.n}, which starts first`); continue }

    ready.push({
      n: s.n, title: s.title, deps, owns, checks: d?.checks ?? [], gate: d?.gate ?? "none",
      ...(d?.model ? { model: d.model } : {}),
      ...(d?.agent ? { agent: d.agent } : {}),
      kind: d?.kind ?? "other",
      ...(d?.effort ? { effort: d.effort } : {}),
    })
  }

  const unowned = ready.filter(r => !r.owns.length).map(r => r.n)
  const busy = [...new Set(others.map(c => `${c.task} step ${c.n}`))]
  const notes = unowned.length && busy.length
    ? [`step ${unowned.join(", ")} names no owned paths, so nothing keeps it apart from ${busy.join(", ")}, in progress in this checkout`]
    : []

  return { ...base, ready, waiting, notes, ...(blocker ? { blocker } : {}) }
}

// After a step's evidence passes: in guided mode you are the reviewer, so it is done.
// In auto modes a review or human gate parks it in "review" until `tm accept`.
export function statusAfterEvidence(autonomy: Autonomy, gate: Gate | undefined): "done" | "review" {
  if (autonomy === "guided") return "done"
  return gate === "review" || gate === "human" ? "review" : "done"
}

// Human view of nextSteps, shared by `tm next` and `/tm-next`.
export function formatNext(task: Task, next: NextResult, autonomy: Autonomy): string {
  const title = (n: number) => task.steps.find(s => s.n === n)
  const lines = [`${task.id} · ${autonomy} · spec ${next.specState} · stop line ${next.stopLine}`]
  if (next.done) return [...lines, "✓ all steps done"].join("\n")
  if (next.blocker) lines.push(`⛔ ${next.blocker}`)
  for (const r of next.ready) {
    lines.push(`▶ ${r.n}. ${r.title}${r.gate !== "none" ? ` [${r.gate} gate]` : ""}${r.route ? ` · ${r.kind}: ${formatRoute(r.route)}` : ""}`)
    for (const c of r.checks) lines.push(`    $ ${c}`)
  }
  for (const n of next.inProgress) lines.push(`◐ ${n}. ${title(n)?.title} (${title(n)?.status})`)
  for (const w of next.waiting) lines.push(`○ ${w.n}. ${w.title} — ${w.reason}`)
  for (const n of next.notes) lines.push(`  note: ${n}`)
  return lines.join("\n")
}
