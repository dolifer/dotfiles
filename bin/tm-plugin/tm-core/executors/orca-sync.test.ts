// tm-core/executors/orca-sync.test.ts — the tm task <-> Orca Run mapping, against a small fake Orca
// Run: deno test bin/tm-plugin/tm-core/executors/orca-sync.test.ts

import { assert, assertEquals, assertRejects } from "jsr:@std/assert"
import { EMPTY_ORCA_STATE, OrcaError, ensureTerminal } from "./orca.ts"
import type { OrcaExec, OrcaState } from "./orca.ts"
import { orcaReachable, syncSteps } from "./orca-sync.ts"
import type { SyncInput, SyncStep } from "./orca-sync.ts"

type FakeTask = { id: string; status: string; title: string; deps: string[] }

// Keeps runs and tasks like Orca does, so a second sync sees what the first made
// session: orchestration calls naming --from are refused like Orca does for an agent session; failRunCreate: that many run-create failures first
function orcaApp(opts: { up?: boolean; tasks?: FakeTask[]; session?: boolean; failRunCreate?: number } = {}) {
  let failures = opts.failRunCreate ?? 0
  const tasks: FakeTask[] = opts.tasks ?? []
  const calls: string[][] = []
  let runs = 0
  const exec: OrcaExec = (args) => {
    calls.push([...args])
    const reply = (r: unknown) => Promise.resolve({ code: 0, stdout: JSON.stringify({ ok: true, result: r }), stderr: "" })
    if (opts.up === false) return Promise.resolve({ code: 127, stdout: "", stderr: "orca not found" })
    const a = args.filter(x => x !== "--json")
    const flag = (n: string) => { const i = a.indexOf(n); return i === -1 ? undefined : a[i + 1] }
    const fail = (code: string) => Promise.resolve({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message: code } }), stderr: "" })
    if (a[0] === "orchestration" && opts.session && a.includes("--from")) return fail("consumer_fenced")
    if (a[1] === "run-create" && failures-- > 0) return fail("boom")
    if (a[0] === "status") return reply({ app: { running: true }, runtime: { reachable: true } })
    if (a[0] === "agent") return reply({ agents: [{ id: "claude" }, { id: "codex" }] })
    if (a[0] === "terminal") return reply({ handle: "term_new" })
    if (a[0] === "repo") return reply({})
    if (a[1] === "run-create") return reply({ runId: `run_${++runs}` })
    if (a[1] === "task-create") {
      const t = { id: `task_${tasks.length + 1}`, status: "pending", title: flag("--task-title")!, deps: JSON.parse(flag("--deps") ?? "[]") }
      tasks.push(t)
      return reply({ taskId: t.id })
    }
    if (a[1] === "task-list") return reply({ tasks })
    if (a[1] === "task-update") { tasks.find(t => t.id === flag("--id"))!.status = flag("--status")!; return reply({}) }
    return Promise.resolve({ code: 1, stdout: JSON.stringify({ ok: false, error: { code: "unknown" } }), stderr: "" })
  }
  return { exec, calls, tasks, creates: () => calls.filter(c => c[1] === "task-create").length }
}

const step = (n: number, deps: number[], status: SyncStep["status"] = "pending", extra: Partial<SyncStep> = {}): SyncStep =>
  ({ n, title: `s${n}`, status, deps, route: { kind: "implement", agent: "codex", model: "gpt-6.3-astra" }, attemptStarted: false, ...extra })

function input(steps: SyncStep[], extra: Partial<SyncInput> = {}): SyncInput {
  return { taskId: "TM-1", title: "t", root: "/p", steps, briefPath: (n) => Promise.resolve(`/p/orca-step-${n}.md`), allowTerminal: true, registerRepo: false, ...extra }
}

