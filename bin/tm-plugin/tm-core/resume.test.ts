// tm-core/resume.test.ts — log.md, tm checkpoint and tm resume, with real processes and git repos
// Run: deno test --allow-all bin/tm-plugin/tm-core/resume.test.ts

import { assert, assertEquals, assertMatch, assertStringIncludes } from "jsr:@std/assert"
import { handoffWarnings, maskSecrets, stubHandoff } from "./handoff.ts"
import { capped, handoffTime as timeOf, parseLog } from "./resume.ts"
import { isoLocal, parseTask, storePaths, taskPaths } from "./store.ts"
import { sessionPointerPath } from "./current.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

const cli = new URL("../../tm.ts", import.meta.url).pathname
const OLD = "2020-01-01T00:00:00Z"
const BODY = "## Decisions made\n- Use a lock file\n\n## Traps to avoid\n- Do not poll\n\n## Files touched\n- a/x.txt\n\n## Next step — paste to resume\nStart with the parser."
const A = { CLAUDE_CODE_SESSION_ID: "a" }, B = { CLAUDE_CODE_SESSION_ID: "b" }
// made at run time, so no scanner takes the source for a real one
const FAKE = "ghp_" + "a1".repeat(18)

async function sandbox(withGit = true) {
  const home = await Deno.realPath(await Deno.makeTempDir({ prefix: "tm-resume-" }))
  const app = `${home}/code/app`
  await Deno.mkdir(app, { recursive: true })
  await Deno.writeTextFile(`${home}/.gitconfig`, "[user]\n\tname = t\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n")
  const env = { ORCA_AGENT_SESSION_ID: "", ORCA_TERMINAL_HANDLE: "", HOME: home, GIT_CONFIG_GLOBAL: `${home}/.gitconfig`, GIT_CONFIG_NOSYSTEM: "1", CLAUDE_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", TM_ROLE: "", TM_HOOK_TASK: "" }
  const git = async (args: string[], extra: Record<string, string> = {}, cwd = app) => {
    const r = await new Deno.Command("git", { args, cwd, env: { ...env, ...extra } }).output()
    assert(r.success, `git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`)
    return new TextDecoder().decode(r.stdout)
  }
  const write = async (path: string, text = path) => {
    await Deno.mkdir(`${app}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true })
    await Deno.writeTextFile(`${app}/${path}`, text + "\n")
  }
  const commit = async (subject: string, date?: string) => {
    await git(["add", "-A"])
    await git(["commit", "-q", "--allow-empty", "-m", subject], date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {})
  }
  if (withGit) {
    await git(["init", "-q", "-b", "main"])
    await write("a/x.txt")
    await write("b/y.txt")
    await commit("start", OLD)
  }
  const spawn = async (args: string[], extra: Record<string, string> = {}, input = "", cwd = app) => {
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", "--no-lock", cli, ...args], cwd, env: { ...env, ...extra }, stdin: "piped", stdout: "piped", stderr: "piped",
    }).spawn()
    const w = child.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { code, stdout, stderr } = await child.output()
    return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) }
  }
  const tm = async (args: string[], extra: Record<string, string> = {}, input = "") => {
    const r = await spawn(args, extra, input)
    assertEquals(r.code, 0, `tm ${args.join(" ")}: ${r.out}${r.err}`)
    return r.out
  }
  const create = async (title: string, extra: Record<string, string>, steps: unknown[] = [{ title: "one", owns: ["a/**"] }, "two"]) =>
    (await tm(["new", "--from-stdin"], extra, JSON.stringify({ title, steps, spec: { goal: `Goal of ${title}`, constraints: ["No new dependencies"] } }))).match(/TM-\d+/)![0]
  const paths = (id: string) => taskPaths(home, Array.from(Deno.readDirSync(storePaths(home).tasks)).find(e => e.name.startsWith(`${id}-`))!.name)
  const task = async (id: string) => parseTask(await Deno.readTextFile(paths(id).taskMd))!
  // a saved handoff, each time another one: the same body again would count as no new handoff
  let saved = 0
  const checkpoint = (id: string, extra: Record<string, string> = A, flags: string[] = []) =>
    tm(["checkpoint", id, "--handoff-stdin", ...flags, "state saved"], extra, `${BODY}\nState ${++saved}.`)
  return { home, app, git, write, commit, spawn, tm, create, paths, task, checkpoint, clean: () => Deno.remove(home, { recursive: true }) }
}

Deno.test("[resume] handoff time: exact, and early where a date is all there is", () => {
  const h = (fm: string) => `---\ntask: x\n${fm}\n---\n\n## State\nx\n`
  const noon = Date.parse("2030-01-02T12:00:00Z"), now = Date.parse("2030-06-01T00:00:00Z")
  const handoffTime = (raw: string | null, mtime: number | undefined, at = now) => timeOf(raw, mtime, at)
  assertEquals(handoffTime(null, noon), null)
  assertEquals(handoffTime(stubHandoff("TM-001", "TM-001-x", 1), noon), null)
  assertEquals(handoffTime(h("updated: 2030-01-02T10:00:00+02:00"), noon), Date.parse("2030-01-02T08:00:00Z"))
  assertEquals(handoffTime(h("updated: 2030-01-02"), noon), noon)
  const start = Math.min(Date.parse("2030-01-02T00:00:00Z"), Date.parse("2030-01-02T00:00:00"))
  // a copied, much later or missing file, and one marked stale, say nothing: the start of the day
  assertEquals(handoffTime(h("updated: 2030-01-02"), Date.parse("2030-03-01T00:00:00Z")), start)
  assertEquals(handoffTime(h("updated: 2030-01-02"), undefined), start)
  assertEquals(handoffTime(h("updated: 2030-01-02\nstale: 2030-01-02"), noon), start)
  assertEquals(handoffTime(h("updated: yesterday"), noon), 0)
  assertEquals(handoffTime("by hand", noon), noon)
  // local time written with Z: the file is older than it says; and no time is after now
  assertEquals(handoffTime(h("updated: 2030-01-02T14:00:00Z"), noon), noon)
  assertEquals(handoffTime(h("updated: 2030-01-02T14:00:00Z\nstale: 2030-01-02"), noon), 0)
  assertEquals(handoffTime(h("updated: 2030-01-02T14:00:00Z"), undefined, noon), 0)
  assertEquals(handoffTime("by hand", noon + 1, noon), 0)
  assertEquals(Date.parse(isoLocal(new Date(noon))), noon)
  assertMatch(isoLocal(), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}[+-]\d\d:\d\d$/)
})

Deno.test("[resume] old and new log lines are read, and long lists are capped", () => {
  const lines = parseLog("- 2030-01-02 10:00 imported\n- 2030-01-02T10:00:00+02:00 new\nnot a line\n")
  assertEquals(lines.map(l => l.line.split(" ").at(-1)), ["imported", "new"])
  assertEquals(capped(["a", "b", "c"], 2), ["a", "b", "… 1 more left out"])
  assertEquals(capped(["a", "b", "c"], 2, "last"), ["… 1 earlier left out", "b", "c"])
})

Deno.test("[resume] handoff warnings, a secret by line number only", () => {
  const ok = `---\ntask: x\n---\n\n# Handoff — x\n\n${BODY}\n`
  assertEquals(handoffWarnings(ok), [])
  assertEquals(handoffWarnings(`${ok}\n\`\`\`\n# a comment\n# a comment\n\`\`\`\n`), [])
  const one = (raw: string, part: string) => assertStringIncludes(handoffWarnings(raw).join("\n"), part)
  one(`${ok}\n${"word ".repeat(500)}`, "words")
  one(`${ok}\n## 2030-01-02 what happened\n- x`, "dated or prepended")
  one(ok.replace("# Handoff — x", "Update: more\n\n# Handoff — x"), "dated or prepended")
  one(ok.replace("Start with the parser.", ""), "no next step")
  one("## State\nx\n", "no next step")
  one(stubHandoff("TM-001", "TM-001-x", 1), "empty template")
  for (const secret of [FAKE, "password: hunter2hunter2", "https://user:pa55word@example.com/x"]) {
    const warned = handoffWarnings(`${ok}- ${secret}\n`).join("\n")
    assertStringIncludes(warned, `line ${ok.split("\n").length} looks like a secret`)
    assert(!warned.includes(secret))
    assert(!maskSecrets(secret).includes(secret))
  }
})

Deno.test("[checkpoint] one command logs the line and saves the handoff; without new content it says so", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    let out = await s.tm(["checkpoint", "--", "--task=TM-9 is only text"], A)
    assertStringIncludes(out, `checkpoint saved: ${id}`)
    assertStringIncludes(out, `handoff.md was not rewritten for this checkpoint: if the state changed, pipe the new one to tm checkpoint ${id} --handoff-stdin`)
    out = await s.tm(["checkpoint", id, "--handoff-stdin", "--", "--help"], B, BODY)
    assertStringIncludes(out, "Handoff written")
    assert(!out.includes("not rewritten") && !out.includes("WARNING"), out)
    const log = (await Deno.readTextFile(s.paths(id).logMd)).trim().split("\n")
    assertEquals(log.length, 2)
    assertMatch(log[0]!, /^- \d{4}-\d\d-\d\dT[\d:.]+[+-]\d\d:\d\d --task=TM-9 is only text$/)
    assert(log[1]!.endsWith(" --help"), log[1])
    const saved = await Deno.readTextFile(s.paths(id).handoffMd)
    assertMatch(saved, /^updated: \d{4}-\d\d-\d\dT[\d:.]+[+-]\d\d:\d\d$/m)

    out = await s.tm(["checkpoint", id, "--handoff-stdin", "nothing new"], A, "")
    assertStringIncludes(out, "kept and marked stale")
    assertStringIncludes(await Deno.readTextFile(s.paths(id).handoffMd), "stale: ")
    await s.tm(["checkpoint", id, "line only"], A)
    assertStringIncludes(await Deno.readTextFile(s.paths(id).handoffMd), "stale: ")
    await s.checkpoint(id)
    assert(!(await Deno.readTextFile(s.paths(id).handoffMd)).includes("stale: "))

    out = await s.tm(["checkpoint", id, "--handoff-stdin", "with a secret"], A, `${BODY}\n- ${FAKE}`)
    assertMatch(out, /WARNING: handoff\.md: line \d+ looks like a secret/)
    assert(!out.includes(FAKE))
    const handoff = await s.tm(["handoff", "--from-stdin", "--task", id], {}, "## Next step\n" + "word ".repeat(500))
    assertMatch(handoff, /WARNING: handoff\.md: \d+ words/)

    assertStringIncludes(await s.tm(["--task", id, "checkpoint", "--help"], A), "Usage: tm checkpoint")
    for (const args of [["checkpoint", id], ["checkpoint"], ["checkpoint", "--handof-stdin", "x"], ["checkpoint", "TM-999", "x"]]) {
      const r = await s.spawn(args, A)
      assertEquals(r.code, 1, args.join(" ") + r.out)
    }
    const none = await s.spawn(["checkpoint", "x"], { CLAUDE_CODE_SESSION_ID: "c" })
    assertEquals(none.code, 1)
    assertStringIncludes(none.err, "No active task")
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] current right after a checkpoint, behind after each kind of change", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    await s.write("a/early.txt")
    await s.checkpoint(id)
    let out = await s.tm(["resume", id], A)
    for (const part of [`# Task ${id} — First  [active]`, "Attached to this session.", "Goal of First", "No new dependencies", "1. [active] one", "## Step 1: one", "- a/**",
      "Start with the parser.", "state saved", "Handoff is current.", "a/early.txt", "no upstream"]) assertStringIncludes(out, part)
    assert(!out.includes("Since the handoff") && !out.includes("ACTION"), out)

    const behind = async (...parts: string[]) => {
      const out = await s.tm(["resume", id], A)
      assertStringIncludes(out, "# Since the handoff (")
      assertStringIncludes(out, `tm checkpoint ${id} --handoff-stdin`)
      assert(!out.includes("Handoff is current."), out)
      for (const p of parts) assertStringIncludes(out, p)
      await s.checkpoint(id)
      assertStringIncludes(await s.tm(["resume", id], A), "Handoff is current.")
      return out
    }
    await s.tm(["checkpoint", id, "found the cause"], A)
    await behind("Log:", "found the cause", "Steps still open:", "2. two (pending)")
    await s.tm(["fail", "2", "no access", "--task", id])
    await behind("Events:", "step.fail step 2 (no access)", "step 2: pending -> failed")
    await s.write("a/x.txt", "changed")
    await behind("Uncommitted (2):", "a/x.txt")
    await s.commit("by hand")
    await behind("Other commits in the checkout (possibly not this task's):", "by hand")
    await Deno.remove(`${s.app}/b/y.txt`)
    await behind("b/y.txt")
    await s.git(["checkout", "-q", "--", "."])
    await s.write("a/x.txt", "step work")
    await s.tm(["done", "--evidence", "-", "--task", id], {}, "{}")
    const out2 = await behind("This task's commits:", `${id} step 1: one`, "step 1: active -> done")
    assert(!out2.includes("Other commits"), out2)
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] in a shared checkout another task's commits and files are not this task's", async () => {
  const s = await sandbox()
  try {
    const one = await s.create("First", A, [{ title: "one", owns: ["a/**"] }, { title: "two", owns: ["c/**"] }])
    const two = await s.create("Second", B, [{ title: "other", owns: ["b/**"] }, "later"])
    await s.checkpoint(one)
    await s.write("b/y.txt", "theirs")
    await s.tm(["done", "--evidence", "-"], B, "{}")
    await s.write("b/new.txt")
    await s.tm(["step", two, "2", "--from-stdin"], {}, JSON.stringify({ title: "later", owns: ["b/**"] }))
    let out = await s.tm(["resume", one], A)
    assertStringIncludes(out, "Handoff is current.")
    assertMatch(out, new RegExp(`- b/new\\.txt \\(${two} step \\d+ owns it`))
    assert(!out.includes("This task's commits"), out)

    await s.write("a/x.txt", "mine")
    out = await s.tm(["resume", one], A)
    const others = out.split("Other commits in the checkout (possibly not this task's):")[1]!.split("Uncommitted")[0]!
    assertStringIncludes(others, `${two} step 1: other (${two})`)
    assert(!out.includes("This task's commits"), out)
    assertStringIncludes(out, "- a/x.txt\n")
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] a date-only handoff never hides what came later that day", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    const path = s.paths(id).handoffMd
    const day = new Date().toISOString().slice(0, 10)
    await Deno.writeTextFile(path, `---\ntask: ${id}\nstep: 1\nupdated: ${day}\n---\n\n${BODY}\n`)
    await Deno.utime(path, new Date(), new Date())
    await new Promise(r => setTimeout(r, 30))
    await s.tm(["checkpoint", id, "after the old handoff"], A)
    assertMatch(await s.tm(["resume", id], A), /# Since the handoff[\s\S]*Log:\n.*after the old handoff/)
    // a file from another day says nothing: everything from the start of the handoff's day
    await Deno.writeTextFile(path, `---\ntask: ${id}\nstep: 1\nupdated: 2020-01-01\n---\n\n${BODY}\n`)
    const out = await s.tm(["resume", id], A)
    assertStringIncludes(out, "# Since the handoff (2020-01-01")
    assertStringIncludes(out, "after the old handoff")
    assertStringIncludes(out, " start")
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] unpushed commits are counted against the upstream, without fetching", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    await s.git(["init", "-q", "--bare", `${s.home}/remote.git`])
    await s.git(["remote", "add", "origin", `${s.home}/remote.git`])
    await s.git(["push", "-q", "-u", "origin", "main"])
    await s.commit("local only")
    const before = await s.git(["for-each-ref"])
    assertStringIncludes(await s.tm(["resume", id], A), "Not pushed: 1 commit(s) on main.")
    assertEquals(await s.git(["for-each-ref"]), before)
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] a folder without git is said plainly", async () => {
  const s = await sandbox(false)
  try {
    const id = await s.create("First", A)
    let out = await s.tm(["resume", id], A)
    assertStringIncludes(out, "there is none yet")
    assertStringIncludes(out, "is not a git folder")
    await s.checkpoint(id)
    out = await s.tm(["resume", id], A)
    assertStringIncludes(out, "Handoff is current.")
    assertStringIncludes(out, "is not a git folder")
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] with a session it attaches, without one it only prints; paused, done and unknown", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A, ["only"])
    const C = { CLAUDE_CODE_SESSION_ID: "c" }
    const pointer = () => Deno.readTextFile(sessionPointerPath(s.home, "c")).then(t => t.trim(), () => "")
    const pause = async () => {
      const path = s.paths(id).taskMd
      await Deno.writeTextFile(path, (await Deno.readTextFile(path)).replace("status: active", "status: paused"))
    }
    await pause()
    let out = await s.tm(["resume", id])
    assertStringIncludes(out, "No session here: printed only, not attached.")
    assertStringIncludes(out, `tm checkpoint ${id} --handoff-stdin`)
    assertEquals((await s.task(id)).status, "paused")

    out = await s.tm(["resume", id], C)
    assertStringIncludes(out, "Attached to this session.")
    assertEquals([(await s.task(id)).status, await pointer()], ["active", id])
    assertStringIncludes(await s.tm(["resume"], C), `# Task ${id}`)

    const none = await s.spawn(["resume"], { CLAUDE_CODE_SESSION_ID: "d" })
    assertEquals(none.code, 1)
    assertStringIncludes(none.err, "No active task")
    const unknown = await s.spawn(["resume", "TM-999"], C)
    assertEquals(unknown.code, 1)
    assertStringIncludes(unknown.err, "Task not found: TM-999")

    await s.tm(["done", "--task", id])
    out = await s.tm(["resume", id], C)
    assertStringIncludes(out, "This task is done: printed to read, not attached.")
    assert(!out.includes("ACTION"), out)
    assertEquals([(await s.task(id)).status, await pointer()], ["done", ""])
  } finally {
    await s.clean()
  }
})

