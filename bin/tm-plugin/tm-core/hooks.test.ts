// tm-core/hooks.test.ts — the plugin's session hooks against the real CLI: worktree start, /clear, resume, release,
// and the context governor.
// The hooks run in a child with a stand-in for the engine: "claude-code" is mapped to a stub, $.process.run to tm.ts.
// Run: deno test --allow-all bin/tm-plugin/tm-core/hooks.test.ts

import { assert, assertEquals } from "jsr:@std/assert"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR", "ORCA_STRUCTURED_SESSION"]) Deno.env.delete(k)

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

const hooks = new Map(), stored = new Map()   // $.store outlives a session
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
    session: { cwd: async () => cwd, turns: async () => turns, usage: async () => ({ context: $.context }), messages: async () => $.messages, append: async a => { $.rows.push(a.message) }, compact: async a => { $.compacted.push(a); return $.compaction } },
    compacted: [], compaction: { messages: [] },
    process: {
      hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: $.sid }),
      run: async (argv, o) => { if (!o.cwd) throw new Error("init.cwd is a non-empty path"); $.busy++; try { return await tm(argv.slice(1), o.cwd, o.env, o.stdin) } finally { $.busy-- } },
    },
    fs: { read: p => Deno.readTextFile(p), stat: p => Deno.stat(p) },
    ui: { open: async () => {}, toast: async t => { $.toasts.push(t) } },
    model: { fork: async o => { $.asked.push(o.prompt); await $.during(); return $.reply } },
    ran: [], answer: async () => {}, clock: { after: (_ms, fn) => { $.later = fn }, sleep: ms => new Promise(r => Deno.unrefTimer(setTimeout(r, ms))) },
    idle: async () => { while ($.busy) await new Promise(r => setTimeout(r, 5)); await new Promise(r => setTimeout(r, 20)); if ($.busy) await $.idle() }, busy: 0,
    context: {}, messages: [], agents: [], agent: { list: async () => $.agents },
    store: { get: async k => stored.get(k), set: async (k, v) => { stored.set(k, JSON.parse(JSON.stringify(v))) }, delete: async k => { stored.delete(k) } },
    prompts: [], prompt: { submit: async p => { $.prompts.push(p.text) } },
    asked: [], during: async () => {}, reply: { isAnswered: false },
    command: { register: async () => {}, run: async c => { $.ran.push(c); $.busy++; try { await $.answer(c) } finally { $.busy-- } } },
  }
  return $
}
// what the engine does for a plugin's /clear: it empties the state and answers, and the start hook ends after that
const clearing = ($, sid) => {
  $.state.clear(); $.sid = sid; $.busy++
  setTimeout(async () => { await fire("classic.SessionStart", $, { source: "clear", session_id: sid }); $.onCleared?.(); $.busy-- }, 50)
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
// it answers none of the plugin's own commands
s.answer = async () => clearing(s, "s2")
s.onCleared = () => { out.cleared ??= task(s) }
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
s.answer = async () => clearing(s, "s3")
out.pastedSwitch = (await fire("prompt.submit", s, { text: "\\n/tm-switch TM-001 " })).drop
await s.later()
await s.idle()
out.switched = task(s)
// attach, resume and new take another task the way switch does
out.moved = []
for (const [i, [name, arg]] of [["tm-attach", "TM-002"], ["tm-resume", "TM-001"], ["tm-new", "Four"]].entries()) {
  s.answer = async () => clearing(s, "m" + i)
  s.ran.length = 0
  const said = (await command(name, s, arg)).text
  await s.later()
  await s.idle()
  out.moved.push([said.includes("The conversation is cleared"), s.ran.map(c => c.command), task(s), pointers()["m" + i]])
}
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

const GOVERNOR = ENGINE + `
await Deno.mkdir(app + "/.git", { recursive: true })
await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title: "Long", steps: ["a", "b", "c", "d", "e"] }))
const dir = HOME + "/.tm/tasks/" + [...Deno.readDirSync(HOME + "/.tm/tasks")].find(e => e.isDirectory).name
const handoff = () => Deno.readTextFile(dir + "/handoff.md").catch(() => "")
const answer = word => ({ isAnswered: true, text: "## Decisions made\\n- " + word + "\\n\\n## Next step\\nGo on." })
const out = {}
let n = 1
const s = engine("s1", app)
const clear = async c => {
  if (c.command !== "clear") return
  s.context = { window: 1000000 }
  clearing(s, "s" + ++n)
}
s.answer = clear
const at = tokens => { s.context = { tokens, window: 1000000, percent: tokens / 10000 } }
const call = async (tool, e = {}) => (await fire("tool.call", s, { tool, ...e })).deny ?? ""
const bash = command => call("Bash", { command })
// a turn of the main session: what it did, then its end and the timer it left
const turn = async (work = async () => {}, reason = "answer") => { await fire("turn.start", s); await work(); await fire("turn.complete", s, { reason }) }
const timer = async () => { const fn = s.later; s.later = undefined; if (fn) { fn(); await s.idle() } return !!fn }
const reset = () => { s.ran.length = s.prompts.length = s.rows.length = s.toasts.length = s.asked.length = 0 }
const seen = () => ({ ran: s.ran.map(c => [c.command, c.args].filter(Boolean).join(" ")), prompts: [...s.prompts], rows: s.rows.map(r => r.content[0].text), toasts: [...s.toasts], task: task(s) })
const closeStep = () => tm(["done", "--task", "TM-001"], app)

// no task: far over the limits, and nothing is refused or restarted
await fire("session.start", s)
at(900000)
out.noTask = [await call("Edit"), (await turn(), await timer()), (await command("tm-governor", s)).text]
at(50000)
await command("tm-attach", s, "TM-001")
await turn()

// soft: works on until a step closes, then takes no more work and restarts at the turn's end
at(130000)
out.softOpen = [await call("Edit"), (await turn(), await timer())]
s.reply = answer("soft")
await turn(async () => { await closeStep(); out.softDeny = await call("Edit") })
out.softTimer = await timer()
out.soft = { ...seen(), handoff: await handoff(), asked: s.asked.length, store: Object.fromEntries(stored) }

// hard: mid-step. Subagents and tm commands go on
reset()
at(185000)
s.reply = answer("hard")
out.hardDeny = [await call("Edit"), await call("Agent"), await bash("npm test"), await bash("tm run TM-001 --json"), await bash("tm note x && npm test"), await bash("tm note x & npm test")]
out.hardAllow = [await call("Edit", { agentId: "a1" }), await call("AskUserQuestion"), await bash("tm note 'a; b | c'"), await bash("cd /x && TM_ROLE=worker tm done --evidence - <<'EOF'\\nit's; done\\nEOF"), await bash("echo '{}' | tm done --evidence - 2>&1")]
s.agents = [{ status: "running" }, { status: "completed" }]
await turn()
out.waiting = [await timer(), seen()]
await turn(undefined, "aborted")
s.agents = []
await fire("turn.complete", s, { agentId: "a1", reason: "answer" })
out.noRestart = await timer()
// a subagent that starts while the handoff is written, then a new turn: /clear waits for both
await turn()
s.during = async () => { s.agents = [{ status: "running" }] }
await timer()
out.lateAgent = seen().ran
s.agents = []
s.reply = answer("hard, second try")
await turn()
s.during = async () => { await fire("turn.start", s) }
await timer()
out.lateTurn = seen().ran
s.during = async () => {}
s.reply = answer("hard, third try")
await turn()
await timer()
out.hard = { ...seen(), handoff: await handoff(), store: Object.fromEntries(stored) }

// two restarts and no step closed: it says so once and lets the session work
reset()
at(190000)
out.pauseCall = await call("Edit")
await turn()
await timer()
await turn()
out.pauseAgain = await timer()
out.pause = [seen(), (await command("tm-governor", s, "status")).text]
// a step closes: the governor is back, but the handoff cannot be written
reset()
await closeStep()
out.back = await call("Edit")
s.reply = { isAnswered: false }
await turn()
await timer()
out.noHandoff = [seen(), await handoff(), await call("Edit")]
await turn()
out.noHandoffAgain = await timer()
// asked to try again, and the clear fails
reset()
s.reply = answer("again")
out.on = (await command("tm-governor", s, "on")).text
s.answer = async () => { throw new Error("busy") }
await turn()
await timer()
out.noClear = [seen(), await call("Edit")]
// off and unknown
out.off = (await command("tm-governor", s, "off")).text
out.offCall = [await call("Edit"), (await turn(), await timer())]
await command("tm-governor", s, "on")
s.context = { window: 1000000 }
out.unknown = [await call("Edit"), (await turn(), await timer())]
// an Orca worker of the task is tm hook's
at(500000)
s.messages = [{ role: "user", text: "You are a dispatched worker.\\n=== TASK ===\\ntm TM-001 step 2: b" }]
out.worker = [await call("Edit"), (await turn(), await timer())]
s.messages = []

// /tm-done closes a step from the prompt: its own handoff is enough
reset()
s.answer = clear
s.reply = answer("closing")
at(130000)
await turn()
out.done = (await command("tm-done", s)).text
await timer()
out.afterDone = { ...seen(), asked: s.asked.length }

// hard, but the step has closed: the user starts the next one here too
reset()
at(50000)
await turn()
at(185000)
s.reply = answer("closed over hard")
await turn(closeStep)
await timer()
out.hardClosed = seen()

// auto-task goes on with /tm-run
reset()
for (const a of [["goal", "g"], ["autonomy", "auto-task"], ["approve"]]) await tm(["spec", "TM-001", ...a], app)
at(185000)
s.reply = answer("run")
await turn()
await timer()
out.run = seen()
console.log(JSON.stringify(out))
`

const WORKERS = ENGINE + `
await Deno.mkdir(app + "/.git", { recursive: true })
await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title: "Workers", steps: ["a", "b"] }))
for (const a of [["goal", "g"], ["autonomy", "auto-task"], ["approve"]]) await tm(["spec", "TM-001", ...a], app)
const run = (...args) => tm(["run", "TM-001", ...args], app)
await run("--json", "--max", "1")
const brief = async () => (await tm(["brief", "1", "--task", "TM-001"], app)).stdout
const out = {}
const s = engine("s1", app)
await fire("session.start", s)
await command("tm-attach", s, "TM-001")
s.context = { tokens: 50000, window: 1000000 }

const chats = { w1: [{ role: "user", text: await brief(), toolUses: [] }], other: [{ role: "user", text: "Review this:\\n# Worker brief: TM-001 step 1", toolUses: [] }] }
s.session.messages = async a => a?.agentId ? chats[a.agentId] ?? { deny: "gone" } : []
s.agents = [{ id: "w1", status: "running", contextWindowSize: 1000000 }, { id: "other", status: "running", contextWindowSize: 1000000 }]
const log = []
s.session.append = async a => { log.push("told " + a.agentId); s.rows.push(a); return s.refuse ? { deny: "no" } : {} }
const call = async (tool, e = {}) => (await hooks.get("tool.call")(s, { tool, ...e }, async () => { log.push("ran " + tool); return {} })).deny ?? ""
// one model step, then the tools it asked for
const step = async (agentId, tokens, tools = ["Edit", "Bash"], turnId = "t-" + agentId) => {
  const result = { turnId, index: 0, answer: "", toolUses: tools.map(name => ({ name })), usage: { input_tokens: 1, cache_read_input_tokens: tokens - 3, cache_creation_input_tokens: 1, output_tokens: 1 } }
  const it = hooks.get("turn.step")(s, { agentId, turnId, index: 0 }, async function* () { yield "chunk"; return result })
  const chunks = []
  let r
  while (!(r = await it.next()).done) chunks.push(r.value)
  const denied = []
  for (const t of tools) denied.push(await call(t, { agentId, command: "npm test" }))
  return { same: r.value === result, chunks, denied, told: s.rows.length }
}
out.under = await step("w1", 150000)
out.last = await step("w1", 185000, [])
s.refuse = true
out.refused = await step("w1", 185000)
s.refuse = false
s.rows.length = log.length = 0
out.over = [await step("w1", 185000), await step("w1", 190000)]
out.log = [...log]
out.row = s.rows[0]
out.others = [await step("other", 900000), await step(undefined, 900000)]
// a 200k window: 60%
s.agents[0].contextWindowSize = 200000
out.small = await step("w1", 121000, ["Edit"], "t2")

// the worker saves its note and still runs: nobody replaces it
out.saved = await tm(["handoff", "1", "--from-stdin", "--task", "TM-001"], app, { TM_ROLE: "worker" }, "half done")
const redispatch = "tm run TM-001 --redispatch 1"
const next = await brief()
const tries = async () => [await call("Bash", { command: redispatch }), await call("Bash", { command: "cd /x && tm run --redispatch 1 --json" }), await call("Agent", { prompt: next })]
out.busy = await tries()
s.agents[0].status = "waiting"
out.waiting = await tries()
out.free = [await call("Agent", { prompt: next.replace("step 1", "step 2") }), await call("Agent", { prompt: "look around" }), await call("Bash", { command: "tm run TM-001 --redispatch 2" }), await call("Bash", { command: "tm run TM-001 --json" }), await call("Bash", { command: "tm run TM-002 --redispatch 1" })]
s.agents[0].status = "completed"
out.returned = await tries()
out.redispatch = (await run("--redispatch", "1")).stdout
out.next = next
await tm(["fail", "1", "stop", "--task", "TM-001"], app, { TM_ROLE: "worker" })
s.agents[0].status = "running"
out.closed = await step("w1", 190000, ["Edit"], "t3")
await command("tm-governor", s, "off")
await run("--retry", "1", "--json")
out.off = await step("w1", 190000, ["Edit"], "t4")
await command("tm-governor", s, "on")
out.on = await step("w1", 190000, ["Edit"], "t4")
console.log(JSON.stringify(out))
`

const TM_HOOK = ENGINE + `
await Deno.mkdir(app + "/.git", { recursive: true })
await Deno.mkdir(wt)
await tm(["new", "--from-stdin"], app, { CODEX_THREAD_ID: "c1" }, JSON.stringify({ title: "Main", steps: ["only"] }))
const index = HOME + "/.tm/tasks/index.json"
const idx = JSON.parse(await Deno.readTextFile(index))
idx.tasks[0].worktreePath = wt
await Deno.writeTextFile(index, JSON.stringify(idx))
const log = HOME + "/log.jsonl", copilot = HOME + "/.copilot/session-state/p1"
await Deno.mkdir(copilot, { recursive: true })
const hook = async (provider, sid, tokens, cwd = app) => {
  await Deno.writeTextFile(provider === "copilot" ? copilot + "/events.jsonl" : log, JSON.stringify(provider === "copilot"
    ? { type: "session.usage_record", data: { usage: { inputTokens: tokens } } }
    : provider === "codex" ? { payload: { type: "token_count", info: { last_token_usage: { total_tokens: tokens }, model_context_window: 1000000 } } }
    : { type: "assistant", message: { usage: { input_tokens: tokens } } }))
  return (await tm(["hook", provider], cwd, {}, JSON.stringify({ session_id: sid, sessionId: sid, transcript_path: log }))).stdout
}
const out = {
  codex: [await hook("codex", "c1", 90000), await hook("codex", "c1", 130000), await hook("codex", "c1", 130000), await hook("codex", "c1", 185000)],
  noTask: [await hook("codex", "c2", 900000), await hook("copilot", "p1", 900000), await hook("claude", "c1", 900000)],
  copilot: await hook("copilot", "p1", 185000, wt),
}
console.log(JSON.stringify(out))
`

// An Orca native chat: a /clear there is lost, because Orca resumes the session it started the chat with
const ORCA_CHAT = ENGINE + `
Deno.env.set("ORCA_STRUCTURED_SESSION", "1")
await Deno.mkdir(app + "/.git", { recursive: true })
for (const title of ["One", "Two"]) await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title, steps: ["a", "b"] }))
const s = engine("s1", app)
await fire("session.start", s)
await command("tm-attach", s, "TM-001")
s.reply = { isAnswered: true, text: "## Decisions made\\n- chat\\n\\n## Next step\\nGo on." }
const restart = async () => {
  await fire("turn.start", s)
  s.context = { tokens: 185000, window: 1000000, percent: 18.5 }
  const deny = (await fire("tool.call", s, { tool: "Edit" })).deny
  await fire("turn.complete", s, { reason: "answer" })
  s.later()
  await s.idle()
  return deny
}
const out = {}
out.deny = await restart()
out.restart = [s.ran.length, s.compacted.length, task(s), pointers(), s.rows[0].content[0].text, [...s.prompts]]
s.compaction = { skip: "vetoed" }
s.reply.text = s.reply.text.replace("- chat", "- again")
s.prompts.length = 0
await restart()
out.skipped = s.prompts
s.later = undefined
out.switch = [(await command("tm-switch", s, "TM-002")).text, s.later === undefined, s.ran.length, task(s)]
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
  assertEquals(out.moved, ["TM-002", "TM-001", "TM-004"].map(id => [true, ["clear"], id, id]))
})

Deno.test("[hooks] the context governor: soft, hard, waiting, pause, failures", async () => {
  const out = await play(GOVERNOR)
  assertEquals(out.noTask.slice(0, 2), ["", false])
  assert(out.noTask[2].includes("this session is never stopped"), out.noTask[2])

  // soft
  assertEquals(out.softOpen, ["", false])
  assert(out.softDeny.includes("soft limit, and a step has just closed"), out.softDeny)
  assertEquals([out.softTimer, out.soft.ran, out.soft.task, out.soft.asked], [true, ["clear"], "TM-001", 1])
  assert(out.soft.handoff.includes("- soft"), out.soft.handoff)
  assert(out.soft.prompts.length === 1 && out.soft.prompts[0].includes("Tell the user that step 2 is next and wait"), out.soft.prompts[0])
  assert(out.soft.rows[0].includes("# Task TM-001") && out.soft.rows[0].includes('Begin your reply with this line: "tm: the context was full (130,000 tokens)'), out.soft.rows[0])
  assertEquals(out.soft.store, { "governor:TM-001": { closed: 1, restarts: 1 } })

  // hard
  for (const deny of out.hardDeny) assert(deny.includes("hard limit") && deny.includes("no part of it ran") && deny.includes("continues TM-001 here"), JSON.stringify(out.hardDeny))
  assertEquals(out.hardAllow, ["", "", "", "", ""])
  assertEquals([out.waiting[0], out.waiting[1].ran], [false, []])
  assert(out.waiting[1].toasts.at(-1).includes("when 1 subagent is done"), out.waiting[1].toasts.at(-1))
  assertEquals([out.noRestart, out.lateAgent, out.lateTurn], [false, [], []])
  assertEquals([out.hard.ran, out.hard.task, out.hard.prompts], [["clear"], "TM-001", ["Continue step 2 of TM-001 from its handoff."]])
  assert(out.hard.handoff.includes("- hard"), out.hard.handoff)
  assertEquals(out.hard.store, { "governor:TM-001": { closed: 1, restarts: 2 } })

  // pause
  assertEquals([out.pauseCall, out.pauseAgain, out.pause[0].ran, out.pause[0].prompts.length], ["", false, [], 1])
  assert(out.pause[0].prompts[0].includes("restarted this session 2 times and no step closed"), out.pause[0].prompts[0])
  assert(out.pause[1].includes("2 of 2") && out.pause[1].includes("Paused here"), out.pause[1])

  // a failed handoff clears nothing and keeps the old one
  assert(out.back.includes("hard limit"), out.back)
  assertEquals([out.noHandoff[0].ran, out.noHandoff[0].prompts.length, out.noHandoff[2], out.noHandoffAgain], [[], 1, "", false])
  assert(out.noHandoff[0].prompts[0].includes("nothing was cleared"), out.noHandoff[0].prompts[0])
  assert(out.noHandoff[1].includes("- hard"), out.noHandoff[1])

  // a failed clear
  assert(out.on.startsWith("Governor: on") && out.on.includes("0 of 2"), out.on)
  assertEquals([out.noClear[0].ran, out.noClear[0].task, out.noClear[1]], [["clear"], "TM-001", ""])
  assert(out.noClear[0].prompts[0].includes("the restart failed: busy. Run /clear, then /tm-resume TM-001"), out.noClear[0].prompts[0])

  assert(out.off.startsWith("Governor: off"), out.off)
  assertEquals([out.offCall, out.unknown, out.worker], [["", false], ["", false], ["", false]])

  assert(out.done.includes("the conversation is cleared and TM-001 resumed here"), out.done)
  assertEquals([out.afterDone.ran, out.afterDone.asked, out.afterDone.prompts.length], [["clear"], 1, 1])
  assertEquals([out.hardClosed.ran, out.hardClosed.prompts], [["clear"], ["A step of TM-001 was closed. Tell the user that step 5 is next and wait for their go-ahead."]])
  assertEquals([out.run.ran, out.run.prompts], [["clear", "tm:tm-run TM-001"], []])
})

Deno.test("[hooks] an Orca chat is compacted, never cleared; another task waits for the user's /clear", async () => {
  const out = await play(ORCA_CHAT)
  assert(out.deny.includes("compacts the conversation"), out.deny)
  const [ran, compacted, held, pointers, forClaude, prompts] = out.restart
  assertEquals([ran, compacted, held, pointers], [0, 1, "TM-001", { s1: "TM-001" }])
  assert(forClaude.includes("# Task TM-001") && forClaude.includes("so the conversation was compacted"), forClaude)
  assertEquals(prompts, ["Continue step 1 of TM-001 from its handoff."])
  assert(out.skipped[0].includes("the compaction was skipped: vetoed. Run /compact, then /tm-resume TM-001"), out.skipped[0])
  assert(out.switch[0].includes("Not switched") && out.switch[0].includes("Type /clear, then /tm-resume TM-002"), out.switch[0])
  assertEquals(out.switch.slice(1), [true, 0, "TM-001"])
})

Deno.test("[hooks] a subagent worker over the hard limit keeps its calls, hands off, and is replaced only after it returns", async () => {
  const out = await play(WORKERS)
  assertEquals(out.under, { same: true, chunks: ["chunk"], denied: ["", ""], told: 0 })
  assertEquals([out.last.told, out.refused.told], [0, 1])
  // told once, tried again after a refusal, and every call of the worker runs
  assertEquals(out.over.map((s: { denied: string[]; told: number }) => [s.denied, s.told]), [[["", ""], 1], [["", ""], 1]])
  assertEquals(out.log, ["told w1", "ran Edit", "ran Bash", "ran Edit", "ran Bash"])
  assertEquals([out.row.agentId, out.row.message.type], ["w1", "user"])
  const text = out.row.message.content[0].text
  assert(text.startsWith("tm context governor:") && text.includes("tm handoff 1 --from-stdin --task TM-001") && text.includes("`handoff 1: <done; left>`"), text)
  assert(!text.includes("orca"), text)
  assertEquals([...out.others, out.small].map((s: { told: number }) => s.told), [1, 1, 2])

  assertEquals(out.saved.exitCode, 0, out.saved.stderr)
  for (const deny of [...out.busy, ...out.waiting]) assert(deny.includes("step 1 of TM-001 (agent w1) has not returned"), JSON.stringify(out.busy))
  assertEquals([out.free, out.returned], [["", "", "", "", ""], ["", "", ""]])
  assert(out.redispatch.includes("handed to a new worker"), out.redispatch)
  assert(out.next.includes("## Handoff from the previous worker") && out.next.includes("half done"), out.next)
  // a step no longer running, and the governor turned off
  assertEquals([out.closed.told, out.off.told, out.on.told], [2, 2, 3])
})

Deno.test("[hooks] tm hook tells a Codex or Copilot main session with a task to hand off, once per limit", async () => {
  const out = await play(TM_HOOK)
  assertEquals([out.codex[0], out.codex[2]], ["", ""])
  assert(out.codex[1].includes("soft context limit") && out.codex[1].includes("tm resume TM-001"), out.codex[1])
  assert(out.codex[3].includes("hard context limit") && out.codex[3].includes("tm checkpoint TM-001 --handoff-stdin"), out.codex[3])
  assertEquals(out.noTask.map((t: string) => t.trim()), ["", "{}", ""])
  assert(JSON.parse(out.copilot).additionalContext.includes("tm resume TM-001"), out.copilot)
})

// Claude Code refuses a whole plugin for rules no type check knows, such as where $ may be passed
const hasClaude = await new Deno.Command("claude", { args: ["--version"], stdout: "null", stderr: "null" }).output().then(r => r.success, () => false)
Deno.test({ name: "[hooks] Claude Code accepts the plugin", ignore: !hasClaude, fn: async () => {
  const r = await new Deno.Command("claude", { args: ["plugin", "validate", new URL("..", import.meta.url).pathname] }).output()
  assert(r.success, new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr))
} })

// ── The completion report ────────────────────────────────────────────────────

const COMPLETION = ENGINE + `
await Deno.mkdir(app + "/.git", { recursive: true })
const out = {}
const idOf = r => r.stdout.match(/TM-\\d+/)?.[0] ?? (() => { throw new Error("tm new: " + r.stdout + r.stderr) })()
const make = async title => idOf(await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title, steps: ["only"] })))
const count = text => text.split("📊").length - 1
const snapshot = () => {
  const files = []
  const walk = dir => { for (const e of Deno.readDirSync(dir)) e.isDirectory ? walk(dir + "/" + e.name) : files.push([dir + "/" + e.name, Deno.readTextFileSync(dir + "/" + e.name)]) }
  walk(HOME + "/.tm")
  return JSON.stringify(files.sort())
}