Deno.test("[sync] creates the run and one task per step, with deps and the route in the spec", async () => {
  const app = orcaApp()
  const r = await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, []), step(2, [1]), step(3, [1, 2])]))
  assertEquals([r.runCreated, r.created], [true, [1, 2, 3]])
  assertEquals(app.tasks.map(t => [t.title, t.deps]), [["1. s1", []], ["2. s2", ["task_1"]], ["3. s3", ["task_1", "task_2"]]])
  const create = app.calls.find(c => c[1] === "task-create")!
  const text = create[create.indexOf("--spec") + 1]
  assert(text.includes("implement -> codex gpt-6.3-astra") && text.includes("/p/orca-step-1.md"))
  assertEquals(r.state.steps["2"].taskId, "task_2")
})

Deno.test("[sync] a second sync creates nothing, even with the saved state lost", async () => {
  const app = orcaApp()
  const steps = [step(1, []), step(2, [1])]
  const first = await syncSteps(app.exec, EMPTY_ORCA_STATE, input(steps))
  const again = await syncSteps(app.exec, first.state, input(steps))
  assertEquals([again.runCreated, again.created, app.creates()], [false, [], 2])
  // a crash before orca.json was saved: the run is known, the tasks are found by title
  const lost: OrcaState = { ...EMPTY_ORCA_STATE, terminal: first.state.terminal, runId: first.state.runId }
  const adopted = await syncSteps(app.exec, lost, input(steps))
  assertEquals([adopted.created, adopted.adopted, app.creates()], [[], [1, 2], 2])
})

Deno.test("[sync] only the missing step is created when a step is added", async () => {
  const app = orcaApp()
  const first = await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, [])]))
  const more = await syncSteps(app.exec, first.state, input([step(1, []), step(2, [1])]))
  assertEquals([more.created, app.creates()], [[2], 2])
})

Deno.test("[sync] Orca's status reaches a running step; a step tm closed is left alone", async () => {
  const app = orcaApp()
  const first = await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, []), step(2, []), step(3, []), step(4, [])]))
  for (const t of app.tasks) t.status = t.id === "task_3" ? "completed" : "failed"
  const r = await syncSteps(app.exec, first.state, input([
    step(1, [], "running", { attemptStarted: true }),
    step(2, [], "done"),                                   // closed with evidence: Orca saying failed must not reopen it
    step(3, [], "running", { attemptStarted: true }),
    step(4, [], "running", { attemptStarted: false }),     // an old attempt's failure says nothing about the new one
  ]))
  assertEquals(r.mirrored.map(m => [m.n, m.to]), [[1, "failed"], [3, "review"]])
  assert(!r.mirrored.some(m => m.n === 2 || m.n === 4))
})

Deno.test("[sync] a handed-off step is freed once Orca says its worker has ended", async () => {
  const app = orcaApp()
  const first = await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, []), step(2, []), step(3, [])]))
  app.tasks[0].status = "failed"; app.tasks[1].status = "completed"; app.tasks[2].status = "dispatched"
  const gone = { attemptStarted: true, handedOff: true }
  const r = await syncSteps(app.exec, first.state, input([step(1, [], "running", gone), step(2, [], "running", gone), step(3, [], "running", gone)]))
  assertEquals(r.mirrored.map(m => [m.n, m.to]), [[1, "pending"], [2, "pending"]])
})

Deno.test("[sync] a step tm closed completes its Orca task, once", async () => {
  const app = orcaApp()
  const first = await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, []), step(2, [])]))
  const steps = [step(1, [], "done"), step(2, [], "failed")]
  const r = await syncSteps(app.exec, first.state, input(steps))
  assertEquals(r.pushed, [1, 2])
  assertEquals(app.tasks.map(t => t.status), ["completed", "failed"])
  const again = await syncSteps(app.exec, r.state, input(steps))
  assertEquals(again.pushed, [])
  assertEquals(app.calls.filter(c => c[1] === "task-update").length, 2)
})

Deno.test("[sync] no caller terminal: an automatic sync skips, an explicit one makes it", async () => {
  const app = orcaApp()
  const auto = await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, [])], { allowTerminal: false }))
  assert(auto.skipped)
  assertEquals(app.calls.filter(c => c[0] === "terminal").length, 0)
  const env = await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, [])], { allowTerminal: false, callerEnv: "term_env" }))
  assertEquals([env.skipped, env.state.terminal], [undefined, "term_env"])
})

