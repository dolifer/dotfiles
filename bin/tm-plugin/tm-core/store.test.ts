// tm-core/store.test.ts — unit tests for pure store functions
// Run: deno test bin/tm-plugin/tm-core/store.test.ts

import { assertEquals, assertExists, assertStrictEquals } from "https://deno.land/std@0.224.0/assert/mod.ts"
import {
  parseTask, serialiseTask, parseIndex, serialiseIndex,
  indexEntryFrom, upsertIndexEntry, nextTaskId, makeSlug,
  markStepDone, markStepActive, addStep,
  currentFilePath, globalCurrentPath, taskPaths,
} from "./store.ts"
import type { Task, Index } from "./types.ts"

// ── Fixtures ───────────────────────────────────────────────────────────────────

const TASK_MD = `---
id: TM-001
slug: TM-001-test-task
title: Test task
status: active
project: myproject
projectRoot: /home/user/myproject
created: 2026-12-17
active_step: 2
gh_issue: 42
---

# TM-001 — Test task

## Steps
- [x] 1. First step
- [>] 2. Second step
- [ ] 3. Third step

## Notes
some notes here
`

const BASE_TASK: Task = {
  id: "TM-001",
  slug: "TM-001-test-task",
  title: "Test task",
  status: "active",
  project: "myproject",
  projectRoot: "/home/user/myproject",
  created: "2026-12-17",
  activeStep: 2,
  ghIssue: 42,
  steps: [
    { n: 1, title: "First step",  status: "done" },
    { n: 2, title: "Second step", status: "active" },
    { n: 3, title: "Third step",  status: "pending" },
  ],
  notes: "some notes here",
}

const BASE_INDEX: Index = {
  version: 1,
  project: "myproject",
  projectRoot: "/home/user/myproject",
  tasks: [],
}

// ── parseTask ──────────────────────────────────────────────────────────────────

Deno.test("parseTask: parses valid task.md", () => {
  const t = parseTask(TASK_MD)
  assertExists(t)
  assertEquals(t!.id, "TM-001")
  assertEquals(t!.slug, "TM-001-test-task")
  assertEquals(t!.title, "Test task")
  assertEquals(t!.status, "active")
  assertEquals(t!.activeStep, 2)
  assertEquals(t!.ghIssue, 42)
  assertEquals(t!.steps.length, 3)
  assertEquals(t!.steps[0].status, "done")
  assertEquals(t!.steps[1].status, "active")
  assertEquals(t!.steps[2].status, "pending")
  assertEquals(t!.notes, "some notes here")
})

Deno.test("parseTask: returns null for missing id", () => {
  const t = parseTask("---\ntitle: no id\n---\n")
  assertEquals(t, null)
})

// ── serialiseTask / round-trip ─────────────────────────────────────────────────

Deno.test("serialiseTask: round-trips through parseTask", () => {
  const serialised = serialiseTask(BASE_TASK)
  const reparsed = parseTask(serialised)
  assertExists(reparsed)
  assertEquals(reparsed!.id, BASE_TASK.id)
  assertEquals(reparsed!.title, BASE_TASK.title)
  assertEquals(reparsed!.activeStep, BASE_TASK.activeStep)
  assertEquals(reparsed!.steps.length, BASE_TASK.steps.length)
  assertEquals(reparsed!.steps[0].status, "done")
  assertEquals(reparsed!.steps[1].status, "active")
  assertEquals(reparsed!.ghIssue, 42)
  assertEquals(reparsed!.notes, "some notes here")
})

// ── index ──────────────────────────────────────────────────────────────────────

Deno.test("indexEntryFrom: extracts correct fields", () => {
  const e = indexEntryFrom(BASE_TASK)
  assertEquals(e.id, "TM-001")
  assertEquals(e.totalSteps, 3)
  assertEquals(e.activeStep, 2)
  assertEquals(e.projectRoot, "/home/user/myproject")
  assertEquals(e.worktreePath, undefined)
})

Deno.test("indexEntryFrom: accepts worktreePath", () => {
  const e = indexEntryFrom(BASE_TASK, "/worktrees/myproject-TM-001")
  assertEquals(e.worktreePath, "/worktrees/myproject-TM-001")
})

