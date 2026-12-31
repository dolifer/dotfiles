// tm-core/report.test.ts — totals per provider, the views, and the CLI over real log layouts
// Run: deno test --allow-all bin/tm-plugin/tm-core/report.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { auditCalls } from "./audit.ts"
import {
  buildReport, claudeSessionUse, codexSessionUse, copilotSessionUse, formatReport, reportHtml,
  detailLines, splitSessionKey, stepCardHtml, stepListText,
} from "./report.ts"
import type { TaskStats } from "./stats.ts"

const jsonl = (...entries: unknown[]) => entries.map(e => JSON.stringify(e)).join("\n") + "\n"

const reply = (id: string, model: string, input: number, output: number, side = false) => ({
  type: "assistant", isSidechain: side,
  message: { id, model, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 }, content: [] },
})

const CLAUDE_MAIN = jsonl(
  reply("m1", "claude-x", 100, 20), reply("m1", "claude-x", 100, 20),   // one reply, two blocks
  { type: "cost-state", modelUsage: { "claude-x": { costUSD: 1.5 } } },
)
const CLAUDE_SUB = jsonl(reply("s1", "claude-x", 1, 2, true))

const total = (input: number, cached: number, output: number) => ({
  type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } },
})
const CODEX = jsonl(
  { type: "session_meta", payload: { id: "c1" } },
  { type: "turn_context", payload: { model: "gpt-a" } }, total(100, 40, 10), total(100, 40, 10),
  { type: "turn_context", payload: { model: "gpt-b" } }, total(150, 60, 17),
)

const call = (id: string, model: string, initiator: string) => ({
  type: "session.usage_record",
  data: { usage: { accounting: { usageId: id }, model, initiator, inputTokens: 50, outputTokens: 5, cacheReadTokens: 30, cacheWriteTokens: 0, copilotUsage: { totalNanoAiu: 2e9 } } },
})
const COPILOT = jsonl(call("u1", "mai", "user"), call("u2", "mai", "sub-agent"))

const stats: TaskStats = {
  task: "TM-001", title: "A title long enough to need clipping in an eighty column terminal window, surely",
  total: 2, done: 2, blocked: 0, failed: 0, retries: 1, ms: 90 * 60_000,
  steps: [
    { n: 1, title: "First <step>", status: "done", ms: 60 * 60_000, retries: 1 },
    { n: 2, title: "Second", status: "done", ms: 30 * 60_000, retries: 0 },
  ],
}
const audit = { ...auditCalls([]), calls: 0 }

const report = () => buildReport(stats, audit, [
  { provider: "claude", id: "a", steps: [1], usage: claudeSessionUse([CLAUDE_MAIN, CLAUDE_SUB]) },
  { provider: "claude", id: "b", steps: [2], usage: claudeSessionUse([jsonl(reply("m2", "claude-x", 7, 3))]) },
  { provider: "codex", id: "c1", steps: [1], usage: codexSessionUse([CODEX]) },
  { provider: "copilot", id: "d", steps: [2], usage: copilotSessionUse(COPILOT) },
  { provider: "codex", id: "gone", steps: [2], usage: null },
])

Deno.test("[report] totals every provider and model over all sessions", () => {
  const r = report()
  assertEquals(r.models.map(m => [m.provider, m.model, m.input, m.output, m.cacheRead, m.cacheWrite]), [
    ["claude", "claude-x", 108, 25, 30, 15],
    ["codex", "gpt-a", 60, 10, 40, 0],
    ["codex", "gpt-b", 30, 7, 20, 0],
    ["copilot", "mai", 40, 10, 60, 0],
  ])
  assertEquals([r.total.input, r.total.output, r.total.aiUnits, r.total.usd], [238, 52, 4, 1.5])
  assertEquals(r.usdPartial, true)
  assertEquals(r.missing, ["codex-gone"])
})

Deno.test("[report] the terminal view fits 80 columns, without colour, and names the missing log", () => {
  const text = formatReport(report())
  for (const line of text.split("\n")) assert([...line].length <= 80, line)
  assert(!text.includes("\x1b"))
  assertStringIncludes(text, "no usage for session codex-gone")
  assertStringIncludes(text, "4 of 5 session(s) read")
  assertStringIncludes(text, "Copilot: 4.00 AI units")
  assertStringIncludes(text, "Codex: tokens only")
  assertStringIncludes(text, "█")
})

Deno.test("[report] unknown stays unknown", () => {
  const r = buildReport(stats, audit, [])
  assertEquals([r.total.usd, r.total.aiUnits], [null, null])
  assertStringIncludes(formatReport(r), "unknown: no session log")
})

Deno.test("[report] cards escape titles", () => {
  assertStringIncludes(reportHtml(report()), "First &#60;step&#62;")
  const task = { id: "TM-001", title: "<b>", steps: [{ n: 1, title: "<i>", status: "active" }] }
  const card = stepCardHtml(task as never, "changed", "next")
  assert(!card.includes("<b>") && !card.includes("<i>"))
})

