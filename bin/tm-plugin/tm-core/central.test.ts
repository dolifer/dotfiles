// tm-core/central.test.ts — the one store: parallel writers, the lock, tm import, and where checks run
// Run: deno test --allow-all bin/tm-plugin/tm-core/central.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { parseIndex, parseTask, storePaths, taskPaths } from "./store.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

const cli = new URL("../../tm.ts", import.meta.url).pathname
const disk = new URL("./disk.ts", import.meta.url).href

async function sandbox() {
  const home = await Deno.realPath(await Deno.makeTempDir({ prefix: "tm-central-" }))
  const env = { HOME: home, CLAUDE_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", TM_ROLE: "", TM_HOOK_TASK: "" }
  const spawn = async (cwd: string, args: string[], input = "", extra: Record<string, string> = {}) => {
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", "--no-lock", cli, ...args], cwd, env: { ...env, ...extra }, stdin: "piped", stdout: "piped", stderr: "piped",
    }).spawn()
    const w = child.stdin.getWriter()
    await w.write(new TextEncoder().encode(input))
    await w.close()
    const { code, stdout, stderr } = await child.output()
    return { code, out: new TextDecoder().decode(stdout), err: new TextDecoder().decode(stderr) }
  }
  const tm = async (cwd: string, args: string[], input = "", extra: Record<string, string> = {}) => {
    const r = await spawn(cwd, args, input, extra)
    assertEquals(r.code, 0, `tm ${args.join(" ")}: ${r.out}${r.err}`)
    return r.out
  }
  const repo = async (name: string) => {
    await Deno.mkdir(`${home}/code/${name}/.git`, { recursive: true })
    return `${home}/code/${name}`
  }
  const create = (cwd: string, title: string, steps: unknown[] = ["one"]) => tm(cwd, ["new", "--from-stdin"], JSON.stringify({ title, steps }))
  const index = async () => parseIndex(await Deno.readTextFile(storePaths(home).indexJson))!.tasks
  const git = async (...args: string[]) =>
    new TextDecoder().decode((await new Deno.Command("git", { args: ["-C", storePaths(home).root, ...args] }).output()).stdout).trim()
  return { home, spawn, tm, repo, create, index, git, clean: () => Deno.remove(home, { recursive: true }) }
}

Deno.test("[central] parallel tm new processes never lose or repeat an id", async () => {
  const s = await sandbox()
  try {
    const repos = [await s.repo("app"), await s.repo("lib")]
    await Promise.all(Array.from({ length: 8 }, (_, i) => s.create(repos[i % 2]!, `Task ${i}`)))
    const tasks = await s.index()
    assertEquals(tasks.map(t => t.id).sort(), Array.from({ length: 8 }, (_, i) => `TM-00${i + 1}`))
    assertEquals(new Set(tasks.map(t => t.title)).size, 8)
    for (const t of tasks) assertEquals(parseTask(await Deno.readTextFile(taskPaths(s.home, t.slug).taskMd))!.id, t.id)
    assertEquals((await s.git("log", "--format=%an <%ae> %s")).split("\n").sort(), tasks.map(t => `tm <tm@localhost> tm new ${t.id}`).sort())
    assertEquals(await s.git("status", "--porcelain"), "")
    assertEquals(await s.git("remote"), "")
  } finally {
    await s.clean()
  }
})

Deno.test("[central] a killed lock holder does not block, a live one does", async () => {
  const s = await sandbox()
  try {
    const code = `import { withLock } from "${disk}"; await withLock(${JSON.stringify(s.home)}, async () => { console.log("held"); await new Promise(r => setTimeout(r, 60000)) })`
    const file = `${s.home}/hold.ts`
    await Deno.writeTextFile(file, code)
    const holder = new Deno.Command(Deno.execPath(), { args: ["run", "--allow-all", "--no-lock", file], stdout: "piped" }).spawn()
    const reader = holder.stdout.getReader()
    await reader.read()

    const app = await s.repo("app")
    let done = false
    const waiting = s.create(app, "Waits").then(() => { done = true })
    await new Promise(r => setTimeout(r, 1500))
    assertEquals(done, false, "the holder is alive")
    holder.kill("SIGKILL")
    await waiting
    await reader.cancel()
    await holder.status
    assertEquals((await s.index()).map(t => t.id), ["TM-001"])
  } finally {
    await s.clean()
  }
})

