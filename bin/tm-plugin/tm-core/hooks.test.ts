// tm-core/hooks.test.ts — the plugin's session hooks against the real CLI: worktree start, /clear, resume, release.
// The hooks run in a child with a stand-in for the engine: "claude-code" is mapped to a stub, $.process.run to tm.ts.
// Run: deno test --allow-all bin/tm-plugin/tm-core/hooks.test.ts

import { assert, assertEquals } from "jsr:@std/assert"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE"]) Deno.env.delete(k)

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
    env: { ORCA_AGENT_SESSION_ID: "", ORCA_TERMINAL_HANDLE: "", CLAUDE_CODE_SESSION_ID: "", CLAUDE_SESSION_ID: "", CODEX_THREAD_ID: "", CODEX_SESSION_ID: "", TM_HOOK_TASK: "", TM_ROLE: "", ...env },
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
    sid, state: new Map(), toasts: [], rows: [],
    env: { get: async k => Deno.env.get(k) },
    session: { cwd: async () => cwd, turns: async () => turns, usage: async () => ({ context: {} }), append: async a => { $.rows.push(a.message) } },
    process: {
      hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: $.sid }),
      run: async (argv, o) => { if (!o.cwd) throw new Error("init.cwd is a non-empty path"); $.busy++; try { return await tm(argv.slice(1), o.cwd, o.env, o.stdin) } finally { $.busy-- } },
    },
    fs: { read: p => Deno.readTextFile(p), stat: p => Deno.stat(p) },
    ui: { open: async () => {}, toast: async t => { $.toasts.push(t) } },
    model: { fork: async o => { $.asked.push(o.prompt); await $.during(); return $.reply } },
    ran: [], answer: async () => {}, clock: { after: (_ms, fn) => { $.later = fn } },
    idle: async () => { while ($.busy) await new Promise(r => setTimeout(r, 5)); await new Promise(r => setTimeout(r, 20)); if ($.busy) await $.idle() }, busy: 0,
    asked: [], during: async () => {}, reply: { isAnswered: false },
    command: { register: async () => {}, run: async c => { $.ran.push(c); $.busy++; try { await $.answer(c) } finally { $.busy-- } } },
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

// the pane, drawn with a stand-in for h: its text only
const text = n => Array.isArray(n) ? n.map(text).join("") : n && typeof n === "object" ? text(n.kids) + "\\n" : n === false || n == null ? "" : String(n)
globalThis.React = { createElement: (tag, props, ...kids) => ({ kids }) }
s1.ui.resolve = () => ({ Box: "box", Text: "text" })
out.pane = text(await fire("ui.render:Pane", s1))

// the engine empties the plugin's state on /clear
s1.state.clear()
s1.sid = "s2"
await fire("classic.SessionStart", s1, { source: "clear", session_id: "s2" })
out.clear = [task(s1), pointers()]
await command("tm-attach", s1, "TM-001")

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