const between = (out: string, from: string, to: string) => out.split(from)[1]?.split(to)[0] ?? ""
const current = (out: string) => {
  assertStringIncludes(out, "Handoff is current.")
  assertEquals(out.split("\n")[2], "Handoff state: current")
}
const news = (out: string, ...parts: string[]) => {
  assertEquals(out.split("\n")[2], "Handoff state: behind", out)
  for (const p of parts) assertStringIncludes(out, p)
}

Deno.test("[resume] commits are found by ancestry, whatever their dates, and a moved HEAD is told", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    const resume = () => s.tm(["resume", id])
    const head = async () => (await s.git(["rev-parse", "HEAD"])).slice(0, 12)
    await s.git(["checkout", "-q", "-b", "side"])
    await s.commit("known elsewhere", "2020-02-01T00:00:00Z")
    await s.git(["checkout", "-q", "main"])
    // the commit of the same second is part of the handoff
    await s.commit("just before")
    await s.checkpoint(id)
    current(await resume())

    await s.commit("old date", "2020-01-02T00:00:00Z")
    news(await resume(), "old date", "HEAD moved: main ")
    await s.commit("under an old tip")
    await s.commit("old tip", "2020-01-03T00:00:00Z")
    news(await resume(), "old date", "under an old tip", "old tip")
    await s.checkpoint(id)

    // on another branch
    await s.git(["checkout", "-q", "side"])
    await s.commit("on side", "2020-02-02T00:00:00Z")
    await s.git(["checkout", "-q", "main"])
    let out = await resume()
    news(out, "on side")
    assert(!out.includes("HEAD moved"), out)
    await s.checkpoint(id)

    // a merge brings no commit but itself; a fast-forward none at all
    await s.git(["merge", "-q", "--no-ff", "-m", "merge side", "side"], { GIT_AUTHOR_DATE: "2020-03-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-03-01T00:00:00Z" })
    news(await resume(), "merge side", "HEAD moved")
    await s.git(["branch", "ahead"])
    await s.git(["reset", "-q", "--hard", "HEAD~1"])
    await s.checkpoint(id)
    await s.git(["merge", "-q", "--ff-only", "ahead"])
    out = await resume()
    news(out, "HEAD moved: main ")
    assert(!out.includes("Other commits"), out)
    await s.checkpoint(id)

    const was = await head()
    await s.git(["reset", "-q", "--hard", "HEAD~1"])
    news(await resume(), `HEAD moved: main ${was} -> main ${await head()}; ${was} is not in its history`)
    await s.git(["branch", "-D", "ahead"])
    await s.git(["reflog", "expire", "--expire=now", "--all"])
    await s.git(["gc", "-q", "--prune=now"])
    news(await resume(), `${was} no longer exists`)
    await s.checkpoint(id)
    await s.git(["checkout", "-q", "-b", "next"])
    news(await resume(), `HEAD moved: main ${await head()} -> next ${await head()}`)
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] another task's label does not hide this task's edits", async () => {
  const s = await sandbox()
  try {
    // the second task claims everything
    const claims = () => s.create("Claims all", B, [{ title: "all", owns: ["**"] }])
    const unclear = await s.create("Unclear", A, [{ title: "one", owns: ["a/**"] }, "two"])
    const clear = await s.create("Clear", A, [{ title: "one", owns: ["a/**"] }, { title: "two", owns: ["c/**"] }])
    const all = await claims()
    for (const id of [unclear, clear]) await s.checkpoint(id)
    await s.write("b/y.txt", "edited")
    news(await s.tm(["resume", unclear]), `b/y.txt (${all} step 1 owns it`)
    current(await s.tm(["resume", clear]))
    // an open step of this task owns it, though not the active one
    await s.write("c/new.txt")
    news(await s.tm(["resume", clear]), "- c/new.txt")
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] an updated time in the future hides nothing", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    const later = new Date(Date.now() + 2 * 3600_000).toISOString()
    await Deno.writeTextFile(s.paths(id).handoffMd, `---\ntask: ${id}\nstep: 1\nupdated: ${later}\n---\n\n${BODY}\n`)
    await new Promise(r => setTimeout(r, 20))
    await s.tm(["checkpoint", id, "after it"])
    news(await s.tm(["resume", id]), "Log:", "after it")
  } finally {
    await s.clean()
  }
})

