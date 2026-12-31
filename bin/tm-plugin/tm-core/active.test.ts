// tm-core/active.test.ts — which task a command is about, with real processes: sessions, terminals, worktrees, workers
// Run: deno test --allow-all bin/tm-plugin/tm-core/active.test.ts

import { assert, assertEquals, assertStringIncludes, assertRejects } from "jsr:@std/assert"
import { parseTask, storePaths, taskPaths } from "./store.ts"
import { sessionsDir } from "./current.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

const cli = new URL("../../tm.ts", import.meta.url).pathname

async function sandbox() {
  const home = await Deno.realPath(await Deno.makeTempDir({ prefix: "tm-active-" }))
  const app = `${home}/code/app`
  await Deno.mkdir(app, { recursive: true })
  const git = (...a: string[]) => new Deno.Command("git", { args: ["-C", app, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a] }).output()
  await git("init", "-q"); await git("commit", "-q", "--allow-empty", "-m", "x")
  const env = { HOME: home, CLAUDE_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", TM_ROLE: "", TM_HOOK_TASK: "" }
  const spawn = async (cwd: string, args: string[], extra: Record<string, string> = {}, input = "") => {
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", "--no-lock", cli, ...args], cwd, env: { ...env, ...extra }, stdin: "piped", stdout: "piped", stderr: "piped",
    }).spawn()
    const w = child.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { code, stdout, stderr } = await child.output()
    return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) }
  }
  const tm = async (cwd: string, args: string[], extra: Record<string, string> = {}, input = "") => {
    const r = await spawn(cwd, args, extra, input)
    assertEquals(r.code, 0, `tm ${args.join(" ")}: ${r.out}${r.err}`)
    return r.out
  }
  const create = (title: string, extra: Record<string, string> = {}, steps: unknown[] = ["one", "two"]) =>
    tm(app, ["new", "--from-stdin"], extra, JSON.stringify({ title, steps }))
  const task = async (id: string) => {
    const dir = Array.from(Deno.readDirSync(storePaths(home).tasks)).find(e => e.name.startsWith(`${id}-`))!.name
    return parseTask(await Deno.readTextFile(taskPaths(home, dir).taskMd))!
  }
  const pointers = () => Array.from(Deno.readDirSync(sessionsDir(home))).map(e => e.name).sort()
  return { home, app, spawn, tm, create, task, pointers, clean: () => Deno.remove(home, { recursive: true }) }
}

const A = { CLAUDE_CODE_SESSION_ID: "a" }, B = { CLAUDE_CODE_SESSION_ID: "b" }, C = { CLAUDE_CODE_SESSION_ID: "c" }

Deno.test("[active] two sessions in one folder hold different tasks", async () => {
  const s = await sandbox()
  try {
    await s.create("First", A)
    await s.create("Second", B)
    await s.tm(s.app, ["note", "from a"], A)
    await s.tm(s.app, ["done"], B)
    assertStringIncludes(await s.tm(s.app, ["status"], A), "TM-001 › step 1/2")
    assertStringIncludes(await s.tm(s.app, ["status"], B), "TM-002 › step 2/2")
    assertEquals((await s.task("TM-001")).steps.map(x => x.status), ["active", "pending"])
  } finally {
    await s.clean()
  }
})

Deno.test("[active] without a pointer nothing is guessed: a session has none, a terminal must choose", async () => {
  const s = await sandbox()
  try {
    await s.create("Elsewhere", A)
    await s.create("Other", A)
    assertStringIncludes(await s.tm(s.app, ["status"], C), "No active task in this session.")
    for (const env of [C, {}] as Record<string, string>[]) {
      for (const args of [["done"], ["accept"], ["note", "x"], ["context", "x"], ["handoff"], ["brief", "1"], ["fail", "1", "x"], ["spec", "approve"], ["plan"], ["next"], ["step", "1"], ["show"], ["analyse"], ["run"]]) {
        const r = await s.spawn(s.app, args, env)
        assertEquals(r.code, 1, `${args.join(" ")}: ${r.out}${r.err}`)
        assertStringIncludes(r.err, "TM-002  Other")
        assertStringIncludes(r.err, "--task <id>")
      }
    }
    const none = await s.spawn(s.app, ["status"])
    assertEquals(none.code, 1)
    assertStringIncludes(none.err, "TM-001  Elsewhere")
    const attach = await s.spawn(s.app, ["attach", "TM-001"])
    assertEquals(attach.code, 1, "a terminal has no session to attach")
    assertStringIncludes(attach.err, "--task TM-001")
    assertStringIncludes(await s.tm(s.app, ["status", "--task", "TM-001"]), "TM-001 ›")
    await s.tm(s.app, ["--task=TM-001", "done"], C)
    assertEquals((await s.task("TM-001")).steps.map(x => x.status), ["done", "active"])
    assertEquals((await s.task("TM-002")).steps.map(x => x.status), ["active", "pending"])
    assertEquals((await s.spawn(s.app, ["status", "--task"])).code, 1)
    assertEquals((await s.spawn(s.app, ["status", "--task", "TM-099"], A)).code, 1)
  } finally {
    await s.clean()
  }
})

