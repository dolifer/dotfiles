// tm-core/coordinator.ts — what `tm run` does next, as a pure function of the task folder.
// The coordinator (a Claude session following /tm-run, later Orca) only executes what this decides:
// which steps to hand to workers, what is still in flight, and when to stop.
// Everything is rebuilt from task.md, the step files, spec.md and events.jsonl, so a run that was
// interrupted resumes without starting anything twice.

import type { Autonomy, Spec, StepDetail, StopLine, Task, TmEvent } from "./types.ts"
import { nextSteps } from "./graph.ts"
import type { Claim } from "./checkout.ts"
import { reviewPassed } from "./review.ts"
import { openedPr } from "./pr.ts"
import { formatRoute } from "./routing.ts"
import type { PickedRoute, StepKind } from "./routing.ts"

export const DEFAULT_MAX_PARALLEL = 3
// ~2,000 tokens at ~4 characters a token
export const BRIEF_MAX_CHARS = 8000
// Replacements one step gets for running out of context; the next handoff stops the run
export const MAX_HANDOFFS = 2

// ── stop line ────────────────────────────────────────────────────────────────

export type StopPermits = {
  readonly runSteps: boolean
  readonly commit: boolean
  readonly push: boolean
  readonly openPr: boolean
  readonly merge: boolean
}

// What the stop line allows. Nothing past it, ever: `local` never pushes, `pr` never merges.
export function stopLinePermits(line: StopLine): StopPermits {
  switch (line) {
    case "plan":   return { runSteps: false, commit: false, push: false, openPr: false, merge: false }
    case "local":  return { runSteps: true,  commit: true,  push: false, openPr: false, merge: false }
    case "pr":     return { runSteps: true,  commit: true,  push: true,  openPr: true,  merge: false }
    case "merged": return { runSteps: true,  commit: true,  push: true,  openPr: true,  merge: true }
  }
}

export function permitsLine(p: StopPermits): string {
  const yes = (["commit", "push", "openPr", "merge"] as const).filter(k => p[k])
  const no = (["commit", "push", "openPr", "merge"] as const).filter(k => !p[k])
  const name = (k: string) => k === "openPr" ? "open a PR" : k
  return [
    yes.length ? `allowed: ${yes.map(name).join(", ")}` : "",
    no.length ? `never: ${no.map(name).join(", ")}` : "",
  ].filter(Boolean).join("; ")
}

// ── dispatch records ─────────────────────────────────────────────────────────

export type DispatchRecord = { readonly step: number; readonly id: string; readonly attempt: number; readonly ts: string }

// Latest dispatch per step, from events.jsonl
export function dispatches(events: readonly TmEvent[]): Map<number, DispatchRecord> {
  const out = new Map<number, DispatchRecord>()
  for (const e of events) {
    if (e.type !== "run.dispatch" || e.step === undefined || !e.id) continue
    out.set(e.step, { step: e.step, id: e.id, attempt: e.attempt ?? 1, ts: e.ts })
  }
  return out
}

export function dispatchId(task: string, step: number, attempt: number): string {
  return `${task}-s${step}-a${attempt}`
}

// Last note of an event type per step (the open question of a blocked step, the reason of a failed one)
function lastNote(events: readonly TmEvent[], type: TmEvent["type"]): Map<number, string> {
  const out = new Map<number, string>()
  for (const e of events) if (e.type === type && e.step !== undefined) out.set(e.step, e.note ?? "")
  return out
}

// Handoffs of a step since its last retry
export function handoffCount(events: readonly TmEvent[], step: number): number {
  let n = 0
  for (const e of events) {
    if (e.step !== step) continue
    if (e.type === "step.handoff") n++
    if (e.type === "step.status" && e.note === "retry") n = 0
  }
  return n
}

// The step's latest worker saved a handoff; its replacement starts once it has finished
export function handedOff(events: readonly TmEvent[], step: number): boolean {
  let pending = false
  for (const e of events) {
    if (e.step !== step) continue
    if (e.type === "step.handoff") pending = true
    if (e.type === "run.dispatch") pending = false
  }
  return pending
}

