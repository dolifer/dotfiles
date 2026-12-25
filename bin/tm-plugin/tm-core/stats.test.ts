import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1"
import { formatDuration, formatStats, taskStats } from "./stats.ts"
import type { StepStatus, Task, TmEvent } from "./types.ts"

const task = (...statuses: StepStatus[]): Task => ({
  id: "TM-001", slug: "TM-001-x", title: "x", status: "active", project: "p", projectRoot: "/p",
  created: "2026-01-01", activeStep: 1, notes: "",
  steps: statuses.map((status, i) => ({ n: i + 1, title: `step ${i + 1}`, status })),
})

const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString()
const created: TmEvent = { ts: at(0), task: "TM-001", type: "task.created" }
const status = (min: number, step: number, to: StepStatus): TmEvent =>
  ({ ts: at(min), task: "TM-001", type: "step.status", step, to })
const now = Date.parse(at(60))

Deno.test("taskStats: step 1 counts from creation, the open step up to now", () => {
  const s = taskStats(task("done", "active", "pending"), [created, status(10, 1, "done"), status(10, 2, "active")], now)
  assertEquals(s.steps.map(x => x.ms), [10 * 60_000, 50 * 60_000, null])
  assertEquals([s.done, s.total, s.ms], [1, 3, 60 * 60_000])
})

Deno.test("taskStats: time waiting in review is not counted", () => {
  const events = [created, status(5, 1, "review"), status(40, 1, "active"), status(45, 1, "done")]
  assertEquals(taskStats(task("done"), events, now).steps[0].ms, 10 * 60_000)
})

Deno.test("taskStats: retries, blocked and failed", () => {
  const dispatch = (attempt: number): TmEvent => ({ ts: at(1), task: "TM-001", type: "run.dispatch", step: 1, attempt })
  const s = taskStats(task("failed", "blocked"), [dispatch(1), dispatch(2)], now)
  assertEquals([s.retries, s.failed, s.blocked, s.ms], [1, 1, 1, null])
})

Deno.test("taskStats: a step back to pending keeps its time; one never started has none", () => {
  const events = [created, status(30, 1, "failed"), status(31, 1, "pending")]
  assertEquals(taskStats(task("pending"), events, now).steps[0].ms, 30 * 60_000)
  assertEquals(taskStats(task("pending"), [created], now).steps[0].ms, null)
})

Deno.test("taskStats: step 1 of a task planned later starts at planning", () => {
  const planned: TmEvent = { ts: at(48), task: "TM-001", type: "task.planned" }
  assertEquals(taskStats(task("active"), [created, planned], now).steps[0].ms, 12 * 60_000)
})

Deno.test("formatDuration and formatStats", () => {
  assertEquals([null, 30_000, 5 * 60_000, 65 * 60_000, 25 * 3_600_000].map(formatDuration), ["-", "<1m", "5m", "1h 5m", "1d 1h"])
  const out = formatStats(taskStats(task("active"), [created], now, new Map([[1, "claude opus"]])))
  assertStringIncludes(out, "0/1 done · 1h 0m")
  assertStringIncludes(out, "▶ 1. step 1 · 1h 0m · planned claude opus")
})