Deno.test("[active] a tm worktree folder names its task only while exactly one open task records it", async () => {
  const s = await sandbox()
  try {
    await s.create("In the worktree")
    await s.create("Second")
    await s.tm(s.app, ["worktree", "TM-001"])
    const wt = `${s.app}-tm-001`
    const one = await s.spawn(wt, ["status"])
    assertEquals(one.code, 0, one.err)
    assertStringIncludes(one.out, "TM-001 ›")
    assertStringIncludes(one.err, "using TM-001, the task of this worktree")
    // a session never borrows it from the folder
    assertStringIncludes(await s.tm(wt, ["status"], C), "No active task in this session.")

    // two open tasks on the folder: no longer clear
    const path = storePaths(s.home).indexJson
    const idx = JSON.parse(await Deno.readTextFile(path))
    for (const t of idx.tasks) t.worktreePath = wt
    await Deno.writeTextFile(path, JSON.stringify(idx))
    const two = await s.spawn(wt, ["status"])
    assertEquals(two.code, 1)
    assertStringIncludes(two.err, "TM-002  Second")
    // two sessions in that one worktree still hold their own
    await s.tm(wt, ["attach", "TM-001"], A)
    await s.tm(wt, ["attach", "TM-002"], B)
    assertStringIncludes(await s.tm(wt, ["status"], A), "TM-001 ›")
    assertStringIncludes(await s.tm(wt, ["status"], B), "TM-002 ›")

    // one of the two finishes: the other is the only one again
    await s.tm(wt, ["done", "1"], A)
    await s.tm(wt, ["done", "2"], A)
    assertStringIncludes(await s.tm(wt, ["status"]), "TM-002 ›")
  } finally {
    await s.clean()
  }
})

Deno.test("[active] finishing a task clears it from every session, however it is finished", async () => {
  const s = await sandbox()
  try {
    await s.create("By done", A, ["only"])
    await s.create("Stays", B)
    await s.tm(s.app, ["attach", "TM-001"], C)
    await s.tm(s.app, ["done"], A)
    assertEquals(s.pointers(), ["b"])
    const after = await s.spawn(s.app, ["done"], C)
    assertEquals(after.code, 1)
    assertStringIncludes(after.err, "No active task in this session.")
    assertStringIncludes(await s.tm(s.app, ["status"], C), "No active task in this session.")
    assertStringIncludes(await s.tm(s.app, ["status", "--task", "TM-001"], C), "TM-001 ›")
    const again = await s.spawn(s.app, ["attach", "TM-001"], C)
    assertEquals(again.code, 1)
    assertStringIncludes(again.err, "TM-001 is done")

    // accept of the last gated step
    await s.create("By accept", A, [{ title: "gated", gate: "review" }])
    await s.tm(s.app, ["attach", "TM-003"], C)
    await s.tm(s.app, ["spec", "autonomy", "auto-step"], A)
    await s.tm(s.app, ["done", "--evidence", "-"], A, "{}")
    assertEquals(s.pointers(), ["a", "b", "c"])
    await s.tm(s.app, ["accept"], C)
    assertEquals(s.pointers(), ["b"])
  } finally {
    await s.clean()
  }
})

