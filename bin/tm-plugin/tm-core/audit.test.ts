// tm-core/audit.test.ts — /tm-audit waste detection and the transcript formats tm analyse reads

import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { auditCalls, formatAudit, isBlobDump, isSleepWait, shellReads } from "./audit.ts"
import { extractSessionSummary, parseJsonl } from "./analyse.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

const call = (name: string, input: Record<string, unknown>, isError = false) => ({ name, input, isError })
const read = (p: string) => call("Read", { file_path: p })
const edit = (p: string, isError = false) => call("Edit", { file_path: p }, isError)
const bash = (command: string) => call("Bash", { command })

Deno.test("[audit] counts a re-read after edit, once per edit", () => {
  assertEquals(auditCalls([read("/a"), edit("/a"), bash("ls"), read("/a"), read("/a")]).reReads, 1)
  assertEquals(auditCalls([edit("/a"), read("/b")]).reReads, 0)
})

Deno.test("[audit] a re-read after a failed edit is not waste", () => {
  assertEquals(auditCalls([read("/a"), edit("/a", true), read("/a")]).reReads, 0)
})

Deno.test("[audit] same command is redundant only when nothing changed in between", () => {
  assertEquals(auditCalls([bash("tsc"), read("/a"), bash("tsc")]).redundantCmds, 1)
  assertEquals(auditCalls([bash("tsc"), edit("/a"), bash("tsc")]).redundantCmds, 0)
  assertEquals(auditCalls([bash("tsc"), bash("git pull"), bash("tsc")]).redundantCmds, 0)
})

Deno.test("[audit] polling: identical calls in a row, not changing status updates", () => {
  const same = call("send_message", { m: "done?" })
  assertEquals(auditCalls([same, same]).pollingCalls, 0)
  assertEquals(auditCalls([same, same, same, same]).pollingCalls, 4)
  assertEquals(auditCalls([1, 2, 3].map(n => call("send_message", { m: `step ${n}` }))).pollingCalls, 0)
})

Deno.test("[audit] sleep-waits", () => {
  assertEquals(isSleepWait("for i in $(seq 1 110); do kill -0 1 || break; sleep 5; done"), true)
  assertEquals(isSleepWait("sleep 60 && gh run view"), true)
  assertEquals(isSleepWait("kill 1; sleep 2; pgrep x"), false)
  assertEquals(isSleepWait("for f in a b; do cat $f; done"), false)
  assertEquals(isSleepWait("for p in 1 2; do kill $p; done; sleep 2; pgrep x"), false)
  assertEquals(auditCalls([bash("while true; do sleep 5; done")]).pollingCalls, 1)
  assertEquals(isSleepWait("until test -f x\ndo\n  sleep 1\ndone"), true)
})

Deno.test("[audit] sleep-wait needs loop syntax and a real wait", () => {
  // words in a commit message are not a loop
  assertEquals(isSleepWait(`git commit -m "wait for the cache to do its job, sleep 2 is not enough"`), false)
  assertEquals(isSleepWait(`git commit -qm "for slow hosts\ndo a sleep 60 before retrying"`), false)
  // code being written, not run
  assertEquals(isSleepWait("cat > poll.sh <<'EOF'\nwhile true; do sleep 5; done\nEOF\nchmod +x poll.sh"), false)
  assertEquals(isSleepWait("python3 - <<EOF\nimport time\nfor x in y:\n    sleep 60\nEOF"), false)
  assertEquals(isSleepWait("cat > a <<EOF\nx\nEOF\nsleep 60"), true)
  // sampling a few times on purpose
  assertEquals(isSleepWait("for i in 1 2; do zsh -i -c true; sleep 2; done"), false)
  assertEquals(isSleepWait("for i in 1 2 3; do ps aux | grep x; sleep 10; done"), false)
  // retry with backoff only sleeps after a failure
  assertEquals(isSleepWait("for i in 1 2 3 4; do git push -u origin b && break || sleep $((2**i)); done"), false)
  // waiting until something is ready
  assertEquals(isSleepWait("for i in 1 2 3; do gh run view --json status | grep -q done && break; sleep 10; done"), true)
})

Deno.test("[audit] blobs printed into the transcript", () => {
  assertEquals(isBlobDump("base64 -w0 tm.bundle"), true)
  assertEquals(isBlobDump("base64 -w0 x > x.b64; md5sum x; head -c 60000 x.b64"), true)
  assertEquals(isBlobDump("tail -c +60001 x.b64"), true)
  assertEquals(isBlobDump("git bundle create - a..b 2>/dev/null | base64 | wc -c"), false)
  assertEquals(isBlobDump("base64 -w0 x > x.b64"), false)
  assertEquals(isBlobDump("echo $B | base64 -d > x.bundle"), false)
  assertEquals(isBlobDump("head -c 200 README.md"), false)
  assertEquals(isBlobDump("cat > t.sh <<'EOF'\nbase64 -w0 \"$1\"\nEOF"), false)
  const r = auditCalls([bash("base64 -w0 tm.bundle")])
  assertEquals(r.blobDumps, 1)
  assertStringIncludes(formatAudit(r, 1), "Blobs in output:      1")
})