// A step still running must be closed as failed first: --retry refuses it until then
export const tooManyHandoffs = (n: number, isRunning = false) =>
  `step ${n} handed off more than ${MAX_HANDOFFS} times: it does not fit one context; ` +
  `${isRunning ? `once its worker has finished, tm run --redispatch ${n} marks it failed; then ` : ""}make it smaller (tm step ${n} --from-stdin), then tm run --retry ${n}`

// ── the decision ─────────────────────────────────────────────────────────────

export type Dispatch = {
  readonly n: number
  readonly title: string
  readonly id: string
  readonly attempt: number
  readonly agent?: string       // the step's own choice
  readonly model?: string
  readonly kind?: StepKind
  readonly effort?: string
  readonly route?: PickedRoute  // where tm sends it, filled in by the caller that knows the providers
}

export type InFlight = { readonly n: number; readonly title: string; readonly id?: string; readonly since?: string; readonly handedOff?: boolean }

export type StopKind = "autonomy" | "plan" | "review" | "pr" | "done" | "gate" | "blocked" | "handoff"

export type RunPlan = {
  readonly task: string
  readonly autonomy: Autonomy
  readonly stopLine: StopLine
  readonly permits: StopPermits
  readonly dispatch: readonly Dispatch[]
  readonly inFlight: readonly InFlight[]
  readonly review: readonly number[]
  readonly questions: readonly { readonly n: number; readonly question: string }[]
  readonly failed: readonly { readonly n: number; readonly reason: string }[]
  readonly waiting: readonly { readonly n: number; readonly reason: string; readonly otherTask?: string }[]
  readonly notes?: readonly string[]
  readonly stop?: { readonly kind: StopKind; readonly reason: string }
}

export type RunOptions = {
  readonly autonomy: Autonomy
  readonly maxParallel?: number
  readonly head?: string        // current commit; a review verdict counts only for the head it saw
  readonly claims?: readonly Claim[]   // steps in progress in this checkout
}

export function decideRun(
  task: Task,
  details: ReadonlyMap<number, StepDetail | null>,
  spec: Spec | null,
  events: readonly TmEvent[],
  opts: RunOptions,
): RunPlan {
  const stopLine: StopLine = spec?.stopLine ?? "pr"
  const permits = stopLinePermits(stopLine)
  const next = nextSteps(task, details, spec, opts.claims)
  const sent = dispatches(events)
  const asks = lastNote(events, "step.ask")
  const fails = lastNote(events, "step.fail")
  const title = (n: number) => task.steps.find(s => s.n === n)?.title ?? ""

  const inFlight: InFlight[] = task.steps.filter(s => s.status === "running").map(s => {
    const d = sent.get(s.n)
    return { n: s.n, title: s.title, ...(d ? { id: d.id, since: d.ts } : {}), ...(handedOff(events, s.n) ? { handedOff: true } : {}) }
  })
  const review = task.steps.filter(s => s.status === "review").map(s => s.n)
  const questions = task.steps.filter(s => s.status === "blocked").map(s => ({ n: s.n, question: asks.get(s.n) ?? "" }))
  const failed = task.steps.filter(s => s.status === "failed").map(s => ({ n: s.n, reason: fails.get(s.n) ?? "" }))
  const waiting = next.waiting.map(w => ({ n: w.n, reason: w.reason, ...(w.otherTask ? { otherTask: w.otherTask } : {}) }))
  const base = { task: task.id, autonomy: opts.autonomy, stopLine, permits, inFlight, review, questions, failed, waiting, ...(next.notes.length ? { notes: next.notes } : {}) }
  const stopped = (kind: StopKind, reason: string): RunPlan => ({ ...base, dispatch: [], stop: { kind, reason } })
  // every command names the task: whoever runs it may hold none, or another
  const at = `--task ${task.id}`

  if (opts.autonomy !== "auto-task") {
    return stopped("autonomy", `autonomy is ${opts.autonomy}: tm run needs auto-task (tm spec autonomy auto-task ${at})`)
  }
  if (next.done && permits.push && !reviewPassed(events, opts.head)) {
    return stopped("review", `all steps done; before the first push a read-only reviewer checks the change: tm reviewer brief ${at}`)
  }
  const pr = openedPr(events)
  if (next.done && permits.openPr && !pr) {
    return stopped("pr", `all steps done and reviewed; open the PR: tm pr open ${at}`)
  }
  if (next.done) {
    const tail = stopLine === "local" ? "stop line local: steps are committed, never pushed"
      : stopLine === "pr" ? `stop line pr: PR ${pr} is open; tend it with tm pr status ${at}, merging is the user's`
      : stopLine === "merged" ? `stop line merged: PR ${pr} may merge once it is approved and CI passes`
      : "stop line plan"
    return stopped("done", `all steps done; ${tail}`)
  }
  if (!permits.runSteps) return stopped("plan", "stop line plan: planning only, no step runs")
  const spent = task.steps.find(s => s.status !== "done" && s.status !== "skipped" && handoffCount(events, s.n) > MAX_HANDOFFS)
  if (spent) return stopped("handoff", tooManyHandoffs(spent.n, spent.status === "running"))

  const slots = Math.max(0, (opts.maxParallel ?? DEFAULT_MAX_PARALLEL) - inFlight.length)
  const dispatch: Dispatch[] = next.ready.slice(0, slots).map(r => {
    const attempt = (sent.get(r.n)?.attempt ?? 0) + 1
    return {
      n: r.n, title: r.title, id: dispatchId(task.id, r.n, attempt), attempt,
      ...(r.agent ? { agent: r.agent } : {}),
      ...(r.model ? { model: r.model } : {}),
      kind: r.kind,
      ...(r.effort ? { effort: r.effort } : {}),
    }
  })
  if (dispatch.length || inFlight.length) return { ...base, dispatch }

  if (review.length) return stopped("gate", `step ${review.join(", ")} waits for review: tm accept <n> ${at}`)
  const reason = next.blocker
    || (questions.length ? `step ${questions.map(q => q.n).join(", ")} asked a question: tm ask <n> --answer <text> ${at}` : "")
    || (failed.length ? `step ${failed.map(f => f.n).join(", ")} failed: fix it, then tm run --retry <n> ${at}` : "")
    || `nothing can start: ${waiting.map(w => `step ${w.n} ${w.reason}`).join("; ") || title(task.activeStep)}`
  return stopped("blocked", reason)
}