Deno.test("[active] a worker with a session of its own closes its step with the commands of tm brief", async () => {
  const s = await sandbox()
  try {
    await s.create("Workers", A, [
      { title: "one", acceptance: ["works"], deps: [] }, { title: "two", deps: [] }, { title: "three", deps: [] },
    ])
    // the coordinator holds another task by the time the workers report
    await s.create("Coordinator moved on", A)
    await s.tm(s.app, ["spec", "autonomy", "auto-task", "--task", "TM-001"], A)
    await s.tm(s.app, ["spec", "TM-001", "stop", "local"], A)
    await s.tm(s.app, ["spec", "TM-001", "goal", "test"], A)
    await s.tm(s.app, ["spec", "TM-001", "approve"], A)
    const run = await s.tm(s.app, ["run", "TM-001"], A)
    assertStringIncludes(run, "brief: tm brief 1 --task TM-001")

    // Codex, Orca or a Copilot shell: a foreign session id or none, and no pointer
    const workers: Record<string, string>[] = [{ CODEX_THREAD_ID: "w1" }, { CLAUDE_CODE_SESSION_ID: "orca-worker" }, {}]
    const [done, ask, fail] = await Promise.all([1, 2, 3].map(async n => {
      const brief = await s.tm(s.app, ["brief", String(n), "--task", "TM-001"], A)
      const command = (verb: string) => brief.match(new RegExp("`TM_ROLE=worker tm (" + verb + " [^`]*)`"))![1]!
      return command(["done", "ask", "fail"][n - 1]!)
    }))
    const words = (cmd: string) => [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]!)
    const as = (i: number) => ({ ...workers[i]!, TM_ROLE: "worker" })
    await s.tm(s.app, words(done), as(0), JSON.stringify({ acceptance: [{ item: "works", proof: "seen" }] }))
    await s.tm(s.app, words(ask), as(1))
    await s.tm(s.app, words(fail), as(2))
    assertEquals((await s.task("TM-001")).steps.map(x => x.status), ["done", "blocked", "failed"])
    assertEquals((await s.task("TM-002")).steps.map(x => x.status), ["active", "pending"])
    for (const [i, env] of workers.entries()) {
      const bare = await s.spawn(s.app, ["done", "1"], { ...env, TM_ROLE: "worker" })
      assert(bare.code === 1, `worker ${i} without --task must not reach any task: ${bare.out}`)
    }
  } finally {
    await s.clean()
  }
})

Deno.test("[active] --task= inside a value stays text, and -- ends the flags", async () => {
  const s = await sandbox()
  try {
    const one = { CLAUDE_CODE_SESSION_ID: "one" }
    await s.tm(s.app, ["new", "Flagged", "--body", "--task=TM-9 is the flag"], one)
    assertStringIncludes((await s.task("TM-001")).notes, "--task=TM-9 is the flag")
    await s.tm(s.app, ["note", "--", "--task=foo", "crashes"], one)
    const dir = Array.from(Deno.readDirSync(storePaths(s.home).tasks)).find(e => e.name.startsWith("TM-001-"))!.name
    const notes = Array.from(Deno.readDirSync(`${storePaths(s.home).tasks}/${dir}`)).filter(e => e.isFile).map(e => Deno.readTextFileSync(`${storePaths(s.home).tasks}/${dir}/${e.name}`)).join("")
    assertStringIncludes(notes, "--task=foo crashes")
  } finally {
    await s.clean()
  }
})

Deno.test("[active] tm switch --task pauses the task the session held", async () => {
  const s = await sandbox()
  try {
    const one = { CLAUDE_CODE_SESSION_ID: "one" }
    await s.create("Second", { CLAUDE_CODE_SESSION_ID: "other" })
    await s.create("First", one)
    await assertRejects(() => s.tm(s.app, ["switch", "TM-001"], one), Error, "This chat is on TM-002, and TM-001 needs a new chat: type /tm-switch TM-001")
    // the cleared chat takes it, and the named task is paused
    await s.tm(s.app, ["switch", "TM-001", "--task", "TM-002"], { CLAUDE_CODE_SESSION_ID: "cleared" })
    assertEquals([(await s.task("TM-001")).status, (await s.task("TM-002")).status], ["active", "paused"])
  } finally {
    await s.clean()
  }
})

Deno.test("[active] a worktree reached through a symlinked project is recognised", async () => {
  const s = await sandbox()
  try {
    await Deno.symlink(`${s.home}/code`, `${s.home}/link`)
    await s.tm(s.app, ["new", "--from-stdin"], {}, JSON.stringify({ title: "Linked", project: `${s.home}/link/app`, steps: ["one"] }))
    await s.tm(s.app, ["worktree", "TM-001"])
    assertStringIncludes(await s.tm(`${s.home}/code/app-tm-001`, ["status"]), "TM-001")
  } finally {
    await s.clean()
  }
})
