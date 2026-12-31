import type { Register, EngineInterface } from "claude-code"
import { detailLines, nextLine, stepListText } from "../tm-core/report.ts"
import { atom, read, update } from "claude-code"
import {
  loadIndex, loadTask, findProjectRoot, resolveActiveTask,
  loadStepDetail, loadSpec, runTm,
} from "../tm-plugin/adapter"
import {
  emptySpec, formatSpecStatus, effectiveDeps, effectiveAutonomy, specState,
} from "../tm-core/spec"
import { helpText } from "../tm-core/help"
import { storePaths, taskPaths, expandHome } from "../tm-core/store"
import { auditCalls, formatAudit } from "../tm-core/audit"
import type { AuditCall } from "../tm-core/audit"
import { CONFIG_DEFAULTS, configFromPluginOptions, formatConfig, setConfig } from "../tm-core/config"
import type { TmConfig } from "../tm-core/config"
import { PLAN_SYSTEM, planRequest } from "../tm-core/plan"
import { findTask } from "../tm-core/registry"
import { worktreeTask } from "../tm-core/current"
import { handoffPrompt, HANDOFF_RESULT } from "../tm-core/handoff"
import { contextLimits, decide, MAX_RESTARTS } from "../tm-core/governor"
import { claudeModUsage, UNKNOWN_USAGE } from "../tm-core/usage"
import type { Usage } from "../tm-core/usage"
import { wrapUpText } from "../tm-core/executors/governor-hook"
import type { Worker } from "../tm-core/executors/governor-hook"
import { formatDuration, MARKS } from "../tm-core/stats"
import type { TaskStats } from "../tm-core/stats"
import type { Task, StepDetail, Spec, Autonomy } from "../tm-core/types"

// ── State atoms ───────────────────────────────────────────────────────────────

const activeTaskId    = atom({ plugin: "tm", key: "activeTaskId" } as const,    "")
const activeTaskSlug  = atom({ plugin: "tm", key: "activeTaskSlug" } as const,  "")
const activeTaskTitle = atom({ plugin: "tm", key: "activeTaskTitle" } as const, "")
const activeStepN     = atom({ plugin: "tm", key: "activeStep" } as const,      0)
const totalStepsN     = atom({ plugin: "tm", key: "totalSteps" } as const,      0)
const stepTitle       = atom({ plugin: "tm", key: "stepTitle" } as const,       "")
const projectRootAtom = atom({ plugin: "tm", key: "projectRoot" } as const,     "")
const hereRootAtom    = atom({ plugin: "tm", key: "hereRoot" } as const,        "")
const contextPct      = atom({ plugin: "tm", key: "contextPct" } as const,      0)
const contextUse      = atom({ plugin: "tm", key: "contextUse" } as const,      UNKNOWN_USAGE as Usage)
const closedSeen      = atom({ plugin: "tm", key: "closedSeen" } as const,      { task: "", closed: 0 })
const governorHeld    = atom({ plugin: "tm", key: "governorHeld" } as const,    "")
const statsAtom       = atom({ plugin: "tm", key: "stats" } as const,           null as TaskStats | null)
const paneOpen        = atom({ plugin: "tm", key: "paneOpen" } as const,        false)

// ── ADHD rules ────────────────────────────────────────────────────────────────

const ADHD_RULES = `## Response style (ADHD mode)
The reader has ADHD: small working memory, starting is the hardest step, vague estimates fail, buried wins don't register.
1. Lead with the next action. First line is a command, a path, or the answer. Not context.
2. Number multi-step work, fewest steps that still work. Restate where you are every turn: "Step 3/5 done: X. Next: Y." With a task/plan tool, let the checklist do the restating.
3. If anything is left open, end with ONE concrete next action doable in under two minutes.
4. Finish one thing before raising the next. Offer a second issue as a separate question at the end.
5. Cap visible lists at five per group, most relevant first. This shapes presentation only, never analysis or completeness.
6. Estimates in concrete units: "~15 min if tests cover this, an afternoon if not."
7. Show what now works, concretely. Errors: cause then fix, matter-of-fact.
8. No preamble, no recap, no closers. No idioms; say the literal action. Keep a hedge only when it carries real uncertainty.
Break these when: asked to explain (go long, use headers); a destructive action is ahead (confirm first); three "still broken" turns (name the shaky assumption, ask one question); the request is ambiguous (one short question); a rule would delete the answer itself or fights the harness's own rules (the constraint wins, the shape stays).
Pre-send: if the reader reads only the first and last line, do they know what to do next and what just happened?
If the reader says "stop adhd mode" or "normal mode", confirm in one line and drop these rules for the rest of the session.`

// ── Work rules ────────────────────────────────────────────────────────────────
// Habits /tm-audit kept finding in real sessions. Every turn re-reads the whole context,
// so anything that grows it (a file read twice, a dump of bytes, a review done inline) is paid for again and again.

const WORK_RULES = `## Work rules (token budget)
1. Reviews and audits that span many files: run them as an agent with subagents. Split the files between subagents, have each return findings only, and keep just the conclusions in this session.
2. Read each file once. Read the whole file, or the parts you need, a single time and work from that. Read again only after the file changed (your own Edit already confirms the change; don't re-read to check it).
3. Never move a file by printing it: no base64, \`cat\` of a binary, or \`head -c\` chunks to copy bytes between machines. Use a copy tool (scp, gh, git push/fetch, a staging or upload tool) or write it to disk.
4. Keep command output small: filter with grep/head/--jq before it reaches the transcript.`

// Agents cannot invoke the slash commands, so tell them the shell form exists
const CLI_RULE = `## tm commands
The /tm-* slash commands only work when the user types them. Run the same thing yourself in the shell: /tm-<name> is \`tm <name>\` (/tm-plan is \`tm plan\`, /tm-run is \`tm run\`). \`tm help\` lists them.`

// ── Task context for prompt injection ────────────────────────────────────────

function taskContext(task: Task, detail?: StepDetail | null, spec?: Spec | null, autonomy: Autonomy = "guided"): string {
  const stepList = task.steps.map(s => {
    const mark = s.status === "done" ? "✓" : s.status === "active" ? "▶" : "○"
    return `  ${mark} ${s.n}. ${s.title}`
  }).join("\n")
  const activeStep = task.steps.find(s => s.n === task.activeStep)

  const lines: string[] = [
    `## Active task: ${task.id} — ${task.title}`,
    "",
    `Steps:\n${stepList}`,
    "",
    `Current step (${task.activeStep}/${task.steps.length}): ${activeStep?.title ?? "?"}`,
  ]

  if (detail) {
    if (detail.body)             lines.push("", detail.body)
    if (detail.acceptance.length) {
      lines.push("", "Acceptance criteria:")
      detail.acceptance.forEach(a => lines.push(`  - [ ] ${a}`))
    }
    if (detail.refs.length) {
      lines.push("", "References:")
      detail.refs.forEach(r => lines.push(`  - ${r}`))
    }
    if (detail.owns?.length)   lines.push("", `Edit only: ${detail.owns.join(", ")}`)
    if (detail.checks?.length) lines.push("", `Checks that must pass: ${detail.checks.map(c => "`" + c + "`").join(", ")}`)
    if (detail.gate && detail.gate !== "none") lines.push("", `Gate: ${detail.gate} review before dependents start`)
  }
  const deps = effectiveDeps(task.activeStep, detail)
  if (detail?.deps) lines.push("", `Depends on step(s): ${deps.length ? deps.join(", ") : "none"}`)

  if (spec) {
    lines.push("", `Spec: ${formatSpecStatus(spec)}. Never go past the stop line (${spec.stopLine}).`)
    if (spec.goal) lines.push(`Goal: ${spec.goal.split("\n")[0]}`)
    if (spec.openQuestions.length) {
      lines.push("Open questions (ask the user; record answers with /tm-spec answer <n> <text>):")
      spec.openQuestions.forEach((q, i) => lines.push(`  ${i + 1}. ${q}`))
    }
  }

  if (task.notes) lines.push("", `Task description: ${task.notes}`)

  lines.push("", "After a milestone (commit, decision, finding, rejected approach) checkpoint:",
    `\`tm checkpoint ${task.id} --handoff-stdin "<one line>"\` with the new handoff on stdin.`)

  if (autonomy === "guided") {
    lines.push("", "When this step is complete, tell the user to run `/tm-done`.")
  } else {
    lines.push(
      "",
      `Autonomy: ${autonomy}. When this step is complete, close it yourself with evidence:`,
      "pipe JSON to `tm done --evidence -`, shaped {\"acceptance\":[{\"item\":\"<criterion>\",\"proof\":\"<command output, file:line or test name>\"}],\"unverified\":[\"<what you could not check>\"],\"notes\":\"...\"}.",
      "Every acceptance criterion needs a proof. tm re-runs the checks; if one fails, fix it and try again.",
      detail?.gate && detail.gate !== "none"
        ? "This step is gated: after tm done it waits in review until the user runs `tm accept`. Stop there and tell them."
        : autonomy === "auto-task"
          ? "Then run `tm next`; in auto-task, /tm-run coordinates the remaining steps as parallel workers until a gate or the stop line."
          : "Then stop and tell the user the step is done; they start the next one.",
    )
  }
  return lines.join("\n")
}