Deno.test("[sync] a step renamed by a re-plan is linked afresh", async () => {
  const app = orcaApp()
  const first = await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, [])]))
  const r = await syncSteps(app.exec, first.state, input([{ ...step(1, []), title: "other" }]))
  assertEquals([r.created, app.creates()], [[1], 2])
})

Deno.test("[sync] Orca absent: reachable is false and nothing is asked twice", async () => {
  const down = orcaApp({ up: false })
  assertEquals(await orcaReachable(down.exec), false)
  assertEquals(down.calls.length, 1)
  assertEquals(await orcaReachable(orcaApp().exec), true)
})

const fromCalls = (calls: string[][]) => calls.filter(c => c[0] === "orchestration" && c.includes("--from"))

Deno.test("[sync] an agent session is the caller: no terminal created, no --from on any orchestration call", async () => {
  const app = orcaApp({ session: true })
  const steps = [step(1, []), step(2, [1])]
  const r = await syncSteps(app.exec, EMPTY_ORCA_STATE, input(steps, { sessionId: "sess_1", allowTerminal: true }))
  assertEquals([r.skipped, r.created, app.calls.filter(c => c[0] === "terminal").length], [undefined, [1, 2], 0])
  const done = await syncSteps(app.exec, r.state, input([step(1, [], "done"), step(2, [1], "failed")], { sessionId: "sess_1" }))
  assertEquals(done.pushed, [1, 2])
  assertEquals(fromCalls(app.calls), [])
  assert(app.calls.some(c => c[1] === "task-list") && app.calls.some(c => c[1] === "task-update") && app.calls.some(c => c[1] === "run-create"))
  assertEquals(r.state.terminal, undefined)
})

Deno.test("[sync] mutation guard: outside a session the calls do name the caller", async () => {
  const app = orcaApp()
  await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, [])]))
  assert(fromCalls(app.calls).length >= 3, "run-create, task-create and task-list each pass --from")
  assertEquals(app.calls.filter(c => c[0] === "terminal").length, 1)
})

Deno.test("[sync] a created terminal is saved before run-create, so a failed sync never leaks another", async () => {
  const app = orcaApp({ failRunCreate: 1 })
  const saved: OrcaState[] = []
  const inp = input([step(1, [])], { onState: (s) => { saved.push(s) } })
  await assertRejects(() => syncSteps(app.exec, EMPTY_ORCA_STATE, inp), OrcaError, "boom")
  assertEquals(saved[0].terminal, "term_new")
  assertEquals(saved[0].runId, undefined)
  const again = await syncSteps(app.exec, saved[0], inp)
  assertEquals([again.created, app.calls.filter(c => c[0] === "terminal").length], [[1], 1])
})

Deno.test("[sync] consumer_fenced stops at once and is a quiet no-op for the call", async () => {
  const app = orcaApp({ session: true })
  // a terminal caller inside a session: the first orchestration call is refused, nothing else is tried
  const r = await syncSteps(app.exec, EMPTY_ORCA_STATE, input([step(1, []), step(2, [1])], { callerEnv: "term_x" }))
  assertEquals([r.fenced, r.created, app.calls.filter(c => c[1] === "run-create").length, app.creates()], [true, [], 1, 0])
  assert(r.skipped?.includes("consumer_fenced"))
})

Deno.test("[orca] ensureTerminal: a session needs none, the env handle wins, a saved one is reused", async () => {
  const app = orcaApp()
  assertEquals((await ensureTerminal(app.exec, EMPTY_ORCA_STATE, "/p", undefined, "sess")).session, true)
  assertEquals((await ensureTerminal(app.exec, EMPTY_ORCA_STATE, "/p", "term_env")).terminal, "term_env")
  assertEquals((await ensureTerminal(app.exec, { ...EMPTY_ORCA_STATE, terminal: "term_old" }, "/p")).terminal, "term_old")
  assertEquals(app.calls.length, 0)
})
