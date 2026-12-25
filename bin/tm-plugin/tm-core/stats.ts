// tm-core/stats.ts — per-task numbers from the task and its event log. Pure.

import type { StepStatus, Task, TmEvent } from "./types.ts"

export type StepStats = {
  readonly n: number
  readonly title: string
  readonly status: StepStatus
  readonly ms: number | null   // clock time spent active or running; null = the log cannot tell
  readonly retries: number
  readonly route?: string      // planned from the current config; what ran can differ
}

export type TaskStats = {
  readonly task: string
  readonly title: string
  readonly total: number
  readonly done: number        // done or skipped
  readonly blocked: number
  readonly failed: number
  readonly retries: number
  readonly ms: number | null
  readonly steps: readonly StepStats[]
}

const working = (s: StepStatus | undefined) => s === "active" || s === "running"

function stepMs(n: number, status: StepStatus, events: readonly TmEvent[], now: number): number | null {
  // step 1 is active from creation, and no step.status event says so
  let since: number | undefined
  if (n === 1 && (working(status) || events.some(e => e.type === "step.status" && e.step === 1))) {
    // a task made without steps starts step 1 when it is planned
    const start = events.find(e => e.type === "task.planned") ?? events.find(e => e.type === "task.created")
    if (start) since = Date.parse(start.ts)
  }
  let total = 0
  let seen = false
  for (const e of events) {
    if (e.type !== "step.status" || e.step !== n) continue
    const at = Date.parse(e.ts)
    if (working(e.to)) {
      since ??= at
    } else if (since !== undefined) {
      total += at - since
      since = undefined
      seen = true
    }
  }
  if (since !== undefined) {
    total += now - since
    seen = true
  }
  return seen ? total : null
}

export function taskStats(
  task: Task,
  events: readonly TmEvent[],
  now: number,
  routes: ReadonlyMap<number, string> = new Map(),
): TaskStats {
  const steps = task.steps.map((s): StepStats => {
    const attempts = events
      .filter(e => e.type === "run.dispatch" && e.step === s.n)
      .map(e => e.attempt ?? 1)
    const route = routes.get(s.n)
    return {
      n: s.n,
      title: s.title,
      status: s.status,
      ms: stepMs(s.n, s.status, events, now),
      retries: Math.max(0, ...attempts.map(a => a - 1)),
      ...(route ? { route } : {}),
    }
  })
  const times = steps.flatMap(s => s.ms === null ? [] : [s.ms])
  return {
    task: task.id,
    title: task.title,
    total: steps.length,
    done: steps.filter(s => s.status === "done" || s.status === "skipped").length,
    blocked: steps.filter(s => s.status === "blocked").length,
    failed: steps.filter(s => s.status === "failed").length,
    retries: steps.reduce((sum, s) => sum + s.retries, 0),
    ms: times.length ? times.reduce((a, b) => a + b, 0) : null,
    steps,
  }
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "-"
  const min = Math.floor(ms / 60_000)
  if (min < 1) return "<1m"
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}h ${min % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

export const MARKS: Readonly<Record<StepStatus, string>> = {
  pending: "○", active: "▶", done: "✓", skipped: "-", running: "▶", review: "?", blocked: "!", failed: "✗",
}

export function formatStats(s: TaskStats): string {
  const head = [`${s.done}/${s.total} done`, formatDuration(s.ms)]
  if (s.blocked) head.push(`${s.blocked} blocked`)
  if (s.failed) head.push(`${s.failed} failed`)
  if (s.retries) head.push(`${s.retries} retries`)
  const rows = s.steps.map(x => [
    `  ${MARKS[x.status]} ${x.n}. ${x.title}`,
    formatDuration(x.ms),
    ...(x.retries ? [`retries ${x.retries}`] : []),
    ...(x.route ? [`planned ${x.route}`] : []),
  ].join(" · "))
  return [`${s.task} — ${s.title}`, head.join(" · "), "", ...rows].join("\n")
}