// tm done, from a terminal; a later tm run does not repeat it
const a = await make("Done")
const done = (await tm(["done", "--task", a], app)).stdout
const rerun = (await tm(["run", a], app)).stdout
out.done = [count(done), done.includes("tm analyse " + a), count(rerun)]

// a worker closes the last step; the coordinator's tm run prints it
const b = await make("Worker")
const worker = (await tm(["done", "--task", b], app, { TM_ROLE: "worker" })).stdout
const first = (await tm(["run", b], app)).stdout, second = (await tm(["run", b], app)).stdout
out.run = [count(worker), count(first), count(second)]

// a gated last step: tm done parks it, tm accept finishes the task
const c = idOf(await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title: "Gated", steps: [{ title: "only", gate: "human" }] })))
await tm(["spec", "autonomy", "auto-step", "--task", c], app)
const parked = (await tm(["done", "--task", c, "--evidence", "-"], app, {}, "{}")).stdout
const accepted = (await tm(["accept", "--task", c], app)).stdout
out.accept = [count(parked), count(accepted)]

// /tm-done: the mod shows the report, then asks
const s = engine("s1", app)
s.questions = []; s.logged = []
s.ui.ask = async q => { s.questions.push(q); return s.say() }
s.ui.log = text => { s.logged.push(text) }
await fire("session.start", s)
const close = async (title, say) => {
  const id = await make(title)
  await command("tm-attach", s, id)
  s.say = say
  s.questions.length = s.logged.length = 0
  s.later = undefined
  const text = (await command("tm-done", s)).text
  const before = snapshot()
  s.later?.()
  await new Promise(r => setTimeout(r, 50))
  await s.idle()
  return { id, reports: count(text), hasCommand: text.includes("tm analyse"), asked: [...s.questions], logged: s.logged.join("\\n"), isUnchanged: snapshot() === before }
}
out.no = await close("No", async () => "No")
out.dismissed = await close("Dismissed", async () => { throw new Error("dismissed") })
out.yes = await close("Yes", async () => "Analyse")
console.log(JSON.stringify(out))
`

Deno.test("completion: each path prints the report once; a declined question changes nothing", async () => {
  const out = await play(COMPLETION)
  assertEquals(out.done, [1, true, 0])
  assertEquals(out.run, [0, 1, 0])
  assertEquals(out.accept, [0, 1])
  for (const r of [out.no, out.dismissed]) {
    assertEquals([r.reports, r.hasCommand, r.asked.length, r.logged, r.isUnchanged], [1, false, 1, "", true])
  }
  assert(out.yes.logged.includes(`Analysing ${out.yes.id}`), JSON.stringify(out.yes))
})

const CARDS = ENGINE + `
await Deno.mkdir(app + "/.git", { recursive: true })
await tm(["new", "--from-stdin"], app, {}, JSON.stringify({ title: "Cards", steps: ["one", "two"] }))
const s = engine("s1", app)
await fire("session.start", s)
await command("tm-attach", s, "TM-001")
const show = async () => {
  s.prompts.length = 0
  s.later = undefined
  const text = (await command("tm-status", s)).text
  s.later?.()
  await s.idle()
  return { text, prompts: [...s.prompts] }
}
const out = { terminal: await show() }
Deno.env.set("ORCA_CHAT_SCRATCH_DIR", await Deno.makeTempDir({ dir: HOME }))
out.orca = await show()
console.log(JSON.stringify(out))
`

Deno.test("[hooks] a command shows a text table in a terminal, and has the model post the card in Orca", async () => {
  const { terminal, orca } = await play(CARDS)
  assert(terminal.text.includes("│ 1 ") && terminal.prompts.length === 0, terminal.text)
  assert(!orca.text.includes("│") && !orca.text.includes("orca-visual"), orca.text)
  assertEquals(orca.prompts.length, 1)
  assert(orca.prompts[0].includes('::orca-visual{file="TM-001-steps-'), orca.prompts[0])
})