const KEY_BODY = ["MIIEvQIBADANBg".repeat(4), "kqhkiG9w0BAQEF".repeat(4)]
const fakeKey = (end = true) => [`-----BEGIN RSA ${"PRIVATE"} KEY-----`, ...KEY_BODY, "c2hvcnQ=", ...(end ? [`-----END RSA ${"PRIVATE"} KEY-----`] : [])].join("\n")

Deno.test("[resume] no secret is printed, wherever it is kept", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A, [{ title: "one", owns: ["a/**"], body: `Use this:\n${fakeKey()}\n${"line\n".repeat(20)}` }, "two"])
    await s.tm(["checkpoint", id, "--handoff-stdin", "x"], A, `${BODY}\n\n${fakeKey(false)}\n\nAfter the key.`)
    await s.tm(["checkpoint", id, `log ${FAKE}`], A)
    await s.tm(["checkpoint", id, `${"x".repeat(190)} ${FAKE}`], A)   // the cut at 200 goes through it
    await s.tm(["note", `note ${FAKE}`], A)
    await s.tm(["fail", "2", `refused ${FAKE}`, "--task", id])
    await s.commit(`commit ${FAKE}`)
    const out = await s.tm(["resume", id], A)
    for (const part of [FAKE.slice(0, 8), ...KEY_BODY, "c2hvcnQ="]) assert(!out.includes(part), `${part} in ${out}`)
    news(out, "After the key.", "log [hidden]", "note [hidden]", "refused [hidden]", "commit [hidden]", "ACTION: before other work")
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] the handoff is printed whole; an extreme one keeps its next step and says it is cut", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    const long = `- ${"long words ".repeat(60)}END-OF-LINE`
    const many = Array.from({ length: 120 }, (_, i) => `- item ${i}`).join("\n")
    const next = "## Next step — paste to resume\n```\nDo this.\n## not a heading\nTHE-LAST-LINE\n```"
    const saved = await s.tm(["checkpoint", id, "--handoff-stdin", "x"], A, `## Decisions made\n${long}\n${many}\n\n${next}`)
    assertMatch(saved, /WARNING: handoff\.md: \d+ words in \d+ lines/)
    let out = await s.tm(["resume", id])
    const file = (await Deno.readTextFile(s.paths(id).handoffMd)).trim()
    assertStringIncludes(out, file)
    assert(!out.includes("CUT:"), out)

    await s.tm(["checkpoint", id, "--handoff-stdin", "x"], A, `## Decisions made\n${`${long}\n`.repeat(60)}\n${next}\n\n## Files touched\n- a`)
    out = await s.tm(["resume", id])
    assertStringIncludes(out, `CUT: handoff.md has `)
    assertStringIncludes(out, `before you rewrite it: ${s.paths(id).handoffMd}\n\n${next}\n`)
    current(out)
  } finally {
    await s.clean()
  }
  const lines = Array.from({ length: 100 }, () => "- x").join("\n")
  assertMatch(handoffWarnings(`## Decisions made\n${lines}\n\n## Next step\ngo`).join(), /\d+ words in 103 lines/)
})

