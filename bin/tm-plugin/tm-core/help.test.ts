// tm-core/help.test.ts — /tm help lists every command, and the start-a-task pieces it points to
// Run: deno test --allow-read bin/tm-plugin/tm-core/help.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { helpText } from "./help.ts"
import { emptySpec, setGoal, approveSpec, specState } from "./spec.ts"
import { replanSteps, markStepDone } from "./store.ts"
import type { Task } from "./types.ts"

const pluginDir = new URL("..", import.meta.url).pathname
const hooks = Deno.readTextFileSync(`${pluginDir}hooks/register.tsx`)
const registered = [...hooks.matchAll(/command\.register\(\{\s*name:\s*"([^"]+)"/g)].map(m => m[1])
const skills = [...Deno.readDirSync(`${pluginDir}skills`)].map(e => e.name)

Deno.test("[help] lists every registered command and plugin skill", () => {
  assert(registered.length > 10, "found the registered commands")
  const help = helpText()
  for (const name of [...registered, ...skills].filter(n => n !== "tm")) {
    assert(new RegExp(`/${name}(?![\\w-])`).test(help), `/tm help is missing /${name}`)
  }
})

Deno.test("[help] names no command that does not exist", () => {
  const known = new Set([...registered, ...skills])
  for (const m of helpText().matchAll(/\/(tm[\w-]*)/g)) assert(known.has(m[1]), `/tm help names unknown /${m[1]}`)
})

Deno.test("[help] user-facing text uses /tm-<cmd>, never the old /tm <cmd>", () => {
  const stale = hooks.split("\n").filter(l => !l.trim().startsWith("//") && /\/tm [a-z]/.test(l))
  assertEquals(stale, [])
})

Deno.test("[help] the first lines say what to do next", () => {
  assertStringIncludes(helpText(), "No active task. Start with /tm-new <title>")
  assertStringIncludes(helpText({ taskId: "TM-003", steps: 0 }), "Next: /tm-plan")
  assertStringIncludes(helpText({ taskId: "TM-003", steps: 4, specStatus: "draft" }), "/tm-spec approve")
  assertStringIncludes(helpText({ taskId: "TM-003", steps: 4, specStatus: "approved" }), "Next: /tm-next")
})

Deno.test("[spec] setGoal fills the goal so the spec can be approved, and drops approval when changed", () => {
  const s = emptySpec("TM-003", "Help")
  assert(!approveSpec(s, "2026-12-21").ok)
  const r = approveSpec(setGoal(s, "  People can start a task from /tm  "), "2026-12-21")
  assert(r.ok)
  assertEquals(r.spec.goal, "People can start a task from /tm")
  assertEquals(setGoal(r.spec, "People can start a task from /tm"), r.spec)
  assertEquals(specState(setGoal(r.spec, "Something else")), "draft")
})

const fresh: Task = {
  id: "TM-003", slug: "tm-003-help", title: "Help", status: "active", project: "p", projectRoot: "/p",
  created: "2026-12-21", activeStep: 0, steps: [], notes: "",
}

Deno.test("[store] replanSteps fills an empty task and replaces a plan nobody started", () => {
  const r = replanSteps(fresh, ["Write help", " ", "Test it"])
  assert(r.ok)
  assertEquals(r.task.steps.map(s => [s.n, s.title, s.status]), [[1, "Write help", "active"], [2, "Test it", "pending"]])
  assertEquals(r.task.activeStep, 1)
  const again = replanSteps(r.task, ["One step"])
  assert(again.ok)
  assertEquals(again.task.steps.length, 1)
})

Deno.test("[store] replanSteps refuses an empty plan and a task with finished work", () => {
  assertEquals(replanSteps(fresh, []).ok, false)
  const planned = replanSteps(fresh, ["A", "B"])
  assert(planned.ok)
  const r = replanSteps(markStepDone(planned.task, 1, "2026-12-21"), ["C"])
  assert(!r.ok)
  assertStringIncludes(r.error, "step 1 is done")
})
