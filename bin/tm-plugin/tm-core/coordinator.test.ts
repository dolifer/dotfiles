// tm-core/coordinator.test.ts — what tm run decides, stop lines, resume, worker briefs
// Run: deno test bin/tm-plugin/tm-core/coordinator.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { BRIEF_MAX_CHARS, buildBrief, decideRun, dispatches, formatRun, section, stopLinePermits, handedOff, handoffCount } from "./coordinator.ts"
import { approveSpec, emptySpec, setStopLine } from "./spec.ts"
import type { Spec, StepDetail, StepStatus, StopLine, Task, TmEvent } from "./types.ts"

function spec(line: StopLine = "pr"): Spec {
  const r = approveSpec(setStopLine(emptySpec("TM-1", "t", "Ship the thing"), line), "2026-12-21")
  if (!r.ok) throw new Error(r.error)
  return r.spec
}

function task(statuses: StepStatus[]): Task {
  return {
    id: "TM-1", slug: "TM-1-t", title: "t", status: "active", project: "p", projectRoot: "/p",
    created: "2026-12-21", activeStep: 1, notes: "",
    steps: statuses.map((status, i) => ({ n: i + 1, title: `s${i + 1}`, status })),
  }
}

function details(...ds: Partial<StepDetail>[]): Map<number, StepDetail | null> {
  return new Map(ds.map((d, i) => [i + 1, { step: i + 1, task: "TM-1", title: `s${i + 1}`, acceptance: [], refs: [], ...d }]))
}

const auto = { autonomy: "auto-task" as const }
const parallel = details({ owns: ["a/**"], deps: [] }, { owns: ["b/**"], deps: [] }, { owns: ["c/**"], deps: [] }, { deps: [1, 2, 3] })

Deno.test("[run] stop lines: local never pushes, pr never merges, plan runs nothing", () => {
  assertEquals(stopLinePermits("local"), { runSteps: true, commit: true, push: false, openPr: false, merge: false })
  assertEquals(stopLinePermits("pr").merge, false)
  assertEquals(stopLinePermits("pr").push, true)
  assertEquals(stopLinePermits("plan").runSteps, false)
  const p = decideRun(task(["active", "pending"]), details({}, {}), spec("plan"), [], auto)
  assertEquals([p.dispatch.length, p.stop?.kind], [0, "plan"])
})

Deno.test("[run] needs auto-task", () => {
  const p = decideRun(task(["active"]), details({}), spec(), [], { autonomy: "auto-step" })
  assertEquals([p.dispatch.length, p.stop?.kind], [0, "autonomy"])
})

Deno.test("[run] starts ready steps up to maxParallel, with dispatch ids", () => {
  const p = decideRun(task(["active", "pending", "pending", "pending"]), parallel, spec(), [], { ...auto, maxParallel: 2 })
  assertEquals(p.dispatch.map(d => [d.n, d.id]), [[1, "TM-1-s1-a1"], [2, "TM-1-s2-a1"]])
  assertEquals(p.stop, undefined)
})

Deno.test("[run] running steps take slots and are never started again", () => {
  const ev: TmEvent[] = [{ ts: "t0", task: "TM-1", type: "run.dispatch", step: 1, id: "TM-1-s1-a1", attempt: 1 }]
  const p = decideRun(task(["running", "pending", "pending", "pending"]), parallel, spec(), ev, { ...auto, maxParallel: 2 })
  assertEquals(p.dispatch.map(d => d.n), [2])
  assertEquals(p.inFlight, [{ n: 1, title: "s1", id: "TM-1-s1-a1", since: "t0" }])
  const full = decideRun(task(["running", "running", "pending", "pending"]), parallel, spec(), ev, { ...auto, maxParallel: 2 })
  assertEquals([full.dispatch.length, full.stop], [0, undefined])
})

Deno.test("[run] a step started again after an answer gets the next attempt id", () => {
  const ev: TmEvent[] = [
    { ts: "t0", task: "TM-1", type: "run.dispatch", step: 1, id: "TM-1-s1-a1", attempt: 1 },
    { ts: "t1", task: "TM-1", type: "run.dispatch", step: 1, id: "TM-1-s1-a2", attempt: 2 },
  ]
  assertEquals(dispatches(ev).get(1)?.attempt, 2)
  const p = decideRun(task(["pending"]), details({}), spec(), ev, auto)
  assertEquals(p.dispatch[0].id, "TM-1-s1-a3")
})

Deno.test("[run] stops at gates, questions and failures with the command that unblocks", () => {
  const ev: TmEvent[] = [{ ts: "t", task: "TM-1", type: "step.ask", step: 1, note: "Which port?" }]
  const asked = decideRun(task(["blocked", "pending"]), details({}, {}), spec(), ev, auto)
  assertEquals(asked.stop?.kind, "blocked")
  assertEquals(asked.questions, [{ n: 1, question: "Which port?" }])
  assert(asked.stop!.reason.includes("tm ask <n> --answer"))

  const gated = decideRun(task(["review", "pending"]), details({ gate: "review" }, {}), spec(), [], auto)
  assertEquals(gated.stop?.kind, "gate")

  const failed = decideRun(task(["failed", "pending"]), details({}, {}), spec(), [], auto)
  assert(failed.stop!.reason.includes("tm run --retry"))
})