const SWITCH = ENGINE + `
await Deno.mkdir(app + "/.git", { recursive: true })
for (const title of ["One", "Two", "Three"]) await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title, steps: ["only"] }))
await tm(["done", "--task", "TM-003"], app)
const out = {}
const s = engine("s1", app)
await fire("session.start", s)
await command("tm-attach", s, "TM-001")
// what the engine does for a plugin's /clear; it answers none of the plugin's own commands
s.answer = async () => { s.state.clear(); s.sid = "s2"; await fire("classic.SessionStart", s, { source: "clear", session_id: "s2" }); out.cleared = task(s) }
out.finished = [(await command("tm-switch", s, "TM-003")).text, s.later === undefined]
out.reply = [(await command("tm-switch", s, "TM-002")).text, s.ran.length, task(s)]
await s.later()
await s.idle()
out.after = [task(s), pointers(), s.ran.map(c => c.command), [...s.rows]]
s.answer = async () => { throw new Error("busy") }
s.toasts.length = 0
await command("tm-switch", s, "TM-001")
await s.later()
await s.idle()
out.failed = [task(s), pointers().s2, s.toasts.slice(-1)]
await fire("classic.SessionStart", s, { source: "compact", session_id: "s2" })
out.compact = task(s)
// as pasted from a phone: the slash is not the first character
s.rows.length = 0
out.pasted = [await fire("prompt.submit", s, { text: "\\n/tm-status" }), s.rows.map(r => r.content[0].text)]
out.text = []
for (const text of ["\\n/tm-nope", "/tm-status", "see /tm-status", "\\n/tm-note a\\nsecond line"]) out.text.push(await fire("prompt.submit", s, { text }))
s.answer = async () => { s.state.clear(); s.sid = "s3"; await fire("classic.SessionStart", s, { source: "clear", session_id: "s3" }) }
out.pastedSwitch = (await fire("prompt.submit", s, { text: "\\n/tm-switch TM-001 " })).drop
await s.later()
await s.idle()
out.switched = task(s)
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

Deno.test("[hooks] a new worktree session attaches, /clear drops the task, finishing elsewhere releases it", async () => {
  const out = await play(HARNESS)
  // no task in an ordinary folder, none for a resumed session without one, the worktree's for a new session
  assertEquals(out.start, ["", "", "TM-001", { s1: "TM-001" }])
  assertEquals(out.clear, ["", { s1: "TM-001" }])
  assertEquals([out.resumeOther, out.resumeBack], ["", "TM-001"])
  assert(out.pane.includes("0/1 done") && out.pane.includes("▶ 1. only") && out.pane.includes(" total"), out.pane)
  assertEquals(out.fork, ["TM-001", { s1: "TM-001", s2: "TM-001", s3: "TM-001" }])
  assert(out.noteAfter.includes("Note added"), out.noteAfter)
  assert(out.doctor.includes("TM-001"), out.doctor)
  assert(out.note.includes("Note added"), out.note)
  assertEquals(out.finished, ["", ["TM-001 is finished or detached: this session has no task"], {}, "No active task. Use /tm-new <title>."])
})

Deno.test("[hooks] /tm-switch clears and resumes the other task; a failed clear stays on the old one", async () => {
  const out = await play(SWITCH)
  assert(out.finished[0].includes("TM-003 is done"), out.finished[0])
  assert(out.finished[1])
  assert(out.reply[0].includes("Switching to TM-002"), out.reply[0])
  assertEquals(out.reply.slice(1), [0, "TM-001"])
  assertEquals(out.cleared, "")
  assertEquals(out.after.slice(0, 3), ["TM-002", { s1: "TM-001", s2: "TM-002" }, ["clear"]])
  const [forClaude, shown] = out.after[3]
  assertEquals([forClaude.type, shown.type, out.after[3].length], ["user", "system", 2])
  assert(forClaude.content[0].text.includes("# Task TM-002") && shown.content[0].text.startsWith("Task TM-002"), shown.content[0].text)
  assertEquals(out.failed, ["TM-002", "TM-002", ["switch to TM-001 failed: busy. Run /clear, then /tm-resume TM-001"]])
  assertEquals(out.compact, "TM-002")
  assert(out.pasted[0].drop.startsWith("tm: TM-002: Two · Step 1/1"), JSON.stringify(out.pasted))
  assert(out.pasted[1].length === 1 && out.pasted[1][0].startsWith("The user ran /tm-status"), out.pasted[1][0])
  assertEquals(out.text, [{}, {}, {}, {}])
  assert(out.pastedSwitch.includes("Switching to TM-001"), out.pastedSwitch)
  assertEquals(out.switched, "TM-001")
})

// Claude Code refuses a whole plugin for rules no type check knows, such as where $ may be passed
const hasClaude = await new Deno.Command("claude", { args: ["--version"], stdout: "null", stderr: "null" }).output().then(r => r.success, () => false)
Deno.test({ name: "[hooks] Claude Code accepts the plugin", ignore: !hasClaude, fn: async () => {
  const r = await new Deno.Command("claude", { args: ["plugin", "validate", new URL("..", import.meta.url).pathname] }).output()
  assert(r.success, new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr))
} })
