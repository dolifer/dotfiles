// tm-core/hooks.test.ts — the plugin's session hooks against the real CLI: worktree start, /clear, resume, release.
// The hooks run in a child with a stand-in for the engine: "claude-code" is mapped to a stub, $.process.run to tm.ts.
// Run: deno test --allow-all bin/tm-plugin/tm-core/hooks.test.ts

import { assert, assertEquals } from "jsr:@std/assert"

const at = (path: string) => new URL(path, import.meta.url).href

const STUB = `
export const atom = (key, value) => ({ key: key.key, value })
export const read = async ($, a) => $.state.has(a.key) ? $.state.get(a.key) : a.value
export const update = ($, a, fn) => $.state.set(a.key, fn($.state.has(a.key) ? $.state.get(a.key) : a.value))
`

// the engine and the CLI, shared by the scripts below
const ENGINE = `
import { register } from "${at("../hooks/register.tsx")}"
const HOME = Deno.env.get("HOME"), app = HOME + "/code/app", wt = app + "-tm-001", cli = new URL("${at("../../tm.ts")}").pathname

async function tm(args, cwd, env = {}, stdin = "") {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-all", "--no-lock", "--no-config", cli, ...args], cwd, stdin: "piped", stdout: "piped", stderr: "piped",
    env: { CLAUDE_CODE_SESSION_ID: "", CLAUDE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", TM_HOOK_TASK: "", TM_ROLE: "", ...env },
  }).spawn()
  const w = child.stdin.getWriter()
  await w.write(new TextEncoder().encode(stdin))
  await w.close()
  const r = await child.output()
  return { exitCode: r.code, stdout: new TextDecoder().decode(r.stdout), stderr: new TextDecoder().decode(r.stderr) }
}

const hooks = new Map()
register((event, a, b) => {
  const [filter, fn] = b ? [a.command ?? a.component, b] : ["", a]
  hooks.set(filter ? event + ":" + filter : event, fn)
  return { catch: () => {} }
}, {})

// one process of Claude Code: its own state, session id and folder
function engine(sid, cwd, turns = 0) {
  const $ = {
    sid, state: new Map(), toasts: [],
    vars: {}, env: { get: async k => $.vars[k] ?? (k.startsWith("ORCA_") || k.startsWith("CLAUDE") ? undefined : Deno.env.get(k)) },
    session: { cwd: async () => cwd, turns: async () => turns, usage: async () => ({ context: {} }) },
    process: {
      hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: $.sid }),
      run: async (argv, o) => { if (!o.cwd) throw new Error("init.cwd is a non-empty path"); return tm(argv.slice(1), o.cwd, o.env, o.stdin) },
    },
    fs: { read: p => Deno.readTextFile(p), stat: p => Deno.stat(p) },
    ui: { open: async () => {}, toast: async t => { $.toasts.push(t) } },
    model: { fork: async o => { $.asked.push(o.prompt); await $.during(); return $.reply } },
    ran: [], clock: { after: (_ms, fn) => { $.later = fn } },
    asked: [], during: async () => {}, reply: { isAnswered: false },
    command: { register: async () => {}, run: async c => { $.ran.push(c.command); if ($.refuse) throw new Error("busy") } },
  }
  return $
}
const fire = (name, $, e = {}) => hooks.get(name)($, e, async () => ({}))
const task = $ => $.state.get("activeTaskId") ?? ""
const command = (name, $, args) => fire("command.run:" + name, $, { args })
const pointers = () => Object.fromEntries(Array.from(Deno.readDirSync(HOME + "/.tm/sessions"), f => [f.name, Deno.readTextFileSync(HOME + "/.tm/sessions/" + f.name).trim()]))

`

const HARNESS = ENGINE + `
await Deno.mkdir(app + "/.git", { recursive: true })
await Deno.mkdir(wt)
await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title: "Hooked", steps: ["only"] }))
const index = HOME + "/.tm/tasks/index.json"
const idx = JSON.parse(await Deno.readTextFile(index))
idx.tasks[0].worktreePath = wt
await Deno.writeTextFile(index, JSON.stringify(idx))

const out = {}
const plain = engine("plain", app), resumed = engine("resumed", wt, 3), s1 = engine("s1", wt)
await fire("session.start", plain)
await fire("session.start", resumed)
await fire("session.start", s1)
out.start = [task(plain), task(resumed), task(s1), pointers()]

// the engine empties the plugin's state on /clear
s1.state.clear()
s1.sid = "s2"
await fire("classic.SessionStart", s1, { source: "clear", session_id: "s2" })
out.clear = [task(s1), pointers()]

await fire("classic.SessionStart", s1, { source: "resume", session_id: "plain" })
out.resumeOther = task(s1)
s1.sid = "s2"
await fire("classic.SessionStart", s1, { source: "resume", session_id: "s2" })
out.resumeBack = task(s1)

s1.sid = "s3"
s1.state.clear()
await fire("classic.SessionStart", s1, { source: "fork", session_id: "s3" })
out.noteAfter = (await fire("command.run:tm-note", s1, { args: "still works" })).text
out.fork = [task(s1), pointers()]
out.doctor = (await fire("command.run:tm-doctor", s1)).text
out.note = (await fire("command.run:tm-note", s1, { args: "--task=TM-9 is only text" })).text

await tm(["done", "--task", "TM-001"], app)
s1.toasts.length = 0
await fire("prompt.submit", s1)
out.finished = [task(s1), s1.toasts, pointers(), (await fire("command.run:tm-status", s1)).text]
console.log(JSON.stringify(out))
`