Deno.test("[run] done: the stop line says what may happen next", () => {
  const local = decideRun(task(["done", "done"]), details({}, {}), spec("local"), [], auto)
  assertEquals(local.stop?.kind, "done")
  assert(local.stop!.reason.includes("never push"))
  const unreviewed = decideRun(task(["done", "skipped"]), details({}, {}), spec("pr"), [], { ...auto, head: "abc" })
  assertEquals(unreviewed.stop?.kind, "review", "no push before the review gate")
  const verdict = (id: string, note: string): TmEvent => ({ ts: "t", task: "TM-1", type: "review.verdict", id, note })
  const stale = decideRun(task(["done", "done"]), details({}, {}), spec("pr"), [verdict("old", "passed")], { ...auto, head: "abc" })
  assertEquals(stale.stop?.kind, "review", "a verdict for an older head does not count")
  const unopened = decideRun(task(["done", "skipped"]), details({}, {}), spec("pr"), [verdict("abc", "passed")], { ...auto, head: "abc" })
  assertEquals(unopened.stop?.kind, "pr", "reviewed: open the PR next")
  const opened: TmEvent = { ts: "t", task: "TM-1", type: "pr.opened", id: "https://github.com/o/r/pull/7" }
  const pr = decideRun(task(["done", "skipped"]), details({}, {}), spec("pr"), [verdict("abc", "passed"), opened], { ...auto, head: "abc" })
  assertEquals(pr.stop?.kind, "done")
  assert(pr.stop!.reason.includes("pull/7 is open") && pr.stop!.reason.includes("merging is the user's"))
})

Deno.test("[run] an unapproved spec starts nothing", () => {
  const p = decideRun(task(["active"]), details({}), emptySpec("TM-1", "t", "goal"), [], auto)
  assertEquals([p.dispatch.length, p.stop?.kind], [0, "blocked"])
  assert(formatRun(p).includes("spec not approved"))
})

Deno.test("[brief] self-contained, finish protocol always present, under 2,000 tokens", () => {
  const big = "x".repeat(20000)
  const s: Spec = { ...spec(), constraints: Array(30).fill(big), decisions: Array(30).fill({ date: "2026-12-21", text: big }) }
  const b = buildBrief({
    task: task(["done", "running"]), step: 2,
    detail: { step: 2, task: "TM-1", title: "s2", body: big, acceptance: ["works"], refs: [], owns: ["src/**"], checks: ["deno test"] },
    spec: s, stepNotes: "- Q: port?\n- A: 8080", deps: [{ n: 1, title: "s1", evidence: big }],
  })
  assert(b.length <= BRIEF_MAX_CHARS, `brief is ${b.length} chars`)
  assert(b.includes("TM_ROLE=worker tm done 2 --evidence -"))
  assert(b.includes("TM_ROLE=worker tm ask 2"))
  assert(b.includes("Workers never push"))
  assert(b.includes("\n\n## Finish\n"), "finish heading on its own paragraph")

  const small = buildBrief({
    task: task(["done", "running"]), step: 2,
    detail: { step: 2, task: "TM-1", title: "s2", body: "Add the flag", acceptance: ["flag parses"], refs: [], owns: ["src/**"], checks: ["deno test"] },
    spec: spec("local"), stepNotes: "- Q: port?\n- A: 8080", deps: [{ n: 1, title: "s1", evidence: "parser lives in src/args.ts" }],
  })
  for (const part of ["Ship the thing", "Add the flag", "- flag parses", "Edit only: src/**", "`deno test`", "parser lives in src/args.ts", "A: 8080", "Don't commit: tm done commits"]) {
    assert(small.includes(part), `missing: ${part}`)
  }
})

Deno.test("[brief] section reads one markdown section", () => {
  const md = "## Checks\n- a\n\n## Unverified\n(none)\n\n## Notes\nuse the cache\nline 2\n"
  assertEquals(section(md, "Notes"), "use the cache\nline 2")
  assertEquals(section(md, "Unverified"), "")
  assertEquals(section(md, "Missing"), "")
})

const ev = (type: TmEvent["type"], step = 1, note?: string): TmEvent => ({ ts: "2026-01-01T00:00:00Z", task: "TM-001", type, step, ...(note ? { note } : {}) })
const sent = ev("run.dispatch")

Deno.test("[handoff] a running step is replaced only after release, and is no failure", () => {
  const events = [sent, ev("step.handoff")]
  const running = decideRun(task(["running"]), details({}), spec(), events, auto)
  assertEquals(running.dispatch, [])
  assertEquals(running.inFlight[0].handedOff, true)
  assertEquals(running.failed, [])
  // released: the next attempt starts
  const released = decideRun(task(["pending"]), details({}), spec(), events, auto)
  assertEquals([released.dispatch[0].n, released.stop], [1, undefined])
  assertEquals(handedOff([...events, sent], 1), false)
})

Deno.test("[handoff] the third on one step stops the run; a retry starts the count again", () => {
  const two = [ev("step.handoff"), ev("step.handoff")]
  assertEquals(decideRun(task(["pending", "pending"]), parallel, spec(), two, auto).stop, undefined)
  const three = [...two, ev("step.handoff")]
  const plan = decideRun(task(["failed", "pending"]), parallel, spec(), three, auto)
  assertEquals([plan.stop?.kind, plan.dispatch], ["handoff", []])
  assertStringIncludes(plan.stop!.reason, "step 1 handed off")
  assert(!plan.stop!.reason.includes("--redispatch"))
  // --retry refuses a running step: the way out starts with --redispatch
  const running = decideRun(task(["running", "pending"]), parallel, spec(), three, auto).stop!.reason
  assert(running.includes("--redispatch 1") && running.indexOf("--redispatch 1") < running.indexOf("--retry 1"), running)
  assertEquals(handoffCount([...three, ev("step.status", 1, "retry")], 1), 0)
})

Deno.test("[handoff] the brief carries the note in full", () => {
  const note = "x".repeat(BRIEF_MAX_CHARS) + " END"
  const brief = buildBrief({ task: task(["running"]), step: 1, detail: null, spec: spec(), handoff: note })
  assertStringIncludes(brief, note)
  assertStringIncludes(brief, "## Finish")
})
