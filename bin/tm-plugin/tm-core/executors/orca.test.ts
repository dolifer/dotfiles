// tm-core/executors/orca.test.ts — mapping tm decisions onto the Orca CLI, with a fake orca
// Run: deno test bin/tm-plugin/tm-core/executors/orca.test.ts

import { assert, assertEquals, assertRejects } from "jsr:@std/assert"
import {
  EMPTY_ORCA_STATE, OrcaError, clearGate, dispatchStep, ensureRun, ensureTerminal, installedAgents, looksUnreachable, newer, openGate, orca,
  parseOrcaState, resolvedGates, serialiseOrcaState, stepOfMessage,
} from "./orca.ts"
import type { OrcaExec, OrcaState } from "./orca.ts"

function fake(replies: Record<string, unknown>): { exec: OrcaExec; calls: string[][] } {
  const calls: string[][] = []
  const exec: OrcaExec = (args) => {
    calls.push([...args])
    const key = args[0] === "orchestration" ? args[1] : `${args[0]} ${args[1]}`
    const r = replies[key]
    return Promise.resolve({ code: 0, stdout: JSON.stringify(r === undefined ? { ok: false, error: { code: "unknown" } } : { ok: true, result: r }), stderr: "" })
  }
  return { exec, calls }
}

Deno.test("[orca] envelope: result on ok, OrcaError otherwise", async () => {
  assertEquals(await orca(fake({ "run-list": { runs: [] } }).exec, ["orchestration", "run-list"]), { runs: [] })
  await assertRejects(() => orca(fake({}).exec, ["orchestration", "run-create"]), OrcaError, "unknown")
  const garbage: OrcaExec = () => Promise.resolve({ code: 1, stdout: "", stderr: "no_active_sender_terminal" })
  await assertRejects(() => orca(garbage, ["orchestration", "run-create"]), OrcaError, "no_active_sender_terminal")
})

Deno.test("[orca] terminal and run are created once and reused", async () => {
  const f = fake({ "terminal create": { handle: "term_1" }, "run-create": { runId: "run_1" } })
  let s = await ensureTerminal(f.exec, EMPTY_ORCA_STATE, "/repo")
  s = await ensureRun(f.exec, s, "TM-1: t")
  assertEquals([s.terminal, s.runId], ["term_1", "run_1"])
  s = await ensureRun(f.exec, await ensureTerminal(f.exec, s, "/repo"), "TM-1: t")
  assertEquals(f.calls.length, 2, "no second terminal or run")
  assertEquals(f.calls[0], ["terminal", "create", "--worktree", "path:/repo", "--json"])
  assertEquals((await ensureTerminal(f.exec, EMPTY_ORCA_STATE, "/repo", "term_env")).terminal, "term_env")
  assertEquals(parseOrcaState(serialiseOrcaState(s)), s)
})

Deno.test("[orca] a step gets one task for all its attempts and a worker per attempt, in the current checkout", async () => {
  const f = fake({ "task-create": { taskId: "task_1" }, "worker-start": { dispatchId: "ctx_1" }, "agent installed": { agents: [{ id: "claude" }, { id: "codex" }] } })
  const base = { ...EMPTY_ORCA_STATE, terminal: "term_1", runId: "run_1" }
  const specs: string[] = []
  const d = { step: 2, title: "Write b", brief: "# brief", tmDispatch: "TM-1-s2-a1" }
  let s = await dispatchStep(f.exec, base, d, (t) => { specs.push(t); return Promise.resolve("/tmp/spec.md") })
  s = await dispatchStep(f.exec, s, d, () => Promise.resolve("/tmp/spec.md"))
  assertEquals(s.steps["2"], { taskId: "task_1", dispatchId: "ctx_1", tmDispatch: "TM-1-s2-a1", title: "Write b", route: { agent: "claude" } })
  assertEquals(f.calls.filter(c => c[1] !== "installed").length, 2, "the same attempt is not started twice")
  const start = f.calls.find(c => c[1] === "worker-start")!
  assert(start.join(" ").includes("--task task_1 --agent claude --worktree current --from term_1"))
  assert(!start.includes("--name"), "Orca refuses --name for the current worktree")
  assert(specs[0].includes("--type worker_done --outcome succeeded"))
  await dispatchStep(f.exec, s, { ...d, tmDispatch: "TM-1-s2-a2", worktree: "new-child" }, () => Promise.resolve("/tmp/spec.md"))
  assertEquals(f.calls.filter(c => c[1] === "task-create").length, 1, "a new attempt reuses the step's task")
  const retry = f.calls[f.calls.length - 1].join(" ")
  assert(retry.includes("--task task_1") && retry.includes("--worktree new-child --name tm-1-s2-a2") && retry.includes("--retry-of ctx_1"))
})

