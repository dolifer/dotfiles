// tm-core/skills.test.ts — skill integration / regression tests
// Run with: deno test --allow-read --allow-write --allow-env --allow-run bin/tm-plugin/tm-core/skills.test.ts
//
// Each test simulates what a skill does (or what it instructs the agent to do)
// and verifies the outcome on disk. Tests use a temp project root so they never
// touch the real ~/.tm store.
//
// Test groups:
//   [create]  tm-create skill  → tm new --from-stdin → task created correctly
//   [analyse] tm analyse       → JSONL parsed, waste detected
//   [batch]   edit batching    → single edit_version call, not N×1
//   [handoff] handoff.md       → written, parsed back losslessly
//   [session] sessions.json    → recordSession appends without duplicate

import { assert, assertEquals, assertMatch, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { join } from "https://deno.land/std@0.224.0/path/mod.ts"
import { exists } from "https://deno.land/std@0.224.0/fs/mod.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

import {
  parseTask, serialiseTask, parseIndex, serialiseIndex,
  taskPaths, nextTaskId, makeSlug,
  serialiseHandoff, parseHandoff,
  sessionLogPath, parseSessionLog, serialiseSessionLog, appendSession,
} from "./store.ts"
import {
  parseJsonl, extractSessionSummary, aggregateSessions,
} from "./analyse.ts"
import type { Task, Index, Handoff, SessionRef } from "./types.ts"
import { parseSpec, specState } from "./spec.ts"

// ── helpers ───────────────────────────────────────────────────────────────────

// The CLI keeps its store in ~/.tm. Point HOME at a scratch folder so a
// developer's own settings (e.g. autonomy auto-step) never change test results, and keep
// DENO_DIR on the real cache so dependencies are not downloaded again.
const REAL_HOME = Deno.env.get("HOME") ?? "/tmp"
const DENO_DIR = Deno.env.get("DENO_DIR") ?? (Deno.build.os === "darwin"
  ? `${REAL_HOME}/Library/Caches/deno`
  : `${Deno.env.get("XDG_CACHE_HOME") ?? `${REAL_HOME}/.cache`}/deno`)
const TEST_HOME = Deno.makeTempDirSync({ prefix: "tm-home-" })
function tmEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...Deno.env.toObject(), HOME: TEST_HOME, DENO_DIR,
    // one session for the whole test unless it says otherwise: the current task belongs to a session
    CLAUDE_SESSION_ID: "s", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", TM_ROLE: "",
    ORCA_AGENT_SESSION_ID: "", ORCA_TERMINAL_HANDLE: "", ORCA_CLI_COMMAND: "", CLAUDE_CODE_REMOTE: "",
    ...extra,
  }
}

async function tmpDir(): Promise<string> {
  return await Deno.makeTempDir({ prefix: "tm-skill-test-" })
}

async function initProject(_root: string): Promise<void> {
  // one store for every project: forget earlier tests so each starts at TM-001
  await Deno.remove(`${TEST_HOME}/.tm`, { recursive: true }).catch(() => {})
}

async function runTm(root: string, sessionId = "test-session-abc", ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const cmd = new Deno.Command("deno", {
    args: [
      "run",
      "--allow-read", "--allow-write", "--allow-env",
      "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca",
      "--allow-net=localhost",
      new URL("../../tm.ts", import.meta.url).pathname,
      ...args,
    ],
    env: tmEnv({ CLAUDE_SESSION_ID: sessionId }),
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  })
  const { code, stdout, stderr } = await cmd.output()
  return {
    code,
    out: new TextDecoder().decode(stdout),
    err: new TextDecoder().decode(stderr),
  }
}

// ── [plan] /tm-plan approval: tm plan --from-stdin ──────────────────────────

async function runTmStdin(root: string, stdin: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = new Deno.Command("deno", {
    args: [
      "run", "--allow-read", "--allow-write", "--allow-env",
      "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca", "--allow-net=localhost",
      new URL("../../tm.ts", import.meta.url).pathname, ...args,
    ],
    stdin: "piped", stdout: "piped", stderr: "piped",
    env: tmEnv(), cwd: root,
  }).spawn()
  const w = proc.stdin.getWriter()
  await w.write(new TextEncoder().encode(stdin))
  await w.close()
  const { code, stdout, stderr } = await proc.output()
  return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) }
}

Deno.test("[plan] tm plan --from-stdin writes the approved plan onto an existing task", async () => {
  const root = await tmpDir()
  await initProject(root)
  const made = await runTmStdin(root, JSON.stringify({ title: "Help", steps: ["Placeholder", "Old step two"] }), "new", "--from-stdin")
  assertEquals(made.code, 0, made.err)
  const entry = parseIndex(await Deno.readTextFile(`${TEST_HOME}/.tm/tasks/index.json`))!.tasks[0]
  const dir = `${TEST_HOME}/.tm/tasks/${entry.slug}`
  await Deno.writeTextFile(`${dir}/step-2.md`, "stale detail")

  const plan = {
    steps: [{ title: "Write help", owns: ["help.ts"], checks: ["deno test"], gate: "review" }, "Ship it"],
    goal: "People can start a task from /tm",
    openQuestions: ["Keep the old aliases?"],
  }
  const r = await runTmStdin(root, JSON.stringify(plan), "plan", entry.id, "--from-stdin")
  assertEquals(r.code, 0, r.err)
  assertStringIncludes(r.out, "2 steps planned")

  const task = parseTask(await Deno.readTextFile(`${dir}/task.md`))!
  assertEquals(task.steps.map(s => s.title), ["Write help", "Ship it"])
  assertEquals(parseIndex(await Deno.readTextFile(`${TEST_HOME}/.tm/tasks/index.json`))!.tasks[0].totalSteps, 2)
  assertStringIncludes(await Deno.readTextFile(`${dir}/step-1.md`), "help.ts")
  assertEquals(await Deno.stat(`${dir}/step-2.md`).then(() => true, () => false), false, "plain-string step drops the old detail")
  const spec = await Deno.readTextFile(`${dir}/spec.md`)
  assertStringIncludes(spec, "People can start a task from /tm")
  assertStringIncludes(spec, "Keep the old aliases?")

  const bad = await runTmStdin(root, "{}", "plan", entry.id, "--from-stdin")
  assertEquals(bad.code, 1)
  assertStringIncludes(bad.err, "no steps")
})

// ── [create] tm-create skill: tm new --from-stdin ────────────────────────────

