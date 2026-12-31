// tm-core/checkout.test.ts — tasks that share a checkout, with real processes and real git repos
// Run: deno test --allow-all bin/tm-plugin/tm-core/checkout.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { checkoutPath, inProgress } from "./checkout.ts"
import { parseTask, storePaths, taskPaths } from "./store.ts"
import { sessionPointerPath } from "./current.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

const cli = new URL("../../tm.ts", import.meta.url).pathname

async function sandbox() {
  const home = await Deno.realPath(await Deno.makeTempDir({ prefix: "tm-checkout-" }))
  const app = `${home}/code/app`
  await Deno.mkdir(app, { recursive: true })
  await Deno.writeTextFile(`${home}/.gitconfig`, "[user]\n\tname = t\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n")
  const env = { HOME: home, GIT_CONFIG_GLOBAL: `${home}/.gitconfig`, GIT_CONFIG_NOSYSTEM: "1", CLAUDE_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", TM_ROLE: "", TM_HOOK_TASK: "" }
  const git = async (dir: string, ...args: string[]) => {
    const r = await new Deno.Command("git", { args, cwd: dir, env }).output()
    assert(r.success, `git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`)
    return new TextDecoder().decode(r.stdout)
  }
  const write = async (path: string, text = path) => {
    await Deno.mkdir(`${app}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true })
    await Deno.writeTextFile(`${app}/${path}`, text + "\n")
  }
  await git(app, "init", "-q")
  for (const f of ["a/old.txt", "a/gone.txt", "b/old.txt", "shared/x.txt", "other/edit.txt", "other/gone.txt", "other/move.txt"]) await write(f)
  await git(app, "add", "-A")
  await git(app, "commit", "-q", "-m", "start")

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
  const tm = async (args: string[], extra: Record<string, string> = {}, input = "", cwd = app) => {
    const r = await spawn(cwd, args, extra, input)
    assertEquals(r.code, 0, `tm ${args.join(" ")}: ${r.out}${r.err}`)
    return r.out
  }
  // with an approved spec, so tm next shows what really holds a step up
  const create = async (title: string, extra: Record<string, string>, steps: unknown[]) => {
    const id = (await tm(["new", "--from-stdin"], extra, JSON.stringify({ title, steps, spec: { goal: "test" } }))).match(/TM-\d+/)![0]
    await tm(["spec", id, "approve"])
  }
  const done = (extra: Record<string, string>, args: string[] = []) => tm(["done", ...args, "--evidence", "-"], extra, "{}")
  const dir = (id: string) => {
    const slug = Array.from(Deno.readDirSync(storePaths(home).tasks)).find(e => e.name.startsWith(`${id}-`))!.name
    return taskPaths(home, slug)
  }
  const task = async (id: string) => parseTask(await Deno.readTextFile(dir(id).taskMd))!
  // files of each commit after the first, by subject
  const commits = async (cwd = app) => {
    const out: Record<string, string[]> = {}
    for (const block of (await git(cwd, "log", "--no-renames", "--name-only", "--format=%x00%s")).split("\0").filter(Boolean)) {
      const [subject, ...files] = block.split("\n").filter(Boolean)
      if (subject !== "start") out[subject!] = files.sort()
    }
    return out
  }
  return { home, app, git, write, spawn, tm, create, done, dir, task, commits, clean: () => Deno.remove(home, { recursive: true }) }
}

const A = { CLAUDE_CODE_SESSION_ID: "a" }, B = { CLAUDE_CODE_SESSION_ID: "b" }
const step = (title: string, owns: string[] = [], more: Record<string, unknown> = {}) => ({ title, owns, deps: [], ...more })

Deno.test("[checkout] the worktree while it exists, else the project", () => {
  const t = { projectRoot: "~/app", worktreePath: "~/app-tm-1" }
  assertEquals(checkoutPath(t, "/h", () => true), "/h/app-tm-1")
  assertEquals(checkoutPath(t, "/h", () => false), "/h/app")
  assertEquals(checkoutPath({ projectRoot: "/p" }, "/h", () => true), "/p")
})

Deno.test("[checkout] only running and older steps are waited for, so no two tasks wait for each other", () => {
  const c = (task: string, owns: string[], running = false) => ({ task, n: 1, owns, running })
  const ids = (x: ReturnType<typeof inProgress>) => x.map(y => y.task)
  assertEquals(ids(inProgress([c("TM-002", ["a/**"]), c("TM-001", ["a/x"])])), ["TM-001"])
  assertEquals(ids(inProgress([c("TM-001", ["a/**"]), c("TM-002", ["a/x"], true)])), ["TM-002"])
  // TM-002 waits, so it does not hold b/ against TM-003
  assertEquals(ids(inProgress([c("TM-001", ["a/**"]), c("TM-002", ["a/x", "b/**"]), c("TM-003", ["b/y"])])), ["TM-001", "TM-003"])
  assertEquals(ids(inProgress([c("TM-002", []), c("TM-001", ["a/**"])])), ["TM-001", "TM-002"])
})

Deno.test("[checkout] two tasks in one branch close steps at once: two commits, no mixed files, foreign staged files untouched", async () => {
  const s = await sandbox()
  try {
    await s.create("First", A, [step("a", ["a/**"]), step("later", ["a/**"])])
    await s.create("Second", B, [step("b", ["b/**"]), step("later", ["b/**"])])
    // the user staged work that is nobody's: an edit, a deletion, a rename and a new file
    await s.write("other/edit.txt", "staged")
    await s.write("other/new.txt")
    await s.write("other/loose.txt")   // the sixth: always more than the list of what is left shows
    await s.git(s.app, "add", "other/edit.txt", "other/new.txt")
    await s.write("other/edit.txt", "not staged")
    await s.git(s.app, "rm", "-q", "other/gone.txt")
    await s.git(s.app, "mv", "other/move.txt", "other/moved.txt")
    const staged = await s.git(s.app, "diff", "--cached", "--no-renames", "--name-status")
    const blob = await s.git(s.app, "show", ":other/edit.txt")
    // the tasks' own changes, in every state a file can be in
    await s.write("a/new [1].txt")
    await s.git(s.app, "mv", "a/old.txt", "a/renamed.txt")
    await s.git(s.app, "rm", "-q", "a/gone.txt")
    await s.write("b/old.txt", "edited")
    await s.write("b/staged.txt")
    await s.git(s.app, "add", "b/staged.txt")

    const [a, b] = await Promise.all([s.done(A), s.done(B)])
    assertStringIncludes(a, "committed")
    assertStringIncludes(b, "committed")
    assertEquals(await s.commits(), {
      "TM-001 step 1: a": ["a/gone.txt", "a/new [1].txt", "a/old.txt", "a/renamed.txt"],
      "TM-002 step 1: b": ["b/old.txt", "b/staged.txt"],
    })
    assertEquals(await s.git(s.app, "diff", "--cached", "--no-renames", "--name-status"), staged)
    assertEquals(await s.git(s.app, "show", ":other/edit.txt"), blob)
    assertEquals(await Deno.readTextFile(`${s.app}/other/edit.txt`), "not staged\n")
    assertStringIncludes(a, "not committed, left in the checkout:")
    assertStringIncludes(a, " and ")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] an overlapping step waits, names the other task, and is ready after that step closes", async () => {
  const s = await sandbox()
  try {
    await s.create("First", A, [step("one", ["shared/**"]), step("two", ["a/**"], { deps: [1] })])
    await s.create("Second", B, [step("same files", ["shared/x.txt"]), step("no paths")])
    const waiting = await s.tm(["next", "TM-002"])
    assertStringIncludes(waiting, "○ 1. same files — edits overlap TM-001 step 1, in progress in this checkout")
    assertStringIncludes(waiting, "tm worktree TM-002")
    assertStringIncludes(waiting, "note: step 2 names no owned paths")
    // the older task is not held up by the newer one that waits
    assertStringIncludes(await s.tm(["next", "TM-001"]), "▶ 1. one")
    await s.done(A)
    assertStringIncludes(await s.tm(["next", "TM-002"]), "▶ 1. same files")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] a step does not commit a file another task in progress also owns; checks say what else was there", async () => {
  const s = await sandbox()
  try {
    await s.create("Held", A, [step("holds", ["shared/**"])])
    await s.create("Closes", B, [step("closes", ["shared/**", "b/**"], { checks: ["true"] })])
    await s.write("shared/x.txt", "changed")
    await s.write("b/new.txt")
    await s.write("other/edit.txt", "not mine")
    const out = await s.done(B)
    assertStringIncludes(out, "tasks in progress here: TM-001")
    assertStringIncludes(out, "shared/x.txt (TM-001 step 1 owns it, in progress), other/edit.txt")
    assertStringIncludes(await Deno.readTextFile(s.dir("TM-002").evidenceMd(1)), "Note: checks ran with changes")
    assertEquals(await s.commits(), { "TM-002 step 1: closes": ["b/new.txt"] })
    assertEquals(await s.git(s.app, "status", "--porcelain"), " M other/edit.txt\n M shared/x.txt\n")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] paused tasks and tasks no session holds do not block", async () => {
  const s = await sandbox()
  try {
    await s.create("First", A, [step("one", ["shared/**"])])
    await s.create("Second", B, [step("two", ["shared/**"])])
    const next = () => s.tm(["next", "TM-002"])
    assertStringIncludes(await next(), "edits overlap TM-001 step 1")

    // a session not seen for two days: its pointer stays, its claim does not
    const old = new Date(Date.now() - 48 * 3600 * 1000)
    await Deno.utime(sessionPointerPath(s.home, "a"), old, old)
    assertStringIncludes(await next(), "▶ 1. two")
    // any command of that session brings it back
    await s.tm(["status"], A)
    assertStringIncludes(await next(), "edits overlap TM-001")

    const path = s.dir("TM-001").taskMd
    await Deno.writeTextFile(path, (await Deno.readTextFile(path)).replace("status: active", "status: paused"))
    assertStringIncludes(await next(), "▶ 1. two")
    await Deno.writeTextFile(path, (await Deno.readTextFile(path)).replace("status: paused", "status: active"))
    await Deno.remove(sessionPointerPath(s.home, "a"))
    assertStringIncludes(await next(), "▶ 1. two")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] two tm run at once never both start overlapping steps", async () => {
  const s = await sandbox()
  try {
    for (const id of ["TM-001", "TM-002"]) {
      await s.create(id, {}, [step("edit", ["shared/**"])])
      await s.tm(["spec", id, "autonomy", "auto-task"])
      await s.tm(["spec", id, "approve"])   // the autonomy change asks for a new approval
    }
    const runs = await Promise.all(["TM-001", "TM-002"].map(id => s.tm(["run", id])))
    assertEquals(runs.filter(r => r.includes("▶ start step 1")).length, 1, runs.join("\n"))
    const loser = runs.find(r => !r.includes("▶ start step 1"))!
    assert(/edits overlap TM-00[12] step 1.*tm worktree TM-00[12]/.test(loser), loser)
    const states = [(await s.task("TM-001")).steps[0]!.status, (await s.task("TM-002")).steps[0]!.status]
    assertEquals(states.filter(x => x === "running").length, 1)
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] a tm worktree task runs checks, commits and briefs in its worktree", async () => {
  const s = await sandbox()
  try {
    await s.create("Aside", A, [step("there", ["a/**"], { checks: ["test -f a/only-here.txt"] })])
    await s.create("Here", B, [step("here", ["a/**"])])
    await s.tm(["worktree", "TM-001"], A)
    const wt = `${s.app}-tm-001`
    // its own checkout: nothing to wait for
    assertStringIncludes(await s.tm(["next", "TM-002"]), "▶ 1. here")
    assertStringIncludes(await s.tm(["brief", "1", "--task", "TM-001"]), `Work in \`${wt}\``)
    await Deno.writeTextFile(`${wt}/a/only-here.txt`, "x\n")
    await s.write("a/main.txt")
    const out = await s.done(A)
    assertStringIncludes(out, "✓ 1 check(s) passed")
    assertEquals(await s.commits(wt), { "TM-001 step 1: there": ["a/only-here.txt"] })
    assertEquals(await s.commits(), {})
    assertEquals(await s.git(s.app, "status", "--porcelain"), "?? a/main.txt\n")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] steps that wait for their own task hold nothing, so two tasks cannot lock each other out", async () => {
  const s = await sandbox()
  try {
    const last = (owns: string[]) => step("last", owns, { deps: [1] })
    await s.create("First", A, [step("one", ["a/**"]), step("two"), last(["b/**"])])
    await s.create("Second", B, [step("one", ["b/**"]), step("two"), last(["a/**"])])
    for (const [id, who] of [["TM-001", A], ["TM-002", B]] as const) {
      const file = s.dir(id).taskMd
      const text = await Deno.readTextFile(file)
      // step 1 stopped with a question, step 2 is done, step 3 became the active one
      await Deno.writeTextFile(file, text.replace(/\[.\] 1\./, "[ ] 1.").replace(/\[.\] 2\./, "[x] 2.").replace(/\[.\] 3\./, "[>] 3."))
      assertEquals((await s.task(id)).steps.map(x => x.status), ["pending", "done", "active"], who.CLAUDE_CODE_SESSION_ID)
    }
    assertStringIncludes(await s.tm(["next", "TM-001"]), "▶ 1. one")
    assertStringIncludes(await s.tm(["next", "TM-002"]), "▶ 1. one")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] a staged git rm --cached is left staged, not undone", async () => {
  const s = await sandbox()
  try {
    await s.create("Ignore", A, [step("one", ["a/**", ".gitignore"])])
    await s.write(".gitignore", "a/old.txt")
    await s.write("a/new.txt")
    await s.git(s.app, "rm", "-q", "--cached", "a/old.txt")
    assertStringIncludes(await s.done(A), "a/old.txt is staged for removal but still on disk")
    assertEquals(await s.commits(), { "TM-001 step 1: one": [".gitignore", "a/new.txt"] })
    assertEquals(await s.git(s.app, "status", "--porcelain"), "D  a/old.txt\n")
    assertEquals(await Deno.readTextFile(`${s.app}/a/old.txt`), "a/old.txt\n")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] an owned path outside the repo does not switch off the protection of the others", async () => {
  const s = await sandbox()
  try {
    await s.create("Held", A, [step("holds", ["shared/**", "/etc/hosts"])])
    await s.create("Closes", B, [step("closes", ["shared/**", "b/**", "/etc/hosts"], { checks: ["true"] })])
    await s.write("shared/x.txt", "changed")
    await s.write("b/new.txt")
    assertStringIncludes(await s.done(B), "note: checks ran with changes")
    assertEquals(await s.commits(), { "TM-002 step 1: closes": ["b/new.txt"] })
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] a failing commit hook that edits files leaves nothing staged", async () => {
  const s = await sandbox()
  try {
    await s.create("Hooked", A, [step("one", ["a/**"])])
    await s.write("a/new.txt")
    await s.write("a/new2.txt")
    const hook = `${s.app}/.git/hooks/pre-commit`
    await Deno.mkdir(`${s.app}/.git/hooks`, { recursive: true })
    await Deno.writeTextFile(hook, "#!/bin/sh\necho hooked >> a/new.txt\nexit 1\n", { mode: 0o755 })
    await s.spawn(s.app, ["done", "--evidence", "-"], A, "{}")
    assertEquals(await s.git(s.app, "status", "--porcelain"), "?? a/new.txt\n?? a/new2.txt\n")
    assertStringIncludes(await Deno.readTextFile(`${s.app}/a/new.txt`), "a/new.txt")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkout] a project in a subfolder keeps its place in the worktree, which can be made again after a manual delete", async () => {
  const s = await sandbox()
  try {
    const wt = `${s.app}-tm-001`
    await s.tm(["new", "--from-stdin"], A, JSON.stringify({ title: "Sub", project: `${s.app}/a`, steps: [step("one", ["*.txt"], { checks: ["test -f old.txt"] })] }))
    await s.tm(["worktree", "TM-001"], A)
    await Deno.remove(wt, { recursive: true })
    await s.tm(["worktree", "TM-001"], A)
    await Deno.writeTextFile(`${wt}/a/fresh.txt`, "x\n")
    await s.done(A)
    assertEquals(await s.commits(wt), { "TM-001 step 1: one": ["a/fresh.txt"] })
    assertEquals(await s.commits(), {})
  } finally {
    await s.clean()
  }
})