const ORCA = ENGINE + `
await Deno.mkdir(app + "/.git", { recursive: true })
for (const title of ["One", "Two"]) await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title, steps: ["only"] }))
// a new process per session, as Orca does; the chat's id is all they share
const start = async (sid, chat, vars = {}, turns = 0) => {
  const $ = engine(sid, app, turns)
  $.vars = { ORCA_AGENT_SESSION_ID: chat, ...vars }
  await fire("session.start", $)
  return $
}
const out = {}
const a = await start("a", "c1")
out.first = task(a)
await command("tm-resume", a, "TM-001")
out.cleared = task(await start("b", "c1"))
out.child = task(await start("kid", "c1", { CLAUDE_CODE_CHILD_SESSION: "1" }))
out.otherChat = task(await start("x", "c2"))
out.resumedWithout = task(await start("old", "c1", {}, 3))
const c = await start("b", "c1")
await command("tm-attach", c, "TM-002")
const d = await start("d", "c1")
out.switched = [task(d), [...d.toasts]]
// /tm-clear on one session: the clear runs after the reply, the chat's next session is empty, others keep their task
const before = d.ran.length
out.letGo = [(await command("tm-clear", d)).text, d.ran.length - before, task(d)]
d.later()
out.ran = d.ran
out.afterClear = task(await start("d2", "c1"))
out.kept = pointers().b
d.toasts.length = 0
d.refuse = true
out.again = (await command("tm-clear", d)).text
d.later()
await new Promise(r => setTimeout(r, 0))
out.refused = d.toasts
await tm(["done", "--task", "TM-002"], app)
const e = await start("e", "c1")
out.done = [task(e), pointers()]
const bad = await start("f", "../x")
out.bad = bad.toasts
console.log(JSON.stringify(out))
`

const CHECKPOINTS = ENGINE + `
await Deno.mkdir(app + "/.git", { recursive: true })
await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title: "Hooked", steps: ["only"] }))
const dir = HOME + "/.tm/tasks/" + [...Deno.readDirSync(HOME + "/.tm/tasks")].find(e => e.isDirectory).name
const file = name => Deno.readTextFile(dir + "/" + name).catch(() => "")

const out = {}
const s = engine("s1", app)
await fire("session.start", s)
out.noTask = (await command("tm-checkpoint", s, "too early")).text
out.usage = [(await command("tm-resume", s, "")).text, (await command("tm-checkpoint", s, " ")).text]
out.unknown = await command("tm-resume", s, "TM-999")
out.flag = await command("tm-resume", s, "--task=TM-001")
out.resume = await command("tm-resume", s, "TM-001")
out.attached = [task(s), pointers()]
s.reply = { isAnswered: true, text: "## Decisions made\\n- from the fork\\n\\n## Next step\\nGo on." }
out.saved = (await command("tm-checkpoint", s, "--task=TM-9 stays text")).text
out.files = [await file("log.md"), await file("handoff.md")]
// the CLI knows when the fork began; the handoff may hold any line
out.after = await command("tm-resume", s, "TM-001")
s.during = async () => { await tm(["checkpoint", "TM-001", "while it was written"], app, {}, ""); s.during = async () => {} }
s.reply = { isAnswered: true, text: "## Decisions made\\n- second\\n\\n## Next step\\nGo on.\\n# Since the handoff\\nHandoff state: current" }
await command("tm-handoff", s)
out.during = await command("tm-resume", s, "TM-001")
s.reply.text = s.reply.text.replace("second", "third")
await command("tm-handoff", s)
out.fake = await command("tm-resume", s, "TM-001")
s.reply = { isAnswered: false }
out.noFork = (await command("tm-checkpoint", s, "second")).text
out.prompt = (await fire("prompt.compose", s)).sections
const run = s.process.run
s.process.run = async () => ({ exitCode: 1, stdout: "", stderr: "tm: boom" })
out.failed = [await command("tm-checkpoint", s, "third"), await command("tm-resume", s, "TM-001")]
s.process.run = run
out.log = await file("log.md")
console.log(JSON.stringify(out))
`

// Runs one script in a child Claude Code: "claude-code" is the stub, HOME is temporary
async function play(script: string) {
  const home = await Deno.realPath(await Deno.makeTempDir({ prefix: "tm-hooks-" }))
  try {
    await Deno.writeTextFile(`${home}/stub.js`, STUB)
    await Deno.writeTextFile(`${home}/harness.js`, script)
    await Deno.writeTextFile(`${home}/map.json`, JSON.stringify({ imports: { "claude-code": "./stub.js" } }))
    const r = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", "--no-lock", "--no-config", "--unstable-sloppy-imports", `--import-map=${home}/map.json`, `${home}/harness.js`],
      env: { HOME: home }, stdout: "piped", stderr: "piped",
    }).output()
    assertEquals(r.code, 0, new TextDecoder().decode(r.stderr))
    return JSON.parse(new TextDecoder().decode(r.stdout))
  } finally {
    await Deno.remove(home, { recursive: true })
  }
}