const homeDir = async ($: EngineInterface) => (await $.env.get("HOME")) ?? ""

// This session's id, as its hooks and shell commands get it; without one the session holds no task
const sessionId = async ($: EngineInterface) =>
  (await $.process.hookEnv().catch((): Record<string, string> => ({}))).CLAUDE_CODE_SESSION_ID ||
  (await $.env.get("CLAUDE_CODE_SESSION_ID")) || (await $.env.get("CLAUDE_SESSION_ID")) || ""

// ── Register ──────────────────────────────────────────────────────────────────

// ── Shared helpers (call these instead of $.command.run from inside hooks) ────

// Runs a tm command, as this session, on the task it holds
async function tm($: EngineInterface, args: readonly string[], cwd: string, taskId?: string, stdin?: string) {
  const r = await runTm((argv, init) => $.process.run(argv, init), args, { cwd, sessionId: await sessionId($), taskId, stdin })
  cardsDrawn.push(...r.out.match(/^::orca-visual.*$/gm) ?? [])
  return r
}

// Orca draws a card only inside a model's reply, never in command output. So a command that drew one drops the
// same table from its own reply and has the model post the card lines. Elsewhere the text table stays.
const cardsDrawn: string[] = []

async function showCards($: EngineInterface, run: () => Promise<Reply>): Promise<Reply> {
  cardsDrawn.length = 0
  const reply = await run()
  const cards = cardsDrawn.splice(0)
  if (!cards.length) return reply
  let text = reply.text.replace(/^(Put this line in your reply.*|::orca-visual.*|[┌│├└].*)\n?/gm, "")
  const report = text.indexOf("\n📊")
  if (report !== -1 && cards.some(c => c.includes(" report\""))) text = text.slice(0, report)
  $.clock.after(0, () => {
    void $.prompt.submit({ text: `Message from tm for the user. Reply with exactly these lines, outside any code block, and use no tool:\n\n${cards.join("\n")}` }).catch(() => null)
  })
  return { ...reply, text: text.trimEnd() }
}

// The fork sees this conversation, so it can say what was decided; a failed one never costs the old handoff.
// It knows nothing of what happens while it writes, so the handoff's time (asOf) is taken before.
async function forkHandoff($: EngineInterface, id: string, slug: string, stepN: number, isClosing = false): Promise<{ written: string; asOf: string }> {
  const asOf = new Date().toISOString()
  $.ui.toast("Writing the handoff…")
  const reply = await $.model.fork({ prompt: handoffPrompt({ id, slug, step: stepN, isClosing }) }).catch(() => null)
  return { written: reply?.isAnswered ? reply.text : "", asOf }
}

// isWritten: the file now holds what the fork wrote, not the previous handoff marked stale
async function doWriteHandoff($: EngineInterface, slug: string, id: string, stepN: number): Promise<{ ok: boolean; isWritten: boolean; text: string }> {
  const { written, asOf } = await forkHandoff($, id, slug, stepN)
  const r = await tm($, ["handoff", "--from-stdin", "--as-of", asOf], await read($, hereRootAtom), id, written)
  const said = r.out.split("\n").filter((l, i) => i === 0 || l.startsWith("WARNING:")).join("\n")
  return { ok: r.ok, isWritten: r.ok && isWrittenHandoff(said), text: r.ok ? said : `Handoff not written: ${r.out}` }
}

const isWrittenHandoff = (out: string) => out.startsWith(HANDOFF_RESULT.written)

// The pane and prompt show this task, or none
async function showTask($: EngineInterface, task: Task | null) {
  const home = await homeDir($)
  if (task) update($, projectRootAtom, (old) => expandHome(task.projectRoot, home) || old)
  update($, activeTaskId,    () => task?.id ?? "")
  update($, activeTaskSlug,  () => task?.slug ?? "")
  update($, activeTaskTitle, () => task?.title ?? "")
  update($, activeStepN,     () => task?.activeStep ?? 0)
  update($, totalStepsN,     () => task?.steps.length ?? 0)
  update($, stepTitle,       () => task?.steps.find(s => s.n === task.activeStep)?.title ?? "")
  if (task) await loadStats($, task.id)
  else update($, statsAtom, () => null)
}

// Numbers for the pane; an installed tm without `stats` leaves the pane without them
async function loadStats($: EngineInterface, id: string) {
  let stats: TaskStats | null = null
  try {
    const r = await tm($, ["stats", id, "--json"], await read($, hereRootAtom))
    const parsed = r.ok ? JSON.parse(r.out) : null
    if (Array.isArray(parsed?.steps)) stats = parsed
  } catch { /* no stats */ }
  update($, statsAtom, () => stats)
}

// The session's pointer decides: another session may have finished the task, or this one attached another
async function refresh($: EngineInterface, sid?: string) {
  try {
    const id = sid || await sessionId($)
    if (!id) return
    const task = await resolveActiveTask((p) => $.fs.read(p), await homeDir($), id)
    const had = await read($, activeTaskId)
    await showTask($, task)
    if (had && !task) await $.ui.toast(`${had} is finished or detached: this session has no task`, { place: "bar", key: "tm-active" })
  } catch { /* an unreadable store keeps what is shown */ }
}

const configAtom = atom({ plugin: "tm", key: "config" } as const, CONFIG_DEFAULTS)

// Only the keys saved by /tm-config, so they can override the plugin options.
async function loadConfig(read: (p: string) => Promise<string>, home: string): Promise<Partial<TmConfig>> {
  try {
    const raw = await read(storePaths(home).configJson)
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return {}
    return Object.fromEntries(
      Object.entries(parsed).filter(([k]) => k in CONFIG_DEFAULTS),
    ) as Partial<TmConfig>
  } catch { return {} }
}

type Told = { readonly why: string; readonly next: string }
const BY_USER: Told = { why: "The user resumed a tm task.", next: "Act on an ACTION line if there is one. Start no work on the step until the user says so." }

// Attaches the task to this session. text is for the person, context for the model
async function resumeTask($: EngineInterface, target: string, told = BY_USER): Promise<{ ok: boolean; text: string; context: string }> {
  const r = await tm($, ["resume", "--", target], await read($, hereRootAtom))
  if (!r.ok) return { ok: false, text: r.out, context: "" }
  await refresh($)
  // the CLI's first three lines: the task, whether this session now holds it, and the handoff's state
  const [head = "", status = "", state = ""] = r.out.split("\n")
  const behind = state !== "Handoff state: current"
  return {
    ok: true,
    text: `${head.replace(/^# /, "")}\n${status}\n${behind ? "The handoff is behind: see the digest Claude got." : "Handoff is current."}`,
    context: `${told.why} \`tm resume\` printed:\n\n${r.out}\n\n${told.next}`,
  }
}

// An Orca native chat keeps the session id it started the chat with: after /clear it drops what the new session
// says and resumes the old one with its whole history. So there tm stops, and the user starts a new chat. A terminal
// in Orca is not such a chat.
const isOrcaChat = async ($: EngineInterface) => !!await $.env.get("ORCA_STRUCTURED_SESSION")