Deno.test("[create] creates task from JSON stdin", async () => {
  const root = await tmpDir()
  await initProject(root)

  const payload = JSON.stringify({
    title: "Build auth flow",
    body: "JWT-based auth for the mobile API.",
    steps: [
      "Design token schema",
      { title: "Implement /auth/login", body: "POST returns access+refresh tokens.", acceptance: ["Returns 401 on bad creds"] },
      "Write integration tests",
    ],
  })

  const cmd = new Deno.Command("deno", {
    args: [
      "run", "--allow-read", "--allow-write", "--allow-env",
      "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca", "--allow-net=localhost",
      new URL("../../tm.ts", import.meta.url).pathname,
      "new", "--from-stdin",
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env: tmEnv({ CLAUDE_SESSION_ID: "test-session-create" }),
    cwd: root,
  })
  const proc = cmd.spawn()
  const writer = proc.stdin.getWriter()
  await writer.write(new TextEncoder().encode(payload))
  await writer.close()
  const { code, stdout, stderr } = await proc.output()
  const out = new TextDecoder().decode(stdout)
  const err = new TextDecoder().decode(stderr)

  assertEquals(code, 0, `tm new failed: ${err}`)
  assertMatch(out, /TM-\d+/, "Should print task ID")
  assertStringIncludes(out, "Build auth flow")

  // verify task.md written
  const idx = parseIndex(await Deno.readTextFile(`${TEST_HOME}/.tm/tasks/index.json`))
  assertEquals(idx?.tasks.length, 1)
  const entry = idx!.tasks[0]
  assertMatch(entry.id, /TM-\d+/)
  assertEquals(entry.title, "Build auth flow")
  assertEquals(entry.totalSteps, 3)

  const taskMd = await Deno.readTextFile(`${TEST_HOME}/.tm/tasks/${entry.slug}/task.md`)
  const task = parseTask(taskMd)
  assertEquals(task?.steps.length, 3)
  assertEquals(task?.steps[0].title, "Design token schema")
  assertEquals(task?.steps[0].status, "active")
  assertEquals(task?.steps[1].status, "pending")

  // rich step-2.md should exist
  const step2 = `${TEST_HOME}/.tm/tasks/${entry.slug}/step-2.md`
  assertEquals(await exists(step2), true, "step-2.md not written for rich step")

  await Deno.remove(root, { recursive: true })
})

Deno.test("[create] rejects empty steps", async () => {
  const root = await tmpDir()
  await initProject(root)

  const payload = JSON.stringify({ title: "No steps task", steps: [] })
  const cmd = new Deno.Command("deno", {
    args: [
      "run", "--allow-read", "--allow-write", "--allow-env",
      "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca", "--allow-net=localhost",
      new URL("../../tm.ts", import.meta.url).pathname,
      "new", "--from-stdin",
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env: tmEnv(),
    cwd: root,
  })
  const proc = cmd.spawn()
  const writer = proc.stdin.getWriter()
  await writer.write(new TextEncoder().encode(payload))
  await writer.close()
  const { code } = await proc.output()

  assertEquals(code, 1, "Should exit 1 for empty steps")
  await Deno.remove(root, { recursive: true })
})

Deno.test("[create] skill: batch edits — tm new then tm done in one session", async () => {
  const root = await tmpDir()
  await initProject(root)

  const payload = JSON.stringify({ title: "Single-step task", steps: ["Do the work"] })
  const create = new Deno.Command("deno", {
    args: [
      "run", "--allow-read", "--allow-write", "--allow-env",
      "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca", "--allow-net=localhost",
      new URL("../../tm.ts", import.meta.url).pathname,
      "new", "--from-stdin",
    ],
    stdin: "piped", stdout: "piped", stderr: "piped",
    env: tmEnv({ CLAUDE_SESSION_ID: "test-session-batch" }),
    cwd: root,
  })
  const p = create.spawn()
  const w = p.stdin.getWriter()
  await w.write(new TextEncoder().encode(payload))
  await w.close()
  const { code: c1 } = await p.output()
  assertEquals(c1, 0, "create failed")

  // mark done
  const { code: c2, err } = await runTm(root, "test-session-batch", "done")
  assertEquals(c2, 0, `tm done failed: ${err}`)

  // sessions.json should have exactly one entry for test-session-batch
  const idx = parseIndex(await Deno.readTextFile(`${TEST_HOME}/.tm/tasks/index.json`))!
  const entry = idx.tasks[0]
  const logPath = sessionLogPath(`${TEST_HOME}/.tm/tasks/${entry.slug}`)
  const logRaw = await Deno.readTextFile(logPath)
  const log = parseSessionLog(logRaw)
  assertEquals(log?.sessions.length, 1, "should have exactly one session entry (new+done merged)")
  assertEquals(log?.sessions[0].sessionId, "test-session-batch")
  assertStringIncludes(log?.sessions[0].note ?? "", "done")

  await Deno.remove(root, { recursive: true })
})

// ── [handoff] handoff parsing round-trip ─────────────────────────────────────

Deno.test("[handoff] serialise + parse round-trip preserves sessionId", () => {
  const h: Handoff = {
    task: "TM-003",
    step: 2,
    updated: "2026-12-19",
    sessionId: "abc123-session",
    decisions: ["Use Preact signals for state", "Threads stored in comments.json"],
    traps: ["edit_version old_text must be byte-exact"],
    filesTouched: ["bin/tm.ts", "bin/tm-core/store.ts"],
    nextStepPrompt: "Start from the thread compose box component.",
  }
  const raw = serialiseHandoff(h)
  assertStringIncludes(raw, "sessionId: abc123-session")
  assertStringIncludes(raw, "Use Preact signals for state")

  const parsed = parseHandoff(raw)
  assertEquals(parsed?.sessionId, "abc123-session")
  assertEquals(parsed?.decisions.length, 2)
  assertEquals(parsed?.traps[0], "edit_version old_text must be byte-exact")
  assertEquals(parsed?.filesTouched, ["bin/tm.ts", "bin/tm-core/store.ts"])
})

Deno.test("[handoff] backwards compat — parses handoff without sessionId", () => {
  const raw = `---
task: TM-001
step: 1
updated: 2026-12-17
---

## Decisions made
- Built core types in types.ts

## Traps to avoid
- None yet

## Files touched
- bin/tm-core/types.ts

## Next step — paste to resume
\`\`\`
Continue with store.ts implementation.
\`\`\`
`
  const h = parseHandoff(raw)
  assertEquals(h?.task, "TM-001")
  assertEquals(h?.sessionId, undefined)
  assertEquals(h?.decisions[0], "Built core types in types.ts")
})

// ── [session] sessions.json append + dedup ───────────────────────────────────

Deno.test("[session] appendSession deduplicates same sessionId", () => {
  const ref1: SessionRef = {
    sessionId: "sess-aaa",
    startedAt: "2026-12-18T10:00:00Z",
    projectRoot: "/tmp/proj",
    steps: [1, 2],
    note: "new",
  }
  const log1 = appendSession(null, "TM-001", ref1)
  assertEquals(log1.sessions.length, 1)

  const ref2: SessionRef = {
    sessionId: "sess-aaa",
    startedAt: "2026-12-18T12:00:00Z",
    projectRoot: "/tmp/proj",
    steps: [3],
    note: "done",
  }
  const log2 = appendSession(log1, "TM-001", ref2)
  assertEquals(log2.sessions.length, 1, "Should merge, not duplicate")
  assertEquals(log2.sessions[0].steps, [1, 2, 3], "Steps should be union-merged")
  assertEquals(log2.sessions[0].note, "done", "Note should be updated")
})

Deno.test("[session] appendSession keeps distinct sessions separate", () => {
  const ref1: SessionRef = { sessionId: "sess-aaa", startedAt: "2026-12-18T10:00:00Z", projectRoot: "/p", steps: [1], note: "new" }
  const ref2: SessionRef = { sessionId: "sess-bbb", startedAt: "2026-12-19T10:00:00Z", projectRoot: "/p", steps: [2], note: "resume" }
  const log = appendSession(appendSession(null, "TM-001", ref1), "TM-001", ref2)
  assertEquals(log.sessions.length, 2)
  assertEquals(log.sessions[0].sessionId, "sess-aaa")
  assertEquals(log.sessions[1].sessionId, "sess-bbb")
})

Deno.test("[session] serialise → parse round-trip", () => {
  const ref: SessionRef = {
    sessionId: "test-xyz",
    startedAt: "2026-12-19T09:00:00Z",
    projectRoot: "/Users/user/projects/dotfiles",
    steps: [1, 2, 3],
    note: "new",
  }
  const log = appendSession(null, "TM-005", ref)
  const raw = serialiseSessionLog(log)
  const parsed = parseSessionLog(raw)
  assertEquals(parsed?.task, "TM-005")
  assertEquals(parsed?.sessions[0].sessionId, "test-xyz")
  assertEquals(parsed?.sessions[0].steps, [1, 2, 3])
})

// ── [analyse] JSONL waste detection ──────────────────────────────────────────

function makeCall(name: string, input: Record<string, unknown>, tsOffsetMs = 0): string {
  return JSON.stringify({
    type: "call-started",
    sessionId: "test-session-analyse",
    timestamp: new Date(1_700_000_000_000 + tsOffsetMs).toISOString(),
    toolUseId: `tu-${Math.random().toString(36).slice(2)}`,
    name,
    input,
  })
}

function makeTurn(durationMs: number, ts: string): string {
  return JSON.stringify({
    type: "system",
    subtype: "turn_duration",
    sessionId: "test-session-analyse",
    durationMs,
    messageCount: 3,
    timestamp: ts,
    cwd: "/tmp/test-proj",
  })
}

Deno.test("[analyse] detects poll-loop on repeated identical Bash calls", () => {
  const lines = [
    JSON.stringify({ type: "mode", mode: "normal", sessionId: "test-session-analyse" }),
    makeCall("Bash", { command: "claude plugin validate ./mod", description: "validate" }, 0),
    makeCall("Bash", { command: "claude plugin validate ./mod", description: "validate" }, 1000),
    makeCall("Bash", { command: "claude plugin validate ./mod", description: "validate" }, 2000),
    makeTurn(5000, new Date(1_700_000_010_000).toISOString()),
  ]
  const events = parseJsonl(lines.join("\n"))
  const summary = extractSessionSummary(events)
  const poll = summary.wastePatterns.find(w => w.kind === "poll-loop")
  assertEquals(poll !== undefined, true, "Should detect poll-loop")
  assertEquals(poll!.count >= 3, true)
})

Deno.test("[analyse] detects re-read-after-edit", () => {
  const path = "/tmp/test/file.ts"
  const lines = [
    JSON.stringify({ type: "mode", mode: "normal", sessionId: "test-session-analyse" }),
    makeCall("Read",  { file_path: path }, 0),
    makeCall("Edit",  { file_path: path, old_string: "old", new_string: "new" }, 1000),
    makeCall("Read",  { file_path: path }, 2000),   // ← this is the waste
    makeTurn(5000, new Date(1_700_000_010_000).toISOString()),
  ]
  const events = parseJsonl(lines.join("\n"))
  const summary = extractSessionSummary(events)
  const waste = summary.wastePatterns.find(w => w.kind === "re-read-after-edit")
  assertEquals(waste !== undefined, true, "Should detect re-read-after-edit")
  assertEquals(waste!.count, 1)
})

Deno.test("[analyse] detects re-read without intervening write", () => {
  const path = "/tmp/test/store.ts"
  const lines = [
    JSON.stringify({ type: "mode", mode: "normal", sessionId: "s1" }),
    makeCall("Read", { file_path: path }, 0),
    makeCall("Bash", { command: "deno check" }, 1000),
    makeCall("Read", { file_path: path }, 2000),   // ← re-read without edit
    makeTurn(5000, new Date(1_700_000_010_000).toISOString()),
  ]
  const events = parseJsonl(lines.join("\n"))
  const summary = extractSessionSummary(events)
  const waste = summary.wastePatterns.find(w => w.kind === "re-read")
  assertEquals(waste !== undefined, true, "Should detect re-read")
})

Deno.test("[analyse] does NOT flag re-read after edit on same file", () => {
  // Read → Edit → Read is re-read-after-edit, but Read → Edit → Read → Edit → Read
  // the second Read (after first edit) is re-read-after-edit, the third is fine (new read after second edit)
  const path = "/tmp/file.ts"
  const lines = [
    JSON.stringify({ type: "mode", mode: "normal", sessionId: "s1" }),
    makeCall("Read", { file_path: path }, 0),
    makeCall("Edit", { file_path: path, old_string: "a", new_string: "b" }, 1000),
    makeCall("Edit", { file_path: path, old_string: "b", new_string: "c" }, 2000),  // second edit, no re-read
    makeTurn(5000, new Date(1_700_000_010_000).toISOString()),
  ]
  const events = parseJsonl(lines.join("\n"))
  const summary = extractSessionSummary(events)
  const afterEdit = summary.wastePatterns.find(w => w.kind === "re-read-after-edit")
  assertEquals(afterEdit, undefined, "No re-read-after-edit when no Read after Edit")
})

Deno.test("[analyse] aggregateSessions merges waste counts across sessions", () => {
  const makeSession = (id: string, pollCount: number) => {
    const lines = [
      JSON.stringify({ type: "mode", mode: "normal", sessionId: id }),
      ...Array.from({ length: pollCount }, (_, i) =>
        makeCall("Bash", { command: "deno check ./bin/tm.ts" }, i * 1000)),
      makeTurn(5000, new Date(1_700_000_010_000).toISOString()),
    ]
    return extractSessionSummary(parseJsonl(lines.join("\n")))
  }

  const s1 = makeSession("sess-1", 4)  // poll × 4
  const s2 = makeSession("sess-2", 5)  // poll × 5

  const analysis = aggregateSessions("TM-TEST", [s1, s2])
  assertEquals(analysis.sessions.length, 2)
  const poll = analysis.allWastePatterns.find(w => w.kind === "poll-loop")
  assertEquals(poll !== undefined, true)
  assertEquals(poll!.count >= 9, true, "Combined poll count should be ≥ 9")
})

Deno.test("[analyse] clean session produces no waste patterns", () => {
  const lines = [
    JSON.stringify({ type: "mode", mode: "normal", sessionId: "clean-session" }),
    makeCall("Read",  { file_path: "/a/types.ts" }, 0),
    makeCall("Edit",  { file_path: "/a/types.ts", old_string: "old", new_string: "new" }, 1000),
    makeCall("Bash",  { command: "deno check /a/types.ts" }, 2000),
    makeCall("Read",  { file_path: "/a/store.ts" }, 3000),    // different file — not a re-read
    makeCall("Edit",  { file_path: "/a/store.ts", old_string: "x", new_string: "y" }, 4000),
    makeTurn(6000, new Date(1_700_000_010_000).toISOString()),
  ]
  const events = parseJsonl(lines.join("\n"))
  const summary = extractSessionSummary(events)
  assertEquals(summary.wastePatterns.length, 0, `Expected no waste, got: ${JSON.stringify(summary.wastePatterns)}`)
})

// ── [analyse] recommendations ─────────────────────────────────────────────────

Deno.test("[analyse] recommendation for compacted session", () => {
  const lines = [
    JSON.stringify({ type: "mode", mode: "normal", sessionId: "s-compact" }),
    JSON.stringify({ type: "derived-from", v: 1, sessionId: "s-compact", sessions: [{ type: "claude_code_session", id: "s-compact", via: "compact" }] }),
    makeTurn(5000, new Date(1_700_000_010_000).toISOString()),
  ]
  const summary = extractSessionSummary(parseJsonl(lines.join("\n")))
  assertEquals(summary.compacted, true)

  const analysis = aggregateSessions("TM-X", [summary])
  const hasCompactRec = analysis.recommendations.some(r => r.includes("compacted") || r.includes("step boundaries"))
  assertEquals(hasCompactRec, true, "Should recommend splitting at step boundaries")
})

// ── [create] step-size enforcement ───────────────────────────────────────────
// These tests assert the CLI accepts the payload (step-size is a skill-level
// constraint enforced by the LLM, not the CLI), but document what the skill
// must produce: steps that individually fit in one session.

Deno.test("[create] step-size: more than 10 steps should still create (CLI has no hard limit)", async () => {
  const root = await tmpDir()
  await initProject(root)

  // The step-planner/tm-create skills enforce ≤10 steps via LLM guidance.
  // The CLI itself allows any count — this test documents that boundary.
  const payload = JSON.stringify({
    title: "Overly chunky task",
    steps: Array.from({ length: 11 }, (_, i) => `Step ${i + 1}`),
  })
  const cmd = new Deno.Command("deno", {
    args: ["run", "--allow-read", "--allow-write", "--allow-env",
      "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca", "--allow-net=localhost",
      new URL("../../tm.ts", import.meta.url).pathname, "new", "--from-stdin"],
    stdin: "piped", stdout: "piped", stderr: "piped",
    env: tmEnv({ CLAUDE_SESSION_ID: "test-step-size" }),
    cwd: root,
  })
  const p = cmd.spawn()
  const w = p.stdin.getWriter()
  await w.write(new TextEncoder().encode(payload))
  await w.close()
  const { code } = await p.output()
  assertEquals(code, 0, "CLI accepts >10 steps — size enforcement is in the skill")

  const idx = parseIndex(await Deno.readTextFile(`${TEST_HOME}/.tm/tasks/index.json`))!
  assertEquals(idx.tasks[0].totalSteps, 11)
  await Deno.remove(root, { recursive: true })
})

Deno.test("[analyse] recommendation for multi-session task", () => {
  const makeSimple = (id: string) => extractSessionSummary(parseJsonl([
    JSON.stringify({ type: "mode", mode: "normal", sessionId: id }),
    makeTurn(1000, new Date(1_700_000_010_000).toISOString()),
  ].join("\n")))

  const analysis = aggregateSessions("TM-Y", [makeSimple("s1"), makeSimple("s2")])
  const hasMultiRec = analysis.recommendations.some(r => r.includes("2 session") || r.includes("handoff"))
  assertEquals(hasMultiRec, true, "Should recommend richer handoff for multi-session tasks")
})

// ── [spec] tm new writes a draft spec; tm spec answers, approves, guards ────────

Deno.test("[spec] tm new writes spec.md; answering renumbers; approve waits for answers", async () => {
  const root = await tmpDir()
  await initProject(root)
  const payload = JSON.stringify({
    title: "Spec via CLI",
    body: "Goal from the body",
    spec: { constraints: ["macOS only"], openQuestions: ["Stop line?", "Reviewer?"] },
    steps: [{ title: "Build", checks: ["deno test"], gate: "review" }, { title: "Ship", deps: [1] }],
  })
  const cmd = new Deno.Command("deno", {
    args: ["run", "--allow-read", "--allow-write", "--allow-env",
      "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca", "--allow-net=localhost",
      new URL("../../tm.ts", import.meta.url).pathname, "new", "--from-stdin"],
    stdin: "piped", stdout: "piped", stderr: "piped", cwd: root, env: tmEnv(),
  })
  const p = cmd.spawn()
  const w = p.stdin.getWriter()
  await w.write(new TextEncoder().encode(payload))
  await w.close()
  assertEquals((await p.output()).code, 0)

  const specPath = `${TEST_HOME}/.tm/tasks/TM-001-spec-via-cli/spec.md`
  let spec = parseSpec(await Deno.readTextFile(specPath))!
  assertEquals([spec.goal, spec.stopLine, spec.openQuestions.length], ["Goal from the body", "pr", 2])

  assertEquals((await runTm(root, "s", "spec", "approve")).code, 1, "approve refused with open questions")
  assertEquals((await runTm(root, "s", "spec", "answer", "1", "pr")).code, 0)
  spec = parseSpec(await Deno.readTextFile(specPath))!
  assertEquals(spec.openQuestions, ["Reviewer?"])
  assertEquals(spec.decisions.map(d => d.text), ["Stop line: pr"])
  assertEquals((await runTm(root, "s", "spec", "answer", "1", "Claude")).code, 0)
  assertEquals((await runTm(root, "s", "spec", "approve")).code, 0)
  assertEquals(specState(parseSpec(await Deno.readTextFile(specPath))!), "approved")

  const step = await runTm(root, "s", "step", "1")
  assertStringIncludes(step.out, "Gate: review")
  assertStringIncludes(step.out, "$ deno test")
  await Deno.remove(root, { recursive: true })
})

// ── [auto-step] tm done --evidence runs checks, needs proofs, parks gated steps ─

Deno.test("[auto-step] evidence, failing checks, acceptance proofs and review gates via the CLI", async () => {
  const root = await tmpDir()
  await initProject(root)
  const payload = JSON.stringify({
    title: "Auto step", body: "Close steps on evidence",
    steps: [
      { title: "Make file", checks: ["test -f made.txt"], acceptance: ["file exists"] },
      { title: "Wire", gate: "review", checks: ["true"] },
    ],
  })
  const p = new Deno.Command("deno", {
    args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca",
      "--allow-net=localhost", new URL("../../tm.ts", import.meta.url).pathname, "new", "--from-stdin"],
    stdin: "piped", stdout: "piped", stderr: "piped", cwd: root, env: tmEnv(),
  }).spawn()
  const w = p.stdin.getWriter()
  await w.write(new TextEncoder().encode(payload))
  await w.close()
  assertEquals((await p.output()).code, 0)
  const tm = (...a: string[]) => runTm(root, "s", ...a)
  assertEquals((await tm("spec", "autonomy", "auto-step")).code, 0)
  assertEquals((await tm("spec", "approve")).code, 0)

  const next = JSON.parse((await tm("next", "--json")).out)
  assertEquals([next.autonomy, next.ready.map((r: { n: number }) => r.n)], ["auto-step", [1]])

  assertEquals((await tm("done")).code, 1, "auto-step refuses done without evidence")
  const ev = `${root}/ev.json`
  await Deno.writeTextFile(ev, JSON.stringify({ acceptance: [{ item: "file exists", proof: "test -f made.txt" }] }))
  const failing = await tm("done", "--evidence", ev)
  assertEquals(failing.code, 1, "a failing check keeps the step open")
  assertStringIncludes(failing.err, "1 check(s) failed")

  await Deno.writeTextFile(`${root}/made.txt`, "")
  await Deno.writeTextFile(`${root}/none.json`, "{}")
  assertEquals((await tm("done", "--evidence", `${root}/none.json`)).code, 1, "unproven acceptance item")
  assertEquals((await tm("done", "--evidence", ev)).code, 0)

  const gated = await tm("done", "--evidence", `${root}/none.json`)
  assertStringIncludes(gated.out, "waits for review")
  assertEquals((await tm("accept")).code, 0)

  const dir = `${TEST_HOME}/.tm/tasks/TM-001-auto-step`
  const t = parseTask(await Deno.readTextFile(`${dir}/task.md`))!
  assertEquals([t.status, t.steps.map(s => s.status)], ["done", ["done", "done"]])
  assertStringIncludes(await Deno.readTextFile(`${dir}/step-1.evidence.md`), "passed: true")
  const events = (await Deno.readTextFile(`${dir}/events.jsonl`)).trim().split("\n").map(l => JSON.parse(l).type)
  assertEquals(events[0], "task.created")
  assert(events.includes("spec.approved") && events.includes("evidence") && events.includes("step.status"))
  await Deno.remove(root, { recursive: true })
})

// ── [run] coordinator loop via the CLI: dispatch, resume, worker guard, ask/answer, stop line ─

Deno.test("[run] attach and resume name the Orca chat; a worker does not", async () => {
  const root = await tmpDir()
  try {
    await initProject(root)
    const log = `${root}/calls`
    await Deno.writeTextFile(log, "")
    await Deno.writeTextFile(`${root}/orca`, '#!/bin/sh\nprintf "%s\\n" "$@" >> calls\n', { mode: 0o755 })
    const invoke = async (env: Record<string, string>, ...args: string[]) => {
      const r = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-run=git,orca",
          new URL("../../tm.ts", import.meta.url).pathname, ...args],
        cwd: root, env: tmEnv({ PATH: `${root}:${Deno.env.get("PATH")}`, ORCA_AGENT_SESSION_ID: "chat_1", ...env }),
      }).output()
      assert(r.success, new TextDecoder().decode(r.stderr))
    }
    const input = JSON.stringify({ title: "Name me", body: "Test", steps: ["Check"] })
    assertEquals((await runTmStdin(root, input, "new", "--from-stdin")).code, 0)
    await invoke({ TM_ROLE: "worker" }, "attach", "TM-001")
    assertEquals(await Deno.readTextFile(log), "")
    await invoke({}, "attach", "TM-001")
    await invoke({}, "resume", "TM-001")
    // closing the only step finishes the task, so the step leaves the name
    await invoke({}, "done", "1")
    const rename = ["chat", "rename", "--session", "chat_1", "--name", "TM-001: 1. Name me", "--json"]
    assertEquals((await Deno.readTextFile(log)).trim().split("\n"), [...rename, ...rename,
      "chat", "rename", "--session", "chat_1", "--name", "TM-001 · Name me", "--json"])
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})

