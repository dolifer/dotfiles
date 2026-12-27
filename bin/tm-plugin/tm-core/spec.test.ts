// tm-core/spec.test.ts — spec.md, open-question answering, stop line, step graph fields
// Run: deno test bin/tm-plugin/tm-core/spec.test.ts

import { assertEquals, assert } from "jsr:@std/assert"
import {
  parseSpec, serialiseSpec, emptySpec, specHash, specState, approveSpec, answerQuestion,
  addQuestion, setStopLine, effectiveDeps, formatSpecStatus, isStopLine,
} from "./spec.ts"
import { markStepDone, parseStepDetail, serialiseStepDetail, parseTask, serialiseTask } from "./store.ts"
import type { Spec, StepDetail, Task, StepStatus } from "./types.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

const spec: Spec = {
  ...emptySpec("TM-007", "Autonomous tm", "Run tasks to their stop line"),
  nonGoals: ["Rex"],
  constraints: ["macOS only", "no Claude in commits"],
  decisions: [{ date: "2026-12-20", text: "Orca is the daily app" }],
  acceptance: ["a two-step task runs to its stop line"],
  openQuestions: ["Default stop line?", "Who reviews?", "Cache results?"],
}

Deno.test("[spec] round-trips through spec.md", () => {
  assertEquals(parseSpec(serialiseSpec(spec)), spec)
})

Deno.test("[spec] empty lists and goal survive the (none) placeholders", () => {
  const empty = emptySpec("TM-001", "Bare")
  assertEquals(parseSpec(serialiseSpec(empty)), empty)
})

Deno.test("[spec] defaults to stop line pr; unknown values fall back to pr", () => {
  assertEquals(emptySpec("TM-1", "x").stopLine, "pr")
  const raw = serialiseSpec(spec).replace("stop_line: pr", "stop_line: production")
  assertEquals(parseSpec(raw)?.stopLine, "pr")
  assert(isStopLine("merged") && !isStopLine("production"))
})

Deno.test("[spec] approval is refused while questions are open or the goal is empty", () => {
  const r = approveSpec(spec, "2026-12-20")
  assertEquals(r.ok, false)
  const noGoal = approveSpec({ ...spec, goal: "", openQuestions: [] }, "2026-12-20")
  assertEquals(noGoal.ok, false)
})

Deno.test("[spec] answering question 2 of 3 records a decision and renumbers the rest", () => {
  const r = answerQuestion(spec, 2, "Claude, read-only", "2026-12-21")
  assert(r.ok)
  assertEquals(r.spec.openQuestions, ["Default stop line?", "Cache results?"])
  assertEquals(r.spec.decisions.at(-1), { date: "2026-12-21", text: "Who reviews: Claude, read-only" })
  const md = serialiseSpec(r.spec)
  assert(md.includes("1. Default stop line?\n2. Cache results?"), md)
})

Deno.test("[spec] answering a missing question or with no text fails without changes", () => {
  assertEquals(answerQuestion(spec, 4, "x", "d").ok, false)
  assertEquals(answerQuestion(spec, 0, "x", "d").ok, false)
  assertEquals(answerQuestion(spec, 1, "  ", "d").ok, false)
})

Deno.test("[spec] approved spec is approved until edited; hand edits make it stale", () => {
  const ready = { ...spec, openQuestions: [] }
  const r = approveSpec(ready, "2026-12-20")
  assert(r.ok)
  assertEquals(specState(r.spec), "approved")
  assertEquals(r.spec.approvedHash, specHash(ready))
  const reloaded = parseSpec(serialiseSpec(r.spec))!
  assertEquals(specState(reloaded), "approved")
  const handEdited = parseSpec(serialiseSpec(r.spec).replace("macOS only", "macOS and Linux"))!
  assertEquals(specState(handEdited), "stale")
  assert(formatSpecStatus(handEdited).includes("edited after approval"))
})

Deno.test("[spec] adding a question or changing the stop line drops approval", () => {
  const r = approveSpec({ ...spec, openQuestions: [] }, "2026-12-20")
  assert(r.ok)
  const asked = addQuestion(r.spec, "Cache?")
  assertEquals([asked.status, asked.approvedHash, specState(asked)], ["draft", undefined, "draft"])
  const moved = setStopLine(r.spec, "local")
  assertEquals(specState(moved), "draft")
  assertEquals(setStopLine(r.spec, "pr"), r.spec)
})

// ── step graph ───────────────────────────────────────────────────────────────

const rich: StepDetail = {
  step: 3, task: "TM-007", title: "Wire the coordinator", body: "Pure state machine.",
  acceptance: ["restart duplicates nothing"], refs: ["FR-12"],
  deps: [1, 2], owns: ["bin/tm-plugin/tm-core/**", "bin/tm.ts"],
  checks: ["deno test --allow-all bin/tm-plugin/tm-core/", "deno check bin/tm.ts, then lint"],
  gate: "human", model: "opus", agent: "claude",
}

Deno.test("[steps] graph fields round-trip through step-N.md", () => {
  assertEquals(parseStepDetail(serialiseStepDetail(rich)), rich)
})

Deno.test("[steps] old step files parse with no graph fields and default deps", () => {
  const old = "---\nstep: 2\ntask: TM-001\n---\n\n## Old step\n\nBody text.\n\n## Acceptance\n- [ ] works\n"
  const d = parseStepDetail(old)!
  assertEquals(d, { step: 2, task: "TM-001", title: "Old step", body: "Body text.", acceptance: ["works"], refs: [] })
  assertEquals(effectiveDeps(2, d), [1])
  assertEquals(effectiveDeps(1, null), [])
})

Deno.test("[steps] a step with no body does not swallow the next section", () => {
  const d: StepDetail = { step: 1, task: "T", title: "Bare", acceptance: [], refs: [], owns: ["a/**"] }
  assertEquals(parseStepDetail(serialiseStepDetail(d)), d)
})

Deno.test("[steps] explicit empty deps means no dependencies", () => {
  const d = parseStepDetail("---\nstep: 4\ntask: T\ndeps: \n---\n\n## Free\n")!
  assertEquals(effectiveDeps(4, d), [])
})

Deno.test("[steps] every status survives task.md", () => {
  const statuses: StepStatus[] = ["pending", "active", "done", "skipped", "running", "review", "blocked", "failed"]
  const task: Task = {
    id: "TM-009", slug: "TM-009-x", title: "x", status: "active", project: "p", projectRoot: "/p",
    created: "2026-12-20", activeStep: 2, notes: "",
    steps: statuses.map((status, i) => ({ n: i + 1, title: `s${i + 1}`, status })),
  }
  assertEquals(parseTask(serialiseTask(task))?.steps.map(s => s.status), statuses)
})

Deno.test("[steps] marking a step done makes the next pending step active", () => {
  const task: Task = {
    id: "TM-010", slug: "TM-010-x", title: "x", status: "active", project: "p", projectRoot: "/p",
    created: "2026-12-20", activeStep: 1, notes: "",
    steps: [{ n: 1, title: "a", status: "active" }, { n: 2, title: "b", status: "pending" }],
  }
  const next = markStepDone(task, 1, "2026-12-20")
  assertEquals(next.steps.map(s => s.status), ["done", "active"])
  assertEquals(next.activeStep, 2)
  const finished = markStepDone(next, 2, "2026-12-20")
  assertEquals([finished.status, finished.steps.map(s => s.status)], ["done", ["done", "done"]])
})