// Clears the conversation, then resumes the task in it. Never in an Orca chat. Only from a timer: /clear waits for
// the turn or command that asks for it. Not through /tm-resume: a plugin's own hooks do not answer the commands it runs.
// Returns what failed and what to type, or null. A failed clear leaves the session on its old task.
// /clear answers before the new conversation's start hook has put back the folder and settings, so it waits for that.
let sessionStarted = () => {}
async function clearAndResume($: EngineInterface, id: string, told = BY_USER): Promise<string | null> {
  let isCleared = false
  try {
    const started = new Promise<void>(resolve => { sessionStarted = resolve })
    await $.command.run({ command: "clear" })
    await Promise.race([started, $.clock.sleep(5000)])
    isCleared = true
    const r = await resumeTask($, id, told)
    if (!r.ok) throw new Error(r.text)
    await $.session.append({ message: { type: "user", content: [{ type: "text", text: r.context }] } })
    await $.session.append({ message: { type: "system", content: [{ type: "text", text: r.text }] } })
    return null
  } catch (err) {
    return `${err instanceof Error ? err.message : err}. Run ${isCleared ? "" : "/clear, then "}/tm-resume ${id}`
  }
}

// Folder and settings. Needed again after a /clear: the engine empties the plugin's state
async function setUp($: EngineInterface, seed: TmConfig): Promise<{ cwd: string; home: string }> {
  const cwd  = await $.session.cwd()
  const home = await homeDir($)
  const root = await findProjectRoot((p) => $.fs.stat(p), (p) => $.fs.read(p), cwd, home)
  update($, projectRootAtom, () => root)
  update($, hereRootAtom, () => root)
  // /tm-config choices survive restarts: the saved file wins over the plugin options
  const fileCfg = await loadConfig((p) => $.fs.read(p), home)
  update($, configAtom, () => ({ ...seed, ...fileCfg }))
  return { cwd, home }
}

// ── Context governor ──────────────────────────────────────────────────────────
// Soft limit: the session restarts once a step closes. Hard limit: it stops mid-step. A restart is a handoff, /clear,
// tm resume and a new turn. /clear empties $.state, so the count of restarts is in $.store. The rest belongs to one
// conversation and goes with it: closedSeen (steps closed when the context was last under the limits) and governorHeld
// (the task and its closed steps when the governor gave up; a newly closed step makes it stale).

let mainTurn = 0  // main-loop turns begun here (and commands that clear): a restart asked for by an earlier one is out of date

type Overflow = { act: "stop" | "pause"; task: Task; closed: number; hasClosed: boolean; tokens: number; isHard: boolean }

const closedSteps = (task: Task) => task.steps.filter(s => s.status === "done" || s.status === "skipped" || s.status === "review").length
const commas = (n: number) => n.toLocaleString("en-US")
const heldKey = (id: string, closed: number) => `${id}:${closed}`
const restartKey = (id: string) => `governor:${id}`

// Restarts since a step last closed
async function restartsSince($: EngineInterface, id: string, closed: number): Promise<number> {
  const saved = await $.store.get(restartKey(id)) as { closed?: number; restarts?: number } | undefined
  return saved?.closed === closed ? saved.restarts ?? 0 : 0
}

// Subagents that still work: /clear would cut them off
const runningAgents = async ($: EngineInterface) =>
  (await $.agent.list()).filter(a => LIVE.has(a.status)).length

// An Orca worker's brief is in its conversation, so it is never cleared: `tm hook` tells it to hand off
async function isWorker($: EngineInterface): Promise<boolean> {
  if (await $.env.get("TM_ROLE") === "worker") return true
  return (await $.session.messages()).some(m =>
    m.role === "user" && m.text.includes("You are a dispatched worker") && /^tm [A-Za-z]+-\d+ step \d+:/m.test(m.text))
}

// Whether the main session has to stop now. null: no, also without a task or without a known context size.
async function overflow($: EngineInterface): Promise<Overflow | null> {
  const id = await read($, activeTaskId), slug = await read($, activeTaskSlug)
  if (!id || !slug) return null
  const cfg = await read($, configAtom)
  const usage = claudeModUsage((await $.session.usage()).context)
  const now = decide(usage, cfg)
  if (!("tokens" in now)) return null  // off or unknown
  const task = await loadTask((p) => $.fs.read(p), await homeDir($), slug)
  if (!task || task.status === "done") return null

  const closed = closedSteps(task)
  const seen = await read($, closedSeen)
  const isNewBase = now.state === "ok" || seen.task !== id || closed < seen.closed
  if (isNewBase && (seen.task !== id || seen.closed !== closed)) update($, closedSeen, () => ({ task: id, closed }))
  const isHard = now.state === "hard"
  const hasClosed = !isNewBase && closed !== seen.closed
  if (!isHard && !hasClosed) return null

  if (await read($, governorHeld) === heldKey(id, closed) || await isWorker($)) return null
  const isPaused = decide(usage, cfg, await restartsSince($, id, closed)).state === "pause"
  return { act: isPaused ? "pause" : "stop", task, closed, hasClosed, tokens: now.tokens, isHard }
}

// tm commands, with text piped or written into them. Not tm run: it hands out steps nobody would start.
function isTmCommand(command: string): boolean {
  const parts = command
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n?[ \t]*\2(?=\n|$)/g, "$3")
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "x")
    .split(/&&|\|\||(?<!>)&(?!>)|[;|\n]/)
    .map(p => p.trim().replace(/^(?:\w+=\S*\s+)+/, "").split(/\s+/))
    .filter(w => w[0])
  const isTm = (w: string[]) => /^(?:\S*\/)?tm$/.test(w[0]!)
  return parts.some(isTm) && parts.every(w => isTm(w) ? w[1] !== "run" : /^(?:cd|cat|echo|printf)$/.test(w[0]!))
}

// Tools that ask, report or stop something; every other one is work
const CONTROL_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode", "SendMessage", "TaskStop", "TaskOutput", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TodoWrite"])

function stopText(o: Overflow, isChat: boolean): string {
  return `tm context governor: this conversation holds ${commas(o.tokens)} tokens, over its ${o.isHard ? "hard" : "soft"} limit${o.isHard ? "" : ", and a step has just closed"}. ` +
    "This call was refused and no part of it ran. Start no more work; tm commands still run, except tm run. End your turn now with one line on where you stopped. " +
    (isChat ? `tm then writes the handoff, and ${o.task.id} goes on in a new chat.` : `tm then writes the handoff, clears the conversation and continues ${o.task.id} here.`)
}

// Gives up until a step closes, the conversation changes or /tm-governor on. Claude says why: a chat app may show
// neither toasts nor command output, but it shows a reply. Only from a timer, as clearAndResume.
async function holdGovernor($: EngineInterface, id: string, closed: number, text: string) {
  update($, governorHeld, () => heldKey(id, closed))
  $.ui.toast(text, { place: "bar", key: "tm-governor" })
  await $.prompt.submit({ text: `Message from tm for the user. Reply with exactly this text and use no tool:\n\n${text}` }).catch(() => null)
}

// After a resume the user asked for: a short summary and a question. Only the context governor goes on by itself.
async function askToGoOn($: EngineInterface, id: string) {
  try {
    await $.prompt.submit({ text: `Message from tm for the user: ${id} is resumed. Act on an ACTION line if there is one. Then reply with at most four short lines: the task, the step (n of m), where it stopped, and what waits for the user. End by asking whether to go on.` })
  } catch (err) {
    $.ui.toast(`${id} is resumed, but no turn started: ${err instanceof Error ? err.message : err}. Send a message to continue`, { place: "bar", key: "tm-active" })
  }
}

// Once the hook or command that asks for it is over
function restartLater($: EngineInterface, o: Overflow, turn: number, hasHandoff = false) {
  $.clock.after(0, () => {
    void restart($, o, turn, hasHandoff).catch((err: unknown) =>
      $.ui.toast(`${o.task.id}: restart failed: ${err instanceof Error ? err.message : err}`, { place: "bar", key: "tm-governor" }))
  })
}