Deno.test("[run] only a running coordinator names its own Orca chat or terminal", async () => {
  const root = await tmpDir()
  try {
    await initProject(root)
    const log = `${root}/calls`
    await Deno.writeTextFile(log, "")
    // A failing rename must not affect the coordinator's exit code or JSON.
    await Deno.writeTextFile(`${root}/orca`, '#!/bin/sh\nprintf "%s\\n" "$@" >> calls\necho noise\nexit 1\n', { mode: 0o755 })
    const invoke = async (env: Record<string, string>, ...args: string[]) => {
      const r = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-run=git,orca",
          new URL("../../tm.ts", import.meta.url).pathname, "run", "TM-001", "--json", ...args],
        cwd: root, env: tmEnv({ PATH: `${root}:${Deno.env.get("PATH")}`, ...env }),
      }).output()
      assert(r.success, new TextDecoder().decode(r.stderr))
      return JSON.parse(new TextDecoder().decode(r.stdout))
    }
    const title = "Fix  'quoted' $names"
    const chat = { ORCA_AGENT_SESSION_ID: "chat_1", ORCA_TERMINAL_HANDLE: "term_old" }
    const terminal = { ORCA_TERMINAL_HANDLE: "term_2" }
    const tm = (...args: string[]) => runTm(root, "s", ...args)
    const input = JSON.stringify({ title, body: "Test", steps: ["Check"], spec: { stopLine: "local" } })
    assertEquals((await runTmStdin(root, input, "new", "--from-stdin")).code, 0)
    assertEquals((await invoke(chat)).stop.kind, "autonomy")
    await tm("spec", "autonomy", "auto-task")
    assertEquals((await invoke(chat)).stop.kind, "blocked")
    assertEquals(await Deno.readTextFile(log), "")
    await tm("spec", "approve")
    assertEquals((await invoke(chat)).dispatch.length, 1)
    assertEquals((await invoke(terminal)).inFlight.length, 1)
    await invoke({ ORCA_CLI_COMMAND: "orca" })
    await invoke({ ...chat, CLAUDE_CODE_REMOTE: "true" })
    assertEquals((await invoke(chat, "--redispatch", "1")).redispatch.n, 1)
    assertEquals((await runTmStdin(root, "{}", "done", "1", "--evidence", "-")).code, 0)
    assertEquals((await invoke(terminal)).stop.kind, "done")
    const name = "TM-001: 1. Fix 'quoted' $names"
    const renameChat = ["chat", "rename", "--session", "chat_1", "--name", name, "--json"]
    assertEquals((await Deno.readTextFile(log)).trim().split("\n"), [
      ...renameChat, "terminal", "rename", "--terminal", "term_2", "--title", name, "--json", ...renameChat,
    ])
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})

