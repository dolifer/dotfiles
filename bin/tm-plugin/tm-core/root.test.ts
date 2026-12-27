// tm-core/root.test.ts — a repo's tasks stay in the repo, and each session holds its own current one
// Run: deno test --allow-all bin/tm-plugin/tm-core/root.test.ts

import { assert, assertEquals, assertStringIncludes, assertRejects } from "jsr:@std/assert"
import { rootCandidates } from "./store.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

const cli = new URL("../../tm.ts", import.meta.url).pathname

Deno.test("[root] the home folder is searched only when you are in it", () => {
  assertEquals(rootCandidates("/u/me/code/app", "/u/me"), ["/u/me/code/app", "/u/me/code", ])
  assertEquals(rootCandidates("/u/me", "/u/me"), ["/u/me", "/u"])
  assertEquals(rootCandidates("/srv/app", "/u/me"), ["/srv/app", "/srv"])
})

function cliIn(home: string) {
  return async (cwd: string, args: string[], input = "", session: Record<string, string> = {}) => {
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", cli, ...args], cwd,
      env: { HOME: home, CLAUDE_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", TM_ROLE: "", ...session },
      stdin: "piped", stdout: "piped", stderr: "piped",
    }).spawn()
    const w = child.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { success, stdout, stderr } = await child.output()
    const out = new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr)
    assert(success, `tm ${args.join(" ")}: ${out}`)
    return out
  }
}

Deno.test("[root] tm new in a repo stays there, and home tasks stay reachable", async () => {
  const home = await Deno.realPath(await Deno.makeTempDir())
  const repo = `${home}/code/app`
  await Deno.mkdir(`${repo}/.git`, { recursive: true })
  const run = cliIn(home)
  let chat = "one"  // a new one stands for /clear: a chat takes one task
  const tm = (cwd: string, args: string[], input = "") => run(cwd, args, input, { CLAUDE_CODE_SESSION_ID: chat })
  const create = (cwd: string, title: string) => tm(cwd, ["new", "--from-stdin"], JSON.stringify({ title, steps: ["one"] }))
  try {
    await create(home, "Home task")
    // a repo without tasks of its own still sees the home task, and notes land beside it
    assertStringIncludes(await tm(repo, ["status"]), "TM-001 › step 1/1")
    await tm(repo, ["note", "from the repo"])
    assertStringIncludes(await tm(repo, ["show"]), "Home task")

    chat = "repo"
    assertStringIncludes(await create(repo, "Repo task"), `Root: ${repo}\n`)
    chat = "repo2"
    await create(repo, "Second repo task")
    assertStringIncludes(await tm(repo, ["status"]), "TM-003")
    chat = "two"
    await tm(repo, ["switch", "TM-002"])
    assertStringIncludes(await tm(repo, ["show"]), "Repo task")

    // another worktree sees the repo's task by id, and attach makes it current there
    const other = `${home}/orca/workspaces/app/eel`
    await Deno.mkdir(`${other}/.git`, { recursive: true })
    await tm(other, ["attach", "TM-002"])
    assertStringIncludes(await tm(other, ["status"]), "TM-002 ›")

    chat = "three"
    // the CLI forms of /tm-new, /tm-plan, /tm-done, /tm-handoff and /tm-config
    assertStringIncludes(await tm(repo, ["new", "Empty one"]), "Next: tm plan")
    assertStringIncludes(await tm(repo, ["plan", "keep", "it", "small"]), "Extra context: keep it small")
    await tm(repo, ["plan", "--from-stdin"], JSON.stringify({ steps: ["a", "b"] }))
    await tm(repo, ["done"])
    assertStringIncludes(await tm(repo, ["handoff"]), "handoff.md")
    await tm(repo, ["config", "maxParallel", "5"])
    assertStringIncludes(await tm(repo, ["config"]), "maxParallel        5")
  } finally {
    await Deno.remove(home, { recursive: true })
  }
})

Deno.test("[root] Codex threads, Claude sessions and the shell keep separate tasks", async () => {
  const home = await Deno.realPath(await Deno.makeTempDir())
  const repo = `${home}/app`
  const tm = cliIn(home)
  const codex = (thread: string, ...args: string[]) =>
    tm(repo, args, "", { CODEX_THREAD_ID: thread, CODEX_SESSION_ID: "session" })
  try {
    await Deno.mkdir(repo)
    await tm(repo, ["new", "Shell"])
    await codex("a", "new", "First")
    await codex("b", "new", "Second")
    await codex("", "attach", "TM-001")
    assertStringIncludes(await codex("a", "status"), "TM-002 ›")
    assertStringIncludes(await codex("b", "status"), "TM-003 ›")
    assertStringIncludes(await codex("", "status"), "TM-001 ›")
    // a chat takes one task; a cleared one is a new thread
    await assertRejects(() => codex("", "attach", "TM-003"), Error, "type /clear, then: tm resume TM-003")
    assertStringIncludes(await codex("", "status"), "TM-001 ›")
    assertStringIncludes(await codex("", "new", "Later"), "Not attached: this chat is on TM-001")
    await codex("c", "attach", "TM-003")
    assertStringIncludes(await codex("c", "status"), "TM-003 ›")
    assertStringIncludes(await tm(repo, ["status"], "", { CLAUDE_CODE_SESSION_ID: "a" }), "No active task in this session.")
    assertStringIncludes(await tm(repo, ["status", "--task", "TM-001"]), "TM-001 ›")
    assertEquals(Array.from(Deno.readDirSync(`${home}/.tm/tasks/TM-002-first`)).some(f => f.name === "sessions.json"), false)
  } finally {
    await Deno.remove(home, { recursive: true })
  }
})
