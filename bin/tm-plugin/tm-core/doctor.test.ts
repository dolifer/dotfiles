// tm-core/doctor.test.ts — tm doctor with a fake orca, env and files
// Run: deno test bin/tm-plugin/tm-core/doctor.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { formatDoctor, runDoctor } from "./doctor.ts"
import type { Check, DoctorDeps } from "./doctor.ts"
import type { OrcaExec } from "./executors/orca.ts"
import { withHook } from "./executors/governor-hook.ts"

const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" })
const claudeModels = [{ id: "claude-opus-5-6", label: "Opus 5.6" }, { id: "claude-sonnet-5-5", label: "Sonnet 5.5" }, { id: "claude-haiku-5", label: "Haiku 5" }]
const HELP = "Commands:\n  run-create  x\n  task-create  x\n  task-list  x\n  task-update  x\n  worker-start  x\n  check  x\n  send  x\n  gate-create  x\n"

type Replies = Record<string, unknown>
const green = (): Replies => ({
  "status": { app: { running: true }, runtime: { reachable: true, appVersion: "1.4.316" } },
  "agent installed": { agents: [{ id: "claude" }, { id: "codex" }, { id: "copilot" }] },
  "agent models --agent claude": { models: claudeModels },
  "agent models --agent codex": { models: [{ id: "gpt-6.3-astra" }] },
  "agent models --agent copilot": { models: [{ id: "auto" }] },
  "account list": { claude: { accounts: [], activeAccountId: null }, codex: { accounts: [], systemDefault: { hasAuth: true } }, rateLimits: {} },
})

// a reply of "hang" never resolves; "throw" rejects; "missing" is the orca-not-found answer
function fakeExec(replies: Replies): { exec: OrcaExec; calls: string[] } {
  const calls: string[] = []
  const exec: OrcaExec = (args) => {
    const a = args.filter(x => x !== "--json")
    const key = a.join(" ")
    calls.push(key)
    if (key === "orchestration --help") return Promise.resolve({ code: 0, stdout: (replies[key] as string) ?? HELP, stderr: "" })
    const r = replies[key]
    if (r === "hang") return new Promise(() => {})
    if (r === "throw") return Promise.reject(new Error("boom"))
    if (r === "missing") return Promise.resolve({ code: 127, stdout: "", stderr: "orca not found: NotFound" })
    return Promise.resolve(r === undefined ? { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "unknown" } }), stderr: "" } : ok(r))
  }
  return { exec, calls }
}

const hook = (p: string) => withHook(p as "claude", null, "/h")!
const HOOKS: Record<string, string> = {
  "/h/.claude/settings.json": hook("claude"),
  "/h/.codex/hooks.json": hook("codex"),
  "/h/.codex/config.toml": '[hooks.state."/h/.codex/hooks.json:post_tool_use:0:0"]\ntrusted_hash = "sha256:x"\n',
  "/h/.copilot/hooks/tm.json": hook("copilot"),
}

function deps(replies: Replies, over: Partial<DoctorDeps> = {}, files: Record<string, string> = {}, env: Record<string, string> = {}): DoctorDeps {
  return {
    exec: fakeExec(replies).exec, env: (k) => env[k], home: "/h", root: "/r", version: "tm 0.2.0 (test)", timeoutMs: 80,
    readFile: (p) => Promise.resolve(p in files ? files[p] : HOOKS[p] ?? null),
    dirState: () => Promise.resolve("ok"),
    current: () => Promise.resolve({ mode: "session", id: "TM-001", dir: "/h/.tm/tasks/tm-001" }),
    ...over,
  }
}

const find = (cs: readonly Check[], id: string) => cs.find(c => c.id === id)
const levels = (cs: readonly Check[], pat: RegExp) => cs.filter(c => pat.test(c.id)).map(c => c.level)

Deno.test("[doctor] all green: no warn, no fail, kinds on their routes", async () => {
  const r = await runDoctor(deps(green(), {}, {}, { ORCA_AGENT_SESSION_ID: "s1" }))
  assertEquals(r.checks.filter(c => c.level === "WARN" || c.level === "FAIL"), [])
  assertEquals(r.ok, true)
  assertEquals(find(r.checks, "provider:claude:model:opus")?.level, "PASS")
  assertStringIncludes(find(r.checks, "provider:claude:model:opus")!.message, "claude-opus-5-6")
  assertEquals(find(r.checks, "provider:copilot:model:auto")?.level, "PASS")
  assertEquals(find(r.checks, "provider:codex:account")?.level, "PASS")
  assertEquals(find(r.checks, "provider:copilot:account")?.level, "INFO")
  assertEquals(find(r.checks, "provider:claude:account")?.level, "INFO")
  assertEquals(find(r.checks, "orca:caller")?.level, "PASS")
  assertEquals(r.kinds.find(k => k.kind === "implement")?.runsOn, "codex gpt-6.3-astra")
  assertStringIncludes(formatDoctor(r), "Result: OK")
})