Deno.test("[central] a git failure warns and keeps the write", async () => {
  const s = await sandbox()
  try {
    const app = await s.repo("app")
    await Deno.mkdir(storePaths(s.home).root, { recursive: true })
    await Deno.writeTextFile(`${storePaths(s.home).root}/.git`, "not a repository")
    const r = await s.spawn(app, ["new", "--from-stdin"], JSON.stringify({ title: "Kept", steps: ["one"] }))
    assertEquals(r.code, 0, r.err)
    assertStringIncludes(r.err, "not committed")
    assertEquals((await s.index()).map(t => t.title), ["Kept"])
  } finally {
    await s.clean()
  }
})

Deno.test("[central] checks run in the task's project, also when called from another folder", async () => {
  const s = await sandbox()
  try {
    const app = await s.repo("app"), lib = await s.repo("lib")
    await s.create(app, "Check here", [{ title: "one", checks: ["pwd > ran-in.txt"] }])
    const session = { CLAUDE_CODE_SESSION_ID: "a" }
    await s.tm(lib, ["attach", "TM-001"], "", session)
    await s.tm(lib, ["done", "--evidence", "-"], "{}", session)
    assertEquals((await Deno.readTextFile(`${app}/ran-in.txt`)).trim(), app)
    assertEquals(await Deno.stat(`${lib}/ran-in.txt`).then(() => true, () => false), false)
    assertStringIncludes(await s.tm(s.home, ["show", "TM-001"]), "Check here")
    assertEquals(await Deno.stat(`${app}/.claude`).then(() => true, () => false), false, "nothing is written into the project")
  } finally {
    await s.clean()
  }
})

// An old per-folder store, as tm wrote it before
async function oldStore(folder: string, id: string, title: string) {
  const slug = `${id}-${title.toLowerCase().replace(/ /g, "-")}`
  const dir = `${folder}/.claude/tasks/${slug}`
  await Deno.mkdir(`${dir}/context`, { recursive: true })
  await Deno.writeTextFile(`${dir}/task.md`, `---\nid: ${id}\nslug: ${slug}\ntitle: ${title}\nstatus: active\nproject: old\nprojectRoot: ${folder}\ncreated: 2026-01-01\nactive_step: 1\ngh_issue: \n---\n\n# ${id} — ${title}\n\n## Steps\n- [>] 1. one\n\n## Notes\nkeep me\n`)
  await Deno.writeTextFile(`${dir}/handoff.md`, `---\ntask: ${id}\nstep: 1\n---\n\nRead: .claude/tasks/${slug}/task.md\n`)
  await Deno.writeTextFile(`${dir}/context/2026-01-01.md`, "- a note\n")
  await Deno.writeFile(`${dir}/context/shot.png`, new Uint8Array([0, 255, 1]))
  await Deno.writeTextFile(`${dir}/orca.json`, `{"runId":"run_1","steps":{}}`)
  await Deno.writeTextFile(`${folder}/.claude/tasks/index.json`, JSON.stringify({
    version: 1, project: "old", projectRoot: folder,
    tasks: [{ id, slug, title, status: "active", activeStep: 1, totalSteps: 1, created: "2026-01-01", projectRoot: folder }],
  }))
  return { dir, slug }
}

Deno.test("[central] tm import keeps a renumbered task in one folder and names what it leaves behind", async () => {
  const s = await sandbox()
  try {
    const app = await s.repo("app")
    await s.create(app, "Already here")
    const tasks = `${app}/.claude/tasks`
    for (const dir of ["my-task", "handoffs", "TM-009-notask"]) await Deno.mkdir(`${tasks}/${dir}`, { recursive: true })
    await Deno.writeTextFile(`${tasks}/TM-009-notask/handoff.md`, "text\n")
    await Deno.writeTextFile(`${tasks}/my-task/task.md`, `---\nid: TM-001\nslug: my-task\ntitle: Mine\nstatus: active\nproject: app\nprojectRoot: ${app}\ncreated: 2026-01-01\n---\n\n## Steps\n\n- [>] 1. One\n`)
    const out = await s.tm(app, ["import"])
    assertStringIncludes(out, `not copied: ${tasks}/handoffs`)
    assertStringIncludes(out, `not copied: ${tasks}/TM-009-notask`)
    await s.tm(app, ["note", "hello"], "", { TM_HOOK_TASK: "TM-002" })
    const folders = Array.from(Deno.readDirSync(storePaths(s.home).tasks)).filter(e => e.isDirectory).map(e => e.name).sort()
    assertEquals(folders, ["TM-001-already-here", "TM-002-my-task"])
  } finally {
    await s.clean()
  }
})