Deno.test("[report] a bare session id is Claude's", () => {
  assertEquals(splitSessionKey("codex-1"), { provider: "codex", id: "1" })
  assertEquals(splitSessionKey("abc"), { provider: "claude", id: "abc" })
})

Deno.test("[report] tm report reads all three log layouts, and tm ask draws the step card", async () => {
  const home = await Deno.makeTempDir()
  const scratch = await Deno.makeTempDir()
  const cli = new URL("../../tm.ts", import.meta.url).pathname
  const write = async (path: string, text: string) => {
    await Deno.mkdir(`${home}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true })
    await Deno.writeTextFile(`${home}/${path}`, text)
  }
  const tm = async (args: string[], stdin?: string) => {
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", cli, ...args], cwd: home, clearEnv: true,
      env: { HOME: home, ORCA_CHAT_SCRATCH_DIR: scratch, DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/Library/Caches/deno` },
      stdin: stdin === undefined ? "null" : "piped", stdout: "piped", stderr: "piped",
    }).spawn()
    if (stdin !== undefined) {
      const w = child.stdin.getWriter()
      await w.write(new TextEncoder().encode(stdin))
      await w.close()
    }
    const out = await child.output()
    const text = (b: Uint8Array) => new TextDecoder().decode(b)
    assert(out.success, text(out.stderr))
    return text(out.stdout)
  }
  try {
    await tm(["new", "--from-stdin"], JSON.stringify({ title: "Cards", project: home, steps: ["one", "two"] }))
    const slug = [...Deno.readDirSync(`${home}/.tm/tasks`)].find(e => e.isDirectory)!.name
    await write(`.tm/tasks/${slug}/sessions.json`, JSON.stringify({
      version: 1, task: "TM-001",
      sessions: ["a", "codex-c1", "copilot-d", "gone"].map(sessionId => ({ sessionId, startedAt: "", projectRoot: home, steps: [1] })),
    }))
    await write(".claude/projects/p/a.jsonl", CLAUDE_MAIN)
    await write(".claude/projects/p/a/subagents/agent-1.jsonl", CLAUDE_SUB)
    await write(".codex/sessions/2026/01/01/rollout-c1.jsonl", CODEX)
    await write(".codex/sessions/2026/01/01/rollout-c2.jsonl", jsonl({ type: "session_meta", payload: { id: "c2", parent_thread_id: "c1" } }, total(5, 0, 1)))
    await write(".copilot/session-state/d/events.jsonl", COPILOT)

    const r = JSON.parse(await tm(["report", "TM-001", "--json"]))
    assertEquals(r.missing, ["gone"])
    assertEquals([r.total.input, r.total.output], [101 + 95 + 40, 22 + 18 + 10])   // subagents of both included

    const view = await tm(["report", "TM-001"])
    assertStringIncludes(view, "::orca-visual{file=")

    const asked = await tm(["ask", "1", "which?", "--task", "TM-001"])
    assertStringIncludes(asked, "│ 1   │ ! blocked  │ one")
    assertStringIncludes(asked, "::orca-visual{file=")
    assertEquals([...Deno.readDirSync(scratch)].length, 2)
  } finally {
    await Deno.remove(home, { recursive: true })
    await Deno.remove(scratch, { recursive: true })
  }
})

Deno.test("[report] the step list is a table in a terminal and in a card", () => {
  const task = { id: "TM-001", title: "T", steps: [{ n: 1, title: "a|b " + "long ".repeat(30), status: "done" }] } as never
  const text = stepListText(task, "Step 1 done", "nothing")
  assertStringIncludes(text, "│ 1   │ ✓ done     │ a|b")
  assert(text.split("\n").every(l => [...l].length <= 80), text)
  assertStringIncludes(stepCardHtml(task, "c", "n"), '<span class="pill">✓ done</span>')
})

Deno.test("[report] detail lines say progress, handoff state and what to type", () => {
  const task = (...status: string[]) => ({ id: "TM-001", steps: status.map((s, i) => ({ n: i + 1, title: "t", status: s })) }) as never
  assertEquals(detailLines(task("done", "active"), "---\nupdated: 2026-01-02T03:04:05+02:00\n---"),
    ["Progress: 1/2 steps done", "Handoff: saved 2026-01-02 03:04", "Do: tm done when step 2 is finished"])
  assertEquals(detailLines(task("review"), "---\nupdated: 2026-01-02\nstale: 2026-01-03\n---").slice(1),
    ["Handoff: stale, last saved 2026-01-02 (run tm handoff)", "Do: tm accept 1 --task TM-001"])
  assertEquals(detailLines(task("done"), null).slice(1), ["Handoff: none yet", "Do: tm analyse TM-001"])
})
