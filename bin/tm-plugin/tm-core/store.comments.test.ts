// tm-core/store.comments.test.ts — tests for comment anchor matching & thread ops
// Run: deno test bin/tm-plugin/tm-core/store.comments.test.ts

import { assertEquals, assertNotEquals } from "jsr:@std/assert"
import {
  normaliseText,
  matchAnchor,
  reconcileThreads,
  addThread,
  replyToThread,
  setThreadStatus,
  emptyComments,
  makeAnchor,
} from "./store.ts"
import type { ReviewComments, ThreadAnchor } from "./types.ts"

// ── normaliseText ─────────────────────────────────────────────────────────────

Deno.test("normaliseText collapses whitespace and lowercases", () => {
  assertEquals(normaliseText("  Hello   World\n"), "hello world")
  assertEquals(normaliseText("loadStepDetail"), "loadstepdetail")
  assertEquals(normaliseText("A\tB\n\nC"), "a b c")
})

// ── matchAnchor — exact ───────────────────────────────────────────────────────

Deno.test("matchAnchor returns found:true with score 1 for exact match", () => {
  const anchor: ThreadAnchor = makeAnchor("loadStepDetail return null", "step-6")
  const section = "Adapter pattern uses injected read/write callbacks. loadStepDetail return null for missing files."
  const result = matchAnchor(anchor, section)
  assertEquals(result.found, true)
  if (result.found) assertEquals(result.score, 1)
})

Deno.test("matchAnchor is case-insensitive", () => {
  const anchor: ThreadAnchor = makeAnchor("LoadStepDetail Return Null", "step-6")
  const section = "loadstepdetail return null is the behaviour chosen"
  const result = matchAnchor(anchor, section)
  assertEquals(result.found, true)
})

Deno.test("matchAnchor matches with minor rewording (typo fix)", () => {
  const anchor: ThreadAnchor = makeAnchor("loadStepDetail returns null", "step-6")
  // 'returns' vs 'return' — 1 char diff, well within 25%
  const section = "loadStepDetail return null for missing files"
  const result = matchAnchor(anchor, section)
  assertEquals(result.found, true)
  if (result.found) assertEquals(result.score > 0.8, true)
})

Deno.test("matchAnchor matches with extra surrounding words", () => {
  const anchor: ThreadAnchor = makeAnchor("adapter pattern", "step-6")
  const section = "The whole adapter pattern here relies on injected callbacks instead of Deno APIs."
  const result = matchAnchor(anchor, section)
  assertEquals(result.found, true)
})

// ── matchAnchor — not found ───────────────────────────────────────────────────

Deno.test("matchAnchor returns found:false when text completely removed", () => {
  const anchor: ThreadAnchor = makeAnchor("loadStepDetail return null", "step-6")
  const section = "This section now talks about something entirely different."
  const result = matchAnchor(anchor, section)
  assertEquals(result.found, false)
})

Deno.test("matchAnchor returns found:false for wrong section (empty text)", () => {
  const anchor: ThreadAnchor = makeAnchor("loadStepDetail return null", "step-6")
  const result = matchAnchor(anchor, "")
  assertEquals(result.found, false)
})

Deno.test("matchAnchor rejects highly diverged text (>25% edits)", () => {
  const anchor: ThreadAnchor = makeAnchor("loadStepDetail return null for missing step files", "step-6")
  // totally different words, only shares a few chars
  const section = "prompt compose injects task context into the session on every turn"
  const result = matchAnchor(anchor, section)
  assertEquals(result.found, false)
})

// ── matchAnchor — score ranking ───────────────────────────────────────────────

Deno.test("matchAnchor gives higher score to exact match than fuzzy", () => {
  const anchor: ThreadAnchor = makeAnchor("adapter pattern callbacks", "step-6")
  const exact = "adapter pattern callbacks are injected"
  const fuzzy = "adapter pattern callbakcs are injectd"  // two typos

  const r1 = matchAnchor(anchor, exact)
  const r2 = matchAnchor(anchor, fuzzy)
  assertEquals(r1.found, true)
  assertEquals(r2.found, true)
  if (r1.found && r2.found) assertEquals(r1.score > r2.score, true)
})

// ── reconcileThreads ──────────────────────────────────────────────────────────

function makeComments(): ReviewComments {
  let c = emptyComments("TM-001")
  c = addThread(c, makeAnchor("loadStepDetail return null", "step-6"), {
    role: "user", ts: "2026-12-17 14:00", text: "Should this throw or return null?",
  })
  return c
}