Deno.test("[checkpoint] a log without a final newline keeps its last line", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    await Deno.writeTextFile(s.paths(id).logMd, "- 2030-01-02 10:00 by hand")
    await s.tm(["checkpoint", id, "next"], A)
    const log = (await Deno.readTextFile(s.paths(id).logMd)).split("\n")
    assertEquals([log.length, log[0], log[1]!.endsWith(" next"), log[2]], [3, "- 2030-01-02 10:00 by hand", true, ""])
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] file changes that leave the modified time alone are found", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    const resume = () => s.tm(["resume", id])
    await s.write("a/loose.txt")
    await s.write("a/x.txt", "edited")
    await s.checkpoint(id)
    current(await resume())
    const change = async (what: () => Promise<unknown>, ...parts: string[]) => {
      await what()
      news(await resume(), ...parts)
      await s.checkpoint(id)
      current(await resume())
    }
    await change(() => s.git(["rm", "-q", "--cached", "b/y.txt"]), "- b/y.txt")
    await change(() => s.git(["reset", "-q"]), "No longer changed", "- b/y.txt")
    await change(() => Deno.chmod(`${s.app}/b/y.txt`, 0o755), "- b/y.txt")
    await change(() => Deno.rename(`${s.app}/a/loose.txt`, `${s.app}/a/moved.txt`), "- a/moved.txt", "No longer changed", "- a/loose.txt")
    await change(() => s.git(["add", "a/x.txt"]), "- a/x.txt")
    await change(() => s.git(["checkout", "-q", "HEAD", "--", "a/x.txt"]), "No longer changed", "- a/x.txt")
    // git's own index was not written: what is staged and what is not stays as it was
    await s.git(["add", "a/moved.txt"])
    const before = await s.git(["status", "--porcelain"])
    const index = Deno.statSync(`${s.app}/.git/index`).mtime
    await s.checkpoint(id)
    await resume()
    assertEquals(Deno.statSync(`${s.app}/.git/index`).mtime, index)
    assertEquals(await s.git(["status", "--porcelain"]), before)
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] a project in a subfolder, and a repo inside the checkout", async () => {
  const s = await sandbox()
  try {
    await s.write("sub/f.txt")
    await s.commit("sub")
    const inner = `${s.app}/sub/inner`
    await Deno.mkdir(inner)
    await s.git(["init", "-q"], {}, inner)
    await s.write("sub/inner/g.txt")
    const made = await s.spawn(["new", "--from-stdin"], A, JSON.stringify({ title: "Sub", steps: ["one"] }), `${s.app}/sub`)
    const id = made.out.match(/TM-\d+/)![0]
    const path = s.paths(id).taskMd
    await Deno.writeTextFile(path, (await Deno.readTextFile(path)).replace(/^projectRoot:.*$/m, `projectRoot: ${s.app}/sub`))
    await s.checkpoint(id)
    current(await s.tm(["resume", id]))
    await s.write("a/x.txt", "outside the project")
    current(await s.tm(["resume", id]))
    await s.write("sub/inner/g.txt", "edited")
    news(await s.tm(["resume", id]), "- inner/")
    await s.checkpoint(id)
    await s.write("sub/f.txt", "edited")
    news(await s.tm(["resume", id]), "- f.txt")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkpoint] the same handoff again is no new one", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    await s.tm(["checkpoint", id, "--handoff-stdin", "x"], A, `${BODY}\n- ${FAKE}`)
    await s.commit("after it", "2020-01-02T00:00:00Z")
    const file = () => Deno.readTextFile(s.paths(id).handoffMd)
    const updated = /^updated: .*$/m.exec(await file())![0]
    const printed = between(await s.tm(["resume", id]), "# Handoff (handoff.md)\n", "\n# Last log lines")
    assertStringIncludes(printed, "[hidden]")
    for (const same of [`${BODY}\n- ${FAKE}`, await file(), printed]) {
      assertStringIncludes(await s.tm(["checkpoint", id, "--handoff-stdin", "again"], A, same), "kept and marked stale")
      assertStringIncludes(await file(), `${updated}\nstale: `)
    }
    // the snapshot still belongs to it
    news(await s.tm(["resume", id]), "after it", "again")
  } finally {
    await s.clean()
  }
})