async function restart($: EngineInterface, o: Overflow, turn: number, hasHandoff = false) {
  const { id, slug, activeStep } = o.task
  // a newer turn checks the limits again when it ends
  const isLate = async () => turn !== mainTurn || await read($, activeTaskId) !== id || await runningAgents($) > 0 ||
    (await read($, configAtom)).governor === "off"
  if (await isLate()) return
  if (!hasHandoff) {
    const handoff = await doWriteHandoff($, slug, id, activeStep)
    if (await isLate()) return
    if (!handoff.isWritten) {
      return holdGovernor($, id, o.closed, `${id}: the context is full (${commas(o.tokens)} tokens), but no new handoff could be written, so nothing was cleared: ${handoff.text.split("\n")[0]}. Run /tm-governor on to try again, or /tm-handoff, then /tm-resume ${id} in a new conversation.`)
    }
  }
  if (await isOrcaChat($)) {
    return holdGovernor($, id, o.closed, `${id}: the context is full (${commas(o.tokens)} tokens) and the handoff is saved. Start a new chat and type /tm-resume ${id}.`)
  }
  await $.store.set(restartKey(id), { closed: o.closed, restarts: await restartsSince($, id, o.closed) + 1 })

  const spec = await loadSpec((p) => $.fs.read(p), await homeDir($), slug)
  const auto = effectiveAutonomy(spec, (await read($, configAtom)).autonomy)
  const isRun = auto === "auto-task" && !!spec && specState(spec) === "approved"
  const task = await loadTask((p) => $.fs.read(p), await homeDir($), slug) ?? o.task
  const step = task.activeStep
  const failed = await clearAndResume($, id, {
    why: `tm cleared the conversation because its context was full, and resumed the task.`,
    next: `Begin your reply with this line: "tm: the context was full (${commas(o.tokens)} tokens), so the conversation was cleared. Now at ${id}, step ${step}."\n` +
      "Act on an ACTION line if there is one. If the handoff waits for a decision of the user, ask for it and stop.",
  })
  if (failed) return holdGovernor($, id, o.closed, `${id}: the handoff is saved, but the restart failed: ${failed}.`)
  try {
    if (isRun) await $.command.run({ command: "tm:tm-run", args: id })
    else await $.prompt.submit({ text: `Continue step ${step} of ${id} from its handoff.` })
  } catch (err) {
    $.ui.toast(`${id} is resumed, but no turn started: ${err instanceof Error ? err.message : err}. Send a message to continue`, { place: "bar", key: "tm-governor" })
  }
}

// ── Subagent workers ──────────────────────────────────────────────────────────
// A worker over the hard limit is told once to save a handoff and return. It is never stopped or refused a call, and
// the main session starts no second worker for its step before it has returned.

const toldTurns = new Set<string>()  // worker runs already told
const LIVE = new Set(["pending", "running", "waiting"])

// The step a prompt hands out: a worker brief is recognised by its first line
function briefStep(prompt: string): Worker | null {
  const text = prompt.replace(/^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/, "").trimStart()
  const m = /^# Worker brief: ([A-Za-z]+-\d+) step (\d+)\b/.exec(text)
  return m ? { taskId: m[1]!, step: Number(m[2]) } : null
}

// The step a subagent works on, from the prompt it was started with
async function agentStep($: EngineInterface, agentId: string): Promise<Worker | null> {
  const rows = await $.session.messages({ agentId })
  if ("deny" in rows) return null
  return briefStep(rows.find(m => m.role === "user" && m.text.trim())?.text ?? "")
}

// The wrap-up of tm hook, but a subagent reports with its last reply, not through Orca
const subagentWrapUp = (w: Worker) =>
  wrapUpText(w).replace(/^2\. .*$/m, () => `2. Make your last reply one line for the coordinator: \`handoff ${w.step}: <done; left>\`.`)

// After a model step of a subagent that called tools: the message waits until those calls are done
async function tellWorker($: EngineInterface, agentId: string, turnId: string, tokens: number) {
  if (toldTurns.has(turnId)) return
  const agent = (await $.agent.list()).find(a => a.id === agentId)
  const usage = claudeModUsage({ tokens, window: agent?.contextWindowSize })
  if (decide(usage, await read($, configAtom)).state !== "hard") return
  const worker = await agentStep($, agentId)
  if (!worker) return
  const home = await homeDir($)
  const found = findTask(await loadIndex((p) => $.fs.read(p), home), worker.taskId)
  const task = found.ok ? await loadTask((p) => $.fs.read(p), home, found.entry.slug) : null
  if (task?.steps.find(s => s.n === worker.step)?.status !== "running") return
  const sent = await $.session.append({ agentId, message: { type: "user", content: [{ type: "text", text: subagentWrapUp(worker) }] } })
  if (sent && "deny" in sent) return   // tried again after the next step
  toldTurns.add(turnId)
  $.ui.toast(`Step ${worker.step} worker at ${commas(tokens)} tokens: told to hand off`, { place: "bar", key: "tm-governor" })
}