Deno.test("reconcileThreads keeps open thread when text still present", () => {
  const comments = makeComments()
  const sectionTexts = {
    "step-6": "Adapter uses injected callbacks. loadStepDetail return null for missing files.",
  }
  const result = reconcileThreads(comments, sectionTexts)
  assertEquals(result.threads[0].status, "open")
})

Deno.test("reconcileThreads marks thread orphaned when text removed", () => {
  const comments = makeComments()
  const sectionTexts = {
    "step-6": "Adapter uses injected callbacks. No longer mentions the old behaviour.",
  }
  const result = reconcileThreads(comments, sectionTexts)
  assertEquals(result.threads[0].status, "orphaned")
})

Deno.test("reconcileThreads restores orphaned thread when text returns", () => {
  let comments = makeComments()
  // first reconcile — orphan it
  comments = reconcileThreads(comments, { "step-6": "completely different text" })
  assertEquals(comments.threads[0].status, "orphaned")
  // second reconcile — text is back
  comments = reconcileThreads(comments, {
    "step-6": "loadStepDetail return null is the agreed behaviour",
  })
  assertEquals(comments.threads[0].status, "open")
})

Deno.test("reconcileThreads never touches resolved or wontfix threads", () => {
  let comments = makeComments()
  comments = setThreadStatus(comments, comments.threads[0].id, "resolved")
  // Even with missing text, resolved stays resolved
  const result = reconcileThreads(comments, { "step-6": "nothing here" })
  assertEquals(result.threads[0].status, "resolved")
})

Deno.test("reconcileThreads handles missing section gracefully", () => {
  const comments = makeComments()
  // section not in map at all → empty string → orphan
  const result = reconcileThreads(comments, {})
  assertEquals(result.threads[0].status, "orphaned")
})

// ── thread mutations ──────────────────────────────────────────────────────────

Deno.test("addThread appends a new thread with correct shape", () => {
  let comments = emptyComments("TM-001")
  comments = addThread(comments, makeAnchor("some text", "step-1"), {
    role: "user", ts: "2026-12-17 10:00", text: "First comment",
  })
  assertEquals(comments.threads.length, 1)
  assertEquals(comments.threads[0].status, "open")
  assertEquals(comments.threads[0].messages.length, 1)
  assertEquals(comments.threads[0].anchor.section, "step-1")
  assertEquals(comments.threads[0].anchor.quoteHead, "some text".slice(0, 20))
})

Deno.test("replyToThread appends message to correct thread only", () => {
  let comments = emptyComments("TM-001")
  comments = addThread(comments, makeAnchor("text A", "step-1"), { role: "user", ts: "10:00", text: "msg1" })
  comments = addThread(comments, makeAnchor("text B", "step-2"), { role: "user", ts: "10:01", text: "msg2" })
  assertEquals(comments.threads.length, 2)
  const id0 = comments.threads[0].id
  assertNotEquals(id0, comments.threads[1].id)
  comments = replyToThread(comments, id0, { role: "claude", ts: "10:02", text: "reply" })
  assertEquals(comments.threads[0].messages.length, 2)
  assertEquals(comments.threads[1].messages.length, 1)
  assertEquals(comments.threads.find(t => t.id === id0)?.messages[1].text, "reply")
})

Deno.test("replyToThread is a no-op for unknown thread id", () => {
  let comments = emptyComments("TM-001")
  comments = addThread(comments, makeAnchor("text", "step-1"), { role: "user", ts: "10:00", text: "hi" })
  const before = comments.threads[0].messages.length
  comments = replyToThread(comments, "nonexistent", { role: "claude", ts: "10:01", text: "ghost" })
  assertEquals(comments.threads[0].messages.length, before)
})

Deno.test("setThreadStatus changes only the target thread", () => {
  let comments = emptyComments("TM-001")
  comments = addThread(comments, makeAnchor("a", "step-1"), { role: "user", ts: "10:00", text: "one" })
  comments = addThread(comments, makeAnchor("b", "step-2"), { role: "user", ts: "10:01", text: "two" })
  assertEquals(comments.threads.length, 2)
  const id = comments.threads[0].id
  assertNotEquals(id, comments.threads[1].id)
  comments = setThreadStatus(comments, id, "resolved")
  assertEquals(comments.threads[0].status, "resolved")
  assertEquals(comments.threads[1].status, "open")
})

Deno.test("all mutations are pure — original unchanged", () => {
  const original = emptyComments("TM-001")
  addThread(original, makeAnchor("text", "step-1"), { role: "user", ts: "10:00", text: "hi" })
  assertEquals(original.threads.length, 0)
})