Deno.test("[run] redispatch --json stays JSON once a step was handed off too often", async () => {
  const root = await tmpDir()
  try {
    await initProject(root)
    const tm = (...args: string[]) => runTm(root, "s", ...args)
    const input = JSON.stringify({ title: "Handoffs", body: "Test", steps: ["Check"], spec: { stopLine: "local" } })
    assertEquals((await runTmStdin(root, input, "new", "--from-stdin")).code, 0)
    await tm("spec", "autonomy", "auto-task")
    await tm("spec", "approve")
    await tm("run")
    for (let i = 0; i < 3; i++) assertEquals((await runTmStdin(root, "note", "handoff", "1", "--from-stdin")).code, 0)
    const out = await tm("run", "--redispatch", "1", "--json")
    assertEquals(JSON.parse(out.out).stop.kind, "blocked")
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})

Deno.test("[run] a two-step task runs to stop line local; restarts start nothing twice", async () => {
  const root = await tmpDir()
  await initProject(root)
  const tmPath = new URL("../../tm.ts", import.meta.url).pathname
  const tmIn = async (input: string, extra: Record<string, string>, ...a: string[]) => {
    const p = new Deno.Command("deno", {
      args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca",
        "--allow-net=localhost", tmPath, ...a],
      stdin: "piped", stdout: "piped", stderr: "piped", cwd: root, env: tmEnv(extra),
    }).spawn()
    const w = p.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { code, stdout, stderr } = await p.output()
    return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) }
  }
  const worker = (input: string, ...a: string[]) => tmIn(input, { TM_ROLE: "worker" }, ...a)
  const tm = (...a: string[]) => runTm(root, "s", ...a)

  const payload = JSON.stringify({
    title: "Run sample", body: "Two files",
    spec: { stopLine: "local" },
    steps: [
      { title: "Make a", owns: ["a.txt"], checks: ["test -f a.txt"], acceptance: ["a exists"], deps: [] },
      { title: "Make b", owns: ["b.txt"], checks: ["test -f b.txt"], acceptance: ["b exists"], deps: [] },
    ],
  })
  assertEquals((await tmIn(payload, {}, "new", "--from-stdin")).code, 0)
  assertEquals((await tm("spec", "stop", "local")).code, 0)
  assertEquals((await tm("spec", "autonomy", "auto-task")).code, 0)
  assertEquals((await tm("spec", "approve")).code, 0)

  const first = JSON.parse((await tm("run", "--json")).out)
  assertEquals(first.dispatch.map((d: { id: string }) => d.id), ["TM-001-s1-a1", "TM-001-s2-a1"])
  assertEquals(first.permits.push, false)
  const again = JSON.parse((await tm("run", "--json")).out)
  assertEquals([again.dispatch.length, again.inFlight.length], [0, 2], "a restart starts nothing twice")

  assertEquals((await worker("", "run")).code, 1, "a worker cannot start a nested run")
  const brief = await tm("brief", "1")
  assertStringIncludes(brief.out, "TM_ROLE=worker tm done 1 --evidence -")
  assertStringIncludes(brief.out, "Edit only: a.txt")

  // step 1 finishes; step 2 asks, gets an answer, and is started again as attempt 2
  await Deno.writeTextFile(`${root}/a.txt`, "")
  const proof = (item: string) => JSON.stringify({ acceptance: [{ item, proof: "test -f" }], notes: `${item} done` })
  assertEquals((await worker(proof("a exists"), "done", "1", "--evidence", "-")).code, 0)
  assertEquals((await worker("", "ask", "2", "Which", "name?")).code, 0)
  const asked = JSON.parse((await tm("run", "--json")).out)
  assertEquals([asked.stop.kind, asked.questions[0].question], ["blocked", "Which name?"])
  assertEquals((await tm("ask", "2", "--answer", "b.txt")).code, 0)
  const resumed = JSON.parse((await tm("run", "--json")).out)
  assertEquals(resumed.dispatch.map((d: { id: string }) => d.id), ["TM-001-s2-a2"])
  assertStringIncludes((await tm("brief", "2")).out, "A: b.txt")

  await Deno.writeTextFile(`${root}/b.txt`, "")
  assertEquals((await worker(proof("b exists"), "done", "2", "--evidence", "-")).code, 0)
  const endRun = await tm("run", "TM-001", "--json")
  assertEquals(endRun.code, 0, endRun.err)
  const end = JSON.parse(endRun.out)
  assertEquals(end.stop.kind, "done")
  assertStringIncludes(end.stop.reason, "never push")

  const events = (await Deno.readTextFile(`${TEST_HOME}/.tm/tasks/TM-001-run-sample/events.jsonl`)).trim().split("\n").map(l => JSON.parse(l))
  assertEquals(events.filter(e => e.type === "run.dispatch").length, 3)
  await Deno.remove(root, { recursive: true })
})

