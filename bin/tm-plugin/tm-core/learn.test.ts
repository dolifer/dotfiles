import { assert, assertEquals } from "jsr:@std/assert"
import { offer, parseDecisions, rejected } from "./learn.ts"
import type { Decision, Proposal } from "./learn.ts"

const p = (cause: string, target: string, change = "do less") => ({ cause, target, change })
const decided = (decision: Decision["decision"], x: Proposal, project = "one"): Decision =>
  ({ ...x, decision, project, task: "TM-001", at: "2026-12-28T10:00:00Z" })

Deno.test("[learn] a rejected fix is not offered again, whatever its wording", () => {
  const log = [decided("rejected", p("re-read", "claude-md"))]
  const r = offer([p("re-read", "claude-md", "other words"), p("retry", "claude-md")], log, "one")
  assertEquals(r.offered.map(x => x.cause), ["retry"])
  assertEquals(r.skipped.map(x => x.why), ["rejected before"])
})

Deno.test("[learn] a CLAUDE.md rejection holds for its project, a tm one everywhere", () => {
  const log = [decided("rejected", p("re-read", "claude-md")), decided("rejected", p("retry", "config:softAt"))]
  assertEquals(offer([p("re-read", "claude-md"), p("retry", "config:softAt")], log, "two").offered.map(x => x.cause), ["re-read"])
})

Deno.test("[learn] the last decision counts", () => {
  const x = p("retry", "routing:test")
  assertEquals(rejected([decided("rejected", x), decided("accepted", x)], "one"), [])
})

Deno.test("[learn] at most five, each valid and once", () => {
  const causes = ["re-read", "retry", "handoff", "compaction", "blob-dump", "sleep-wait"]
  const r = offer([p("nonsense", "claude-md"), p("retry", "~/.zshrc"), ...causes.map(c => p(c, "claude-md")), p("re-read", "claude-md")], [], "one")
  assertEquals(r.offered.length, 5)
  assertEquals(r.skipped.length, 4)
  assert(r.skipped.some(x => x.why === "same fix twice"))
})

Deno.test("[learn] a broken line in the record is skipped", () => {
  assertEquals(parseDecisions(`not json\n${JSON.stringify(decided("rejected", p("retry", "claude-md")))}\n`).length, 1)
})
