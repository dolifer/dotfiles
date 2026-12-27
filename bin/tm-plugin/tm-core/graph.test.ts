// tm-core/graph.test.ts — readiness, gates, events and evidence
// Run: deno test bin/tm-plugin/tm-core/graph.test.ts

import { assert, assertEquals } from "jsr:@std/assert"
import { nextSteps, ownsOverlap, statusAfterEvidence, formatNext } from "./graph.ts"
import {
  eventLine, parseEvents, replayStatuses, statusEvents, parseEvidenceInput, unprovenItems, evidenceFormat, missingSources,
  serialiseEvidence, tailLines,
} from "./events.ts"
import { approveSpec, emptySpec, effectiveAutonomy, parseSpec, serialiseSpec, setAutonomy, specState } from "./spec.ts"
import { markStepDone } from "./store.ts"
import type { Spec, StepDetail, StepStatus, Task } from "./types.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

const approved = (() => {
  const r = approveSpec(emptySpec("TM-1", "t", "goal"), "2026-12-20")
  if (!r.ok) throw new Error(r.error)
  return r.spec
})()

function task(statuses: StepStatus[]): Task {
  return {
    id: "TM-1", slug: "TM-1-t", title: "t", status: "active", project: "p", projectRoot: "/p",
    created: "2026-12-20", activeStep: 1, notes: "",
    steps: statuses.map((status, i) => ({ n: i + 1, title: `s${i + 1}`, status })),
  }
}

function details(...ds: Partial<StepDetail>[]): Map<number, StepDetail | null> {
  return new Map(ds.map((d, i) => [i + 1, { step: i + 1, task: "TM-1", title: `s${i + 1}`, acceptance: [], refs: [], ...d }]))
}

Deno.test("[graph] nothing is ready until the spec is approved with no open questions", () => {
  const t = task(["active", "pending"])
  const d = details({}, {})
  assertEquals(nextSteps(t, d, null).blocker, "no spec.md: run tm spec to create one")
  assertEquals(nextSteps(t, d, emptySpec("TM-1", "t", "g")).blocker, "spec not approved")
  const asked: Spec = { ...approved, openQuestions: ["Q?"] }
  assertEquals(nextSteps(t, d, asked).ready, [])
  const stale = parseSpec(serialiseSpec(approved).replace("goal", "other goal"))!
  assertEquals(specState(stale), "stale")
  assert(nextSteps(t, d, stale).blocker?.includes("re-approve"))
})

Deno.test("[graph] linear steps: only the first is ready", () => {
  const r = nextSteps(task(["active", "pending", "pending"]), details({}, {}, {}), approved)
  assertEquals(r.ready.map(s => s.n), [1])
  assertEquals(r.waiting.map(w => w.reason), ["waiting on step 1", "waiting on step 2"])
})

Deno.test("[graph] independent steps with separate paths are ready together", () => {
  const d = details({ owns: ["core/**"] }, { deps: [], owns: ["docs/**"] }, { deps: [1, 2] })
  const r = nextSteps(task(["active", "pending", "pending"]), d, approved)
  assertEquals(r.ready.map(s => s.n), [1, 2])
  assertEquals(r.waiting[0], { n: 3, title: "s3", reason: "waiting on step 1, 2" })
})

Deno.test("[graph] overlapping paths never run at the same time", () => {
  const d = details({ owns: ["bin/**"] }, { deps: [], owns: ["bin/tm.ts"] }, { deps: [], owns: ["docs/x.md"] })
  const both = nextSteps(task(["active", "pending", "pending"]), d, approved)
  assertEquals(both.ready.map(s => s.n), [1, 3])
  assertEquals(both.waiting[0].reason, "edits overlap step 1, which starts first")
  const running = nextSteps(task(["running", "pending", "pending"]), d, approved)
  assertEquals(running.ready.map(s => s.n), [3])
  assertEquals(running.waiting[0].reason, "edits overlap running step 1")
  assertEquals(running.inProgress, [1])
})