// ── [commit] a step that closes with passing checks commits only what it owns ─

Deno.test("[commit] tm done commits the step's owned files; other changes stay; markdown, YAML and sources in evidence", async () => {
  const root = await tmpDir()
  await initProject(root)
  const g = (...a: string[]) => new Deno.Command("git", {
    args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], cwd: root, stdout: "piped", stderr: "null",
  }).output().then(o => new TextDecoder().decode(o.stdout))
  await Deno.writeTextFile(`${root}/.gitignore`, ".claude/\n")
  await g("init", "-q", "-b", "main")
  await g("add", ".")
  await g("commit", "-q", "-m", "init")
  await g("config", "user.name", "t")
  await g("config", "user.email", "t@example.com")

  const tm = (...a: string[]) => runTm(root, "s", ...a)
  const tmIn = async (input: string, extra: Record<string, string>, ...a: string[]) => {
    const p = new Deno.Command("deno", {
      args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca",
        "--allow-net=localhost", new URL("../../tm.ts", import.meta.url).pathname, ...a],
      stdin: "piped", stdout: "piped", stderr: "piped", cwd: root, env: tmEnv(extra),
    }).spawn()
    const w = p.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { code, stdout, stderr } = await p.output()
    return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) }
  }
  assertEquals((await tmIn(JSON.stringify({
    title: "Commits", body: "Two files", spec: { stopLine: "local" },
    steps: [
      { title: "Make a", owns: ["src/**"], checks: ["test -f src/a.txt"], acceptance: ["a exists"], deps: [] },
      { title: "Make b", owns: ["b.txt"], checks: ["test -f b.txt"], acceptance: ["b exists"], deps: [] },
    ],
  }), {}, "new", "--from-stdin")).code, 0)
  await tm("spec", "stop", "local")
  await tm("spec", "autonomy", "auto-task")
  await tm("spec", "approve")
  await tm("run", "--json")

  await Deno.mkdir(`${root}/src`)
  await Deno.writeTextFile(`${root}/src/a.txt`, "a")
  await Deno.writeTextFile(`${root}/b.txt`, "b")       // step 2's file, not yet done
  await Deno.writeTextFile(`${root}/notes.txt`, "x")   // nobody owns it
  const md = "Made it.\n\n## Acceptance\n- a exists: test -f src/a.txt\n\n## Unverified\n- nothing\n"
  const done1 = await tmIn(md, { TM_ROLE: "worker" }, "done", "1", "--evidence", "-")
  assertEquals(done1.code, 0, done1.err)
  assertStringIncludes(done1.out, "committed")
  assertStringIncludes(done1.out, "Step 1 done · still open: 2 (running)", "never names the closed step as next")
  assertEquals((await g("log", "-1", "--format=%s")).trim(), "TM-001 step 1: Make a")
  assertEquals((await g("show", "--name-only", "--format=", "HEAD")).trim(), "src/a.txt")
  assertEquals((await g("status", "--porcelain")).trim().split("\n").sort(), ["?? b.txt", "?? notes.txt"])

  const events = (await Deno.readTextFile(`${TEST_HOME}/.tm/tasks/TM-001-commits/events.jsonl`)).trim().split("\n").map(l => JSON.parse(l))
  assertEquals(events.filter(e => e.type === "step.commit").map(e => e.step), [1])

  // a cited source that does not exist keeps the step open; YAML evidence is read
  const ghost = await tmIn("acceptance:\n  - item: b exists\n    proof: test -f b.txt\nsources:\n  - b.txt\n  - missing.log\n", { TM_ROLE: "worker" }, "done", "2", "--evidence", "-")
  assertEquals(ghost.code, 1)
  assertStringIncludes(ghost.err, "missing.log")

  // stop line plan never commits
  await tm("spec", "stop", "plan")
  const done2 = await tmIn("acceptance:\n  - item: b exists\n    proof: test -f b.txt\nsources:\n  - b.txt:1\n", { TM_ROLE: "worker" }, "done", "2", "--evidence", "-")
  assertEquals(done2.code, 0, done2.err)
  assertStringIncludes(done2.out, "no commit: stop line plan")
  assertEquals((await g("rev-list", "--count", "HEAD")).trim(), "2")
  assertStringIncludes(await Deno.readTextFile(`${TEST_HOME}/.tm/tasks/TM-001-commits/step-2.evidence.md`), "## Sources\n- b.txt:1")
  await Deno.remove(root, { recursive: true })
})

