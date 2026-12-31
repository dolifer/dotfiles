// tm-core/commit.test.ts — step commits: pathspecs from owns, when to commit, message shape
// Run: deno test bin/tm-plugin/tm-core/commit.test.ts

import { assertEquals } from "jsr:@std/assert"
import { ownsPathspecs, planStepCommit, stepCommitMessage } from "./commit.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

Deno.test("[commit] owns globs become git pathspecs; parent paths are dropped", () => {
  assertEquals(ownsPathspecs(["bin/tm.ts", "bin/tm-plugin/**", "./a.txt", "../x", " "]),
    ["bin/tm.ts", ":(glob)bin/tm-plugin/**", "a.txt"])
  assertEquals(ownsPathspecs(undefined), [])
})

Deno.test("[commit] a step commits only when enabled, the stop line allows it and it owns paths", () => {
  const base = { enabled: true, stopLine: "local" as const, taskId: "TM-007", step: 2, title: "Write  b", owns: ["b.txt"] }
  assertEquals(planStepCommit(base), { commit: true, pathspecs: ["b.txt"], message: "TM-007 step 2: Write b" })
  assertEquals(planStepCommit({ ...base, stopLine: "pr" }).commit, true)
  assertEquals(planStepCommit({ ...base, stopLine: "plan" }).commit, false)
  assertEquals(planStepCommit({ ...base, enabled: false }).commit, false)
  assertEquals(planStepCommit({ ...base, owns: [] }).commit, false)
})

Deno.test("[commit] messages stay on one line under 72 characters", () => {
  const m = stepCommitMessage("TM-001", 3, "x".repeat(100))
  assertEquals(m.length <= 72, true)
  assertEquals(m.startsWith("TM-001 step 3: "), true)
})
