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

const HARNESS = `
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
    env: { get: async k => Deno.env.get(k) },
    session: { cwd: async () => cwd, turns: async () => turns, usage: async () => ({ context: {} }) },
    process: {
      hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: $.sid }),
      run: (argv, o) => tm(argv.slice(1), o.cwd, o.env, o.stdin),
    },
    fs: { read: p => Deno.readTextFile(p), stat: p => Deno.stat(p) },
    ui: { open: async () => {}, toast: async t => { $.toasts.push(t) } },
    command: { register: async () => {} },
  }
  return $
}
const fire = (name, $, e = {}) => hooks.get(name)($, e, async () => ({}))
const task = $ => $.state.get("activeTaskId") ?? ""
const pointers = () => Object.fromEntries(Array.from(Deno.readDirSync(HOME + "/.tm/sessions"), f => [f.name, Deno.readTextFileSync(HOME + "/.tm/sessions/" + f.name).trim()]))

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

await fire("session.end", s1, { reason: "clear", sessionId: "s1" })
s1.sid = "s2"
await fire("classic.SessionStart", s1, { source: "clear", session_id: "s2" })
out.clear = [task(s1), pointers()]

await fire("classic.SessionStart", s1, { source: "resume", session_id: "plain" })
out.resumeOther = task(s1)
s1.sid = "s2"
await fire("classic.SessionStart", s1, { source: "resume", session_id: "s2" })
out.resumeBack = task(s1)

s1.sid = "s3"
await fire("classic.SessionStart", s1, { source: "fork", session_id: "s3" })
out.fork = [task(s1), pointers()]
out.doctor = (await fire("command.run:tm-doctor", s1)).text
out.note = (await fire("command.run:tm-note", s1, { args: "--task=TM-9 is only text" })).text

await tm(["done", "--task", "TM-001"], app)
s1.toasts.length = 0
await fire("prompt.submit", s1)
out.finished = [task(s1), s1.toasts, pointers(), (await fire("command.run:tm-status", s1)).text]
console.log(JSON.stringify(out))
`

Deno.test("[hooks] a new worktree session attaches, /clear carries the task, finishing elsewhere releases it", async () => {
  const home = await Deno.realPath(await Deno.makeTempDir({ prefix: "tm-hooks-" }))
  try {
    await Deno.writeTextFile(`${home}/stub.js`, STUB)
    await Deno.writeTextFile(`${home}/harness.js`, HARNESS)
    await Deno.writeTextFile(`${home}/map.json`, JSON.stringify({ imports: { "claude-code": "./stub.js" } }))
    const r = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-all", "--no-lock", "--no-config", "--unstable-sloppy-imports", `--import-map=${home}/map.json`, `${home}/harness.js`],
      env: { HOME: home }, stdout: "piped", stderr: "piped",
    }).output()
    assertEquals(r.code, 0, new TextDecoder().decode(r.stderr))
    const out = JSON.parse(new TextDecoder().decode(r.stdout))
    // no task in an ordinary folder, none for a resumed session without one, the worktree's for a new session
    assertEquals(out.start, ["", "", "TM-001", { s1: "TM-001" }])
    assertEquals(out.clear, ["TM-001", { s1: "TM-001", s2: "TM-001" }])
    assertEquals([out.resumeOther, out.resumeBack], ["", "TM-001"])
    assertEquals(out.fork, ["TM-001", { s1: "TM-001", s2: "TM-001", s3: "TM-001" }])
    assert(out.doctor.includes("TM-001"), out.doctor)
    assert(out.note.includes("Note added"), out.note)
    assertEquals(out.finished, ["", ["TM-001 is finished or detached: this session has no task"], {}, "No active task. Use /tm-new <title>."])
  } finally {
    await Deno.remove(home, { recursive: true })
  }
})
