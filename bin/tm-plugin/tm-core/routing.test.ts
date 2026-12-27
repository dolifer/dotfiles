// tm-core/routing.test.ts — which provider and model runs a step, config validation, step kinds on disk
// Run: deno test bin/tm-plugin/tm-core/routing.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { CONFIG_DEFAULTS, formatConfig, setConfig } from "./config.ts"
import { decideRun } from "./coordinator.ts"
import { nextSteps } from "./graph.ts"
import { PLAN_SYSTEM, planRequest } from "./plan.ts"
import { DEFAULT_ROUTING, STEP_KINDS, claudeAlias, pickRoute, subagentRoute } from "./routing.ts"
import { approveSpec, emptySpec } from "./spec.ts"
import { parseStepDetail, serialiseStepDetail } from "./store.ts"
import type { StepDetail, Task } from "./types.ts"

const all = ["claude", "codex", "copilot"]

Deno.test("[route] defaults: opus for plan, review and security, claude for infra, codex for code, copilot for search", () => {
  const pick = (k: string) => pickRoute(k, {}, all)
  for (const k of ["plan", "review", "security"] as const) assertEquals(pick(k), { kind: k, agent: "claude", model: "opus", effort: "high" })
  assertEquals(pick("infra"), { kind: "infra", agent: "claude", model: "opus", effort: "low" })
  for (const k of ["implement", "test", "docs"] as const) assertEquals(pick(k), { kind: k, agent: "codex", model: "gpt-6.3-astra" })
  assertEquals(pick("search"), { kind: "search", agent: "copilot", model: "auto" })
  assertEquals(pick("other"), { kind: "other", agent: "claude", model: "opus", effort: "low" })
  assertEquals(Object.keys(DEFAULT_ROUTING).sort(), [...STEP_KINDS].sort())
})

Deno.test("[route] an old step without a kind, or an unknown one, routes as other", () => {
  assertEquals(pickRoute(undefined, {}, all).kind, "other")
  assertEquals(pickRoute("nonsense", {}, all), { kind: "other", agent: "claude", model: "opus", effort: "low" })
})

Deno.test("[route] the table is the user's, per kind, over the defaults", () => {
  const cfg = { routing: { implement: { agent: "codex", model: "gpt-7", effort: "high" } } }
  assertEquals(pickRoute("implement", cfg, all), { kind: "implement", agent: "codex", model: "gpt-7", effort: "high" })
  assertEquals(pickRoute("docs", cfg, all).model, "gpt-6.3-astra", "other kinds keep their default")
  assertEquals(pickRoute("implement", { routing: { implement: { agent: "codex" } } }, all).model, "gpt-6.3-astra", "a malformed entry is ignored")
})

Deno.test("[route] a step's own agent, model and effort win over the table", () => {
  assertEquals(pickRoute("implement", {}, all, { agent: "claude", model: "opus", effort: "max" }), { kind: "implement", agent: "claude", model: "opus", effort: "max" })
  assertEquals(pickRoute("implement", {}, all, { model: "gpt-9" }), { kind: "implement", agent: "codex", model: "gpt-9" })
  assertEquals(pickRoute("plan", {}, all, { effort: "low" }), { kind: "plan", agent: "claude", model: "opus", effort: "low" })
  // another agent than the table's: the table's model belongs to the old one
  assertEquals(pickRoute("implement", {}, all, { agent: "copilot" }), { kind: "implement", agent: "copilot" })
  // an agent the step names is used even when not in the enabled list, if it is installed
  assertEquals(pickRoute("plan", { providers: ["claude"] }, all, { agent: "codex", model: "m" }).agent, "codex")
})

Deno.test("[route] a disabled, uninstalled or unknown provider falls back to claude and says from where", () => {
  const off = pickRoute("implement", { providers: ["claude", "copilot"] }, all)
  assertEquals(off, { kind: "implement", agent: "claude", model: "opus", effort: "low", fallbackFrom: "codex" })
  assertEquals(pickRoute("implement", {}, ["claude"], { agent: "codex", effort: "xhigh" }).effort, "low", "another agent's effort is not carried over")
  assertEquals(pickRoute("search", {}, ["claude", "codex"]), { kind: "search", agent: "claude", model: "opus", effort: "low", fallbackFrom: "copilot" })
  assertEquals(pickRoute("implement", { routing: { implement: { agent: "nope", model: "m" } } }, all).fallbackFrom, "nope")
  assertEquals(pickRoute("implement", {}, all, { agent: "ghost", model: "m" }).fallbackFrom, "ghost")
  assertEquals(pickRoute("plan", { providers: ["codex"] }, []).fallbackFrom, undefined, "claude is always usable")
})

Deno.test("[route] no Orca: a non-claude route runs as claude with claude's model names", () => {
  assertEquals(subagentRoute("implement", {}), { kind: "implement", agent: "claude", model: "opus", effort: "low", fallbackFrom: "codex" })
  assertEquals(subagentRoute("plan", {}).model, "opus")
  assertEquals(subagentRoute("other", {}, { model: "claude-haiku-4" }).model, "haiku")
  assertEquals([claudeAlias("claude-opus-4-1"), claudeAlias("Sonnet"), claudeAlias(undefined)], ["opus", "sonnet", "sonnet"])
})

