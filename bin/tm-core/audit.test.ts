// tm-core/audit.test.ts — /tm-audit waste detection and the transcript formats tm analyse reads

import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { auditCalls, formatAudit, isSleepWait } from "../tm-plugin/tm-core/audit.ts"
import { extractSessionSummary, parseJsonl } from "./analyse.ts"

const call = (name: string, input: Record<string, unknown>, isError = false) => ({ name, input, isError })
const read = (p: string) => call("Read", { file_path: p })
const edit = (p: string, isError = false) => call("Edit", { file_path: p }, isError)
const bash = (command: string) => call("Bash", { command })

Deno.test("[audit] counts a re-read after edit, once per edit", () => {
  assertEquals(auditCalls([read("/a"), edit("/a"), bash("ls"), read("/a"), read("/a")]).reReads, 1)
  assertEquals(auditCalls([edit("/a"), read("/b")]).reReads, 0)
})

Deno.test("[audit] a re-read after a failed edit is not waste", () => {
  assertEquals(auditCalls([read("/a"), edit("/a", true), read("/a")]).reReads, 0)
})

Deno.test("[audit] same command is redundant only when nothing changed in between", () => {
  assertEquals(auditCalls([bash("tsc"), read("/a"), bash("tsc")]).redundantCmds, 1)
  assertEquals(auditCalls([bash("tsc"), edit("/a"), bash("tsc")]).redundantCmds, 0)
  assertEquals(auditCalls([bash("tsc"), bash("git pull"), bash("tsc")]).redundantCmds, 0)
})

Deno.test("[audit] polling: identical calls in a row, not changing status updates", () => {
  const same = call("send_message", { m: "done?" })
  assertEquals(auditCalls([same, same]).pollingCalls, 0)
  assertEquals(auditCalls([same, same, same, same]).pollingCalls, 4)
  assertEquals(auditCalls([1, 2, 3].map(n => call("send_message", { m: `step ${n}` }))).pollingCalls, 0)
})

Deno.test("[audit] sleep-waits", () => {
  assertEquals(isSleepWait("for i in $(seq 1 110); do kill -0 1 || break; sleep 5; done"), true)
  assertEquals(isSleepWait("sleep 60 && gh run view"), true)
  assertEquals(isSleepWait("kill 1; sleep 2; pgrep x"), false)
  assertEquals(isSleepWait("for f in a b; do cat $f; done"), false)
  assertEquals(isSleepWait("for p in 1 2; do kill $p; done; sleep 2; pgrep x"), false)
  assertEquals(auditCalls([bash("while true; do sleep 5; done")]).pollingCalls, 1)
})

Deno.test("[audit] ToolSearch repeats are counted per tool", () => {
  const ts = (query: string) => call("ToolSearch", { query })
  assertEquals(auditCalls([ts("select:A,B"), ts("select:B,C"), ts("slack")]).toolSearchRepeats, 1)
})

Deno.test("[audit] report text", () => {
  assertStringIncludes(formatAudit(auditCalls([read("/a")]), 1), "No audit findings")
  assertStringIncludes(formatAudit(auditCalls([edit("/a"), read("/a")]), 2), "Re-reads after edit:  1")
})

// ── tm analyse: transcript formats ───────────────────────────────────────────

const ts = "2026-12-19T22:00:00.000Z"
const started = (id: string, input: unknown) =>
  ({ type: "call-started", timestamp: ts, toolUseId: id, name: "Bash", input })
const toolUse = (id: string, name: string, input: unknown) =>
  ({ type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", id, name, input }] } })
const summarise = (...events: unknown[]) =>
  extractSessionSummary(parseJsonl(events.map(e => JSON.stringify(e)).join("\n")))

Deno.test("[analyse] reads tool_use blocks and counts a call recorded twice once", () => {
  const s = summarise(toolUse("1", "Bash", { command: "ls" }), started("1", { command: "ls" }), toolUse("2", "Read", { file_path: "/a" }))
  assertEquals(s.totalToolCalls, 2)
})

Deno.test("[analyse] a launched session is not a compacted one", () => {
  const derived = (via: string) => ({ type: "derived-from", sessions: [{ via }] })
  assertEquals(summarise(derived("launch")).compacted, false)
  assertEquals(summarise(derived("compact")).compacted, true)
  assertEquals(summarise({ type: "system", subtype: "compact_boundary" }).compacted, true)
})

Deno.test("[analyse] long inputs that differ late are not a poll loop; a sleep loop is", () => {
  const pad = "x".repeat(300)
  const updates = ["1", "2", "3"].map(n => toolUse(n, "send_message", { pad, n }))
  assertEquals(summarise(...updates).wastePatterns, [])
  const wait = summarise(toolUse("1", "Bash", { command: "until test -f x; do sleep 5; done" }))
  assertEquals(wait.wastePatterns.map(w => [w.kind, w.count]), [["poll-loop", 1]])
})

// ── plugin packaging ─────────────────────────────────────────────────────────
// The plugin installs as its own folder, so it carries copies of these files. A stale copy
// missing an export stops the whole hooks module from loading, and every /tm-* command with it.

Deno.test("[plugin] bundled tm-core copies match bin/tm-core", async () => {
  for (const f of ["store.ts", "types.ts"]) {
    const [cli, plugin] = await Promise.all(["./", "../tm-plugin/tm-core/"]
      .map(d => Deno.readTextFile(new URL(d + f, import.meta.url))))
    assertEquals(plugin, cli, `cp bin/tm-core/${f} bin/tm-plugin/tm-core/${f}`)
  }
})