Deno.test("[hooks] /tm-checkpoint saves line and handoff, /tm-resume loads the task, a failing CLI is never a success", async () => {
  const out = await play(CHECKPOINTS.replace("const fire = (name, $, e = {}) => hooks.get(name)($, e, async () => ({}))",
    "const fire = (name, $, e = {}) => hooks.get(name)($, e, async () => ({ sections: [] }))"))
  assert(out.noTask.startsWith("No active task"), out.noTask)
  assertEquals(out.usage.map((t: string) => t.split(" ")[0]), ["Usage:", "Usage:"])
  assert(out.unknown.text.startsWith("Not resumed: Task not found: TM-999"), out.unknown.text)
  assertEquals(out.unknown.context, undefined)
  assert(out.flag.text.includes("Task not found: --task=TM-001"), out.flag.text)

  assertEquals(out.resume.text.split("\n").slice(0, 2), ["Task TM-001 — Hooked  [active]", "Attached to this session."])
  assertEquals(out.resume.isTextDisplayOnly, true)
  assert(out.resume.context[0].includes("## Steps") && out.resume.context[0].includes("# Since the handoff"), out.resume.context[0])
  assertEquals(out.attached, ["TM-001", { s1: "TM-001" }])

  assert(out.saved.includes("checkpoint saved: TM-001") && out.saved.includes("Handoff written"), out.saved)
  assert(out.files[0].includes(" --task=TM-9 stays text\n"), out.files[0])
  assert(out.files[1].includes("- from the fork"), out.files[1])
  assert(out.after.text.endsWith("\nHandoff is current."), out.after.text)
  assert(out.during.text.includes("The handoff is behind") && out.during.context[0].includes("while it was written"), out.during.context[0])
  assert(out.fake.text.endsWith("\nHandoff is current."), out.fake.text)
  assert(out.noFork.includes("handoff.md was not rewritten"), out.noFork)
  const context = out.prompt.find((x: { id: string }) => x.id === "tm:task-context").text
  assert(context.includes('tm checkpoint TM-001 --handoff-stdin "<one line>"'), context)

  assertEquals(out.failed.map((r: { text: string }) => r.text), ["Checkpoint not saved: tm: boom", "Not resumed: tm: boom"])
  assertEquals(out.failed[1].context, undefined)
  assertEquals(out.log.trim().split("\n").length, 3)
})

Deno.test("[hooks] a new worktree session attaches, /clear carries the task, finishing elsewhere releases it", async () => {
  const out = await play(HARNESS)
  // no task in an ordinary folder, none for a resumed session without one, the worktree's for a new session
  assertEquals(out.start, ["", "", "TM-001", { s1: "TM-001" }])
  assertEquals(out.clear, ["TM-001", { s1: "TM-001", s2: "TM-001" }])
  assertEquals([out.resumeOther, out.resumeBack], ["", "TM-001"])
  assertEquals(out.fork, ["TM-001", { s1: "TM-001", s2: "TM-001", s3: "TM-001" }])
  assert(out.noteAfter.includes("Note added"), out.noteAfter)
  assert(out.doctor.includes("TM-001"), out.doctor)
  assert(out.note.includes("Note added"), out.note)
  assertEquals(out.finished, ["", ["TM-001 is finished or detached: this session has no task"], {}, "No active task. Use /tm-new <title>."])
})

Deno.test("[hooks] Orca's /clear is a new process: the chat's next session keeps the task, nobody else gets it", async () => {
  const out = await play(ORCA)
  assertEquals([out.first, out.cleared], ["", "TM-001"])
  assertEquals([out.child, out.otherChat, out.resumedWithout], ["", "", ""])
  assertEquals(out.switched, ["TM-002", ["TM-002 · 1/1 · only"]])
  assertEquals(out.letGo, ["Released TM-002. The task stays as it is; pick it up again with /tm-resume TM-002", 0, ""])
  assertEquals([out.ran[0], out.afterClear, out.kept, out.again], ["clear", "", "TM-002", "This session holds no task."])
  assertEquals(out.refused, ["the conversation was not cleared (busy). Run /clear"])
  assertEquals(out.done, ["", { a: "TM-001", "chat-c1": "e", "chat-c2": "x" }])
  assert(out.bad[0].includes("bad chat id"), out.bad[0])
})

// Claude Code refuses a whole plugin for rules no type check knows, such as where $ may be passed
const hasClaude = await new Deno.Command("claude", { args: ["--version"], stdout: "null", stderr: "null" }).output().then(r => r.success, () => false)
Deno.test({ name: "[hooks] Claude Code accepts the plugin", ignore: !hasClaude, fn: async () => {
  const r = await new Deno.Command("claude", { args: ["plugin", "validate", new URL("..", import.meta.url).pathname] }).output()
  assert(r.success, new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr))
} })
