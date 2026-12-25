// tm-core/pr.test.ts — PR body, conventions, comment dispositions, CI summary
// Run: deno test bin/tm-plugin/tm-core/pr.test.ts

import { assert, assertEquals } from "jsr:@std/assert"
import {
  buildPrBody, conventionProblems, dispositions, openedPr, pendingComments, prNextAction, replyText, summariseChecks,
} from "./pr.ts"
import type { PrComment } from "./pr.ts"
import { emptySpec } from "./spec.ts"
import type { Task, TmEvent } from "./types.ts"

const task: Task = {
  id: "TM-1", slug: "TM-1-t", title: "Add flag", status: "done", project: "p", projectRoot: "/p",
  created: "2026-12-21", activeStep: 2, notes: "",
  steps: [{ n: 1, title: "Parse --x", status: "done" }, { n: 2, title: "Document it", status: "done" }],
}
const spec = { ...emptySpec("TM-1", "Add flag", "Users can pass --x"), acceptance: ["--x parses"] }

Deno.test("[pr] conventions: no tool names or attribution", () => {
  assertEquals(conventionProblems({ branch: "add-flag", title: "Add flag", body: "plain" }, true), [])
  assertEquals(conventionProblems({ branch: "claude/x", title: "t", body: "Generated with a tool" }, true).length, 2)
  assertEquals(conventionProblems({ branch: "claude/x", title: "t", body: "b" }, false), [])
})

Deno.test("[pr] body: goal, steps with evidence notes, testing, acceptance; template headings kept", () => {
  const evidence = [{ step: 1, passed: true, notes: "parser in src/args.ts" }, { step: 2, passed: null, notes: "" }]
  const body = buildPrBody({ task, spec, evidence, reviewFindings: 1 })
  for (const part of ["Users can pass --x", "- Parse --x — parser in src/args.ts", "- step 1: checks passed", "- step 2: no evidence", "1 nit(s)", "- --x parses"]) {
    assert(body.includes(part), `missing: ${part}`)
  }
  const templated = buildPrBody({ task, spec, evidence, reviewFindings: 0, template: "## What\n\n## How to test\n\n## Screenshots\n" })
  assertEquals(templated.split("\n").filter(l => l.startsWith("## ")), ["## What", "## How to test", "## Screenshots"])
  assert(templated.includes("## Screenshots\n\n(n/a)"))
  assert(templated.includes("## How to test\n\n- step 1: checks passed"))
})

Deno.test("[pr] every comment gets one disposition; replies are tracked", () => {
  const comments: PrComment[] = [
    { id: 1, author: "denis", body: "rename this", kind: "review", path: "a.ts", line: 3 },
    { id: 2, author: "denis", body: "add docs later?", kind: "issue" },
    { id: 3, author: "me", body: "my own note", kind: "issue" },
    { id: 4, author: "ci[bot]", body: "coverage 90%", kind: "issue" },
  ]
  const ev = (type: TmEvent["type"], id: string, note?: string): TmEvent => ({ ts: "t", task: "TM-1", type, id, ...(note ? { note } : {}) })
  const events = [
    ev("pr.opened", "https://github.com/o/r/pull/7"),
    ev("pr.disposition", "1", JSON.stringify({ comment: 1, kind: "fix", text: "renamed to parseX" })),
    ev("pr.replied", "1"),
  ]
  assertEquals(openedPr(events), "https://github.com/o/r/pull/7")
  const done = dispositions(events)
  assertEquals(done.get(1)?.replied, true)
  assertEquals(pendingComments(comments, done, "me").map(c => c.id), [2])
  const withIssue = dispositions([...events, ev("pr.disposition", "2", JSON.stringify({ comment: 2, kind: "issue", text: "Docs for --x" }))])
  assertEquals(pendingComments(comments, withIssue, "me"), [])
  assertEquals(replyText({ comment: 2, kind: "issue", text: "Docs", issue: "https://github.com/o/r/issues/9" }), "Follow-up: https://github.com/o/r/issues/9")
  assertEquals(replyText({ comment: 5, kind: "decline", text: "out of scope" }), "Not changing this: out of scope")
})

Deno.test("[pr] CI summary and the next action", () => {
  assertEquals(summariseChecks([]).state, "none")
  assertEquals(summariseChecks([{ name: "test", status: "IN_PROGRESS", conclusion: null }]).state, "pending")
  assertEquals(summariseChecks([{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "ci/legacy", state: "SUCCESS" }]).state, "passed")
  const failed = summariseChecks([{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }])
  assertEquals(failed, { state: "failed", failed: ["test"] })
  assert(prNextAction("TM-001", failed, [], 0).startsWith("CI failed (test)"))
  const c: PrComment = { id: 1, author: "d", body: "x", kind: "issue" }
  assert(prNextAction("TM-001", { state: "passed", failed: [] }, [c], 0).includes("1 comment(s) need a disposition"))
  assert(prNextAction("TM-001", { state: "passed", failed: [] }, [], 2).includes("tm pr push TM-001"))
  assert(prNextAction("TM-001", { state: "passed", failed: [] }, [], 0).includes("user's review and merge"))
})