Deno.test("[graph] a step that does not declare owns conflicts with anything running", () => {
  assert(ownsOverlap([], ["docs/**"]))
  assert(!ownsOverlap(["docs/*"], ["bin/*"]))
  assert(ownsOverlap(["./bin/tm-plugin/**"], ["bin/tm-plugin/tm-core/x.ts"]))
})

Deno.test("[graph] review steps block dependents; blocked and failed steps wait", () => {
  const r = nextSteps(task(["review", "pending", "blocked", "failed"]), details({ owns: ["a"] }, { owns: ["b"] }, { deps: [] }, { deps: [] }), approved)
  assertEquals(r.ready, [])
  assertEquals(r.waiting.map(w => w.reason), ["waiting on step 1", "blocked: waiting on an answer", "failed: needs a retry or a fix"])
})

Deno.test("[graph] done when every step is done or skipped", () => {
  assert(nextSteps(task(["done", "skipped"]), details({}, {}), approved).done)
  assert(!nextSteps(task(["done", "review"]), details({}, {}), approved).done)
})

Deno.test("[graph] gates hold only in auto modes", () => {
  assertEquals(statusAfterEvidence("guided", "human"), "done")
  assertEquals(statusAfterEvidence("auto-step", "review"), "review")
  assertEquals(statusAfterEvidence("auto-task", "human"), "review")
  assertEquals(statusAfterEvidence("auto-step", "none"), "done")
  assertEquals(statusAfterEvidence("auto-step", undefined), "done")
})

Deno.test("[graph] autonomy: the task's spec wins over /tm-config", () => {
  assertEquals(effectiveAutonomy(null, undefined), "guided")
  assertEquals(effectiveAutonomy(null, "auto-step"), "auto-step")
  assertEquals(effectiveAutonomy(null, "nonsense"), "guided")
  const s = setAutonomy(approved, "auto-task")
  assertEquals([effectiveAutonomy(s, "guided"), specState(s)], ["auto-task", "draft"])
  assertEquals(parseSpec(serialiseSpec(s))?.autonomy, "auto-task")
})

Deno.test("[graph] finishing a step out of order keeps the active step", () => {
  const t = { ...task(["active", "pending", "running"]), activeStep: 1 }
  const after = markStepDone(t, 3, "2026-12-20")
  assertEquals(after.steps.map(s => s.status), ["active", "pending", "done"])
  assertEquals([after.activeStep, after.status], [1, "active"])
  const lastOpen = markStepDone({ ...task(["done", "review"]), activeStep: 2 }, 2, "d")
  assertEquals(lastOpen.status, "done")
})

// ── events ───────────────────────────────────────────────────────────────────

Deno.test("[events] the step statuses rebuild from events.jsonl alone", () => {
  let t = task(["active", "pending", "pending"])
  const log: string[] = []
  const apply = (next: Task) => { statusEvents(t, next, "ts").forEach(e => log.push(eventLine(e))); t = next }
  apply(markStepDone(t, 1, "d"))
  apply({ ...t, steps: t.steps.map(s => s.n === 2 ? { ...s, status: "review" } : s) })
  apply(markStepDone(t, 2, "d"))
  const raw = log.join("") + '{"torn":'   // an interrupted write leaves half a line
  const replayed = replayStatuses(task(["pending", "pending", "pending"]), parseEvents(raw))
  assertEquals([...replayed.values()], t.steps.map(s => s.status))
})

// ── evidence ─────────────────────────────────────────────────────────────────

Deno.test("[evidence] JSON input; free text is kept as notes", () => {
  const j = parseEvidenceInput('{"acceptance":[{"item":"A works","proof":"ran it"}],"unverified":["Safari"]}')
  assertEquals(j.acceptance, [{ item: "A works", proof: "ran it" }])
  assertEquals(j.unverified, ["Safari"])
  assertEquals(parseEvidenceInput("Tested by hand.").notes, "Tested by hand.")
  assertEquals(parseEvidenceInput("{broken").notes, "{broken")
})

Deno.test("[evidence] every acceptance item needs a non-empty proof", () => {
  const ev = parseEvidenceInput('{"acceptance":[{"item":"a  WORKS","proof":"x"},{"item":"b works","proof":" "}]}')
  assertEquals(unprovenItems(["A works", "B works", "C works"], ev), ["B works", "C works"])
})