Deno.test("[doctor] Orca missing: one WARN, no provider checks, exit ok", async () => {
  const r = await runDoctor(deps({ status: "missing" }))
  const orcaRows = r.checks.filter(c => c.section !== "tm")
  assertEquals(orcaRows.map(c => [c.id, c.level]), [["orca:installed", "WARN"]])
  assertEquals(orcaRows[0].message, "Orca not installed: tm runs without it, non-Claude routes fall back to Claude")
  assertEquals(r.ok, true)
  assertEquals(r.kinds.find(k => k.kind === "implement"), { kind: "implement", route: "codex gpt-6.3-astra", runsOn: "claude opus low", fallback: true })
})

Deno.test("[doctor] app not running: WARN, provider reads skipped", async () => {
  const f = fakeExec({ ...green(), status: { app: { running: false } } })
  const r = await runDoctor({ ...deps({}), exec: f.exec })
  assertEquals(find(r.checks, "orca:running")?.level, "WARN")
  assertEquals(find(r.checks, "providers:skipped")?.level, "INFO")
  assert(!f.calls.includes("agent installed"))
  assertEquals(r.ok, true)
})

Deno.test("[doctor] provider in providers but not installed: WARN with the fallback; claude missing: FAIL", async () => {
  const noCodex = { ...green(), "agent installed": { agents: [{ id: "claude" }, { id: "copilot" }] } }
  const r = await runDoctor(deps(noCodex))
  const c = find(r.checks, "provider:codex:installed")!
  assertEquals(c.level, "WARN")
  assertStringIncludes(c.message, "implement, test, docs on claude opus low")
  assert(c.fix)
  assertEquals(r.ok, true)
  const noClaude = await runDoctor(deps({ ...green(), "agent installed": { agents: [{ id: "codex" }] } }))
  assertEquals(find(noClaude.checks, "provider:claude:installed")?.level, "FAIL")
  assertEquals(noClaude.ok, false)
})

Deno.test("[doctor] a routed model Orca does not list is a FAIL naming the kinds", async () => {
  const r = await runDoctor(deps({ ...green(), "agent models --agent codex": { models: [{ id: "gpt-other" }] } }))
  const c = find(r.checks, "provider:codex:model:gpt-6.3-astra")!
  assertEquals(c.level, "FAIL")
  assertStringIncludes(c.message, "implement, test, docs")
  assertStringIncludes(c.fix!, "gpt-other")
  assertEquals(r.ok, false)
  const noOpus = await runDoctor(deps({ ...green(), "agent models --agent claude": { models: [claudeModels[1]] } }))
  assertEquals(find(noOpus.checks, "provider:claude:model:opus")?.level, "FAIL")
  const noAuto = await runDoctor(deps({ ...green(), "agent models --agent copilot": { models: [{ id: "gpt-x" }] } }))
  assertEquals(find(noAuto.checks, "provider:copilot:model:auto")?.level, "FAIL")
})

Deno.test("[doctor] a kind routed to a provider outside providers is a WARN with the fallback", async () => {
  const cfg = { "/h/.tm/config.json": JSON.stringify({ providers: ["claude", "copilot"] }) }
  const r = await runDoctor(deps(green(), {}, cfg))
  const c = find(r.checks, "provider:codex:enabled")!
  assertEquals(c.level, "WARN")
  assertStringIncludes(c.message, "implement, test, docs")
  assertStringIncludes(c.message, "claude opus low")
  assertEquals(r.kinds.find(k => k.kind === "test")?.runsOn, "claude opus low")
  assertEquals(r.ok, true)
})

Deno.test("[doctor] one Orca call timing out fails only its check", async () => {
  const r = await runDoctor(deps({ ...green(), "agent models --agent codex": "hang" }))
  assertEquals(levels(r.checks, /^provider:codex:models$/), ["FAIL"])
  assertStringIncludes(find(r.checks, "provider:codex:models")!.message, "timed out")
  assertEquals(find(r.checks, "provider:claude:model:opus")?.level, "PASS")
  assertEquals(find(r.checks, "provider:codex:account")?.level, "PASS")
  assertEquals(r.ok, false)
})

Deno.test("[doctor] a throwing call does not abort the report", async () => {
  const r = await runDoctor(deps({ ...green(), "account list": "throw", "agent models --agent copilot": "throw" }))
  assertEquals(find(r.checks, "provider:copilot:models")?.level, "WARN")
  assertEquals(find(r.checks, "provider:claude:account")?.level, "WARN")
  assertEquals(find(r.checks, "provider:claude:model:opus")?.level, "PASS")
  assert(r.checks.length > 10)
})