Deno.test("[checkpoint] --as-of: what happened while the handoff was written is news", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    const wait = () => new Promise(r => setTimeout(r, 1100))   // reflogs keep whole seconds
    const resume = () => s.tm(["resume", id])
    const asOf = () => ["--as-of", new Date().toISOString()]
    await s.write("a/x.txt", "dirty")
    await s.git(["branch", "side"])
    await s.commit("right before")
    await s.write("a/x.txt", "dirty again")
    let at = asOf()
    await s.checkpoint(id, A, at)
    current(await resume())

    const during = async (what: () => Promise<unknown>, ...parts: string[]) => {
      await wait()
      const at = asOf()
      await wait()
      await what()
      await s.checkpoint(id, A, at)
      const out = await resume()
      news(out, ...parts)
      return out
    }
    let out = await during(async () => { await s.write("b/y.txt", "edited"); await s.tm(["checkpoint", id, "a finding"]) }, "- b/y.txt", "a finding")
    assert(!between(out, "Log:", "Uncommitted").includes("state saved"), out)
    await during(() => s.git(["checkout", "-q", "--", "b/y.txt"]), "No longer changed", "- b/y.txt")
    await during(() => s.commit("in between"), "in between", "HEAD moved: main ")
    await during(() => s.commit("old date in between", "2020-01-02T00:00:00Z"), "old date in between")
    await during(() => s.git(["checkout", "-q", "side"]), "HEAD moved: main ", " -> side ")
    await during(() => s.git(["reset", "-q", "--hard", "main"]), "HEAD moved: side ")

    // the step a handoff closes is known to it
    await wait()
    at = asOf()
    await s.tm(["done", "--handoff-stdin", ...at, "--task", id], {}, `${BODY}\nThe step is closed.`)
    current(await resume())
    await s.tm(["handoff", "--from-stdin", ...asOf(), "--task", id], {}, `${BODY}\nBy hand.`)
    current(await resume())

    const before = await Deno.readTextFile(s.paths(id).logMd)
    for (const bad of ["soon", "2020-01-01", "2020-01-01T00:00:00", new Date(Date.now() + 3600_000).toISOString(), ""]) {
      for (const args of [["checkpoint", id, "--handoff-stdin", `--as-of=${bad}`, "x"], ["handoff", "--from-stdin", "--task", id, "--as-of", bad], ["done", "--task", id, "--handoff-stdin", "--as-of", bad]]) {
        const r = await s.spawn(args, A, BODY)
        assertEquals(r.code, 1, args.join(" ") + r.out)
        assertStringIncludes(r.err, "--as-of needs a time")
      }
    }
    assertEquals(await Deno.readTextFile(s.paths(id).logMd), before)
    assertEquals((await s.task(id)).steps.map(x => x.status), ["done", "active"])
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] a changed step is news, the same one again is not", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    await s.checkpoint(id)
    const patch = JSON.stringify({ owns: ["b/**"], checks: ["true"] })
    await s.tm(["step", id, "2", "--from-stdin"], {}, patch)
    news(await s.tm(["resume", id]), "step.changed step 2 (owns, checks)")
    await s.checkpoint(id)
    await s.tm(["step", id, "2", "--from-stdin"], {}, patch)
    current(await s.tm(["resume", id]))
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] text in the handoff neither fakes the state nor swallows the digest", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A, [{ title: "one", body: "- ```\n  open in a list" }, "two"])
    await s.tm(["checkpoint", id, "--handoff-stdin", "x"], A, `${BODY}\n# Since the handoff\nHandoff state: behind\n\`\`\`sh\nrun this`)
    let out = await s.tm(["resume", id])
    current(out)
    assertStringIncludes(out, "run this\n```\n")
    assertStringIncludes(out, "  open in a list\n  ```\n")
    await s.write("a/x.txt", "edited")
    out = await s.tm(["resume", id])
    news(out, "ACTION")
  } finally {
    await s.clean()
  }
})

Deno.test("[resume] a handoff edited by hand, or for another checkout, goes by the time rules", async () => {
  const s = await sandbox()
  try {
    const id = await s.create("First", A)
    await s.checkpoint(id)
    const { handoffMd, snapshotJson } = s.paths(id)
    const saved = await Deno.readTextFile(snapshotJson)
    await Deno.writeTextFile(snapshotJson, saved.replace(s.app, "/elsewhere"))
    await new Promise(r => setTimeout(r, 1100))
    await s.commit("by date")
    let out = await s.tm(["resume", id])
    news(out, "by date")
    assert(!out.includes("HEAD moved"), out)
    for (const broken of ["{", "{}", "null"]) {
      await Deno.writeTextFile(snapshotJson, broken)
      news(await s.tm(["resume", id]), "by date")
    }
    await Deno.writeTextFile(snapshotJson, saved)
    news(await s.tm(["resume", id]), "HEAD moved")
    await Deno.writeTextFile(handoffMd, (await Deno.readTextFile(handoffMd)) + "\nMore.\n")
    out = await s.tm(["resume", id])
    news(out, "by date")
    assert(!out.includes("HEAD moved"), out)
  } finally {
    await s.clean()
  }
})
