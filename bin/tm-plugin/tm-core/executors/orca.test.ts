// tm-core/executors/orca.test.ts — mapping tm decisions onto the Orca CLI, with a fake orca
// Run: deno test bin/tm-plugin/tm-core/executors/orca.test.ts

import { assert, assertEquals, assertRejects } from "jsr:@std/assert"
import {
  EMPTY_ORCA_STATE, OrcaError, clearGate, dispatchStep, ensureRun, ensureTerminal, looksUnreachable, openGate, orca,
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

Deno.test("[orca] a step attempt gets one task and one worker, in the current checkout", async () => {
  const f = fake({ "task-create": { taskId: "task_1" }, "worker-start": { dispatchId: "ctx_1" } })
  const base = { ...EMPTY_ORCA_STATE, terminal: "term_1", runId: "run_1" }
  const specs: string[] = []
  const d = { step: 2, title: "Write b", brief: "# brief", tmDispatch: "TM-1-s2-a1" }
  let s = await dispatchStep(f.exec, base, d, (t) => { specs.push(t); return Promise.resolve("/tmp/spec.md") })
  s = await dispatchStep(f.exec, s, d, () => Promise.resolve("/tmp/spec.md"))
  assertEquals(s.steps["2"], { taskId: "task_1", dispatchId: "ctx_1", tmDispatch: "TM-1-s2-a1" })
  assertEquals(f.calls.length, 2, "the same attempt is not started twice")
  const start = f.calls[1]
  assert(start.join(" ").includes("--task task_1 --agent claude --worktree current --from term_1"))
  assert(!start.includes("--name"), "Orca refuses --name for the current worktree")
  assert(specs[0].includes("--type worker_done --outcome succeeded"))
  await dispatchStep(f.exec, s, { ...d, tmDispatch: "TM-1-s2-a2", worktree: "new-child" }, () => Promise.resolve("/tmp/spec.md"))
  assertEquals(f.calls.filter(c => c[1] === "task-create").length, 2, "a new attempt gets a new task")
  assert(f.calls[f.calls.length - 1].join(" ").includes("--worktree new-child --name tm-1-s2-a2"))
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
