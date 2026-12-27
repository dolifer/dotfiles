import { contextLimits } from "../governor.ts"
import { assert, assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert"
import { codexTrusted, findHook, hookOutput, hookSession, hookUsage, withHook, workerStep, wrapUpText } from "./governor-hook.ts"
import type { HookProvider } from "./governor-hook.ts"
import { EMPTY_ORCA_STATE, keptRoute } from "./orca.ts"

const preamble = "You are working inside Orca. You are a dispatched worker.\n --dispatch-id ctx_ab12\n=== TASK ===\ntm TM-001 step 2: Title\nBrief: /x/orca-step-2.md"
const said: Record<HookProvider, (text: string) => unknown> = {
  claude: (text) => ({ type: "user", message: { content: text } }),
  codex: (text) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }),
  copilot: (text) => ({ type: "user.message", data: { content: text } }),
}

Deno.test("[hook] each provider's worker is found from Orca's preamble", () => {
  for (const [p, line] of Object.entries(said)) {
    const log = JSON.stringify(line(preamble)) + "\n"
    assertEquals(workerStep(p as HookProvider, log), { taskId: "TM-001", step: 2, dispatch: "ctx_ab12" }, p)
  }
})

Deno.test("[hook] tool output quoting a preamble makes no worker", () => {
  const log = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: preamble }] } })
  assertEquals(workerStep("claude", log), null)
})

Deno.test("[hook] session and log from the payload; a subagent is left alone", () => {
  assertEquals(hookSession("copilot", '{"sessionId":"a-1"}', "/h")?.log, "/h/.copilot/session-state/a-1/events.jsonl")
  assertEquals(hookSession("codex", '{"session_id":"a","transcript_path":"/t"}', "/h")?.log, "/t")
  assertEquals(hookSession("claude", '{"session_id":"a","transcript_path":"/t","agent_id":"s"}', "/h"), null)
  assertEquals(hookSession("copilot", '{"sessionId":"../x"}', "/h"), null)
  assertEquals(hookSession("claude", "no json", "/h"), null)
})

Deno.test("[hook] output shape per provider, silent or {} when there is nothing to say", () => {
  const note = wrapUpText({ taskId: "TM-001", step: 2 })
  assertStringIncludes(note, "tm handoff 2 --from-stdin --task TM-001")
  for (const p of ["claude", "codex"] as const) {
    assertEquals(JSON.parse(hookOutput(p, note)).hookSpecificOutput.additionalContext, note)
    assertEquals(hookOutput(p, null), "")
  }
  assertEquals(JSON.parse(hookOutput("copilot", note)), { additionalContext: note })
  assertEquals(hookOutput("copilot", null), "{}")
  assertEquals(hookUsage("claude", "").tokens, null)
})

Deno.test("[hook] install adds to a hook file, never replaces it", () => {
  const mine = JSON.stringify({ model: "x", hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "orca" }] }] } })
  for (const p of ["claude", "codex"] as const) {
    const next = withHook(p, mine, "/h")!
    assertEquals(findHook(p, next), { group: 1, hook: 0 })
    assertEquals(JSON.parse(next).model, "x")
    assertStringIncludes(next, '"orca"')
    assertEquals(withHook(p, next, "/h"), null)
  }
  assert(findHook("copilot", withHook("copilot", null, "/h")!))
  assertThrows(() => withHook("codex", "{broken", "/h"))
})

Deno.test("[hook] an older tm entry gets the name in place, with its position and own timeout kept", () => {
  for (const p of ["claude", "codex"] as const) {
    const old = JSON.stringify({ hooks: { PostToolUse: [
      { hooks: [{ type: "command", command: "orca", statusMessage: "Orca" }] },
      { matcher: "*", hooks: [{ type: "command", command: `"/old/bin/tm" hook ${p}`, timeout: 20 }] },
      { hooks: [{ type: "command", command: "last" }] },
    ] } })
    const next = withHook(p, old, "/h")!
    const groups = JSON.parse(next).hooks.PostToolUse
    assertEquals(groups[1], { matcher: "*", hooks: [{ type: "command", command: `"/h/.local/bin/tm" hook ${p}`, timeout: 20, statusMessage: "tm context governor" }] })
    assertEquals([groups.length, groups[0], groups[2]], [3, ...[0, 2].map(i => JSON.parse(old).hooks.PostToolUse[i])])
    assertEquals(withHook(p, next, "/h"), null)
  }
  // Copilot's format has no name field
  const copilot = withHook("copilot", null, "/h")!
  assertEquals(Object.keys(JSON.parse(copilot).hooks.postToolUse[0]), ["type", "bash", "timeoutSec"])
  assertEquals(withHook("copilot", copilot.replace("/h/", "/old/"), "/h"), copilot)
})

Deno.test("[hook] codex trust is read per position", () => {
  const toml = '[hooks.state."/p:post_tool_use:1:0"]\ntrusted_hash = "sha256:a"\n'
  assert(codexTrusted(toml, "/p", { group: 1, hook: 0 }))
  assert(!codexTrusted(toml, "/p", { group: 0, hook: 0 }))
  assert(!codexTrusted(null, "/p", { group: 0, hook: 0 }))
})

Deno.test("[hook] a replacement keeps the route the worker was started with", () => {
  const route = { agent: "codex", model: "gpt-x", effort: "high" }
  assertEquals(keptRoute({ ...EMPTY_ORCA_STATE, steps: { "2": { taskId: "t", route } } }, 2), route)
})

Deno.test("hook: a Claude worker with no logged window gets the 200k limits", () => {
  const log = JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 125_000 } } })
  const usage = hookUsage("claude", log)
  assertEquals(usage, { tokens: 125_000, window: 200_000 })
  const limits = contextLimits(usage.window, { governor: "on", softAt: 40, hardAt: 60, softTokens: 120_000, hardTokens: 180_000 })
  assertEquals(limits, { soft: 80_000, hard: 120_000 })
})