Deno.test("[config] providers and routing are validated with clear errors", () => {
  const cfg = CONFIG_DEFAULTS
  const ok = setConfig(cfg, "providers", "claude, codex")
  assert(ok.ok && ok.cfg.providers.join() === "claude,codex" && Array.isArray(ok.stored))
  for (const bad of ["", "  ", "Claude!"]) assert(!setConfig(cfg, "providers", bad).ok, bad)

  const r = setConfig(cfg, "routing", "docs claude opus-9 high")
  assert(r.ok && r.cfg.routing.docs.agent === "claude" && r.cfg.routing.docs.effort === "high")
  assertEquals(cfg.routing.docs.agent, "codex", "the defaults are not touched")
  if (r.ok) assertEquals(setConfig(r.cfg, "routing", "docs default").ok && (setConfig(r.cfg, "routing", "docs default") as { cfg: typeof cfg }).cfg.routing.docs, undefined)
  const err = (raw: string) => { const x = setConfig(cfg, "routing", raw); return x.ok ? "" : x.error }
  assertStringIncludes(err("banana codex m"), "unknown kind")
  assertStringIncludes(err("docs"), "needs an agent and a model")
  assertStringIncludes(err("docs codex"), "needs an agent and a model")
  assertStringIncludes(err("docs Codex m"), "not an agent id")
  assertStringIncludes(err("docs codex m high extra"), "too many")
  assertStringIncludes(err("docs codex m!x"), "not a model id")
  assertStringIncludes(err("docs codex m 9"), "effort")
  assertStringIncludes(err(""), "usage")
  assert(setConfig(cfg, "routing", "docs codex some-new-model-2027").ok, "model ids are free strings")
  assert(!setConfig(cfg, "nope", "x").ok)
})

Deno.test("[config] the config view lists providers and every kind's route", () => {
  const view = formatConfig(CONFIG_DEFAULTS, "tm config")
  assertStringIncludes(view, "providers          claude,codex,copilot")
  for (const k of STEP_KINDS) assertStringIncludes(view, `    ${k.padEnd(10)} `)
  assertStringIncludes(view, "implement  codex gpt-6.3-astra")
})

Deno.test("[kind] kind and effort round-trip through step-N.md; files without them still read", () => {
  const d: StepDetail = { step: 2, task: "TM-1", title: "t", acceptance: [], refs: [], kind: "security", effort: "high", agent: "claude", model: "opus" }
  const text = serialiseStepDetail(d)
  assertStringIncludes(text, "kind: security")
  const back = parseStepDetail(text, "TM-1")!
  assertEquals([back.kind, back.effort, back.agent, back.model], ["security", "high", "claude", "opus"])
  const old = parseStepDetail("---\nstep: 1\ntask: TM-1\nmodel: sonnet\n---\n\n## t\n", "TM-1")!
  assertEquals([old.kind, old.effort, old.model], [undefined, undefined, "sonnet"])
  assertEquals(parseStepDetail("---\nstep: 1\ntask: TM-1\nkind: bogus\n---\n\n## t\n", "TM-1")!.kind, undefined)
})

Deno.test("[kind] ready steps and dispatches carry kind and effort; no kind reads as other", () => {
  const task: Task = { id: "TM-1", slug: "TM-1-t", title: "t", status: "active", project: "p", projectRoot: "/p", created: "2026-12-22", activeStep: 1, notes: "",
    steps: [{ n: 1, title: "a", status: "active" }, { n: 2, title: "b", status: "pending" }] }
  const sp = approveSpec(emptySpec("TM-1", "t", "goal"), "2026-12-22")
  if (!sp.ok) throw new Error(sp.error)
  const details = new Map<number, StepDetail | null>([[1, { step: 1, task: "TM-1", title: "a", acceptance: [], refs: [], owns: ["a/**"], deps: [], kind: "docs", effort: "low" }], [2, null]])
  const next = nextSteps(task, details, sp.spec)
  assertEquals(next.ready.map(r => [r.n, r.kind, r.effort]), [[1, "docs", "low"]])
  const run = decideRun(task, details, sp.spec, [], { autonomy: "auto-task" })
  assertEquals([run.dispatch[0].kind, run.dispatch[0].effort], ["docs", "low"])
})

Deno.test("[plan] the planning brief asks for a kind and a route per step and shows the table", () => {
  assertStringIncludes(PLAN_SYSTEM, "kind: <plan | review | security | infra | implement | test | docs | search | other>")
  assertStringIncludes(PLAN_SYSTEM, "route:")
  const req = planRequest("TM-1", "t", [], "")
  assertStringIncludes(req, "implement -> codex gpt-6.3-astra")
  assertStringIncludes(req, "infra -> claude opus low")
  assertStringIncludes(planRequest("TM-1", "t", [], "", { providers: ["claude"] }), "search -> copilot auto (provider disabled: runs as claude)")
})
