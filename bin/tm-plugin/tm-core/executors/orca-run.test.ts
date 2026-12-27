// tm-core/executors/orca-run.test.ts — tm run --via orca with real processes and a fake orca on PATH
// Run: deno test --allow-all bin/tm-plugin/tm-core/executors/orca-run.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { parseTask, storePaths, taskPaths } from "../store.ts"

const cli = new URL("../../../tm.ts", import.meta.url).pathname

// Files next to the script steer it: `status` is the Orca task's status, `messages` what the next check returns
// (once; a check without it fails, which ends tm run), `starts` has a line per worker
const ORCA = `#!/bin/sh
cd "$(dirname "$0")"
ok() { echo "{\\"ok\\":true,\\"result\\":$1}"; }
case "$1 $2" in
  "status "*) ok '{}' ;;
  "agent installed") ok '{"agents":[{"id":"claude"}]}' ;;
  "orchestration run-create") ok '{"runId":"run_1"}' ;;
  "orchestration task-create") ok '{"taskId":"task_1"}' ;;
  "orchestration task-list") ok "{\\"tasks\\":[{\\"id\\":\\"task_1\\",\\"title\\":\\"1. one\\",\\"status\\":\\"$(cat status)\\"}]}" ;;
  "orchestration worker-start") echo x >> starts; echo dispatched > status; ok "{\\"dispatchId\\":\\"ctx_$(grep -c x starts)\\"}" ;;
  "orchestration check") [ -f messages ] && { ok "$(cat messages)"; rm messages; } || echo '{"ok":false,"error":{"code":"no_more"}}' ;;
  *) ok '{}' ;;
esac
`

async function sandbox() {
  const home = await Deno.realPath(await Deno.makeTempDir({ prefix: "tm-orca-run-" }))
  const app = `${home}/app`, bin = `${home}/bin`
  await Deno.mkdir(`${app}/.git`, { recursive: true })
  await Deno.mkdir(bin)
  await Deno.writeTextFile(`${bin}/orca`, ORCA, { mode: 0o755 })
  await Deno.writeTextFile(`${bin}/status`, "pending")
  const env = {
    HOME: home, PATH: `${bin}:/usr/bin:/bin`, CLAUDE_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "",
    TM_ROLE: "", TM_HOOK_TASK: "", ORCA_AGENT_SESSION_ID: "", ORCA_TERMINAL_HANDLE: "term_1",
  }
  const spawn = async (args: string[], input = "") => {
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", "--no-lock", cli, ...args], cwd: app, env, stdin: "piped", stdout: "piped", stderr: "piped",
    }).spawn()
    const w = child.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { code, stdout, stderr } = await child.output()
    return { code, out: new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr) }
  }
  const tm = async (args: string[], input = "") => {
    const r = await spawn([...args, "--task", "TM-001"], input)
    assertEquals(r.code, 0, `tm ${args.join(" ")}: ${r.out}`)
    return r.out
  }
  const made = await spawn(["new", "--from-stdin"], JSON.stringify({ title: "t", steps: ["one"] }))
  assertEquals(made.code, 0, made.out)
  await tm(["config", "autonomy", "auto-task"])
  await tm(["spec", "goal", "g"])
  await tm(["spec", "approve"])
  const status = async () => {
    const dir = Array.from(Deno.readDirSync(storePaths(home).tasks)).find(e => e.name.startsWith("TM-001-"))!.name
    return parseTask(await Deno.readTextFile(taskPaths(home, dir).taskMd))!.steps[0].status
  }
  return {
    spawn, tm, status,
    put: (name: string, text: string) => Deno.writeTextFile(`${bin}/${name}`, text),
    workers: async () => (await Deno.readTextFile(`${bin}/starts`)).trim().split("\n").length,
    clean: () => Deno.remove(home, { recursive: true }),
  }
}

const failed = (dispatchId: string) =>
  JSON.stringify({ messages: [{ id: "m", type: "worker_done", body: "handoff 1", payload: { taskId: "task_1", dispatchId, outcome: "failed" } }] })

Deno.test("[orca run] a late report of a handed-off worker leaves its replacement running; the replacement's own counts", async () => {
  const s = await sandbox()
  try {
    await s.tm(["run", "--via", "orca", "--once"])
    await s.tm(["handoff", "1", "--from-stdin"], "half done")
    await s.tm(["run", "--redispatch", "1"])
    await s.put("messages", failed("ctx_1"))
    const late = await s.spawn(["run", "--via", "orca", "--task", "TM-001"])
    assertStringIncludes(late.out, "worker_done failed")
    assertEquals([await s.status(), await s.workers()], ["running", 2], late.out)
    await s.put("messages", failed("ctx_2"))
    const own = await s.spawn(["run", "--via", "orca", "--task", "TM-001"])
    assertEquals(await s.status(), "failed", own.out)
  } finally {
    await s.clean()
  }
})

Deno.test("[orca run] a handed-off worker whose report was never read is replaced; the third handoff fails the step and --retry works", async () => {
  const s = await sandbox()
  try {
    await s.tm(["run", "--via", "orca", "--once"])
    for (const workers of [2, 3]) {
      await s.tm(["handoff", "1", "--from-stdin"], "half done")
      await s.tm(["run", "--via", "orca", "--once"])
      assertEquals(await s.workers(), workers - 1)   // still at work
      await s.put("status", "failed")
      await s.tm(["run", "--via", "orca", "--once"])
      assertEquals([await s.status(), await s.workers()], ["running", workers])
    }
    await s.tm(["handoff", "1", "--from-stdin"], "half done")
    const stop = await s.tm(["run"])
    assert(stop.includes("--redispatch 1"), stop)
    await s.put("status", "failed")
    await s.tm(["run", "--via", "orca", "--once"])
    assertEquals([await s.status(), await s.workers()], ["failed", 3])
    await s.tm(["run", "--retry", "1"])
    assertEquals(await s.status(), "running")
  } finally {
    await s.clean()
  }
})
