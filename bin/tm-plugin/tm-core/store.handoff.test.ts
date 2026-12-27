// tm-core/store.handoff.test.ts — handoff + step-detail parse/serialise + misc gaps
// Run: deno test bin/tm-plugin/tm-core/store.handoff.test.ts

import { assertEquals, assertExists, assertMatch } from "jsr:@std/assert"
import {
  parseHandoff, serialiseHandoff,
  parseStepDetail, serialiseStepDetail,
  makeThreadId, storePaths,
  parseComments, serialiseComments, emptyComments,
  makeAnchor,
} from "./store.ts"
import type { Handoff, StepDetail } from "./types.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

// ── storePaths ───────────────────────────────────────────────────────────

Deno.test("storePaths puts the index in the home folder", () => {
  assertEquals(storePaths("/home/user").indexJson, "/home/user/.tm/tasks/index.json")
})

// ── makeThreadId ──────────────────────────────────────────────────────────────

Deno.test("makeThreadId returns a non-empty string", () => {
  const id = makeThreadId()
  assertEquals(typeof id, "string")
  assertEquals(id.length > 0, true)
})

Deno.test("makeThreadId returns unique values", () => {
  const ids = new Set(Array.from({ length: 50 }, makeThreadId))
  assertEquals(ids.size, 50)
})

// ── handoff round-trip ────────────────────────────────────────────────────────

const BASE_HANDOFF: Handoff = {
  task: "TM-001",
  step: 2,
  updated: "2026-12-18",
  decisions: ["Used adapter pattern for read/write", "No ORM"],
  traps: ["Don't mock the index — use real files"],
  filesTouched: ["bin/tm.ts", "bin/tm-core/store.ts"],
  nextStepPrompt: "Continue from where we left off on step 3.",
}

Deno.test("serialiseHandoff produces parseable output", () => {
  const raw = serialiseHandoff(BASE_HANDOFF)
  assertMatch(raw, /^---/)
  assertMatch(raw, /task: TM-001/)
  assertMatch(raw, /## Decisions made/)
  assertMatch(raw, /## Traps to avoid/)
  assertMatch(raw, /## Files touched/)
  assertMatch(raw, /```/)
})

Deno.test("handoff round-trips through serialise/parse", () => {
  const raw = serialiseHandoff(BASE_HANDOFF)
  const parsed = parseHandoff(raw)
  assertExists(parsed)
  assertEquals(parsed!.task, "TM-001")
  assertEquals(parsed!.step, 2)
  assertEquals(parsed!.updated, "2026-12-18")
  assertEquals(parsed!.decisions, BASE_HANDOFF.decisions)
  assertEquals(parsed!.traps, BASE_HANDOFF.traps)
  assertEquals(parsed!.filesTouched, BASE_HANDOFF.filesTouched)
  assertEquals(parsed!.nextStepPrompt, BASE_HANDOFF.nextStepPrompt)
})

Deno.test("parseHandoff returns null for missing task field", () => {
  const raw = "---\nstep: 1\n---\n# Handoff\n"
  assertEquals(parseHandoff(raw), null)
})

Deno.test("handoff round-trips with empty lists", () => {
  const h: Handoff = { ...BASE_HANDOFF, decisions: [], traps: [], filesTouched: [] }
  const parsed = parseHandoff(serialiseHandoff(h))
  assertExists(parsed)
  assertEquals(parsed!.decisions, [])
  assertEquals(parsed!.traps, [])
  assertEquals(parsed!.filesTouched, [])
})

// ── step detail round-trip ────────────────────────────────────────────────────

const BASE_STEP: StepDetail = {
  step: 3,
  task: "TM-001",
  title: "Build the HTTP server",
  body: "Use `Deno.serve()` on port 7373.\n\nSupport CORS.",
  acceptance: ["GET /ping returns 200", "PATCH /save writes file"],
  refs: ["https://deno.land/api?s=Deno.serve", "RFC 7230"],
}

Deno.test("serialiseStepDetail produces parseable output", () => {
  const raw = serialiseStepDetail(BASE_STEP)
  assertMatch(raw, /step: 3/)
  assertMatch(raw, /task: TM-001/)
  assertMatch(raw, /## Build the HTTP server/)
  assertMatch(raw, /## Acceptance/)
  assertMatch(raw, /## Refs/)
})

Deno.test("step detail round-trips through serialise/parse", () => {
  const raw = serialiseStepDetail(BASE_STEP)
  const parsed = parseStepDetail(raw)
  assertExists(parsed)
  assertEquals(parsed!.step, 3)
  assertEquals(parsed!.task, "TM-001")
  assertEquals(parsed!.title, "Build the HTTP server")
  assertEquals(parsed!.acceptance.length, 2)
  assertEquals(parsed!.acceptance[0], "GET /ping returns 200")
  assertEquals(parsed!.refs.length, 2)
  assertEquals(parsed!.refs[0], "https://deno.land/api?s=Deno.serve")
})

Deno.test("parseStepDetail uses fallbackTask when frontmatter task missing", () => {
  const raw = "---\nstep: 1\n---\n## My step\n"
  const parsed = parseStepDetail(raw, "TM-999")
  assertExists(parsed)
  assertEquals(parsed!.task, "TM-999")
})

Deno.test("parseStepDetail returns null when step is 0 / missing", () => {
  assertEquals(parseStepDetail("---\ntask: TM-001\n---\n## Title\n"), null)
  assertEquals(parseStepDetail("---\nstep: 0\ntask: TM-001\n---\n## Title\n"), null)
})

Deno.test("step detail round-trips with no body, no refs, no acceptance", () => {
  const minimal: StepDetail = { step: 1, task: "TM-001", title: "Minimal", acceptance: [], refs: [] }
  const parsed = parseStepDetail(serialiseStepDetail(minimal))
  assertExists(parsed)
  assertEquals(parsed!.title, "Minimal")
  assertEquals(parsed!.acceptance, [])
  assertEquals(parsed!.refs, [])
  assertEquals(parsed!.body, undefined)
})

// ── comments serialise round-trip ─────────────────────────────────────────────

Deno.test("comments round-trip through serialise/parse", () => {
  let c = emptyComments("TM-001")
  c = { ...c, threads: [...c.threads, {
    id: "t-1", status: "open" as const,
    created: "2026-12-18T10:00:00.000Z",
    anchor: makeAnchor("some quoted text", "step-2"),
    messages: [{ role: "user" as const, ts: "2026-12-18 10:00", text: "Is this right?" }],
  }] }
  const raw = serialiseComments(c)
  const parsed = parseComments(raw)
  assertExists(parsed)
  assertEquals(parsed!.task, "TM-001")
  assertEquals(parsed!.threads.length, 1)
  assertEquals(parsed!.threads[0].id, "t-1")
  assertEquals(parsed!.threads[0].anchor.section, "step-2")
  assertEquals(parsed!.threads[0].messages[0].text, "Is this right?")
})

Deno.test("parseComments returns null for invalid JSON", () => {
  assertEquals(parseComments("not json"), null)
  assertEquals(parseComments("{broken"), null)
})

Deno.test("emptyComments has correct shape", () => {
  const c = emptyComments("TM-002")
  assertEquals(c.task, "TM-002")
  assertEquals(c.threads, [])
})