// ── [review] gate before the first push: brief, blocking findings reopen steps, verdict per head ─

Deno.test("[review] stop line pr waits for a read-only review; blocking findings reopen the owning step", async () => {
  const root = await tmpDir()
  await initProject(root)
  const g = (...a: string[]) => new Deno.Command("git", {
    args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], cwd: root, stdout: "null", stderr: "null",
  }).output()
  await Deno.writeTextFile(`${root}/.gitignore`, ".claude/\n")
  await g("init", "-q", "-b", "main")
  await g("add", ".")
  await g("commit", "-q", "-m", "init")
  await g("checkout", "-q", "-b", "work")

  const tm = (...a: string[]) => runTm(root, "s", ...a)
  const tmIn = async (input: string, ...a: string[]) => {
    const p = new Deno.Command("deno", {
      args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca",
        "--allow-net=localhost", new URL("../../tm.ts", import.meta.url).pathname, ...a],
      stdin: "piped", stdout: "piped", stderr: "piped", cwd: root, env: tmEnv(),
    }).spawn()
    const w = p.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { code, stdout, stderr } = await p.output()
    return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) }
  }
  assertEquals((await tmIn(JSON.stringify({
    title: "Reviewed", body: "One file", steps: [{ title: "Write add.sh", owns: ["add.sh"], deps: [] }],
  }), "new", "--from-stdin")).code, 0)
  await tm("spec", "autonomy", "auto-task")
  await tm("spec", "approve")
  await tm("run", "--json")
  await Deno.writeTextFile(`${root}/add.sh`, "echo $(( $1 - $2 ))\n")
  await g("add", "add.sh")
  await g("commit", "-q", "-m", "add")
  assertEquals((await tmIn("{}", "done", "1", "--evidence", "-")).code, 0)

  const gated = JSON.parse((await tm("run", "TM-001", "--json")).out)
  assertEquals(gated.stop.kind, "review", "no push before review")
  const briefRun = await tm("reviewer", "brief", "TM-001")
  assertEquals(briefRun.code, 0, briefRun.err)
  const brief = briefRun.out
  assertStringIncludes(brief, "+echo $(( $1 - $2 ))")
  assertStringIncludes(brief, "Base: ")

  const blocked = await tmIn(JSON.stringify({ findings: [
    { severity: "blocking", issue: "subtracts instead of adding", file: "add.sh", line: 1 },
    { severity: "blocking", issue: "feels off" },
  ] }), "reviewer", "verdict", "TM-001", "-")
  assertEquals(blocked.code, 1)
  assertStringIncludes(blocked.out, "step 1 reopened")
  assertStringIncludes(blocked.err, "discarded")
  // finishing released the task from the session: the reopened step is reached by name
  const again = JSON.parse((await tm("run", "TM-001", "--json")).out)
  assertEquals(again.dispatch.map((d: { id: string }) => d.id), ["TM-001-s1-a2"])
  assertStringIncludes((await tm("brief", "1", "--task", "TM-001")).out, "subtracts instead of adding")

  await Deno.writeTextFile(`${root}/add.sh`, "echo $(( $1 + $2 ))\n")
  await g("commit", "-qam", "fix")
  assertEquals((await tmIn("{}", "done", "1", "--evidence", "-", "--task", "TM-001")).code, 0)
  assertEquals(JSON.parse((await tm("run", "TM-001", "--json")).out).stop.kind, "review", "new head needs a new review")
  assertEquals((await tmIn("{\"findings\":[]}", "reviewer", "verdict", "TM-001", "-")).code, 0)
  const reviewed = JSON.parse((await tm("run", "TM-001", "--json")).out)
  assertEquals(reviewed.stop.kind, "pr")
  assertStringIncludes(reviewed.stop.reason, "tm pr open")
  await Deno.remove(root, { recursive: true })
})