// ── human view ───────────────────────────────────────────────────────────────

export function formatRun(plan: RunPlan): string {
  const at = `--task ${plan.task}`
  const lines = [`${plan.task} · ${plan.autonomy} · stop line ${plan.stopLine} (${permitsLine(plan.permits)})`]
  for (const d of plan.dispatch) {
    const on = d.route ? `, ${d.route.kind} on ${formatRoute(d.route)}${d.route.fallbackFrom ? ` (was ${d.route.fallbackFrom})` : ""}` : `${d.agent ? `, agent ${d.agent}` : ""}${d.model ? `, model ${d.model}` : ""}`
    lines.push(`▶ start step ${d.n}: ${d.title}  [${d.id}${on}]`)
    lines.push(`    brief: tm brief ${d.n} ${at}`)
  }
  for (const f of plan.inFlight) lines.push(f.handedOff
    ? `◐ step ${f.n} handed off; replace it only after its worker has finished (subagent: tm run --redispatch ${f.n} ${at})`
    : `◐ step ${f.n} running${f.id ? ` (${f.id} since ${f.since})` : ""}`)
  for (const n of plan.review) lines.push(`? step ${n} waits for review: tm accept ${n} ${at}`)
  for (const q of plan.questions) lines.push(`! step ${q.n} asks: ${q.question}  → tm ask ${q.n} --answer <text> ${at}`)
  for (const f of plan.failed) lines.push(`✗ step ${f.n} failed: ${f.reason}  → tm run --retry ${f.n} ${at}`)
  // a stop reason already says what the steps wait for
  if (!plan.stop) for (const w of plan.waiting) if (w.otherTask) lines.push(`○ step ${w.n} waits: ${w.reason}`)
  for (const n of plan.notes ?? []) lines.push(`  note: ${n}`)
  if (plan.stop) lines.push(`■ stop: ${plan.stop.reason}`)
  return lines.join("\n")
}

// ── worker brief ─────────────────────────────────────────────────────────────

// Text under a "## <heading>" up to the next "## " heading
export function section(md: string, heading: string): string {
  const m = md.match(new RegExp(`(?:^|\\n)## ${heading}\\n([\\s\\S]*?)(?=\\n## |$)`))
  const text = m ? m[1].trim() : ""
  return text === "(none)" ? "" : text
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + "…"
}