Deno.test("[orca] questions become gates; resolved gates come back as answers", async () => {
  const f = fake({
    "gate-create": { gateId: "gate_1" },
    "gate-list": { gates: [{ id: "gate_1", taskId: "task_1", status: "resolved", resolution: "8080" }] },
  })
  let s: OrcaState = { terminal: "term_1", runId: "run_1", steps: { "2": { taskId: "task_1", dispatchId: "ctx_1" } } }
  s = await openGate(f.exec, s, 2, "Which port?")
  s = await openGate(f.exec, s, 2, "Which port?")
  assertEquals(f.calls.filter(c => c[1] === "gate-create").length, 1)
  assertEquals([...(await resolvedGates(f.exec, s)).entries()], [[2, "8080"]])
  assert(f.calls.find(c => c[1] === "gate-list")!.includes("--full"), "resolution text needs --full")
  assertEquals(clearGate(s, 2).steps["2"].gateId, undefined)
  assertEquals(stepOfMessage(s, { id: "m", type: "worker_done", payload: { dispatchId: "ctx_1" } }), 2)
  assertEquals(stepOfMessage(s, { id: "m", type: "worker_done", payload: { taskId: "task_9" } }), undefined)
})

Deno.test("[orca] a gate refused while the asking worker is active is retried later; hints only when unreachable", async () => {
  const busy: OrcaExec = () => Promise.resolve({ code: 1, stderr: "", stdout: JSON.stringify({ ok: false, error: { code: "task_not_startable", message: "cannot open a gate while supervised Dispatch is active" } }) })
  const s: OrcaState = { terminal: "term_1", runId: "run_1", steps: { "2": { taskId: "task_1" } } }
  assertEquals(await openGate(busy, s, 2, "q"), s)
  const other: OrcaExec = () => Promise.resolve({ code: 1, stderr: "", stdout: JSON.stringify({ ok: false, error: { code: "bad_args" } }) })
  await assertRejects(() => openGate(other, s, 2, "q"), OrcaError, "bad_args")
  assert(looksUnreachable("orca not found: NotFound"))
  assert(!looksUnreachable("orca orchestration worker-start: selector_not_found"))
})

Deno.test("[orca] the worker gets the routed agent, model and effort; effort needs a model", async () => {
  const f = fake({ "task-create": { taskId: "task_1" }, "worker-start": { dispatchId: "ctx_1" }, "agent installed": { agents: [{ id: "claude" }, { id: "codex" }, { id: "copilot" }] } })
  const base = { ...EMPTY_ORCA_STATE, terminal: "term_1", runId: "run_1" }
  const w = () => Promise.resolve("/tmp/b.md")
  await dispatchStep(f.exec, base, { step: 1, title: "t", brief: "b", tmDispatch: "TM-1-s1-a1", agent: "codex", model: "gpt-6.3-astra", effort: "high" }, w)
  await dispatchStep(f.exec, base, { step: 2, title: "t", brief: "b", tmDispatch: "TM-1-s2-a1", agent: "copilot", model: "auto" }, w)
  await dispatchStep(f.exec, base, { step: 3, title: "t", brief: "b", tmDispatch: "TM-1-s3-a1", agent: "copilot", effort: "high" }, w)
  const starts = f.calls.filter(c => c[1] === "worker-start").map(c => c.join(" "))
  assert(starts[0].includes("--agent codex --worktree current --model gpt-6.3-astra --effort high --from term_1"))
  assert(starts[1].includes("--agent copilot") && starts[1].includes("--model auto") && !starts[1].includes("--effort"))
  assert(starts[2].includes("--agent copilot") && !starts[2].includes("--effort"), "--effort alone is refused by Orca")
  assertEquals(f.calls.filter(c => c[1] === "installed").length, 1, "the installed list is asked once per exec")
  assertEquals((await installedAgents(f.exec)).join(), "claude,codex,copilot")
})

Deno.test("[orca] an agent Orca does not have falls back to claude and says so", async () => {
  const f = fake({ "task-create": { taskId: "task_1" }, "worker-start": { dispatchId: "ctx_1" }, "agent installed": { agents: [{ id: "claude" }] }, "agent models": { models: [{ id: "claude-opus-5-6", label: "Opus 5.6 (default)" }] } })
  const base = { ...EMPTY_ORCA_STATE, terminal: "term_1", runId: "run_1" }
  const notes: string[] = []
  const s = await dispatchStep(f.exec, base, {
    step: 1, title: "t", brief: "b", tmDispatch: "TM-1-s1-a1", kind: "implement", agent: "codex", model: "gpt-6.3-astra", effort: "high",
    onFallback: (n) => { notes.push(n) },
  }, () => Promise.resolve("/tmp/b.md"))
  const start = f.calls.find(c => c[1] === "worker-start")!.join(" ")
  assert(start.includes("--agent claude") && start.includes("--model claude-opus-5-6") && !start.includes("codex") && start.includes("--effort low"))
  assertEquals(notes.length, 1)
  assert(notes[0].includes("codex"))
  assertEquals(s.steps["1"].route, { agent: "claude", model: "claude-opus-5-6", effort: "low" })
})

