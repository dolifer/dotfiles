// tm-core/review.test.ts — the review gate: proof-backed findings, routing, verdicts, reviewer brief
// Run: deno test bin/tm-plugin/tm-core/review.test.ts

import { assert, assertEquals } from "jsr:@std/assert"
import {
  buildReviewerBrief, formatFinding, parseVerdict, REVIEW_DIFF_MAX_CHARS, reviewPassed, routeFindings,
} from "./review.ts"
import type { StepDetail, Task, TmEvent } from "./types.ts"

const task: Task = {
  id: "TM-1", slug: "TM-1-t", title: "t", status: "done", project: "p", projectRoot: "/p",
  created: "2026-12-21", activeStep: 2, notes: "",
  steps: [{ n: 1, title: "core", status: "done" }, { n: 2, title: "docs", status: "done" }],
}
const details = new Map<number, StepDetail | null>([
  [1, { step: 1, task: "TM-1", title: "core", acceptance: [], refs: [], owns: ["src/**"] }],
  [2, { step: 2, task: "TM-1", title: "docs", acceptance: [], refs: [], owns: ["README.md"] }],
])

Deno.test("[review] findings need file:line or a repro; nits never block", () => {
  const v = parseVerdict(JSON.stringify({ findings: [
    { severity: "blocking", issue: "off by one", file: "src/a.ts", line: 12 },
    { severity: "nit", issue: "typo", repro: "grep -n teh README.md" },
    { severity: "blocking", issue: "looks risky" },
    { severity: "blocking", file: "src/a.ts", line: 3 },
  ] }))
  assertEquals(v.findings.map(f => [f.severity, f.issue]), [["blocking", "off by one"], ["nit", "typo"]])
  assertEquals(v.rejected.map(r => r.why), ["needs file and line, or a repro", "no issue text"])
  assertEquals(parseVerdict("{\"findings\":[]}").findings, [])
  assertEquals(parseVerdict("LGTM").rejected[0].why, "not JSON")
})

Deno.test("[review] blocking findings go back to the step that owns the file", () => {
  const { byStep, unrouted } = routeFindings([
    { severity: "blocking", issue: "a", file: "src/x/y.ts", line: 1 },
    { severity: "blocking", issue: "b", file: "README.md", line: 2 },
    { severity: "blocking", issue: "c", repro: "make", step: 2 },
    { severity: "blocking", issue: "d", file: "Brewfile", line: 1 },
  ], task, details)
  assertEquals([...byStep.entries()].map(([n, fs]) => [n, fs.map(f => f.issue)]), [[1, ["a"]], [2, ["b", "c"]]])
  assertEquals(unrouted.map(f => f.issue), ["d"])
})

Deno.test("[review] the gate opens only on a passed verdict for the current head", () => {
  const v = (id: string, note: string): TmEvent => ({ ts: "t", task: "TM-1", type: "review.verdict", id, note })
  assertEquals(reviewPassed([], "h1"), false)
  assertEquals(reviewPassed([v("h1", "passed")], "h1"), true)
  assertEquals(reviewPassed([v("h1", "passed")], "h2"), false)
  assertEquals(reviewPassed([v("h1", "passed"), v("h1", "1 blocking")], "h1"), false)
})

Deno.test("[review] reviewer brief: change and checks, capped diff, no author brief", () => {
  const b = buildReviewerBrief({
    task, goal: "Add a flag", acceptance: ["flag works"], base: "main", head: "abc123",
    stepAcceptance: [{ step: 1, title: "core", items: ["--x parses"] }, { step: 2, title: "docs", items: [] }],
    diffStat: " src/a.ts | 2 +-", diff: "+x\n".repeat(REVIEW_DIFF_MAX_CHARS),
    checks: [{ step: 1, passed: true }, { step: 2, passed: null }],
  })
  for (const part of ["## Goal\nAdd a flag", "- step 1 (core): --x parses", "read-only reviewer", "Base: main", "Head: abc123", "- flag works", "step 1: passed", "step 2: no evidence", "diff cut at", "\"findings\""]) {
    assert(b.includes(part), `missing: ${part}`)
  }
  assert(b.length < REVIEW_DIFF_MAX_CHARS + 3000)
  assertEquals(formatFinding({ severity: "nit", issue: "typo", file: "a", line: 2 }), "[nit] typo (a:2)")
})