export type BriefInput = {
  readonly task: Task
  readonly step: number
  readonly detail: StepDetail | null
  readonly spec: Spec | null
  readonly checkout?: string                                        // where the task's work happens
  readonly stepNotes?: string                                       // "## Notes" of step-N.md (questions and answers)
  readonly handoff?: string                                         // notes of the workers that ran out of context; never clipped
  readonly deps?: readonly { readonly n: number; readonly title: string; readonly evidence: string }[]
}

// A self-contained brief: a worker starts fresh and reads nothing else to begin.
export function buildBrief(input: BriefInput): string {
  const { task, step, detail, spec } = input
  const title = task.steps.find(s => s.n === step)?.title ?? detail?.title ?? `step ${step}`
  const permits = stopLinePermits(spec?.stopLine ?? "pr")
  // a worker may have a session of its own (Orca, Codex, Copilot), which holds no task: name it in every command
  const tm = "TM_ROLE=worker tm"
  const at = `--task ${task.id}`
  const out: string[] = [
    `# Worker brief: ${task.id} step ${step} — ${title}`,
    "",
    `You are a tm worker for task "${task.title}". Do this step only; other steps belong to other workers.`,
  ]
  if (input.checkout) out.push("", `Work in \`${input.checkout}\`: edit files and run commands there.`)

  if (spec?.goal) out.push("", "## Goal", clip(spec.goal, 800))
  if (spec?.constraints.length) out.push("", "## Constraints", ...spec.constraints.slice(0, 10).map(c => `- ${clip(c, 200)}`))
  if (spec?.decisions.length) {
    out.push("", "## Decisions", ...spec.decisions.slice(-8).map(d => `- ${clip(d.text, 200)}`))
  }

  out.push("", "## This step")
  if (detail?.body) out.push(clip(detail.body, 1500))
  if (detail?.acceptance.length) out.push("", "Acceptance (each needs a proof):", ...detail.acceptance.map(a => `- ${a}`))
  out.push("", detail?.owns?.length ? `Edit only: ${detail.owns.join(", ")}` : "Edit only what this step needs.")
  if (detail?.checks?.length) out.push(`Checks that must pass: ${detail.checks.map(c => "`" + c + "`").join(", ")}`)
  if (detail?.refs.length) out.push(`References: ${detail.refs.join(", ")}`)

  const deps = (input.deps ?? []).filter(d => d.evidence.trim())
  if (deps.length) {
    out.push("", "## From earlier steps")
    for (const d of deps) out.push(`- step ${d.n} (${d.title}): ${clip(d.evidence.replace(/\s*\n\s*/g, " "), 500)}`)
  }
  if (input.stepNotes?.trim()) out.push("", "## Notes and answers so far", clip(input.stepNotes.trim(), 1000))

  const finish = [
    "",
    "",   // blank line before the heading: the context above is joined without a trailing newline
    "## Finish",
    `1. Run the checks yourself until they pass. Don't commit: ${permits.commit ? "tm done commits the files you own once the checks pass" : `stop line ${spec?.stopLine ?? "pr"} allows no commit`}. Workers never push, open PRs or merge; the coordinator does that.`,
    `2. Pipe evidence to \`${tm} done ${step} --evidence - ${at}\`: {"acceptance":[{"item":"<criterion>","proof":"<output, file:line or test>"}],"unverified":["..."],"notes":"what the next step should know"}. tm re-runs the checks; on a failure fix it and run done again.`,
    `3. A decision only the user can make: \`${tm} ask ${step} "<question>" ${at}\`, then stop.`,
    `4. Cannot finish: \`${tm} fail ${step} "<reason>" ${at}\`, then stop.`,
    "Never run tm run, tm accept or another step's commands. Reply with one line: done, asked or failed, and why.",
  ].join("\n")

  const handoff = input.handoff?.trim()
    ? `\n\n## Handoff from the previous worker\nContinue from here; do not redo what it lists as done.\n\n${input.handoff.trim()}`
    : ""
  // the handoff and the finish protocol always survive; context above them is clipped to fit the budget
  return clip(out.join("\n"), Math.max(2000, BRIEF_MAX_CHARS - finish.length - handoff.length)) + handoff + finish
}