// ── [orca] tm run --via orca against a fake orca on PATH ──────────────────────

const FAKE_ORCA = `#!/bin/sh
echo "$*" >> "$FAKE_ORCA/log"
n=$(wc -l < "$FAKE_ORCA/log" | tr -d ' ')
ok() { echo "{\\"ok\\":true,\\"result\\":$1}"; }
case "$1 $2" in
  "repo add") ok '{}' ;;
  "terminal create") ok '{"handle":"term_1"}' ;;
  "orchestration run-create") ok '{"runId":"run_1"}' ;;
  "orchestration task-create") ok "{\\"taskId\\":\\"task_$n\\"}" ;;
  "orchestration worker-start") if [ -f "$FAKE_ORCA/start-fail" ]; then rm "$FAKE_ORCA/start-fail"; echo '{"ok":false,"error":{"code":"bad_option"}}'; else ok "{\\"dispatchId\\":\\"ctx_$n\\"}"; fi ;;
  "orchestration gate-create") if [ -f "$FAKE_ORCA/gate-busy" ]; then rm "$FAKE_ORCA/gate-busy"; echo '{"ok":false,"error":{"code":"task_not_startable"}}'; else ok '{"gateId":"gate_1"}'; fi ;;
  "orchestration gate-list") if [ -f "$FAKE_ORCA/gates.json" ]; then cat "$FAKE_ORCA/gates.json"; else ok '{"gates":[]}'; fi ;;
  "orchestration check") if [ -f "$FAKE_ORCA/check.json" ]; then cat "$FAKE_ORCA/check.json"; rm "$FAKE_ORCA/check.json"; else ok '{"messages":[]}'; fi ;;
  *) echo '{"ok":false,"error":{"code":"unknown_command"}}' ;;
esac
`

Deno.test("[orca] tm run --via orca: workers, reconnect, questions as gates, failures from worker_done", async () => {
  const root = await tmpDir()
  await initProject(root)
  const fakeDir = await Deno.makeTempDir({ prefix: "fake-orca-" })
  await Deno.writeTextFile(`${fakeDir}/orca`, FAKE_ORCA)
  await Deno.chmod(`${fakeDir}/orca`, 0o755)
  const env = { FAKE_ORCA: fakeDir, PATH: `${fakeDir}:${Deno.env.get("PATH")}` }
  const tmPath = new URL("../../tm.ts", import.meta.url).pathname
  const run = async (input: string, extra: Record<string, string>, ...a: string[]) => {
    const p = new Deno.Command("deno", {
      args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca",
        "--allow-net=localhost", tmPath, ...a],
      stdin: "piped", stdout: "piped", stderr: "piped", cwd: root, env: tmEnv({ ...env, ...extra }),
    }).spawn()
    const w = p.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { code, stdout, stderr } = await p.output()
    return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) }
  }
  const tm = (...a: string[]) => run("", {}, ...a)
  const worker = (input: string, ...a: string[]) => run(input, { TM_ROLE: "worker" }, ...a)
  const log = async () => (await Deno.readTextFile(`${fakeDir}/log`)).trim().split("\n")
  const dir = `${TEST_HOME}/.tm/tasks/TM-001-orca-sample`
  const orcaState = async () => JSON.parse(await Deno.readTextFile(`${dir}/orca.json`))

  assertEquals((await run(JSON.stringify({
    title: "Orca sample", body: "Two files", steps: [
      { title: "Make a", owns: ["a.txt"], deps: [] }, { title: "Make b", owns: ["b.txt"], deps: [] },
    ],
  }), {}, "new", "--from-stdin")).code, 0)
  await tm("spec", "stop", "local")
  await tm("spec", "autonomy", "auto-task")
  await tm("spec", "approve")

  // a refused worker-start leaves no step running without a worker
  await Deno.writeTextFile(`${fakeDir}/start-fail`, "")
  const failed = await tm("run", "--via", "orca", "--once")
  assertEquals(failed.code, 1)
  assertStringIncludes(failed.err, "bad_option")
  assert(!failed.err.includes("orca open"), "Orca answered, so no hint to start it")
  const rolledBack = parseTask(await Deno.readTextFile(`${dir}/task.md`))!
  assert(!rolledBack.steps.some(s => s.status === "running" && !(s.n === 2)), "step 1 is back to pending")

  const first = await tm("run", "--via", "orca", "--once")
  assertEquals(first.code, 0, first.err)
  assertStringIncludes(first.out, "Orca run run_1 · caller term_1")
  let calls = await log()
  assertEquals(calls.filter(c => c.startsWith("orchestration worker-start")).length, 3, "one refused, then both steps started")
  assert(calls.some(c => c.includes("worker-start") && c.includes("--worktree current") && c.includes("--from term_1")))
  assertStringIncludes(await Deno.readTextFile(`${dir}/orca-step-1.md`), "TM_ROLE=worker tm done 1 --evidence -")

  await tm("run", "--via", "orca", "--once")
  calls = await log()
  assertEquals(calls.filter(c => c.startsWith("orchestration worker-start")).length, 3, "reconnecting starts nothing twice")
  assertEquals(calls.filter(c => c.startsWith("orchestration run-create")).length, 1)

  // step 1 finishes; step 2 asks, the question becomes an Orca gate, the answer comes back from Orca
  await Deno.writeTextFile(`${root}/a.txt`, "")
  assertEquals((await worker("{}", "done", "1", "--evidence", "-")).code, 0)
  assertEquals((await worker("", "ask", "2", "Which name?")).code, 0)
  await Deno.writeTextFile(`${fakeDir}/gate-busy`, "")
  const busy = await tm("run", "--via", "orca", "--once")
  assertEquals(busy.code, 0, busy.err)
  assert(!busy.out.includes("Orca gate"), "the worker is still active: no gate yet, no crash")
  assertStringIncludes((await tm("run", "--via", "orca", "--once")).out, "Orca gate gate_1")
  await Deno.writeTextFile(`${fakeDir}/gates.json`, JSON.stringify({ ok: true, result: { gates: [{ id: "gate_1", taskId: "x", status: "resolved", resolution: "b.txt" }] } }))
  const answered = await tm("run", "--via", "orca", "--once")
  assertStringIncludes(answered.out, "step 2 answered in Orca: b.txt")
  assertStringIncludes(answered.out, "[TM-001-s2-a2]")
  assertStringIncludes(await Deno.readTextFile(`${dir}/orca-step-2.md`), "A: b.txt")

  // the new worker gives up through Orca without telling tm: the waiting loop records the failure and stops
  await Deno.remove(`${fakeDir}/gates.json`)
  const ctx = (await orcaState()).steps["2"].dispatchId
  await Deno.writeTextFile(`${fakeDir}/check.json`, JSON.stringify({ ok: true, result: { messages: [
    { id: "m1", type: "worker_done", body: "disk full", payload: { dispatchId: ctx, outcome: "failed" } },
  ] } }))
  const waited = await tm("run", "--via", "orca")
  assertEquals(waited.code, 0, waited.err)
  assertStringIncludes(waited.out, "step 2 failed: disk full")
  const t = parseTask(await Deno.readTextFile(`${dir}/task.md`))!
  assertEquals(t.steps.map(s => s.status), ["done", "failed"])

  await Deno.remove(root, { recursive: true })
  await Deno.remove(fakeDir, { recursive: true })
})