// The steps a shell command hands to new workers
function redispatched(command: string, activeId: string): Worker[] {
  return [...command.matchAll(/(?:^|[;&|\n(])\s*(?:\w+=\S*\s+)*(?:\S*\/)?tm\s+run\b([^;&|\n]*)/g)].flatMap(([, args = ""]) => {
    const step = /--redispatch\s+(\d+)/.exec(args)?.[1]
    return step ? [{ taskId: /\b[A-Za-z]+-\d+\b/.exec(args)?.[0] ?? activeId, step: Number(step) }] : []
  })
}

// Why these steps cannot get a new worker yet, or null
async function stillWorking($: EngineInterface, wanted: readonly Worker[]): Promise<string | null> {
  if (!wanted.length) return null
  for (const agent of (await $.agent.list()).filter(a => LIVE.has(a.status))) {
    const w = await agentStep($, agent.id)
    if (w && wanted.some(x => x.step === w.step && x.taskId.toUpperCase() === w.taskId.toUpperCase())) {
      return `tm: the worker on step ${w.step} of ${w.taskId} (agent ${agent.id}) has not returned. Wait for its last reply, then hand the step to a new worker.`
    }
  }
  return null
}

// ── The /tm commands ──────────────────────────────────────────────────────────
// Top-level functions, so a command can also be run from a prompt (runTyped); Claude Code follows $ only into these.

type Typed = { readonly args?: string }
type Reply = { text: string; isTextDisplayOnly?: true; context?: string[] }

async function runHelp($: EngineInterface): Promise<Reply> {
  await refresh($)
  const taskId = await read($, activeTaskId)
  if (!taskId) return { text: helpText() }
  const slug = await read($, activeTaskSlug)
  const spec = slug ? await loadSpec((p) => $.fs.read(p), await homeDir($), slug) : null
  return { text: helpText({
    taskId,
    taskTitle: await read($, activeTaskTitle),
    steps: await read($, totalStepsN),
    specStatus: spec ? specState(spec) : undefined,
  }) }
}

async function runList($: EngineInterface): Promise<Reply> {
  const idx  = await loadIndex((p) => $.fs.read(p), await homeDir($))
  if (!idx.tasks.length) return { text: "No tasks. Use /tm-new <title> to create one." }
  const lines = idx.tasks.map(t => {
    const marker = t.status === "active" ? "▶" : t.status === "done" ? "✓" : "○"
    const bar = "█".repeat(Math.round((t.activeStep / t.totalSteps) * 5)) +
                "░".repeat(5 - Math.round((t.activeStep / t.totalSteps) * 5))
    return `${marker} ${t.id}  ${bar} ${t.activeStep}/${t.totalSteps}  ${t.title}`
  })
  return { text: lines.join("\n") }
}

async function runNew($: EngineInterface, e: Typed): Promise<Reply> {
  const title = e.args?.trim()
  if (!title) return { text: "Usage: /tm-new <task title>" }

  const root = await read($, hereRootAtom)
  const made = await tm($, ["new", "--from-stdin"], root, undefined, JSON.stringify({ title, steps: [], draft: true }))
  const id = made.ok ? /✓ (TM-\d+):/.exec(made.out)?.[1] : undefined
  if (!id) return { text: made.out }
  const found = findTask(await loadIndex((p) => $.fs.read(p), await homeDir($)), id)
  const slug = found.ok ? found.entry.slug : ""
  // a chat takes one task: this one is taken in a cleared chat
  const current = await read($, activeTaskId)
  if (current && current !== id) {
    const moved = await runSwitch($, { ...e, args: id })
    return { text: `Created ${id}: ${title}\n${moved.text}` }
  }
  update($, projectRootAtom, () => root)

  update($, activeTaskId,    () => id)
  update($, activeTaskSlug,  () => slug)
  update($, activeTaskTitle, () => title)
  update($, activeStepN,     () => 0)
  update($, totalStepsN,     () => 0)
  update($, stepTitle,       () => "")

  return { text: `Created ${id}: ${title} (draft spec, stop line pr)\n\nNext: /tm-plan to propose the steps and open questions (add notes after it to steer the plan).` }
}

async function runStatus($: EngineInterface): Promise<Reply> {
  await refresh($)
  const id     = await read($, activeTaskId)
  const title  = await read($, activeTaskTitle)
  const step   = await read($, activeStepN)
  const total  = await read($, totalStepsN)
  const stitle = await read($, stepTitle)
  const pct    = await read($, contextPct)
  if (!id) return { text: "No active task. Use /tm-new <title>." }
  const slug = await read($, activeTaskSlug)
  const spec = slug ? await loadSpec((p) => $.fs.read(p), await homeDir($), slug) : null
  const auto = effectiveAutonomy(spec, (await read($, configAtom)).autonomy)
  const specLine = spec ? `\n${formatSpecStatus(spec)}` : ""
  const autoLine = `\nAutonomy: ${auto}`
  await tm($, ["status"], await read($, hereRootAtom), id)   // draws the Orca card
  return { text: `${id}: ${title}\nStep ${step}/${total}: ${stitle}${specLine}\nContext: ${pct}%${autoLine}${slug ? await statusBlock($, slug) : ""}` }
}

async function runNext($: EngineInterface): Promise<Reply> {
  await refresh($)
  const slug = await read($, activeTaskSlug)
  if (!slug) return { text: "No active task." }
  // the CLI answers: it also knows what other tasks in this checkout are doing
  return { text: (await tm($, ["next"], await read($, hereRootAtom), await read($, activeTaskId))).out }
}

// What `tm done` printed of the completion report: without the card line, which only a model's reply can use,
// and without the command for the analysis, which the mod offers as a question
function reportText(out: string): string {
  const from = out.indexOf("\n📊")
  if (from === -1) return ""
  return out.slice(from).split("\n")
    .filter(l => !/^(Put this line in your reply|::orca-visual|Analyse it for waste:)/.test(l)).join("\n").trimEnd()
}

// Asked after the report is on screen. No, another answer or a dismissed dialog does nothing.
async function offerAnalysis($: EngineInterface, id: string, cwd: string): Promise<void> {
  const yes = "Analyse"
  const answer = await $.ui.ask(`Analyse ${id} for wasted work?`, ["No", yes]).catch(() => "")
  if (answer !== yes) return
  const r = await tm($, ["analyse", id], cwd)
  $.ui.log(r.out)
}

// The table and the detail lines under a reply that keeps only the first line of what the CLI printed
async function statusBlock($: EngineInterface, slug: string): Promise<string> {
  const home = await homeDir($)
  const task = await loadTask((p) => $.fs.read(p), home, slug)
  if (!task) return ""
  const handoff = await $.fs.read(taskPaths(home, slug).handoffMd).then(String, () => null)
  // a finished task is asked about its analysis, so no command for it here
  const details = detailLines(task, handoff, "/tm-done").filter(l => !l.startsWith("Do: tm analyse"))
  return `\n\n${stepListText(task, "steps", nextLine(task), details)}`
}

async function runDone($: EngineInterface): Promise<Reply> {
  await refresh($)
  const root = await read($, projectRootAtom)
  const slug = await read($, activeTaskSlug)
  if (!slug) return { text: "No active task." }

  const home = await homeDir($)
  const task = await loadTask((p) => $.fs.read(p), home, slug)
  if (!task) return { text: "Task file not found." }

  const cfg0 = await read($, configAtom)
  const auto = effectiveAutonomy(await loadSpec((p) => $.fs.read(p), home, slug), cfg0.autonomy)
  if (auto !== "guided") {
    return { text: `Autonomy is ${auto}: close steps with \`tm done --evidence <file|->\` so checks re-run and every acceptance item has proof.` }
  }

  const id    = await read($, activeTaskId)
  const stepN = await read($, activeStepN)
  const { written, asOf } = await forkHandoff($, id, slug, stepN, true)
  const done = await tm($, ["done", "--handoff-stdin", "--as-of", asOf], await read($, hereRootAtom), id, written)
  if (!done.ok) return { text: done.out }
  await loadStats($, id)
  const handoff = done.out.split("\n")[0]
  const updated = await loadTask((p) => $.fs.read(p), home, slug)
  if (!updated) return { text: done.out }

  const over = await overflow($)
  if (over?.act === "stop") restartLater($, over, ++mainTurn, isWrittenHandoff(handoff))   // ends one already on its way

  const nextStep = updated.steps.find(s => s.status === "active")
  update($, activeStepN, () => updated.activeStep)
  update($, stepTitle,   () => nextStep?.title ?? "")

  if (updated.status === "done") {
    let extra = ""
    const cfg = await read($, configAtom)
    if (task.ghIssue && cfg.ghIssues === true) {
      try {
        const { exitCode } = await $.process.run(["gh", "issue", "close", String(task.ghIssue)], { cwd: expandHome(task.projectRoot, home) || root })
        extra = exitCode === 0 ? `\nGH issue #${task.ghIssue} closed.` : ""
      } catch { /* gh not available */ }
    }
    const cwd = await read($, hereRootAtom)
    $.clock.after(0, () => { void offerAnalysis($, id, cwd) })
    return { text: `✓ ${task.id} complete — all ${task.steps.length} steps done.${extra}\n${handoff}${await statusBlock($, slug)}${reportText(done.out)}` }
  }
  return { text: `✓ Step ${task.activeStep} done.\n${handoff}${await statusBlock($, slug)}${over?.act === "stop" ? `\nThe context holds ${commas(over.tokens)} tokens: ${await isOrcaChat($) ? `start a new chat and type /tm-resume ${task.id}` : `the conversation is cleared and ${task.id} resumed here`}.` : ""}` }
}

async function runHandoff($: EngineInterface): Promise<Reply> {
  await refresh($)
  const slug  = await read($, activeTaskSlug)
  const id    = await read($, activeTaskId)
  const stepN = await read($, activeStepN)
  if (!slug || !id) return { text: "No active task." }
  const { ok, text } = await doWriteHandoff($, slug, id, stepN)
  if (!ok) return { text }
  return { text: `${text}\n${taskPaths("~", slug).handoffMd}${await statusBlock($, slug)}` }
}

async function runCheckpoint($: EngineInterface, e: Typed): Promise<Reply> {
  await refresh($)
  const line = (e.args ?? "").trim()
  if (!line) return { text: "Usage: /tm-checkpoint <one line on what changed>" }
  const id = await read($, activeTaskId)
  if (!id) return { text: "No active task — use /tm-resume <id> first" }
  const { written, asOf } = await forkHandoff($, id, await read($, activeTaskSlug), await read($, activeStepN))
  const r = await tm($, ["checkpoint", id, "--handoff-stdin", "--as-of", asOf, "--", line], await read($, hereRootAtom), undefined, written)
  return { text: r.ok ? r.out : `Checkpoint not saved: ${r.out}` }
}

// Another task than this chat's is taken the way /tm-switch takes it
async function isOtherTask($: EngineInterface, target: string): Promise<boolean> {
  const current = await read($, activeTaskId)
  if (!current) return false
  const found = findTask(await loadIndex((p) => $.fs.read(p), await homeDir($)), target)
  return found.ok && found.entry.id !== current && found.entry.status !== "done"
}

async function runResume($: EngineInterface, e: Typed): Promise<Reply> {
  await refresh($)
  const target = e.args?.trim() || await read($, activeTaskId)
  if (!target) return { text: "Usage: /tm-resume <task-id>" }
  if (await isOtherTask($, target)) return runSwitch($, { ...e, args: target })
  const r = await resumeTask($, target)
  if (!r.ok) return { text: `Not resumed: ${r.text}` }
  $.clock.after(0, () => { void askToGoOn($, target) })
  return { text: r.text, isTextDisplayOnly: true, context: [r.context] }
}

async function runSwitch($: EngineInterface, e: Typed): Promise<Reply> {
  await refresh($)
  const targetId = e.args?.trim()
  if (!targetId) return { text: "Usage: /tm-switch <task-id>" }

  const home = await homeDir($)
  const found = findTask(await loadIndex((p) => $.fs.read(p), home), targetId)
  if (!found.ok) return { text: found.error ?? `Task not found: ${targetId}. Run /tm-list to see tasks.` }
  const { entry } = found

  const currentId = await read($, activeTaskId)
  if (currentId === entry.id) return { text: `${entry.id} is already active.` }
  if ((await loadTask((p) => $.fs.read(p), home, entry.slug))?.status === "done") return { text: `${entry.id} is done and cannot be switched to; read it with tm show ${entry.id}` }

  // Write handoff for current task
  let handoff = "No handoff written"
  if (currentId) {
    const curSlug  = await read($, activeTaskSlug)
    const curStepN = await read($, activeStepN)
    if (curSlug && (await loadTask((p) => $.fs.read(p), home, curSlug))?.status !== "done") {
      const r = await doWriteHandoff($, curSlug, currentId, curStepN)
      if (!r.ok) return { text: `${r.text}\nStill on ${currentId}.` }
      handoff = r.text
    }
  }

  mainTurn++   // ends a restart already on its way
  const saved = currentId ? `${currentId}: ${handoff}\n` : ""
  // a chat takes one task, and tm cannot clear an Orca chat
  if (await isOrcaChat($)) return { text: `${saved}Not switched: start a new chat and type /tm-resume ${entry.id}.` }
  $.clock.after(0, () => {
    void clearAndResume($, entry.id).then((failed) => failed
      ? $.ui.toast(`switch to ${entry.id} failed: ${failed}`, { place: "bar", key: "tm-active" })
      : askToGoOn($, entry.id))
  })
  return { text: `${saved}Switching to ${entry.id}: ${entry.title}. The conversation is cleared, then the task is resumed here.` }
}

async function runAttach($: EngineInterface, e: Typed): Promise<Reply> {
  const targetId = e.args?.trim()
  if (!targetId) return { text: "Usage: /tm-attach <task-id>" }
  await refresh($)
  if (await isOtherTask($, targetId)) return runSwitch($, { ...e, args: targetId })

  const home = await homeDir($)
  const here = await read($, hereRootAtom)
  const found = findTask(await loadIndex((p) => $.fs.read(p), home), targetId)
  if (!found.ok) return { text: found.error ?? `Task not found: ${targetId}` }
  const { entry } = found
  const entryRoot = expandHome(entry.projectRoot, home) || here

  // a finished task cannot be attached: the CLI says so
  const attached = await tm($, ["attach", entry.id], here)
  if (!attached.ok) return { text: attached.out }
  // also update projectRootAtom so subsequent commands work
  update($, projectRootAtom, () => entryRoot)

  const task = await loadTask((p) => $.fs.read(p), home, entry.slug)
  if (task) {
    await showTask($, task)
    if (!(await read($, paneOpen))) {
      await $.ui.open({ id: "tm-pane", title: `tm: ${task.id}` })
      update($, paneOpen, () => true)
    }
    const step = task.steps.find(s => s.n === task.activeStep)
    // persistent bar toast — visible on mobile where AbovePrompt band isn't shown
    await $.ui.toast(`${task.id} · ${task.activeStep}/${task.steps.length} · ${step?.title ?? ""}`, { place: "bar", key: "tm-active" })
    return { text: `Attached to ${task.id}: ${task.title}\nStep ${task.activeStep}/${task.steps.length}: ${step?.title ?? "?"}${await statusBlock($, entry.slug)}` }
  }

  return { text: `Attached to ${entry.id} (task.md not found in the store)` }
}

async function runPlan($: EngineInterface, e: Typed): Promise<Reply> {
  await refresh($)
  const id    = await read($, activeTaskId)
  const title = await read($, activeTaskTitle)
  const slug  = await read($, activeTaskSlug)

  // allow overriding the target task via arg
  const targetId = e.args?.trim() || id
  if (!targetId) return { text: "No active task. Use /tm-new <title> first." }

  const task = slug ? await loadTask((p) => $.fs.read(p), await homeDir($), slug) : null

  const USER = planRequest(targetId, title, task?.steps ?? [], e.args ?? "", await read($, configAtom))

  $.ui.toast("step-planner running…", { key: "tm-plan", place: "bar" })

  const r = await $.model.complete({ model: "sonnet", system: PLAN_SYSTEM, prompt: USER })

  if (!r.isAnswered) return { text: `step-planner failed: ${r.reason}` }

  return { text: `${r.text}\n\n---\nReply "approve" (or say what to change). Claude then saves it with \`tm plan ${targetId} --from-stdin\`: JSON {"steps": [{title, body, deps, owns, checks, gate, kind, agent, model, effort}], "goal": "...", "openQuestions": ["..."]}. Then /tm-spec to review and approve.` }
}

async function runAudit($: EngineInterface): Promise<Reply> {
  const messages = await $.session.messages()
  const calls = messages.flatMap(m => m.toolUses).map((t): AuditCall => ({
    name: t.tool,
    input: (t.input ?? {}) as Record<string, unknown>,
    isError: t.isError,
  }))
  return { text: formatAudit(auditCalls(calls), calls.length) }
}

async function runCost($: EngineInterface): Promise<Reply> {
  const usage = await $.session.usage()
  const ctx   = usage.context
  return { text: `Context: ${ctx.tokens?.toLocaleString() ?? "?"} / ${ctx.window.toLocaleString()} tokens (${Math.round(ctx.percent ?? 0)}%)` }
}

async function runDoctor($: EngineInterface, e: Typed): Promise<Reply> {
  const args = (e.args ?? "").trim().split(/\s+/).filter(Boolean)
  // exit 1 means a check failed; the report is on stdout all the same
  return { text: (await tm($, ["doctor", ...args], await read($, hereRootAtom))).out }
}

async function runConfig($: EngineInterface, e: Typed): Promise<Reply> {
  const args = (e.args ?? "").trim().split(/\s+/).filter(Boolean)
  const cfg  = await read($, configAtom)

  // /tm-config — show all
  if (args.length === 0) return { text: formatConfig(cfg, "/tm-config") }

  // /tm-config <key> <value>
  const [key, ...rest] = args
  const raw = rest.join(" ")
  if (!raw) return { text: `Usage: /tm-config <key> <value>\nKeys: ${Object.keys(CONFIG_DEFAULTS).join(", ")}` }

  const set = setConfig(cfg, key, raw)
  if (!set.ok) return { text: set.error }
  const saved = await tm($, ["config", key, raw], await read($, hereRootAtom))
  if (!saved.ok) return { text: saved.out }
  update($, configAtom, () => set.cfg)
  return { text: `✓ ${key} = ${set.value}  (saved to ${storePaths("~").configJson})` }
}

async function runGovernor($: EngineInterface, e: Typed): Promise<Reply> {
  await refresh($)
  const arg = (e.args ?? "").trim() || "status"
  if (arg !== "on" && arg !== "off" && arg !== "status") return { text: "Usage: /tm-governor on|off|status" }
  const id = await read($, activeTaskId), slug = await read($, activeTaskSlug)
  if (arg !== "status") {
    const saved = await runConfig($, { args: `governor ${arg}` })
    if ((await read($, configAtom)).governor !== arg) return saved
  }
  if (arg === "on") {
    update($, governorHeld, () => "")
    if (id) await $.store.delete(restartKey(id))
  }

  const cfg = await read($, configAtom)
  const usage = claudeModUsage((await $.session.usage()).context)
  const { soft, hard } = contextLimits(usage.window, cfg)
  const lines = [
    `Governor: ${cfg.governor} (every session with a tm task)`,
    `Limits here: soft ${commas(soft)}, hard ${commas(hard)} tokens`,
    `Context: ${usage.tokens === null ? "not known yet" : `${commas(usage.tokens)} tokens`}`,
  ]
  const task = slug ? await loadTask((p) => $.fs.read(p), await homeDir($), slug) : null
  if (!task) return { text: [...lines, "No active task, so this session is never stopped."].join("\n") }
  const closed = closedSteps(task)
  lines.push(`Restarts of ${id} since a step closed: ${await restartsSince($, id, closed)} of ${MAX_RESTARTS}`)
  if (await read($, governorHeld) === heldKey(id, closed)) lines.push("Paused here until a step closes or /tm-governor on")
  return { text: lines.join("\n") }
}

async function runSpec($: EngineInterface, e: Typed): Promise<Reply> {
  await refresh($)
  const id    = await read($, activeTaskId)
  const title = await read($, activeTaskTitle)
  const slug  = await read($, activeTaskSlug)
  if (!id || !slug) return { text: "No active task — use /tm-attach <id> first" }

  const args = (e.args ?? "").trim().split(/\s+/).filter(Boolean)
  if (args.length) return { text: (await tm($, ["spec", id, ...args], await read($, hereRootAtom))).out }

  const spec = await loadSpec((p) => $.fs.read(p), await homeDir($), slug) ?? emptySpec(id, title)
  const qs = spec.openQuestions.map((q, i) => `  ${i + 1}. ${q}`).join("\n")
  return { text: `${id}: ${formatSpecStatus(spec)}\nGoal: ${spec.goal || "(not written yet)"}${qs ? `\nOpen questions:\n${qs}` : ""}` }
}

async function runNote($: EngineInterface, e: Typed): Promise<Reply> {
  await refresh($)
  const note = (e.args ?? "").trim()
  if (!note) return { text: "Usage: /tm-note <text>" }

  const id = await read($, activeTaskId)
  if (!id) return { text: "No active task — use /tm-attach <id> first" }

  return { text: (await tm($, ["note", "--", note], await read($, hereRootAtom), id)).out }
}

async function runCommand($: EngineInterface, name: string, e: Typed): Promise<Reply | null> {
  switch (name) {
    case "tm": return runHelp($)
    case "tm-list": return runList($)
    case "tm-new": return runNew($, e)
    case "tm-status": return runStatus($)
    case "tm-next": return runNext($)
    case "tm-done": return runDone($)
    case "tm-handoff": return runHandoff($)
    case "tm-checkpoint": return runCheckpoint($, e)
    case "tm-resume": return runResume($, e)
    case "tm-switch": return runSwitch($, e)
    case "tm-attach": return runAttach($, e)
    case "tm-plan": return runPlan($, e)
    case "tm-audit": return runAudit($)
    case "tm-cost": return runCost($)
    case "tm-doctor": return runDoctor($, e)
    case "tm-config": return runConfig($, e)
    case "tm-governor": return runGovernor($, e)
    case "tm-spec": return runSpec($, e)
    case "tm-note": return runNote($, e)
    default: return null
  }
}

// A command pasted with a space or a line break before its slash: Claude Code takes it for text and the model would
// act on it in its own way. Runs the command instead; null when the prompt is anything else.
async function runTyped($: EngineInterface, prompt: string): Promise<string | null> {
  const m = /^\s+\/(tm(?:-[a-z]+)?)(?:[ \t]+([^\n]*))?\s*$/.exec(prompt)
  const name = m?.[1] ?? "", args = m?.[2]?.trim() ?? ""
  let reply: Reply | null = null
  if (name) await showCards($, async () => (reply = await runCommand($, name, { args })) ?? { text: "" }).then(shown => { if (reply) reply = shown })
  if (!reply) return null
  // the model sees a real command's output; a switch clears the conversation, so nothing is left for it to see
  if (name !== "tm-switch") {
    const text = reply.context?.join("\n\n") ?? `The user ran /${name} ${args}. It printed:\n\n${reply.text}`
    await $.session.append({ message: { type: "user", content: [{ type: "text", text }] } })
  }
  return reply.text
}

export const register: Register = (on, options) => {

  // plugin.json userConfig seeds defaults; ~/.tm/config.json (written by /tm-config) overrides them
  const seed = configFromPluginOptions(options)
  let lastSession = ""  // the session this process ran last: a fork starts from it

  // ── session.start ─────────────────────────────────────────────────────────

  on("session.start", async ($, e, next) => {
    const { cwd, home } = await setUp($, seed)
    const sid = await sessionId($)
    lastSession = sid
    const fresh = !(await $.session.turns().catch(() => 0))
    let task = await resolveActiveTask((p) => $.fs.read(p), home, sid)
    // a new session in a `tm worktree` folder starts on its task; a resumed one keeps what it had
    if (!task && sid && fresh) {
      const idx = await loadIndex((p) => $.fs.read(p), home).catch(() => null)
      const mine = idx && worktreeTask(idx.tasks, cwd, home)
      if (mine) {
        const attached = await tm($, ["attach", mine.id], cwd)
        if (attached.ok) task = await resolveActiveTask((p) => $.fs.read(p), home, sid)
        else await $.ui.toast(`${mine.id} not attached: ${attached.out}`, { place: "bar", key: "tm-active" })
      }
    }
    if (task) {
      await showTask($, task)
      await $.ui.open({ id: "tm-pane", title: `tm: ${task.id}` })
      update($, paneOpen, () => true)
      const sTitle = task.steps.find(s => s.n === task!.activeStep)?.title ?? ""
      await $.ui.toast(`${task.id} · ${task.activeStep}/${task.steps.length} · ${sTitle}`, { place: "bar", key: "tm-active" })
    }

    await $.command.register({ name: "tm",          description: "Task manager help: how to start a task, all commands" })
    await $.command.register({ name: "tm-list",    description: "List open tasks" })
    await $.command.register({ name: "tm-new",     description: "Create a new task — /tm-new <title>" })
    await $.command.register({ name: "tm-done",    description: "Mark active step done and write handoff" })
    await $.command.register({ name: "tm-status",  description: "Show active task status" })
    await $.command.register({ name: "tm-next",    description: "Show which steps can start now and why others wait" })
    await $.command.register({ name: "tm-handoff", description: "Write handoff doc for current step" })
    await $.command.register({ name: "tm-checkpoint", description: "Save a log line and a handoff from this conversation — /tm-checkpoint <line>" })
    await $.command.register({ name: "tm-resume",  description: "Attach a task and load what a fresh session needs — /tm-resume <id>" })
    await $.command.register({ name: "tm-attach",  description: "Attach this session to a task — /tm-attach <id>" })
    await $.command.register({ name: "tm-switch",  description: "Switch task: save the handoff, clear the conversation, resume the other task here — /tm-switch <id>" })
    await $.command.register({ name: "tm-plan",    description: "Propose steps and open questions for the active task (Sonnet)" })
    await $.command.register({ name: "tm-audit",   description: "Show session audit findings" })
    await $.command.register({ name: "tm-cost",    description: "Show token/cost breakdown" })
    await $.command.register({ name: "tm-config",  description: "Show or set tm config — /tm-config [key] [value]" })
    await $.command.register({ name: "tm-governor", description: "Context limits: hand off, clear and continue the task — /tm-governor on|off|status" })
    await $.command.register({ name: "tm-doctor",  description: "Check tm, Orca and the providers steps route to (read-only)" })
    await $.command.register({ name: "tm-note",    description: "Append a note to the active step — /tm-note <text>" })
    await $.command.register({ name: "tm-spec",    description: "Spec: show, approve, goal <text>, answer <n> <text>, ask <text>, stop <line>, autonomy <level>" })

    const result = await next(e)
    // auto-title session from active task
    return task
      ? { ...result, sessionTitle: `${task.id}: ${task.title}` }
      : result
  })

  // ── prompt.compose: inject task context, ADHD and work rules ─────────────

  on("prompt.compose", async ($, e, next) => {
    const result = await next(e)
    const sections = [...result.sections]

    const taskId = await read($, activeTaskId)
    const root   = await read($, projectRootAtom)
    if (taskId && root) {
      const slug   = await read($, activeTaskSlug)
      const stepN  = await read($, activeStepN)
      if (slug) {
        const read_ = (p: string) => $.fs.read(p)
        const home   = await homeDir($)
        const task   = await loadTask(read_, home, slug)
        const detail = task ? await loadStepDetail(read_, home, slug, stepN) : null
        const spec   = task ? await loadSpec(read_, home, slug) : null
        const auto   = effectiveAutonomy(spec, (await read($, configAtom)).autonomy)
        if (task) sections.push({ id: "tm:task-context", text: taskContext(task, detail, spec, auto), scope: "session" })
      }
    }

    sections.push({ id: "tm:cli", text: CLI_RULE, scope: "session" })

    const { adhdMode, workRules } = await read($, configAtom)
    if (adhdMode !== "off") sections.push({ id: "tm:adhd-rules", text: ADHD_RULES, scope: "session" })
    if (workRules !== "off") sections.push({ id: "tm:work-rules", text: WORK_RULES, scope: "session" })

    return { ...result, sections }
  })

  // ── prompt.submit: a pasted command ──────────────────────────────────────

  on("prompt.submit", async ($, e, next) => {
    const ran = e.command || e.isMeta || e.attachments?.length ? null : await runTyped($, e.text)
    // shown as the reason, on one line: Claude Code replaces line breaks there
    if (ran !== null) return { drop: `tm: ${ran.split("\n").map(l => l.trim()).filter(Boolean).join(" · ")}` }

    await refresh($)
    return next(e)
  })

  // ── Context governor ──────────────────────────────────────────────────────
  // Subagents (agentId) are never refused a call; a hook that fails lets the call through.

  on("turn.start", ($, e, next) => {
    if (e.agentId === undefined) mainTurn++
    return next(e)
  })

  on("tool.call", async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const over = await overflow($)
    if (over?.act === "stop" && !CONTROL_TOOLS.has(e.tool) && !(e.tool === "Bash" && isTmCommand(e.command))) return { deny: stopText(over, await isOrcaChat($)) }

    const brief = e.tool === "Agent" ? briefStep(e.prompt) : null
    const wanted = brief ? [brief] : e.tool === "Bash" ? redispatched(e.command, await read($, activeTaskId)) : []
    const busy = await stillWorking($, wanted)
    return busy ? { deny: busy } : next(e)
  })

  on("turn.step", async function* ($, e, next) {
    const result = yield* next(e)
    // a step without tool calls is the worker's last: it returns by itself
    if (e.agentId !== undefined && result.usage && result.toolUses.length) {
      const u = result.usage
      await tellWorker($, e.agentId, e.turnId, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens)
        .catch(() => { /* the worker goes on; tried again after its next step */ })
    }
    return result
  })

  on("turn.complete", async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    await refresh($)
    const { context } = await $.session.usage()
    update($, contextPct, () => Math.round(context.percent ?? 0))
    update($, contextUse, () => claudeModUsage(context))

    // an interrupted or failed turn is the user's to go on with
    const over = e.reason === "answer" ? await overflow($) : null
    if (!over) return result
    const { task, closed, tokens } = over
    if (over.act === "pause") {
      $.clock.after(0, () => { void holdGovernor($, task.id, closed, `${task.id}: tm restarted this session ${MAX_RESTARTS} times and no step closed, so it stops restarting (context: ${commas(tokens)} tokens). Check if step ${task.activeStep} is too big, or run /tm-governor on to go on.`) })
      return result
    }
    const agents = await runningAgents($)
    if (agents) {
      $.ui.toast(`Context at ${commas(tokens)} tokens: tm restarts ${task.id} when ${agents} subagent${agents > 1 ? "s are" : " is"} done`, { place: "bar", key: "tm-governor" })
      return result
    }
    restartLater($, over, mainTurn)
    return result
  })

  // ── Commands ──────────────────────────────────────────────────────────────

  on("command.run", { command: "tm" }, ($) => runHelp($))
  on("command.run", { command: "tm-list" }, ($) => runList($))
  on("command.run", { command: "tm-new" }, ($, e) => runNew($, e))
  on("command.run", { command: "tm-status" }, ($) => showCards($, () => runStatus($)))
  on("command.run", { command: "tm-next" }, ($) => showCards($, () => runNext($)))
  on("command.run", { command: "tm-done" }, ($) => showCards($, () => runDone($)))
  on("command.run", { command: "tm-handoff" }, ($) => showCards($, () => runHandoff($)))
  on("command.run", { command: "tm-checkpoint" }, ($, e) => showCards($, () => runCheckpoint($, e)))
  on("command.run", { command: "tm-resume" }, ($, e) => runResume($, e))
  on("command.run", { command: "tm-switch" }, ($, e) => runSwitch($, e))
  on("command.run", { command: "tm-attach" }, ($, e) => showCards($, () => runAttach($, e)))
  on("command.run", { command: "tm-plan" }, ($, e) => runPlan($, e))
  on("command.run", { command: "tm-audit" }, ($) => runAudit($))
  on("command.run", { command: "tm-cost" }, ($) => runCost($))
  on("command.run", { command: "tm-doctor" }, ($, e) => runDoctor($, e))
  on("command.run", { command: "tm-config" }, ($, e) => runConfig($, e))
  on("command.run", { command: "tm-governor" }, ($, e) => runGovernor($, e))
  on("command.run", { command: "tm-spec" }, ($, e) => runSpec($, e))
  on("command.run", { command: "tm-note" }, ($, e) => showCards($, () => runNote($, e)))

  // ── Pane ──────────────────────────────────────────────────────────────────

  on("ui.render", { component: "Pane", requestId: "tm-pane" }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const id     = await read($, activeTaskId)
    const title  = await read($, activeTaskTitle)
    const step   = await read($, activeStepN)
    const total  = await read($, totalStepsN)
    const stitle = await read($, stepTitle)
    const pct    = await read($, contextPct)
    const cfg    = await read($, configAtom)
    const use    = await read($, contextUse)
    const level  = decide(use, { ...cfg, governor: "on" }).state
    const limits = contextLimits(use.window, cfg)
    const ctxColor = level === "hard" ? "red" : level === "soft" ? "yellow" : "green"
    const saved = await read($, statsAtom)
    const stats = saved?.task === id ? saved : null
    const count = stats?.done ?? step
    const filled = total ? Math.round((count / total) * 10) : 0
    const bar = "█".repeat(filled) + "░".repeat(10 - filled)
    const totals = stats ? [
      `${formatDuration(stats.ms)} total`,
      ...(stats.blocked ? [`${stats.blocked} blocked`] : []),
      ...(stats.failed ? [`${stats.failed} failed`] : []),
      ...(stats.retries ? [`${stats.retries} retries`] : []),
    ].join(" · ") : ""

    return (
      <Box flexDirection="column" padding={1} gap={1}>
        {id ? (
          <Box flexDirection="column" gap={1}>
            <Box gap={1}><Text bold>{id}</Text><Text dimColor>{title}</Text></Box>
            <Box gap={1}><Text color="cyan">{bar}</Text><Text dimColor>{count}/{total}{stats ? " done" : ""}</Text></Box>
            {stats ? (
              <Box flexDirection="column">
                {stats.steps.map(x => (
                  <Box key={`step-${x.n}`} gap={1}>
                    <Text dimColor={x.status === "pending"}>{MARKS[x.status]} {x.n}. {x.title}</Text>
                    <Text dimColor>{formatDuration(x.ms)}{x.retries ? ` · retries ${x.retries}` : ""}{x.route ? ` · planned ${x.route}` : ""}</Text>
                  </Box>
                ))}
                <Text dimColor>{totals}</Text>
              </Box>
            ) : (
              <Text dimColor>{stitle}</Text>
            )}
            <Box gap={1}>
              <Text dimColor>ctx</Text>
              <Text color={ctxColor}>{pct}%</Text>
              <Text dimColor>{cfg.governor === "on" ? `restart at ${commas(limits.soft)}, stop at ${commas(limits.hard)} tokens` : "governor off"}</Text>
            </Box>
          </Box>
        ) : (
          <Box flexDirection="column">
            <Text dimColor>No active task</Text>
            <Text dimColor>/tm-new "name" to start</Text>
          </Box>
        )}
      </Box>
    )
  })

  // ── AbovePrompt band ──────────────────────────────────────────────────────

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const id = await read($, activeTaskId)
    if (!id) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const step  = await read($, activeStepN)
    const total = await read($, totalStepsN)
    const pct   = await read($, contextPct)

    const level = decide(await read($, contextUse), { ...await read($, configAtom), governor: "on" }).state
    const ctxColor = level === "hard" ? "red" : level === "soft" ? "yellow" : undefined
    const bar = "█".repeat(Math.round((step / (total || 1)) * 5)) +
                "░".repeat(5 - Math.round((step / (total || 1)) * 5))

    return (
      <Box gap={2}>
        <Text dimColor>{id}</Text>
        <Text>{bar} {step}/{total}</Text>
        {pct > 0 && <Text color={ctxColor}>ctx {pct}%</Text>}
      </Box>
    )
  })

  // ── The conversation changed in this process, and no session.start follows ──

  on("classic.SessionStart", async ($, e, next) => {
    const result = await next(e)
    if (e.source === "startup") return result
    const old = lastSession
    lastSession = e.session_id
    await setUp($, seed)
    // /clear drops the task: a new conversation starts with none. A resumed or compacted one has its own pointer.
    // A fork copies the conversation, so it copies the task too.
    const held = e.source === "fork" ? await resolveActiveTask((p) => $.fs.read(p), await homeDir($), old).catch(() => null) : null
    if (held) {
      const r = await runTm((argv, init) => $.process.run(argv, init), ["attach", held.id], { cwd: await read($, hereRootAtom), sessionId: e.session_id })
      if (!r.ok) await $.ui.toast(`${held.id} not carried over: ${r.out}. Run /tm-attach ${held.id}`, { place: "bar", key: "tm-active" })
    }
    await refresh($, e.session_id)
    sessionStarted()
    return result
  })
}