Deno.test("[doctor] missing orchestration commands FAIL; a codex login that is absent WARNs", async () => {
  const r = await runDoctor(deps({ ...green(), "orchestration --help": "Commands:\n  run-create  x\n  task-create  x\n" }))
  const c = find(r.checks, "orca:commands")!
  assertEquals(c.level, "FAIL")
  assertStringIncludes(c.message, "gate-create")
  assert(!c.message.includes("task-create,"))
  const out = await runDoctor(deps({ ...green(), "account list": { codex: { accounts: [], systemDefault: { hasAuth: false } } } }))
  assertEquals(find(out.checks, "provider:codex:account")?.level, "WARN")
})

Deno.test("[doctor] --provider limits section C; --json report is stable", async () => {
  const r = await runDoctor(deps(green()), { provider: "codex" })
  const prov = r.checks.filter(c => c.section === "providers")
  assert(prov.length > 0 && prov.every(c => c.id.startsWith("provider:codex:")))
  assertEquals(r.kinds.length, 9)
  const json = JSON.parse(JSON.stringify(r))
  assertEquals(Object.keys(json), ["version", "ok", "counts", "checks", "kinds", "summary"])
  assertEquals(Object.keys(json.counts), ["pass", "warn", "fail", "info"])
  assertEquals(Object.keys(json.checks[0]).sort(), ["id", "level", "message", "section"])
  const notEnabled = await runDoctor(deps(green(), {}, { "/h/.tm/config.json": JSON.stringify({ providers: ["claude"] }) }), { provider: "copilot" })
  assertEquals(levels(notEnabled.checks, /^provider:copilot:enabled$/), ["WARN"])
})

Deno.test("[doctor] tm section: bad config WARNs, unreadable task folder FAILs, current mode is reported", async () => {
  const bad = { "/h/.tm/config.json": JSON.stringify({ providers: ["Bad Name"], routing: { nonsense: { agent: "x", model: "y" }, docs: { agent: "codex", model: "m" } } }) }
  const r = await runDoctor(deps(green(), {}, bad))
  const c = find(r.checks, "tm:config")!
  assertEquals(c.level, "WARN")
  assertStringIncludes(c.message, "nonsense")
  assert(c.fix)
  const legacy = await runDoctor(deps(green(), { current: () => Promise.resolve({ mode: "worktree", id: "TM-002" }), dirState: () => Promise.resolve("unreadable") }))
  assertStringIncludes(find(legacy.checks, "tm:current")!.message, "worktree")
  assertEquals(find(legacy.checks, "tm:tasks")?.level, "FAIL")
  assertEquals(legacy.ok, false)
  const none = await runDoctor(deps(green(), { current: () => Promise.resolve({ mode: "none" }) }))
  assertEquals(find(none.checks, "tm:current")?.level, "INFO")
  assert(!find(none.checks, "orca:json"))
})

Deno.test("[doctor] orca.json of the active task: readable, absent, broken", async () => {
  const path = "/h/.tm/tasks/tm-001/orca.json"
  const good = await runDoctor(deps(green(), {}, { [path]: JSON.stringify({ runId: "run_1", steps: { "1": { taskId: "t" } } }) }))
  assertStringIncludes(find(good.checks, "orca:json")!.message, "run run_1, 1 step(s)")
  assertEquals(find((await runDoctor(deps(green()))).checks, "orca:json")?.level, "INFO")
  assertEquals(find((await runDoctor(deps(green(), {}, { [path]: "{nope" }))).checks, "orca:json")?.level, "WARN")
})

Deno.test("[doctor] reports a missing and an untrusted worker hook", async () => {
  const r = await runDoctor(deps(green(), {}, { "/h/.claude/settings.json": "{}", "/h/.codex/config.toml": "" }))
  assertEquals(find(r.checks, "provider:claude:hook")?.level, "WARN")
  assertStringIncludes(find(r.checks, "provider:claude:hook")!.fix!, "tm hook install claude")
  assertStringIncludes(find(r.checks, "provider:codex:hook")!.message, "not trusted")
  assertEquals(find(r.checks, "provider:copilot:hook")?.level, "PASS")
})

Deno.test("[doctor] the codex hook's trust is what Codex reports, not that a hash is recorded", async () => {
  const hook = { key: "k", eventName: "postToolUse", source: "user", sourcePath: "/h/.codex/hooks.json", enabled: true, currentHash: "x", trustStatus: "trusted" as const }
  const check = async (codexHook: DoctorDeps["codexHook"]) => find((await runDoctor(deps(green(), { codexHook }))).checks, "provider:codex:hook")!
  assertEquals((await check(() => Promise.resolve(hook))).level, "PASS")
  const modified = await check(() => Promise.resolve({ ...hook, trustStatus: "modified" }))
  assertEquals(modified.level, "WARN")
  assertStringIncludes(modified.fix!, "tm hook install codex")
  assertStringIncludes((await check(() => Promise.resolve({ ...hook, enabled: false }))).message, "turned off")
  assertStringIncludes((await check(() => Promise.resolve(null))).message, "does not list")
  assertStringIncludes((await check(() => Promise.reject(new Error("no codex")))).message, "trust recorded")
})