Deno.test("[evidence] markdown input: acceptance bullets with proofs, unverified bullets, the rest as notes", () => {
  const md = [
    "Ran the suite: 157 passed.",
    "",
    "## Acceptance",
    "- [x] A works: unit test [a] passes",
    "- B works — tried it by hand",
    "- step: with a colon in the item: proof here",
    "- C works",
    "",
    "## Unverified",
    "- Safari",
  ].join("\n")
  const ev = parseEvidenceInput(md)
  assertEquals(ev.notes, "Ran the suite: 157 passed.")
  assertEquals(ev.unverified, ["Safari"])
  assertEquals(ev.acceptance?.[0], { item: "A works", proof: "unit test [a] passes" })
  assertEquals(ev.acceptance?.[1], { item: "B works", proof: "tried it by hand" })
  assertEquals(unprovenItems(["A works", "B works", "step: with a colon in the item", "C works"], ev), ["C works"])
})

Deno.test("[evidence] format from the file name, else the text; YAML through an injected parser", () => {
  assertEquals(evidenceFormat("x", "ev.yml"), "yaml")
  assertEquals(evidenceFormat("x", "ev.md"), "markdown")
  assertEquals(evidenceFormat('{"a":1}'), "json")
  assertEquals(evidenceFormat("acceptance:\n  - item: a\n    proof: b\n"), "yaml")
  assertEquals(evidenceFormat("## Acceptance\n- notes: x"), "markdown")
  const fakeYaml = (_: string) => ({ acceptance: [{ item: "A works", proof: "ran it" }], sources: ["src/a.ts:12", "https://example.com/run/1"] })
  const y = parseEvidenceInput("acceptance:\n  - item: A works\n", { yaml: fakeYaml })
  assertEquals(y.acceptance, [{ item: "A works", proof: "ran it" }])
  assertEquals(y.sources, ["src/a.ts:12", "https://example.com/run/1"])
  // without a YAML parser the text is still kept, as markdown notes
  assertEquals(parseEvidenceInput("acceptance: x").notes, "acceptance: x")
})

Deno.test("[evidence] sources: local paths must exist (line and anchor suffixes ignored); URLs are not checked", () => {
  const md = parseEvidenceInput("## Sources\n- src/a.ts:12\n- `logs/run.txt`\n- docs/x.md#L3-L9\n- https://claude.ai/artifact/abc\n- gone.ts")
  assertEquals(md.sources?.length, 5)
  const have = new Set(["src/a.ts", "logs/run.txt", "docs/x.md"])
  assertEquals(missingSources(md.sources, p => have.has(p)), ["gone.ts"])
  assertEquals(missingSources(undefined, () => false), [])
})

Deno.test("[evidence] file lists checks with output tails, proofs and gaps", () => {
  const md = serialiseEvidence({
    task: "TM-1", step: 2, date: "2026-12-20T20:00:00Z", passed: false,
    checks: [{ cmd: "deno test", code: 1, tail: "FAILED | 1" }],
    acceptance: [{ item: "A", proof: "B" }], unverified: [], notes: "",
  })
  assert(md.includes("passed: false"))
  assert(md.includes("- `deno test` → exit 1"))
  assert(md.includes("FAILED | 1"))
  assert(md.includes("## Unverified\n(none)"))
  assertEquals(tailLines(Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n"), 3), "l27\nl28\nl29")
  assertEquals(tailLines("\x1b[32mok\x1b[0m | 3 passed"), "ok | 3 passed")
})

Deno.test("[graph] formatNext shows ready checks, gates and why steps wait", () => {
  const t = task(["active", "pending"])
  const out = formatNext(t, nextSteps(t, details({ checks: ["deno test"], gate: "review" }, {}), approved), "auto-step")
  assertEquals(out.split("\n"), [
    "TM-1 · auto-step · spec approved · stop line pr",
    "▶ 1. s1 [review gate]",
    "    $ deno test",
    "○ 2. s2 — waiting on step 1",
  ])
})