// ── [pr] PR tail: open after review, dispositions, one batched push with replies (fake gh) ─

const FAKE_GH = `#!/bin/sh
echo "$*" >> "$FAKE_GH/log"
case "$1 $2" in
  "repo view") echo main ;;
  "pr create") echo "https://github.com/o/r/pull/7" ;;
  "pr view") echo '{"state":"OPEN","reviewDecision":"","statusCheckRollup":[{"name":"test","status":"COMPLETED","conclusion":"SUCCESS"}]}' ;;
  "issue create") echo "https://github.com/o/r/issues/9" ;;
  "api user") echo me ;;
  *)
    case "$*" in
      *"pulls/7/comments?"*) echo '[{"id":11,"user":{"login":"denis"},"body":"rename x","path":"add.sh","line":1}]' ;;
      *"issues/7/comments?"*) echo '[{"id":22,"user":{"login":"denis"},"body":"docs later?"},{"id":33,"user":{"login":"me"},"body":"note"}]' ;;
      *"-X POST"*) echo '{}' ;;
      *) echo "unexpected: $*" >&2; exit 1 ;;
    esac ;;
esac
`

Deno.test("[pr] tm pr: opens after the review, refuses tool names, batches repairs and replies", async () => {
  const root = await tmpDir()
  await initProject(root)
  const origin = await Deno.makeTempDir({ prefix: "origin-" })
  const fakeDir = await Deno.makeTempDir({ prefix: "fake-gh-" })
  await Deno.writeTextFile(`${fakeDir}/gh`, FAKE_GH)
  await Deno.chmod(`${fakeDir}/gh`, 0o755)
  const g = (cwd: string, ...a: string[]) => new Deno.Command("git", {
    args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], cwd, stdout: "null", stderr: "null",
  }).output()
  await g(origin, "init", "-q", "--bare")
  await Deno.writeTextFile(`${root}/.gitignore`, ".claude/\n")
  await g(root, "init", "-q", "-b", "main")
  await g(root, "add", ".")
  await g(root, "commit", "-q", "-m", "init")
  await g(root, "remote", "add", "origin", origin)
  await g(root, "push", "-q", "origin", "main")
  await g(root, "checkout", "-q", "-b", "add-script")

  const env = { FAKE_GH: fakeDir, PATH: `${fakeDir}:${Deno.env.get("PATH")}` }
  const run = async (input: string, ...a: string[]) => {
    const p = new Deno.Command("deno", {
      args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-run=gh,git,fzf,mmdc,npx,security,sh,orca",
        "--allow-net=localhost", new URL("../../tm.ts", import.meta.url).pathname, ...a],
      stdin: "piped", stdout: "piped", stderr: "piped", cwd: root, env: tmEnv(env),
    }).spawn()
    const w = p.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { code, stdout, stderr } = await p.output()
    return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) }
  }
  const tm = (...a: string[]) => run("", ...a)

  assertEquals((await run(JSON.stringify({ title: "Add script", body: "add.sh adds two numbers", steps: [{ title: "Write add.sh", owns: ["add.sh"], deps: [] }] }), "new", "--from-stdin")).code, 0)
  await tm("spec", "autonomy", "auto-task")
  await tm("spec", "approve")
  await tm("run", "--json")
  await Deno.writeTextFile(`${root}/add.sh`, "echo $(( $1 + $2 ))\n")
  await g(root, "add", "add.sh")
  await g(root, "commit", "-q", "-m", "add")
  await run("{}", "done", "1", "--evidence", "-")

  assertEquals((await tm("pr", "open", "TM-001")).code, 1, "no PR before the review")
  await run("{\"findings\":[]}", "reviewer", "verdict", "TM-001", "-")
  const refused = await tm("pr", "open", "TM-001", "--title", "Add script (claude)")
  assertEquals(refused.code, 1)
  assertStringIncludes(refused.err, "PR title mentions the tool")

  const opened = await tm("pr", "open", "TM-001")
  assertEquals(opened.code, 0, opened.err)
  assertStringIncludes(opened.out, "PR opened: https://github.com/o/r/pull/7")
  const ghLog = await Deno.readTextFile(`${fakeDir}/log`)
  assertStringIncludes(ghLog, "pr create --title Add script --body-file")
  assertStringIncludes(ghLog, "--base main --head add-script")
  assertEquals((await g(origin, "rev-parse", "--verify", "-q", "refs/heads/add-script")).success, true, "branch pushed")
  assertEquals(JSON.parse((await tm("run", "TM-001", "--json")).out).stop.kind, "done")

  const status = await tm("pr", "status", "TM-001")
  assertStringIncludes(status.out, "CI passed")
  assertStringIncludes(status.out, "#11 denis add.sh:1: rename x")
  assertStringIncludes(status.out, "#22 denis: docs later?")
  assert(!status.out.includes("#33"), "own comments need no disposition")

  await tm("pr", "dispose", "11", "fix", "renamed", "TM-001")
  assertEquals((await tm("pr", "push", "TM-001")).code, 1, "no push while a comment has no disposition")
  await tm("pr", "dispose", "22", "issue", "Document add.sh", "TM-001")
  const pushed = await tm("pr", "push", "TM-001")
  assertEquals(pushed.code, 0, pushed.err)
  assertStringIncludes(pushed.out, "#11: Fixed: renamed")
  assertStringIncludes(pushed.out, "#22: Follow-up: https://github.com/o/r/issues/9")
  const after = await Deno.readTextFile(`${fakeDir}/log`)
  assertStringIncludes(after, "pulls/7/comments/11/replies")
  assertStringIncludes(after, "issue create --title Document add.sh")
  assertStringIncludes((await tm("pr", "status", "TM-001")).out, "Next: nothing to do")

  await Deno.remove(root, { recursive: true })
  await Deno.remove(origin, { recursive: true })
  await Deno.remove(fakeDir, { recursive: true })
})