Deno.test("[audit] shell reads", () => {
  assertEquals(shellReads("cd /r && cat a.zsh b.md | grep x"), [{ path: "a.zsh", part: "all" }, { path: "b.md", part: "all" }])
  assertEquals(shellReads("sed -n 1,60p .zsh/dot.zsh && head -40 tests/pj.zsh"),
    [{ path: ".zsh/dot.zsh", part: "sed -n 1,60p" }, { path: "tests/pj.zsh", part: "head -40" }])
  assertEquals(shellReads("cat > x.sh <<'EOF'\ncat inner.txt\nEOF"), [])
})

Deno.test("[audit] repeat reads: same file or same part again with no write in between", () => {
  assertEquals(auditCalls([bash("cat a.zsh"), bash("grep -n x a.zsh"), bash("sed -n 1,9p a.zsh")]).repeatReads, 1)
  assertEquals(auditCalls([bash("sed -n 1,60p a.zsh"), bash("sed -n 100,120p a.zsh")]).repeatReads, 0)
  assertEquals(auditCalls([bash("sed -n 1,60p a.zsh"), bash("sed -n 1,60p a.zsh && ls")]).repeatReads, 1)
  assertEquals(auditCalls([read("/a"), read("/a")]).repeatReads, 1)
  assertEquals(auditCalls([read("/a"), edit("/a"), read("/a")]).repeatReads, 0)
  assertEquals(auditCalls([bash("cat a.zsh"), bash("sed -i s/x/y/ a.zsh"), bash("cat a.zsh")]).repeatReads, 0)
  assertEquals(auditCalls([bash("cat a.zsh"), bash("git checkout -q other"), bash("cat a.zsh")]).repeatReads, 0)
})

Deno.test("[audit] ToolSearch repeats are counted per tool", () => {
  const ts = (query: string) => call("ToolSearch", { query })
  assertEquals(auditCalls([ts("select:A,B"), ts("select:B,C"), ts("slack")]).toolSearchRepeats, 1)
})

Deno.test("[audit] report text", () => {
  assertStringIncludes(formatAudit(auditCalls([read("/a")]), 1), "No audit findings")
  assertStringIncludes(formatAudit(auditCalls([edit("/a"), read("/a")]), 2), "Re-reads after edit:  1")
})

// ── tm analyse: transcript formats ───────────────────────────────────────────

const ts = "2026-12-19T22:00:00.000Z"
const started = (id: string, input: unknown) =>
  ({ type: "call-started", timestamp: ts, toolUseId: id, name: "Bash", input })
const toolUse = (id: string, name: string, input: unknown) =>
  ({ type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", id, name, input }] } })
const summarise = (...events: unknown[]) =>
  extractSessionSummary(parseJsonl(events.map(e => JSON.stringify(e)).join("\n")))

Deno.test("[analyse] reads tool_use blocks and counts a call recorded twice once", () => {
  const s = summarise(toolUse("1", "Bash", { command: "ls" }), started("1", { command: "ls" }), toolUse("2", "Read", { file_path: "/a" }))
  assertEquals(s.totalToolCalls, 2)
})

Deno.test("[analyse] a launched session is not a compacted one", () => {
  const derived = (via: string) => ({ type: "derived-from", sessions: [{ via }] })
  assertEquals(summarise(derived("launch")).compacted, false)
  assertEquals(summarise(derived("compact")).compacted, true)
  assertEquals(summarise({ type: "system", subtype: "compact_boundary" }).compacted, true)
})

Deno.test("[analyse] long inputs that differ late are not a poll loop; a sleep loop is", () => {
  const pad = "x".repeat(300)
  const updates = ["1", "2", "3"].map(n => toolUse(n, "send_message", { pad, n }))
  assertEquals(summarise(...updates).wastePatterns, [])
  const wait = summarise(toolUse("1", "Bash", { command: "until test -f x; do sleep 5; done" }))
  assertEquals(wait.wastePatterns.map(w => [w.kind, w.count]), [["poll-loop", 1]])
})

// ── plugin packaging ─────────────────────────────────────────────────────────
// The plugin installs as its own folder, so tm-core lives inside it and the CLI imports it from
// there. A second copy outside the plugin would drift; a hook import that leaves the plugin
// folder would stop the whole hooks module from loading, and every /tm-* command with it.

Deno.test("[plugin] one tm-core, inside the plugin folder", async () => {
  const outside = new URL("../../tm-core/", import.meta.url)
  const stray = await Deno.stat(outside).then(() => true, () => false)
  assertEquals(stray, false, "bin/tm-core must not exist: tm-core lives in bin/tm-plugin/tm-core")

  const cli = await Deno.readTextFile(new URL("../../tm.ts", import.meta.url))
  for (const m of cli.matchAll(/from "(\.[^"]*tm-core\/[^"]+)"/g)) {
    assertStringIncludes(m[1], "./tm-plugin/tm-core/", `CLI imports tm-core from the plugin: ${m[1]}`)
  }

  for (const f of ["../hooks/register.tsx", "../tm-plugin/adapter.ts"]) {
    const src = await Deno.readTextFile(new URL(f, import.meta.url))
    for (const m of src.matchAll(/from "(\.\.?\/[^"]+)"/g)) {
      const target = new URL(m[1], new URL(f, import.meta.url)).pathname
      const root = new URL("../", import.meta.url).pathname
      assertEquals(target.startsWith(root), true, `${f} imports outside the plugin: ${m[1]}`)
    }
  }
})