Deno.test("[orca] an unreadable installed list keeps claude and codex, the old behaviour", async () => {
  const f = fake({ "task-create": { taskId: "task_1" }, "worker-start": { dispatchId: "ctx_1" } })
  const base = { ...EMPTY_ORCA_STATE, terminal: "term_1", runId: "run_1" }
  await dispatchStep(f.exec, base, { step: 1, title: "t", brief: "b", tmDispatch: "TM-1-s1-a1", agent: "codex" }, () => Promise.resolve("/tmp/b.md"))
  assert(f.calls.find(c => c[1] === "worker-start")!.join(" ").includes("--agent codex"))
})

Deno.test("[orca] the old orca.json (one task per attempt, no title or route) still reads", () => {
  const old = JSON.stringify({ terminal: "term_1", runId: "run_1", steps: { "1": { taskId: "task_1", dispatchId: "ctx_1", tmDispatch: "TM-1-s1-a2" } } })
  assertEquals(parseOrcaState(old).steps["1"].taskId, "task_1")
})

const models = { models: [
  { id: "opus", label: "Opus" }, { id: "claude-opus-5", label: "Opus 5" }, { id: "claude-opus-5-6", label: "Opus 5.6" },
  { id: "claude-opus-5-10", label: "Opus 5.10" }, { id: "claude-opus-5-9", label: "Opus 5.9" }, { id: "claude-opus-4-8", label: "Opus 4.8" },
  { id: "claude-sonnet-5-6", label: "Sonnet 5.6 (default)" }, { id: "claude-haiku-4-5-20251001", label: "Haiku 4.5" }, { id: "claude-haiku-5-5", label: "Haiku 5.5" },
] }

async function claudeStart(model: string, replies: Record<string, unknown>, notes: string[] = []): Promise<string> {
  const f = fake({ "task-create": { taskId: "task_1" }, "worker-start": { dispatchId: "ctx_1" }, "agent installed": { agents: [{ id: "claude" }] }, ...replies })
  const base = { ...EMPTY_ORCA_STATE, terminal: "term_1", runId: "run_1" }
  await dispatchStep(f.exec, base, { step: 1, title: "t", brief: "b", tmDispatch: "TM-1-s1-a1", agent: "claude", model, effort: "high", onFallback: (n) => { notes.push(n) } }, () => Promise.resolve("/tmp/b.md"))
  return f.calls.find(c => c[1] === "worker-start")!.join(" ")
}

Deno.test("[orca] a claude alias becomes the newest model id by version, not list order", async () => {
  assert((await claudeStart("opus", { "agent models": models })).includes("--model claude-opus-5-10 --effort high"))
  assert((await claudeStart("Haiku", { "agent models": models })).includes("--model claude-haiku-5-5"))
  assert((await claudeStart("sonnet", { "agent models": { models: [...models.models].reverse() } })).includes("--model claude-sonnet-5-6"))
})

Deno.test("[orca] a full claude model id passes through, and the list is read once", async () => {
  const start = await claudeStart("claude-opus-4-8", { "agent models": models })
  assert(start.includes("--model claude-opus-4-8"))
  const f = fake({ "task-create": { taskId: "task_1" }, "worker-start": { dispatchId: "ctx_1" }, "agent installed": { agents: [{ id: "claude" }] }, "agent models": models })
  const base = { ...EMPTY_ORCA_STATE, terminal: "term_1", runId: "run_1" }
  for (const n of [1, 2]) await dispatchStep(f.exec, base, { step: n, title: "t", brief: "b", tmDispatch: `TM-1-s${n}-a1`, agent: "claude", model: "opus" }, () => Promise.resolve("/tmp/b.md"))
  assertEquals(f.calls.filter(c => c[1] === "models").length, 1)
})

Deno.test("[orca] no claude model list: --model and --effort are left out and an event says so", async () => {
  const notes: string[] = []
  const start = await claudeStart("opus", {}, notes)
  assert(!start.includes("--model") && !start.includes("--effort") && start.includes("--agent claude"))
  assertEquals(notes.length, 1)
})

Deno.test("[orca] version comparison is numeric per part", () => {
  assert(newer([5, 10], [5, 9]) && newer([5, 6], [5]) && !newer([5], [5, 0]) && !newer([4, 8], [5]))
})