Deno.test("[central] a relative project is the folder itself, and tm done <n> closes that step", async () => {
  const s = await sandbox()
  try {
    const app = await s.repo("app")
    const session = { CLAUDE_CODE_SESSION_ID: "a" }
    await s.tm(app, ["new", "--from-stdin"], JSON.stringify({ title: "Rel", project: ".", steps: ["one", "two"] }), session)
    assertEquals((await s.index())[0]!.projectRoot, app)
    await s.tm(app, ["done", "2"], "", session)
    const task = parseTask(await Deno.readTextFile(taskPaths(s.home, (await s.index())[0]!.slug).taskMd))!
    assertEquals(task.steps.map(x => x.status), ["active", "done"])
  } finally {
    await s.clean()
  }
})

Deno.test("[central] tm worktree attaches the new worktree to its task", async () => {
  const s = await sandbox()
  try {
    const app = `${s.home}/code/app`
    await Deno.mkdir(app, { recursive: true })
    const git = (...a: string[]) => new Deno.Command("git", { args: ["-C", app, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a] }).output()
    await git("init", "-q"); await git("commit", "-q", "--allow-empty", "-m", "x")
    await s.create(app, "First")
    await s.tm(app, ["worktree", "TM-001"])
    await s.create(app, "Second")
    assertStringIncludes(await s.tm(`${app}-tm-001`, ["status"]), "TM-001")
  } finally {
    await s.clean()
  }
})

Deno.test("[central] tm import: dry run, a clashing id, everything carried, and a second run adds nothing", async () => {
  const s = await sandbox()
  try {
    const app = await s.repo("app"), lib = await s.repo("lib")
    await s.create(lib, "Already here")
    const old = await oldStore(app, "TM-001", "From app")
    const before = await Deno.readTextFile(`${old.dir}/task.md`)

    const commits = await s.git("rev-list", "--count", "HEAD")
    const dry = await s.tm(app, ["import", "--dry-run"])
    assertStringIncludes(dry, "TM-001 -> TM-002  From app  (id was taken: new id)")
    assertStringIncludes(dry, "Would import 1 task(s)")
    assertEquals((await s.index()).length, 1)
    assertEquals(Array.from(Deno.readDirSync(storePaths(s.home).tasks)).length, 2, "index and the one task")

    assertStringIncludes(await s.tm(s.home, ["import", app]), "Imported 1 task(s)")
    const slug = "TM-002-from-app"
    const paths = taskPaths(s.home, slug)
    const task = parseTask(await Deno.readTextFile(paths.taskMd))!
    assertEquals([task.id, task.slug, task.projectRoot, task.notes], ["TM-002", slug, app, "keep me"])
    const handoff = await Deno.readTextFile(paths.handoffMd)
    assertStringIncludes(handoff, "task: TM-002")
    assertStringIncludes(handoff, `Read: ~/.tm/tasks/${slug}/task.md`)
    assertEquals(await Deno.readTextFile(`${paths.contextDir}/2026-01-01.md`), "- a note\n")
    assertEquals(await Deno.readFile(`${paths.contextDir}/shot.png`), new Uint8Array([0, 255, 1]))
    assertStringIncludes(await Deno.readTextFile(`${paths.dir}/orca.json`), "run_1")
    assertEquals(await Deno.readTextFile(`${old.dir}/task.md`), before, "the original is untouched")
    assertEquals(Number(await s.git("rev-list", "--count", "HEAD")), Number(commits) + 1)

    // a later save keeps the record of where it came from
    await s.tm(app, ["done", "--evidence", "-"], "{}", { TM_HOOK_TASK: "TM-002" })
    const again = await s.tm(app, ["import"])
    assertStringIncludes(again, "already imported as TM-002")
    assertStringIncludes(again, "Imported 0 task(s)")
    assertEquals((await s.index()).map(t => t.id).sort(), ["TM-001", "TM-002"])
    assertStringIncludes(await s.create(app, "Next"), "TM-003")
    assert((await s.spawn(lib, ["import"])).code === 1, "no old folder there")
  } finally {
    await s.clean()
  }
})