Deno.test("upsertIndexEntry: adds new entry", () => {
  const idx = upsertIndexEntry(BASE_INDEX, indexEntryFrom(BASE_TASK))
  assertEquals(idx.tasks.length, 1)
  assertEquals(idx.tasks[0].id, "TM-001")
})

Deno.test("upsertIndexEntry: replaces existing entry", () => {
  const idx1 = upsertIndexEntry(BASE_INDEX, indexEntryFrom(BASE_TASK))
  const updated = { ...indexEntryFrom(BASE_TASK), title: "Updated title" }
  const idx2 = upsertIndexEntry(idx1, updated)
  assertEquals(idx2.tasks.length, 1)
  assertEquals(idx2.tasks[0].title, "Updated title")
})

Deno.test("index round-trips through JSON", () => {
  const idx = upsertIndexEntry(BASE_INDEX, indexEntryFrom(BASE_TASK))
  const reparsed = parseIndex(serialiseIndex(idx))
  assertExists(reparsed)
  assertEquals(reparsed!.tasks.length, 1)
  assertEquals(reparsed!.tasks[0].id, "TM-001")
})

// ── nextTaskId / makeSlug ──────────────────────────────────────────────────────

Deno.test("nextTaskId: returns TM-001 for empty index", () => {
  assertEquals(nextTaskId(BASE_INDEX), "TM-001")
})

Deno.test("nextTaskId: increments from existing entries", () => {
  const idx = upsertIndexEntry(BASE_INDEX, indexEntryFrom(BASE_TASK))
  assertEquals(nextTaskId(idx), "TM-002")
})

Deno.test("makeSlug: creates kebab slug", () => {
  assertEquals(makeSlug("TM-002", "Build the thing"), "TM-002-build-the-thing")
})

Deno.test("makeSlug: truncates long titles", () => {
  const slug = makeSlug("TM-003", "A".repeat(60))
  assertEquals(slug.length <= 50, true)
})

// ── step mutations ─────────────────────────────────────────────────────────────

Deno.test("markStepDone: marks step, advances activeStep", () => {
  const updated = markStepDone(BASE_TASK, 2, "2026-12-17")
  assertEquals(updated.steps[1].status, "done")
  assertEquals(updated.activeStep, 3)
  assertEquals(updated.status, "active")  // step 3 is still pending
})

Deno.test("markStepDone: sets status done when last step", () => {
  const oneStep: Task = { ...BASE_TASK, steps: [{ n: 1, title: "Only step", status: "active" }], activeStep: 1 }
  const updated = markStepDone(oneStep, 1, "2026-12-17")
  assertEquals(updated.status, "done")
})

Deno.test("markStepActive: activates a step, deactivates current", () => {
  const updated = markStepActive(BASE_TASK, 3)
  assertEquals(updated.steps[1].status, "pending")  // was active
  assertEquals(updated.steps[2].status, "active")   // now active
  assertEquals(updated.activeStep, 3)
})

Deno.test("addStep: appends a pending step", () => {
  const updated = addStep(BASE_TASK, "New step")
  assertEquals(updated.steps.length, 4)
  assertEquals(updated.steps[3].status, "pending")
  assertEquals(updated.steps[3].n, 4)
})

// ── path helpers ───────────────────────────────────────────────────────────────

Deno.test("taskPaths: returns correct paths", () => {
  const p = taskPaths("/home/user/project", "TM-001-test")
  assertEquals(p.dir, "/home/user/project/.claude/tasks/TM-001-test")
  assertEquals(p.taskMd, "/home/user/project/.claude/tasks/TM-001-test/task.md")
  assertEquals(p.handoffMd, "/home/user/project/.claude/tasks/TM-001-test/handoff.md")
})

Deno.test("currentFilePath: returns .current path", () => {
  assertStrictEquals(
    currentFilePath("/home/user/project"),
    "/home/user/project/.claude/tasks/.current"
  )
})

Deno.test("globalCurrentPath: returns global .current path", () => {
  assertStrictEquals(
    globalCurrentPath("/home/user"),
    "/home/user/.claude/tasks/.current"
  )
})
