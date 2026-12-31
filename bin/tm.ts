#!/usr/bin/env -S deno run --allow-read --allow-write --allow-env --allow-run=gh,git,fzf,mmdc,npx,security,sh,orca,codex --allow-net=localhost
// tm — task manager CLI
// Usage: tm [command] [args]
// Compile to ~/.local/bin/tm: see bin/tm-plugin/README.md

import {
  parseTask, parseIndex, serialiseTask, serialiseIndex,
  taskPaths, storePaths, expandHome, legacyTasksDir, nextTaskId, markStepDone, markStepActive,
  indexEntryFrom, upsertIndexEntry, makeSlug,
  addStep, replanSteps, serialiseHandoff,
  serialiseStepDetail, parseStepDetail,
  parseComments, serialiseComments, emptyComments,
  makeAnchor, addThread, replyToThread, setThreadStatus, reconcileThreads,
  normaliseText,
  sessionLogPath, parseSessionLog, serialiseSessionLog, appendSession, rootCandidates, isoLocal,
} from "./tm-plugin/tm-core/store.ts"
import type { Task, Index, Step, StepDetail, Handoff, IndexEntry, ReviewComments, Thread, ThreadMessage, SessionRef } from "./tm-plugin/tm-core/types.ts"
import { parseJsonl, extractSessionSummary, aggregateSessions } from "./tm-plugin/tm-core/analyse.ts"
import { offer, parseDecisions, proposalError, rejected } from "./tm-plugin/tm-core/learn.ts"
import type { Proposal } from "./tm-plugin/tm-core/learn.ts"
import {
  DEFAULT_STOP_LINE, parseSpec, serialiseSpec, emptySpec, approveSpec, answerQuestion, addQuestion, setStopLine,
  isStopLine, formatSpecStatus, effectiveDeps, effectiveAutonomy, isAutonomy, setAutonomy, setGoal,
} from "./tm-plugin/tm-core/spec.ts"
import { nextSteps, ownsOverlap, statusAfterEvidence, formatNext } from "./tm-plugin/tm-core/graph.ts"
import {
  eventLine, statusEvents, parseEvidenceInput, unprovenItems, missingSources, serialiseEvidence, tailLines, parseEvents,
} from "./tm-plugin/tm-core/events.ts"
import type { RunPlan } from "./tm-plugin/tm-core/coordinator.ts"
import {
  EMPTY_ORCA_STATE, OrcaError, clearGate, looksUnreachable, dispatchStep, ensureRepo, ensureRun, ensureTerminal, openGate, parseOrcaState,
  callerTitleArgs, resolvedGates, serialiseOrcaState, stepOfMessage, waitForWorkers, keptRoute } from "./tm-plugin/tm-core/executors/orca.ts"
import type { OrcaExec, OrcaState } from "./tm-plugin/tm-core/executors/orca.ts"
import { installedAgents, orcaFinishNote } from "./tm-plugin/tm-core/executors/orca.ts"
import { orcaReachable, syncSteps } from "./tm-plugin/tm-core/executors/orca-sync.ts"
import type { SyncResult, SyncStep } from "./tm-plugin/tm-core/executors/orca-sync.ts"
import { DEFAULT_PROVIDERS, formatRoute, isStepKind, pickRoute, subagentRoute } from "./tm-plugin/tm-core/routing.ts"
import { STEP_KINDS } from "./tm-plugin/tm-core/routing.ts"
import type { RoutingConfig, StepKind } from "./tm-plugin/tm-core/routing.ts"
import {
  decideRun, formatRun, buildBrief, section, dispatches, dispatchId, DEFAULT_MAX_PARALLEL, handedOff, handoffCount, MAX_HANDOFFS, tooManyHandoffs } from "./tm-plugin/tm-core/coordinator.ts"
import {
  buildPrBody, conventionProblems, dispositions, isDispositionKind, openedPr, pendingComments, prNextAction,
  replyText, summariseChecks,
} from "./tm-plugin/tm-core/pr.ts"
import type { CheckRun, Disposition, DispositionKind, PrComment } from "./tm-plugin/tm-core/pr.ts"
import { ownsPathspecs, planStepCommit } from "./tm-plugin/tm-core/commit.ts"
import { checkoutPath, inProgress } from "./tm-plugin/tm-core/checkout.ts"
import type { Claim } from "./tm-plugin/tm-core/checkout.ts"
import { parse as parseYaml } from "jsr:@std/yaml@1"
import { resolve as resolvePath } from "node:path"
import { CONFIG_DEFAULTS, formatConfig, setConfig } from "./tm-plugin/tm-core/config.ts"
import type { TmConfig } from "./tm-plugin/tm-core/config.ts"
import { PLAN_SYSTEM, planRequest } from "./tm-plugin/tm-core/plan.ts"
import { composeHandoff, HANDOFF_RESULT, warningLines } from "./tm-plugin/tm-core/handoff.ts"
import { eventText, handoffTime, logEntry, parseLog, renderResume } from "./tm-plugin/tm-core/resume.ts"
import type { Since } from "./tm-plugin/tm-core/resume.ts"
import { fileStates, handoffHash, headMove, parseSnapshot, readRefs, takeSnapshot } from "./tm-plugin/tm-core/snapshot.ts"
import type { Snapshot } from "./tm-plugin/tm-core/snapshot.ts"
import { isOwnRequest } from "./tm-plugin/tm-core/serve-guard.ts"
import { transcriptCalls, contextTokens } from "./tm-plugin/tm-core/session.ts"
import { auditCalls, formatAudit } from "./tm-plugin/tm-core/audit.ts"
import { findTask, storedIndex } from "./tm-plugin/tm-core/registry.ts"
import { atomicWrite, commitStore, withLock } from "./tm-plugin/tm-core/disk.ts"
import { importTasks } from "./tm-plugin/tm-core/import.ts"
import {
  clearTaskPointers, heldTasks, readSessionPointer, sessionPointerPath, taskChoices, validSessionId, worktreeTask, writeSessionPointer,
} from "./tm-plugin/tm-core/current.ts"
import type { PointerIo } from "./tm-plugin/tm-core/current.ts"
import { formatStats, taskStats } from "./tm-plugin/tm-core/stats.ts"
import {
  buildReport, cardLine, claudeSessionUse, codexSessionUse, copilotSessionUse, formatReport, nextLine,
  detailLines, reportHtml, sessionKey as logKeyOf, splitSessionKey, stepCardHtml, stepListText,
} from "./tm-plugin/tm-core/report.ts"
import type { Provider, Report, SessionInput } from "./tm-plugin/tm-core/report.ts"
import { cliHelp, COMMANDS } from "./tm-plugin/tm-core/cli-help.ts"
import { formatDoctor, runDoctor } from "./tm-plugin/tm-core/doctor.ts"
import { findHook, HOOK_PROVIDERS, hookFile, hookOutput, hookSession, hookUsage, isHookProvider, withHook, mainWrapUpText, workerStep, wrapUpText } from "./tm-plugin/tm-core/executors/governor-hook.ts"
import { codexHook, trustCodexHook, withCodex } from "./tm-plugin/tm-core/executors/codex-trust.ts"
import { decide } from "./tm-plugin/tm-core/governor.ts"
import { buildInfo, UPDATE_SCRIPT, versionLine } from "./tm-plugin/tm-core/build.ts"
import { buildReviewerBrief, formatFinding, parseVerdict, routeFindings } from "./tm-plugin/tm-core/review.ts"
import type { Spec, StopLine, Gate, TmEvent, CheckResult, Evidence, Autonomy } from "./tm-plugin/tm-core/types.ts"
import type { TaskAnalysis } from "./tm-plugin/tm-core/analyse.ts"

// ── Env / paths ───────────────────────────────────────────────────────────────

const HOME       = Deno.env.get("HOME") ?? "/tmp"
const CWD        = Deno.cwd()
// Only Claude session ids name transcripts. Codex threads share the task store, not those logs.
const SESSION_ID = Deno.env.get("CLAUDE_CODE_SESSION_ID") || Deno.env.get("CLAUDE_SESSION_ID") || ""
const codexThread = Deno.env.get("CODEX_THREAD_ID") || Deno.env.get("CODEX_SESSION_ID")
const sessionKey = SESSION_ID || (codexThread ? `codex-${codexThread}` : "")
// The id sessions.json keeps for the session running this command: its log names its usage
const COPILOT_SESSION = Deno.env.get("COPILOT_AGENT_SESSION_ID") || ""
const LOG_KEY = SESSION_ID || (codexThread ? `codex-${codexThread}` : COPILOT_SESSION ? `copilot-${COPILOT_SESSION}` : "")
// Whose current-task pointer this is; empty in a plain terminal (and for Copilot), where no task is ever assumed
const POINTER_ID = validSessionId(sessionKey) ? sessionKey : ""

// --task <id>: which task a command is about. Taken out here, so no command sees it as its own argument.
// Everything after a bare -- is text, whatever it looks like
const textAt = Deno.args.indexOf("--")
const ARGS = textAt === -1 ? [...Deno.args] : Deno.args.slice(0, textAt)
const taskAt = ARGS.findIndex(a => a === "--task" || /^--task=\S*$/.test(a))
const TASK_FLAG = taskAt === -1 ? ""
  : ARGS[taskAt] === "--task" ? ARGS.splice(taskAt, 2)[1] ?? "" : ARGS.splice(taskAt, 1)[0]!.slice("--task=".length)
if (taskAt !== -1 && (!TASK_FLAG || TASK_FLAG.startsWith("-"))) { console.error("--task needs a task id"); Deno.exit(1) }
if (textAt !== -1) ARGS.push(...Deno.args.slice(textAt + 1))

// Set by the plugin's hooks, which change the store through this CLI: the task their session holds
const HOOK_TASK = Deno.env.get("TM_HOOK_TASK") || ""
// How many of the last ARGS came after --
const TEXT_COUNT = textAt === -1 ? 0 : Deno.args.length - textAt - 1

// ── Store and project paths ───────────────────────────────────────────────────
// Task files live in the store under HOME. A task's project is where its checks, git and gh run.

const STORE = storePaths(HOME)
const taskFiles = (slug: string) => taskPaths(HOME, slug)
// Any command of a session shows it is still there, so its pointer keeps claiming its task (current.ts)
if (POINTER_ID) try { Deno.utimeSync(sessionPointerPath(HOME, POINTER_ID), new Date(), new Date()) } catch { /* no pointer */ }

const projectOf = (t: { projectRoot: string }) => t.projectRoot ? expandHome(t.projectRoot, HOME) : findProjectRoot()
const isDir = (path: string) => { try { return Deno.statSync(path).isDirectory } catch { return false } }
const realPath = (path: string) => { try { return Deno.realPathSync(path) } catch { return path } }
// Where a task's work happens (checks, step commits, git, gh, briefs): its worktree, else its project
function checkoutOf(t: { id: string; projectRoot: string }, idx = loadIndexSync()): string {
  const worktreePath = idx.tasks.find(e => e.id === t.id)?.worktreePath
  return checkoutPath({ projectRoot: projectOf(t), worktreePath }, HOME, isDir)
}
const folderName = (path: string) => path.slice(path.lastIndexOf("/") + 1) || "unknown"

// The nearest folder that is a task's project or has .git, else CWD
function findProjectRoot(): string {
  const known = new Set(loadIndexSync().tasks.map(t => expandHome(t.projectRoot, HOME)))
  for (const dir of rootCandidates(CWD, HOME)) {
    if (known.has(dir)) return dir
    try { Deno.statSync(`${dir}/.git`); return dir } catch { /* not at this level */ }
  }
  return CWD
}

async function readFile(path: string): Promise<string | null> {
  try { return await Deno.readTextFile(path) } catch { return null }
}

// Every write of the CLI goes to the store: locked and atomic
const writeFile = (path: string, content: string) => withLock(HOME, () => atomicWrite(path, content))
const locked = <T>(fn: () => Promise<T>) => withLock(HOME, fn)
// Whole lines, also after a last line that was left without its newline
const appendText = (path: string, text: string) => locked(async () => {
  const old = await readFile(path) ?? ""
  await writeFile(path, old + (old && !old.endsWith("\n") ? "\n" : "") + text)
})

// ── Index helpers ─────────────────────────────────────────────────────────────

// Only a missing index is an empty one: any other failure must stop the command before it saves
function loadIndexSync(): Index {
  try { return storedIndex(Deno.readTextFileSync(STORE.indexJson)) } catch (e) {
    if (e instanceof Deno.errors.NotFound) return storedIndex(null)
    throw e
  }
}
const loadIndex = async (): Promise<Index> => loadIndexSync()

async function saveIndex(idx: Index): Promise<void> {
  await writeFile(STORE.indexJson, serialiseIndex(idx))
}

async function loadTask(slug: string): Promise<Task | null> {
  const raw = await readFile(taskFiles(slug).taskMd)
  return raw ? parseTask(raw) : null
}

async function saveTask(task: Task): Promise<void> {
  await locked(async () => {
    await writeFile(taskFiles(task.slug).taskMd, serialiseTask(task))
    const idx = await loadIndex()
    const last = Math.max(idx.last ?? 0, Number(task.id.replace(/^TM-/, "")) || 0)
    await saveIndex({ ...upsertIndexEntry(idx, indexEntryFrom(task)), last })
    if (task.status === "done") await clearTaskPointers(pointerIo, HOME, task.id)
  })
}

// Change a task as it is now, not as this command read it earlier, and log the status changes
function updateTask(task: Task, mutate: (t: Task) => Task, ts: string, note?: string): Promise<Task> {
  return locked(async () => {
    const before = (await loadTask(task.slug)) ?? task
    const after = mutate(before)
    await saveTask(after)
    await appendEvents(after.slug, statusEvents(before, after, ts, note))
    return after
  })
}

// ── Commands ──────────────────────────────────────────────────────────────────

// Every task in the store; source says whose it is, seen from here
async function allTasks(): Promise<Array<IndexEntry & { source: string }>> {
  const here = findProjectRoot()
  return (await loadIndex()).tasks.map(t => {
    const root = expandHome(t.projectRoot, HOME)
    return { ...t, source: root === here ? "project" : root === HOME ? "global" : folderName(root) }
  })
}

async function cmdList(json: boolean, filter?: { status?: string; query?: string }): Promise<void> {
  let all = await allTasks()

  if (filter?.status)         all = all.filter(t => t.status === filter.status)
  if (filter?.query) {
    const q = filter.query.toLowerCase()
    all = all.filter(t => t.id.toLowerCase().includes(q) || t.title.toLowerCase().includes(q))
  }

  if (json) { console.log(JSON.stringify(all, null, 2)); return }

  if (!all.length) { console.log("No tasks."); return }

  for (const t of all) {
    const marker = t.status === "active" ? "▶" : t.status === "done" ? "✓" : "○"
    const bar = progressBar(t.activeStep, t.totalSteps)
    console.log(`${marker} ${t.id}  ${bar}  ${t.title}  [${t.source}]`)
  }
}

async function cmdSearch(query: string): Promise<void> {
  if (!query) { console.error("Usage: tm search <query>"); Deno.exit(1) }
  const q = query.toLowerCase()

  // search index entries (title, id) across project + global
  const entries = await allTasks()
  const matched: Array<{ entry: typeof entries[0]; detail?: string }> = []

  for (const entry of entries) {
    // title / id match
    if (entry.id.toLowerCase().includes(q) || entry.title.toLowerCase().includes(q)) {
      matched.push({ entry })
      continue
    }

    // step title + detail match — load task
    const task = await loadTask(entry.slug)
    if (!task) continue

    for (const step of task.steps) {
      if (step.title.toLowerCase().includes(q)) {
        matched.push({ entry, detail: `  step ${step.n}: ${step.title}` })
        break
      }
      const detailRaw = await readFile(taskFiles(entry.slug).stepDetailMd(step.n))
      if (detailRaw?.toLowerCase().includes(q)) {
        matched.push({ entry, detail: `  step ${step.n}: ${step.title}` })
        break
      }
    }

    // notes match
    if (!matched.find(m => m.entry.id === entry.id) && task.notes.toLowerCase().includes(q)) {
      matched.push({ entry, detail: `  (in description)` })
    }
  }

  if (!matched.length) { console.log(`No tasks matching "${query}"`); return }

  for (const { entry: t, detail } of matched) {
    const marker = t.status === "active" ? "▶" : t.status === "done" ? "✓" : "○"
    console.log(`${marker} ${t.id}  ${t.title}  [${t.status}]`)
    if (detail) console.log(detail)
  }
}

function progressBar(active: number, total: number): string {
  if (!total) return "░░░░░"
  const filled = Math.round((active / total) * 5)
  return "█".repeat(filled) + "░".repeat(5 - filled) + ` ${active}/${total}`
}

// ── TTY prompt helpers ────────────────────────────────────────────────────────

async function prompt(label: string, defaultVal = ""): Promise<string> {
  const tty = await Deno.open("/dev/tty", { read: true, write: true })
  const enc = new TextEncoder()
  const hint = defaultVal ? ` [${defaultVal}]` : ""
  await tty.write(enc.encode(`${label}${hint}: `))
  const buf = new Uint8Array(4096)
  const n = await tty.read(buf)
  tty.close()
  const val = new TextDecoder().decode(buf.subarray(0, n ?? 0)).trim()
  return val || defaultVal
}

async function promptLines(label: string): Promise<string[]> {
  const tty = await Deno.open("/dev/tty", { read: true, write: true })
  const enc = new TextEncoder()
  await tty.write(enc.encode(`${label} (one per line, blank to finish):\n`))
  const lines: string[] = []
  const buf = new Uint8Array(16384)
  // read until we get a blank line or EOF
  let partial = ""
  while (true) {
    const n = await tty.read(buf)
    if (n === null) break
    partial += new TextDecoder().decode(buf.subarray(0, n))
    const parts = partial.split("\n")
    partial = parts.pop() ?? ""
    for (const part of parts) {
      if (part.trim() === "") { tty.close(); return lines }
      lines.push(part.trim())
    }
  }
  tty.close()
  return lines
}

async function pickProject(): Promise<string> {
  // collect ~/projects/* directories
  const dirs: string[] = [CWD]
  try {
    for (const e of Deno.readDirSync(`${HOME}/projects`)) {
      if (e.isDirectory) dirs.push(`${HOME}/projects/${e.name}`)
    }
  } catch { /* no ~/projects */ }

  const list = dirs.join("\n")
  const fzf = new Deno.Command("fzf", {
    args: ["--prompt=Project: ", "--height=40%", "--layout=reverse", "--border"],
    stdin: "piped",
    stdout: "piped",
    stderr: "inherit",
  })
  const child = fzf.spawn()
  const w = child.stdin.getWriter()
  await w.write(new TextEncoder().encode(list))
  await w.close()
  const { stdout } = await child.output()
  return new TextDecoder().decode(stdout).trim() || CWD
}

// ── cmdNew ────────────────────────────────────────────────────────────────────

// A step in NewInput can be a plain string or a rich object
type NewStepInput = string | {
  title: string
  body?: string
  acceptance?: string[]
  refs?: string[]
  deps?: number[]
  owns?: string[]
  checks?: string[]
  gate?: Gate
  model?: string
  agent?: string
  kind?: StepKind
  effort?: string
}

type NewSpecInput = {
  goal?: string
  nonGoals?: string[]
  constraints?: string[]
  acceptance?: string[]
  openQuestions?: string[]
  stopLine?: StopLine
}

type NewInput = {
  title: string
  body?: string
  steps: NewStepInput[]
  draft?: boolean    // /tm-new: no steps yet, /tm-plan adds them
  project?: string   // absolute path or ~/projects/name
  ghIssue?: number
  spec?: NewSpecInput
}

function stepTitle(s: NewStepInput): string {
  return typeof s === "string" ? s : s.title
}

type GraphFields = Pick<StepDetail, "deps" | "owns" | "checks" | "gate" | "model" | "agent" | "kind" | "effort">

function stepGraphFields(s: Partial<GraphFields>): GraphFields {
  const gate = s.gate === "none" || s.gate === "review" || s.gate === "human" ? s.gate : undefined
  return {
    ...(Array.isArray(s.deps) ? { deps: s.deps.filter(n => Number.isInteger(n) && n > 0) } : {}),
    ...(s.owns?.length ? { owns: s.owns } : {}),
    ...(s.checks?.length ? { checks: s.checks } : {}),
    ...(gate ? { gate } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.agent ? { agent: s.agent } : {}),
    ...(isStepKind(s.kind) ? { kind: s.kind } : {}),
    ...(typeof s.effort === "string" && s.effort ? { effort: s.effort } : {}),
  }
}

// A kind outside the list would silently route as "other"; refuse it where the JSON comes in
function checkKinds(steps: readonly (NewStepInput | Partial<GraphFields>)[]): void {
  for (const s of steps) {
    if (typeof s === "string" || s.kind === undefined || isStepKind(s.kind)) continue
    console.error(`Unknown step kind "${s.kind}". Kinds: ${STEP_KINDS.join(", ")}`)
    Deno.exit(1)
  }
}

// Write step-N.md for each rich step; a plain-string step gets none (an old one is removed)
async function writeStepDetails(slug: string, id: string, steps: readonly NewStepInput[], previous = 0): Promise<void> {
  const paths = taskFiles(slug)
  for (const [i, s] of steps.entries()) {
    if (typeof s === "string") {
      if (i < previous) await Deno.remove(paths.stepDetailMd(i + 1)).catch(() => {})
      continue
    }
    const detail: StepDetail = {
      step: i + 1,
      task: id,
      title: s.title,
      body: s.body,
      acceptance: s.acceptance ?? [],
      refs: s.refs ?? [],
      ...stepGraphFields(s),
    }
    await writeFile(paths.stepDetailMd(i + 1), serialiseStepDetail(detail))
  }
  for (let n = steps.length + 1; n <= previous; n++) await Deno.remove(paths.stepDetailMd(n)).catch(() => {})
}

async function createTask(input: NewInput): Promise<void> {
  // resolve project root
  let root: string
  if (input.project) {
    root = resolvePath(CWD, expandHome(input.project, HOME))
  } else {
    root = findProjectRoot()
  }

  const steps: Step[] = input.steps.map((s, i) => ({
    n: i + 1,
    title: stepTitle(s),
    status: (i === 0 ? "active" : "pending") as Step["status"],
  }))

  // one lock from picking the id to saving it, so two tm new never get the same one
  const { id, spec } = await locked(async () => {
    const id   = nextTaskId(await loadIndex())
    const slug = makeSlug(id, input.title)
    const task: Task = {
      id, slug,
      title: input.title,
      status: "active",
      project: folderName(root),
      projectRoot: root,
      created: new Date().toISOString().slice(0, 10),
      activeStep: steps.length ? 1 : 0,
      steps,
      ...(input.ghIssue ? { ghIssue: input.ghIssue } : {}),
      notes: input.body ?? "",
    }

    await saveTask(task)
    if (!(await chatHeldElsewhere(id))) {
      await setActive(id)
      if (SESSION_ID) await recordSession(task, [1], "new")
    }
    await writeStepDetails(slug, id, input.steps)

    // every new task starts with a draft spec
    const sp = input.spec ?? {}
    const stopLine = sp.stopLine && isStopLine(sp.stopLine) ? sp.stopLine : undefined
    const spec: Spec = {
      ...emptySpec(id, input.title, sp.goal ?? input.body ?? "", stopLine),
      nonGoals: sp.nonGoals ?? [],
      constraints: sp.constraints ?? [],
      acceptance: sp.acceptance ?? [],
      openQuestions: sp.openQuestions ?? [],
    }
    await writeFile(taskFiles(slug).specMd, serialiseSpec(spec))
    await appendEvents(slug, [{ ts: new Date().toISOString(), task: id, type: "task.created", note: input.title }])
    commitStore(HOME, `tm new ${id}`)
    return { id, spec }
  })

  console.log(`\n✓ ${id}: ${input.title}`)
  if (input.body) console.log(`  ${input.body.split("\n")[0]}`)
  for (const s of steps) {
    const mark = s.status === "active" ? "▶" : "○"
    const hasDetail = typeof input.steps[s.n - 1] !== "string"
    console.log(`  ${mark} ${s.n}. ${s.title}${hasDetail ? " ·" : ""}`)
  }
  console.log(`  ${formatSpecStatus(spec)}`)
  console.log(`\nRoot: ${root}`)
  if (!POINTER_ID) console.log(`No session here: name it per command, e.g. tm status --task ${id}`)
  const held = await chatHeldElsewhere(id)
  if (held) console.log(`Not attached: this chat is on ${held}. To work on ${id}, ${newChatFor(id)}`)
  else if (!steps.length) console.log(POINTER_ID ? "Next: tm plan" : `Next: tm plan ${id}`)
}

async function cmdNew(args: string[]): Promise<void> {
  // ── --from-stdin: read JSON, no prompts ────────────────────────────────────
  if (args.includes("--from-stdin")) {
    const raw = new TextDecoder().decode(await new Response(Deno.stdin.readable).arrayBuffer())
    let input: NewInput
    try { input = JSON.parse(raw) } catch {
      console.error("--from-stdin: expected JSON on stdin")
      Deno.exit(1)
    }
    if (!input.title || !input.steps || (!input.steps.length && !input.draft)) {
      console.error("--from-stdin: JSON must have title and steps[]")
      Deno.exit(1)
    }
    checkKinds(input.steps)
    await createTask(input)
    return
  }

  // ── parse flags from args ──────────────────────────────────────────────────
  const ghIdx    = args.indexOf("--gh")
  const ghIssue  = ghIdx !== -1 ? parseInt(args[ghIdx + 1]) : undefined
  const bodyIdx  = args.indexOf("--body")
  const bodyFlag = bodyIdx !== -1 ? args[bodyIdx + 1] : undefined
  const titleArgs = args.filter((_, i) =>
    (ghIdx   === -1 || (i !== ghIdx   && i !== ghIdx + 1)) &&
    (bodyIdx === -1 || (i !== bodyIdx && i !== bodyIdx + 1))
  )
  const titleFlag = titleArgs.join(" ").trim()

  // ── interactive mode: no title given, or title given as seed ──────────────
  const isTTY = Deno.stdin.isTerminal()
  if (isTTY) {
    const title = await prompt("Title", titleFlag)
    if (!title) { console.error("Title required."); Deno.exit(1) }

    const body = bodyFlag ?? await prompt("Description (optional)")

    const steps = await promptLines("Steps")
    if (!steps.length) { console.error("At least one step required."); Deno.exit(1) }

    const useProject = await prompt("Project [current dir / pick with fzf]", "current")
    const project = useProject === "current" || !useProject
      ? undefined
      : useProject === "fzf" ? await pickProject() : useProject

    await createTask({ title, body: body || undefined, steps, project, ghIssue })
    return
  }

  // ── piped/scripted mode: title required, steps from stdin ─────────────────
  if (!titleFlag) {
    console.error("Usage: tm new \"task title\" [--body \"desc\"] [--gh <n>]")
    console.error("       tm new --from-stdin   # read JSON from stdin")
    Deno.exit(1)
  }

  // stdin: optional body (before "---" or blank line), then steps
  let body = bodyFlag ?? ""
  const steps: string[] = []
  let inSteps = !!body
  const decoder = new TextDecoder()
  const bodyLines: string[] = []

  for await (const chunk of Deno.stdin.readable) {
    const lines = decoder.decode(chunk).split("\n")
    for (const line of lines) {
      const trimmed = line.trim()
      if (!inSteps) {
        if (trimmed === "---" || trimmed === "") {
          body = bodyLines.join("\n").trim()
          inSteps = true
          continue
        }
        bodyLines.push(line)
        continue
      }
      if (!trimmed) { inSteps = false; break }
      steps.push(trimmed)
    }
    if (!inSteps && steps.length) break
  }

  if (!body && bodyLines.length) body = bodyLines.join("\n").trim()
  await createTask({ title: titleFlag, body: body || undefined, steps, ghIssue })
}

async function cmdStatus(): Promise<void> {
  // a session without a task is a normal answer; a terminal has to choose one
  if (POINTER_ID && !(await resolveActiveTask())) { console.log(noTask(await choices())); return }
  const result = await activeOrExit()
  await syncWithOrca(result.task, "cheap")
  const task = (await loadTask(result.task.slug)) ?? result.task
  const step = task.steps.find(s => s.n === task.activeStep)
  console.log(`${task.id} › step ${task.activeStep}/${task.steps.length}: ${step?.title ?? "?"}`)
  const spec = await loadSpecFor(task)
  if (spec) console.log(formatSpecStatus(spec))
  await stepCard(task.slug, "Status")
}

// ── tm done / tm accept / tm next ───────────────────────────────────────────

async function readTmConfig(): Promise<Record<string, unknown>> {
  try { return JSON.parse(await Deno.readTextFile(STORE.configJson)) } catch { return {} }
}

function routingCfg(cfg: Record<string, unknown>): RoutingConfig {
  const providers = Array.isArray(cfg.providers) ? cfg.providers.filter((x): x is string => typeof x === "string") : []
  const routing = cfg.routing && typeof cfg.routing === "object" ? cfg.routing as RoutingConfig["routing"] : undefined
  return { ...(providers.length ? { providers } : {}), ...(routing ? { routing } : {}) }
}

// The route a step would take if every enabled provider were available (what show, next and plan display)
function plannedRoute(d: StepDetail | null | undefined, rcfg: RoutingConfig) {
  return pickRoute(d?.kind, rcfg, rcfg.providers ?? DEFAULT_PROVIDERS, { agent: d?.agent, model: d?.model, effort: d?.effort })
}

// A fallback is written to the task's events once, so a coordinator looping on tm run does not repeat it
function recordFallback(task: Task, step: number, note: string): Promise<boolean> {
  return locked(async () => {
    const seen = (await readEvents(task.slug)).some(e => e.type === "route.fallback" && e.step === step && e.note === note)
    if (!seen) await appendEvents(task.slug, [{ ts: new Date().toISOString(), task: task.id, type: "route.fallback", step, note }])
    return !seen
  })
}

function makeOrcaExec(root: string, timeoutMs?: number): OrcaExec {
  return async (a) => {
    try {
      const { code, stdout, stderr } = await new Deno.Command("orca", {
        args: [...a], cwd: root, stdout: "piped", stderr: "piped", ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      }).output()
      const dec = new TextDecoder()
      return { code, stdout: dec.decode(stdout), stderr: dec.decode(stderr) }
    } catch (e) {
      return { code: 127, stdout: "", stderr: `orca not found: ${e} (brew install --cask stablyai/orca/orca)` }
    }
  }
}

// auto: at plan save, only when an Orca caller already exists; cheap: tm status/next, only for a task already linked;
// full: tm sync and tm run --via orca. Null means Orca is absent or has nothing to do; auto and cheap never fail tm.
// Its own lock per task: two syncs would both create the Orca tasks
function syncWithOrca(task: Task, mode: "auto" | "cheap" | "full", exec0?: OrcaExec): Promise<SyncResult | null> {
  return withLock(HOME, () => syncLocked(task, mode, exec0), `orca-${task.slug}`)
}

async function syncLocked(task: Task, mode: "auto" | "cheap" | "full", exec0?: OrcaExec): Promise<SyncResult | null> {
  const root = checkoutOf(task)
  const dir = taskFiles(task.slug).dir
  const state0 = parseOrcaState(await readFile(`${dir}/orca.json`))
  if (mode === "cheap" && !state0.runId) return null
  if (!task.steps.length) return null
  const exec = exec0 ?? makeOrcaExec(root, mode === "full" ? undefined : 2000)
  if (!(await orcaReachable(exec))) return null
  try {
    const details = await loadDetails(task)
    const rcfg = routingCfg(await readTmConfig())
    const installed = await installedAgents(exec)
    const events = await readEvents(task.slug)
    const latest = dispatches(events)
    const steps: SyncStep[] = task.steps.map(s => {
      const d = details.get(s.n) ?? null
      const r = pickRoute(d?.kind, rcfg, installed, { agent: d?.agent, model: d?.model, effort: d?.effort })
      return {
        n: s.n, title: s.title, status: s.status, deps: [...effectiveDeps(s.n, d)],
        route: { kind: r.kind, agent: r.agent, ...(r.model ? { model: r.model } : {}), ...(r.effort ? { effort: r.effort } : {}) },
        handedOff: handedOff(events, s.n),
        attemptStarted: !!latest.get(s.n) && state0.steps[String(s.n)]?.tmDispatch === latest.get(s.n)!.id,
      }
    })
    const res = await syncSteps(exec, state0, {
      taskId: task.id, title: task.title, root, steps,
      briefPath: async (n) => { const p = `${dir}/orca-step-${n}.md`; await writeFile(p, (await briefFor(task, n)) + "\n" + orcaFinishNote(n)); return p },
      callerEnv: Deno.env.get("ORCA_TERMINAL_HANDLE"), sessionId: Deno.env.get("ORCA_AGENT_SESSION_ID"), allowTerminal: mode === "full", registerRepo: mode === "full",
      onState: (st) => writeFile(`${dir}/orca.json`, serialiseOrcaState(st)),
    })
    // what Orca says about a step tm shows running; a step tm closed is never reopened
    for (const m of res.mirrored) {
      const now = (await loadTask(task.slug)) ?? task
      if (now.steps.find(x => x.n === m.n)?.status !== "running") continue
      const ts = new Date().toISOString()
      if (m.to === "pending") { await releaseHandoff(now, m.n, ts); continue }
      if (m.to === "failed") await appendEvents(task.slug, [{ ts, task: task.id, type: "step.fail", step: m.n, note: m.note }])
      await changeStatus(now, m.n, m.to, ts, m.note)
    }
    if (res.fenced) {
      const seen = (await readEvents(task.slug)).some(e => e.type === "orca.sync" && e.note === res.skipped)
      if (!seen) await appendEvents(task.slug, [{ ts: new Date().toISOString(), task: task.id, type: "orca.sync", note: res.skipped }])
    }
    const created = res.created.length
    if (res.runCreated || created || res.adopted.length) {
      await appendEvents(task.slug, [{ ts: new Date().toISOString(), task: task.id, type: "orca.sync", note: `run ${res.state.runId}: ${created} task(s) created, ${res.adopted.length} adopted` }])
    }
    return res
  } catch (e) {
    if (mode === "full") throw e
    return null
  }
}

async function appendEvents(slug: string, events: readonly TmEvent[]): Promise<void> {
  if (!events.length) return
  const path = taskFiles(slug).eventsJsonl
  await appendText(path, events.map(eventLine).join(""))
}

async function loadDetails(task: Task): Promise<Map<number, StepDetail | null>> {
  const paths = taskFiles(task.slug)
  const out = new Map<number, StepDetail | null>()
  for (const s of task.steps) {
    const raw = await readFile(paths.stepDetailMd(s.n))
    out.set(s.n, raw ? parseStepDetail(raw, task.id) : null)
  }
  return out
}

async function loadSpecFor(task: Task): Promise<Spec | null> {
  return parseSpec(await readFile(taskFiles(task.slug).specMd) ?? "")
}

async function runCheck(cmd: string, cwd: string): Promise<CheckResult> {
  try {
    const { code, stdout, stderr } = await new Deno.Command("sh", { args: ["-c", cmd], cwd, stdout: "piped", stderr: "piped" }).output()
    const dec = new TextDecoder()
    return { cmd, code, tail: tailLines(dec.decode(stdout) + dec.decode(stderr)) }
  } catch (e) {
    return { cmd, code: 127, tail: String(e) }
  }
}

// ── Tasks that share a checkout ──────────────────────────────────────────────

// The steps in progress in task's checkout, its own included (checkout.ts says which count)
async function claimsIn(task: Task): Promise<Claim[]> {
  const idx = loadIndexSync()
  const here = realPath(checkoutOf(task, idx))
  const held = await heldTasks(pointerIo, HOME)
  const out: Claim[] = []
  for (const e of idx.tasks) {
    if (e.status === "done" || !e.projectRoot || realPath(checkoutOf(e, idx)) !== here) continue
    const other = await loadTask(e.slug)
    if (!other || other.status === "paused" || other.status === "done") continue
    const busy = other.steps.filter(s => s.status === "running" || (s.status === "active" && held.has(other.id)))
    if (!busy.length) continue
    const details = await loadDetails(other)
    const finished = new Set(other.steps.filter(s => s.status === "done" || s.status === "skipped").map(s => s.n))
    // an active step that still waits for its own task's steps holds nothing, or two tasks could wait for each other
    const canWork = (s: Step) => s.status === "running" || effectiveDeps(s.n, details.get(s.n) ?? null).every(d => finished.has(d))
    for (const s of busy.filter(canWork)) out.push({ task: other.id, n: s.n, owns: details.get(s.n)?.owns ?? [], running: s.status === "running" })
  }
  return inProgress(out)
}

const othersIn = async (task: Task) => (await claimsIn(task)).filter(c => c.task !== task.id)

// Changed files under the pathspecs, relative to root: staged, unstaged or new. Null outside git.
async function changedFiles(root: string, specs: readonly string[]): Promise<{ all: string[]; untracked: string[] } | null> {
  if (!specs.length) return { all: [], untracked: [] }
  if (specs.length > 1) {
    // one by one: git refuses the whole list for a single path outside the checkout
    const each = (await Promise.all(specs.map(s => changedFiles(root, [s])))).filter(r => r !== null)
    const merge = (lists: string[][]) => [...new Set(lists.flat())].sort()
    return each.length ? { all: merge(each.map(r => r.all)), untracked: merge(each.map(r => r.untracked)) } : null
  }
  const list = async (...args: string[]) => {
    const r = await git(root, "--no-optional-locks", ...args, "-z", "--", ...specs)
    return r.ok ? r.out.split("\0").filter(Boolean) : null
  }
  const staged = await list("diff", "--cached", "--name-only", "--no-renames", "--relative")
  const unstaged = await list("ls-files", "-m", "-d")
  const untracked = await list("ls-files", "-o", "--exclude-standard")
  if (!staged || !unstaged || !untracked) return null
  return { all: [...new Set([...staged, ...unstaged, ...untracked])].sort(), untracked }
}

// Changed files that another task's in-progress step owns: file -> "TM-002 step 1"
async function foreignFiles(root: string, others: readonly Claim[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const c of others) {
    for (const f of (await changedFiles(root, ownsPathspecs(c.owns)))?.all ?? []) out.set(f, `${c.task} step ${c.n}`)
  }
  return out
}

const existsOnDisk = (path: string) => { try { Deno.lstatSync(path); return true } catch { return false } }

// One git writer per checkout at a time, so two tasks never share the index mid-commit.
// The wait is long because a queued commit may sit behind slow commit hooks.
async function inCheckout<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const gitDir = (await git(root, "rev-parse", "--absolute-git-dir")).out.trim()
  const hash = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(realPath(gitDir || root)))
  const name = [...new Uint8Array(hash).slice(0, 8)].map(b => b.toString(16).padStart(2, "0")).join("")
  return withLock(HOME, fn, `checkout-${name}`, 600_000)
}

// A step that closes with passing checks commits the files it owns (never pushes), so the
// review gate and the PR see the change. Only those: whatever else is staged stays staged.
async function commitStep(task: Task, n: number, title: string, owns: readonly string[] | undefined, stopLine: StopLine, ts: string): Promise<void> {
  const root = checkoutOf(task)
  const plan = planStepCommit({ enabled: (await readTmConfig()).commitSteps !== false, stopLine, taskId: task.id, step: n, title, owns })
  if (!plan.commit) { if (plan.reason !== "commitSteps is off") console.log(`  no commit: ${plan.reason}`); return }
  await inCheckout(root, async () => {
    // Exact changed files, so a glob that matches nothing never fails the commit
    const changed = await changedFiles(root, plan.pathspecs)
    if (!changed) return  // not a git checkout
    const theirs = await foreignFiles(root, await othersIn(task))
    // git rm --cached: gone from the index, still on disk. Committing by path would track it again.
    const untracking = (await git(root, "--no-optional-locks", "diff", "--cached", "--name-only", "--no-renames", "--diff-filter=D", "--relative", "-z"))
      .out.split("\0").filter(f => f && changed.all.includes(f) && existsOnDisk(`${root}/${f}`))
    if (untracking.length) console.log(`  not committed: ${untracking.join(", ")} is staged for removal but still on disk; commit that yourself`)
    const files = changed.all.filter(f => !theirs.has(f) && !untracking.includes(f))
    if (!files.length) {
      if (!untracking.length) console.log(changed.all.length ? "  no commit: another task's step in progress owns every changed file" : "  no commit: nothing changed in the owned paths")
      return
    }
    // the user's own git takes no tm lock: retry on its index lock
    const run = async (...args: string[]) => {
      for (let i = 0; ; i++) {
        const { code, stderr } = await new Deno.Command("git", { args: ["--literal-pathspecs", ...args], cwd: root, stdout: "null", stderr: "piped" }).output()
        const err = new TextDecoder().decode(stderr)
        if (code === 0 || i >= 9 || !err.includes("index.lock")) return { code, err }
        await new Promise(r => setTimeout(r, 200 + Math.random() * 300))
      }
    }
    // commit -- <files> takes tracked changes and staged deletions by itself; only new files need adding
    const fresh = changed.untracked.filter(f => files.includes(f))
    if (fresh.length) {
      const add = await run("add", "--", ...fresh)
      if (add.code !== 0) { console.error(`  no commit: git add failed: ${add.err.trim()}`); return }
    }
    const c = await run("commit", "-q", "-m", plan.message, "--", ...files)
    if (c.code !== 0) {
      if (fresh.length) await run("rm", "--cached", "-f", "-q", "--", ...fresh)  // -f: a hook may have edited them; the files stay
      console.error(`  no commit: ${c.err.trim()}`)
      return
    }
    const sha = (await gitHead(root))?.slice(0, 12)
    await appendEvents(task.slug, [{ ts: new Date().toISOString(), task: task.id, type: "step.commit", step: n, id: sha, note: plan.message }])
    console.log(`  ✓ committed ${sha}: ${plan.message}`)
  })
}

const LEFT_MAX = 5

// After a step's commit: what is still changed here and is not this step's to commit
async function reportLeft(task: Task, owns: readonly string[] | undefined): Promise<void> {
  const root = checkoutOf(task)
  const all = (await changedFiles(root, ["."]))?.all
  if (!all?.length) return
  const theirs = await foreignFiles(root, await othersIn(task))
  const specs = ownsPathspecs(owns)
  const mine = new Set((await changedFiles(root, specs))?.all)
  // a step that names no paths cannot tell its own files from the rest: only name other tasks' files
  const left = all.filter(f => theirs.has(f) || (specs.length && !mine.has(f)))
    .sort((a, b) => Number(theirs.has(b)) - Number(theirs.has(a)))
  if (!left.length) return
  const shown = left.slice(0, LEFT_MAX).map(f => theirs.has(f) ? `${f} (${theirs.get(f)} owns it, in progress)` : f)
  console.log(`  not committed, left in the checkout: ${shown.join(", ")}${left.length > LEFT_MAX ? ` and ${left.length - LEFT_MAX} more` : ""}`)
}

// One line when the checks run next to other tasks' work, for the output and the evidence
async function sharedNote(task: Task, owns: readonly string[] | undefined): Promise<string | undefined> {
  const others = await othersIn(task)
  const tasks = [...new Set(others.map(c => c.task))]
  if (!tasks.length) return
  const root = checkoutOf(task)
  const all = (await changedFiles(root, ["."]))?.all ?? []
  const mine = new Set((await changedFiles(root, ownsPathspecs(owns)))?.all)
  if (all.every(f => mine.has(f)) && !(await foreignFiles(root, others)).size) return
  return `checks ran with changes in the checkout that this step does not own alone; tasks in progress here: ${tasks.join(", ")}`
}

// After a step closes: the next active step, or (when steps run in parallel and none is active)
// what is still open. Never names the step that just closed.
function whatsNext(task: Task, closed: number): string {
  const next = task.steps.find(s => s.n === task.activeStep)
  if (next && next.n !== closed && (next.status === "active" || next.status === "pending")) return `→ step ${next.n}: ${next.title}`
  const open = task.steps.filter(s => s.status !== "done" && s.status !== "skipped")
  return `· still open: ${open.map(s => `${s.n} (${s.status})`).join(", ")}`
}

function setStatus(task: Task, n: number, status: Step["status"]): Task {
  return { ...task, steps: task.steps.map(s => s.n === n ? { ...s, status } : s) }
}

// tm done [<n>] [--evidence <file|->]
//   guided:    marks the active step done (evidence optional; checks run when given)
//   auto-*:    evidence required; checks re-run; every acceptance item needs a proof;
//              a review/human gate parks the step in "review" until `tm accept`
async function cmdDone(args: string[] = []): Promise<void> {
  const asOf = takeAsOf(args)
  const { task, root } = await activeOrExit()

  const evIdx = args.indexOf("--evidence")
  const evSrc = evIdx !== -1 ? args[evIdx + 1] : undefined
  const nArg = args.find((a, i) => /^\d+$/.test(a) && (evIdx === -1 || i !== evIdx + 1))
  const stepN = nArg ? parseInt(nArg) : task.activeStep
  const step = task.steps.find(s => s.n === stepN)
  if (!step) { console.error(`Step ${stepN} not found`); Deno.exit(1) }

  const spec = await loadSpecFor(task)
  const autonomy: Autonomy = effectiveAutonomy(spec, (await readTmConfig()).autonomy as string | undefined)
  const detail = (await loadDetails(task)).get(stepN) ?? null
  const ts = new Date().toISOString()
  const paths = taskFiles(task.slug)

  if (evIdx !== -1 && !evSrc) { console.error("--evidence needs a file path or - for stdin"); Deno.exit(1) }
  if (!evSrc && autonomy !== "guided") {
    console.error(`Autonomy is ${autonomy}: tm done needs --evidence <file|-> (checks, acceptance proofs, what is unverified)`)
    Deno.exit(1)
  }

  let finalStatus: "done" | "review" = "done"
  if (evSrc) {
    const raw = evSrc === "-"
      ? new TextDecoder().decode(await new Response(Deno.stdin.readable).arrayBuffer())
      : await readFile(evSrc)
    if (raw === null) { console.error(`Evidence file not found: ${evSrc}`); Deno.exit(1) }
    const input = parseEvidenceInput(raw, { fileName: evSrc === "-" ? undefined : evSrc, yaml: parseYaml })
    const missingSrc = missingSources(input.sources, p => {
      try { Deno.statSync(p.startsWith("/") ? p : `${root}/${p}`); return true } catch { return false }
    })
    if (missingSrc.length) {
      console.error(`Step ${stepN} stays open: evidence cites ${missingSrc.length} source(s) that do not exist:`)
      for (const m of missingSrc) console.error(`  - ${m}`)
      Deno.exit(1)
    }
    const checks: CheckResult[] = []
    const shared = detail?.checks?.length ? await sharedNote(task, detail.owns) : undefined
    if (shared) console.log(`  note: ${shared}`)
    for (const cmd of detail?.checks ?? []) {
      console.log(`$ ${cmd}`)
      checks.push(await runCheck(cmd, root))
    }
    const failed = checks.filter(c => c.code !== 0)
    const evidence: Evidence = {
      task: task.id, step: stepN, date: ts, passed: failed.length === 0, checks, ...(shared ? { shared } : {}),
      acceptance: input.acceptance ?? [], unverified: input.unverified ?? [], sources: input.sources ?? [], notes: input.notes ?? "",
    }
    await writeFile(paths.evidenceMd(stepN), serialiseEvidence(evidence))
    await appendEvents(task.slug, [{ ts: new Date().toISOString(), task: task.id, type: "evidence", step: stepN, note: evidence.passed ? "checks passed" : `${failed.length} check(s) failed` }])

    if (failed.length) {
      for (const f of failed) console.error(`✗ ${f.cmd} → exit ${f.code}\n${f.tail}`)
      console.error(`Step ${stepN} stays open: ${failed.length} check(s) failed. Evidence: ${paths.evidenceMd(stepN)}`)
      Deno.exit(1)
    }
    const missing = autonomy === "guided" ? [] : unprovenItems(detail?.acceptance ?? [], input)
    if (missing.length) {
      console.error(`Step ${stepN} stays open: no proof for ${missing.length} acceptance item(s):`)
      for (const m of missing) console.error(`  - ${m}`)
      Deno.exit(1)
    }
    finalStatus = statusAfterEvidence(autonomy, detail?.gate)
    console.log(`✓ ${checks.length} check(s) passed · evidence in step-${stepN}.evidence.md`)
    await commitStep(task, stepN, step.title, detail?.owns, spec?.stopLine ?? DEFAULT_STOP_LINE, ts)
    await reportLeft(task, detail?.owns)
  }

  // --handoff-stdin: /tm-done passes what a model wrote from its conversation
  const written = args.includes("--handoff-stdin") ? await new Response(Deno.stdin.readable).text() : null
  const snap = written === null ? null : await snapshotOf(task, asOf)
  const updated = await locked(async () => {
    // the handoff knows that this step closes, so that is no news after it
    const after = await updateTask(task, t => finalStatus === "done" ? markStepDone(t, stepN, ts.slice(0, 10)) : setStatus(t, stepN, "review"), snap?.at ?? new Date().toISOString())
    if (autonomy === "guided") {
      const handoff = await writeHandoff(task, stepN, true, written, snap)
      if (written !== null) console.log(handoff)
    }
    await recordSession(after, [stepN], after.status === "done" ? "done" : "step-done")
    return after
  })

  if (!IS_WORKER) await nameOrcaCaller(updated)

  if (finalStatus === "review") {
    console.log(`◐ Step ${stepN} waits for review (${detail?.gate} gate). Accept with: tm accept ${stepN} --task ${task.id}`)
  } else if (updated.status === "done") {
    console.log(`✓ ${task.id} complete — all ${task.steps.length} steps done`)
    // /tm-done closes the issue itself, when its ghIssues setting says so
    if (task.ghIssue && !HOOK_TASK) await closeGhIssue(task.ghIssue, root)
  } else {
    console.log(`✓ Step ${stepN} done ${whatsNext(updated, stepN)}`)
  }
  await stepCard(task.slug, finalStatus === "review" ? `Step ${stepN} waits for review` : `Step ${stepN} done`)
  await completionReport(task.slug)
}

// tm accept [<n>] — accept a step waiting in review (default: the only one waiting)
async function cmdAccept(args: string[]): Promise<void> {
  const { task } = await activeOrExit()
  const waiting = task.steps.filter(s => s.status === "review")
  const n = args[0] ? parseInt(args[0]) : waiting.length === 1 ? waiting[0].n : NaN
  if (isNaN(n)) {
    console.error(waiting.length ? `Several steps wait for review: ${waiting.map(s => s.n).join(", ")}. Run tm accept <n> --task ${task.id}` : "No step waits for review")
    Deno.exit(1)
  }
  const step = task.steps.find(s => s.n === n)
  if (step?.status !== "review") { console.error(`Step ${n} is not waiting for review`); Deno.exit(1) }
  const ts = new Date().toISOString()
  const updated = await updateTask(task, t => markStepDone(t, n, ts.slice(0, 10)), ts, "accepted")
  if (!IS_WORKER) await nameOrcaCaller(updated)
  console.log(updated.status === "done"
    ? `✓ Step ${n} accepted · ${task.id} complete`
    : `✓ Step ${n} accepted ${whatsNext(updated, n)}`)
  await stepCard(task.slug, `Step ${n} accepted`)
  await recordSession(updated, [n], "accepted")
  await completionReport(task.slug)
}

// ── tm run / tm brief / tm ask / tm fail ─────────────────────────────────────
// tm run is the coordinator's next move; workers (TM_ROLE=worker) only brief, ask, fail and done.

const IS_WORKER = Deno.env.get("TM_ROLE") === "worker"

async function readEvents(slug: string): Promise<TmEvent[]> {
  return parseEvents((await readFile(taskFiles(slug).eventsJsonl)) ?? "")
}

// The task named by id (it may already be done), else the active one, else the one picked in a terminal
async function activeOrExit(id?: string): Promise<{ task: Task; root: string }> {
  if (!id) {
    const r = await resolveActiveTask()
    if (r) return r
    const list = await choices()
    id = await pickTask(list)
    if (!id) { console.error(noTask(list)); Deno.exit(1) }
  }
  const found = await findEntryAcrossProjects(id)
  const task = found ? await loadTask(found.entry.slug) : null
  if (!task) { console.error(`Task not found: ${id}`); Deno.exit(1) }
  return { task, root: checkoutOf(task) }
}

function stepArg(task: Task, raw: string | undefined, usage: string): number {
  const n = raw ? parseInt(raw) : NaN
  if (isNaN(n) || !task.steps.some(s => s.n === n)) { console.error(usage); Deno.exit(1) }
  return n
}

function changeStatus(task: Task, n: number, to: Step["status"], ts: string, note?: string): Promise<Task> {
  return updateTask(task, t => setStatus(t, n, to), ts, note)
}

// A --via orca loop can make many passes in one process. Name its tab only once.
let attemptedTitle = false
async function nameOrcaCaller(task: Pick<Task, "id" | "title" | "activeStep"> & { readonly status: string }): Promise<void> {
  if (attemptedTitle) return
  attemptedTitle = true
  const args = callerTitleArgs(k => Deno.env.get(k), task.id, task.title, task.status === "done" ? 0 : task.activeStep)
  if (!args) return
  try {
    await new Deno.Command("orca", {
      args, stdin: "null", stdout: "null", stderr: "null", signal: AbortSignal.timeout(2000),
    }).output()
  } catch { /* A missing or unresponsive Orca must never interrupt a dispatch. */ }
}

// tm run [<task-id>] [--json] [--max <n>] [--retry <n>] [--redispatch <n>]
async function cmdRun(args: string[]): Promise<void> {
  if (IS_WORKER) { console.error("tm run is for the coordinator; a worker (TM_ROLE=worker) cannot start a nested run"); Deno.exit(1) }
  const json = args.includes("--json")
  const opt = (name: string) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1] }
  const id = args.find((a, i) => !a.startsWith("--") && !/^\d+$/.test(a) && !["--max", "--retry", "--redispatch", "--via", "--timeout"].includes(args[i - 1]))
  let { task, root } = await activeOrExit(id)
  await refuseSecondTask(task.id)
  const ts = new Date().toISOString()

  const retry = opt("--retry")
  if (retry !== undefined) {
    const n = stepArg(task, retry, "Usage: tm run --retry <n>")
    const s = task.steps.find(x => x.n === n)!
    if (s.status !== "failed" && s.status !== "blocked") { console.error(`Step ${n} is ${s.status}, not failed or blocked`); Deno.exit(1) }
    task = await changeStatus(task, n, "pending", ts, "retry")
  }

  const redispatch = opt("--redispatch")
  if (redispatch !== undefined) {
    // the worker on a running step is gone (session ended, machine slept): hand the step to a new worker
    const n = stepArg(task, redispatch, "Usage: tm run --redispatch <n>")
    if (task.steps.find(x => x.n === n)!.status !== "running") { console.error(`Step ${n} is not running`); Deno.exit(1) }
    const events = await readEvents(task.slug)
    if (handoffCount(events, n) > MAX_HANDOFFS) { await failForHandoffs(task, n, ts); const reason = tooManyHandoffs(n); console.log(json ? JSON.stringify({ stop: { kind: "blocked", reason } }) : `■ stop: ${reason}`); return }
    const prev = dispatches(events).get(n)
    const attempt = (prev?.attempt ?? 0) + 1
    const id = dispatchId(task.id, n, attempt)
    await appendEvents(task.slug, [{ ts, task: task.id, type: "run.dispatch", step: n, id, attempt, note: "redispatch" }])
    await nameOrcaCaller(task)
    if (json) console.log(JSON.stringify({ redispatch: { n, id, attempt } }))
    else console.log(`▶ step ${n} handed to a new worker [${id}]\n    brief: tm brief ${n} --task ${task.id}`)
    if (!json) await stepCard(task.slug, `Step ${n} handed to a new worker`)
    return
  }

  const cfg = await readTmConfig()
  const max = opt("--max") ? parseInt(opt("--max")!) : Number(cfg.maxParallel ?? DEFAULT_MAX_PARALLEL)
  const maxParallel = isNaN(max) || max < 1 ? DEFAULT_MAX_PARALLEL : max

  const via = opt("--via")
  if (via === "orca") {
    await runViaOrca(task, root, cfg, maxParallel, args)
    if (!json) { await stepCard(task.slug, "Run pass finished"); await completionReport(task.slug) }
    return
  }
  if (via) { console.error(`Unknown executor: ${via} (use --via orca, or leave it out for subagents)`); Deno.exit(1) }

  const pass = await runPass(task, cfg, maxParallel)
  const routed = await routeSubagents(pass.plan, pass.task, cfg)
  const plan = routed.plan

  const reviewAgent = cfg.reviewAgent === "codex" ? "codex" : "claude"
  if (json) { console.log(JSON.stringify({ ...plan, reviewAgent, ...(routed.notes.length ? { notes: [...plan.notes ?? [], ...routed.notes] } : {}) }, null, 2)); return }
  console.log(formatRun(plan))
  for (const n of routed.notes) console.log(`  note: ${n}`)
  if (plan.stop?.kind === "review") console.log(`  reviewer: ${reviewAgent} (tm reviewer brief --task ${plan.task}, then tm reviewer verdict --task ${plan.task})`)
  await stepCard(task.slug, "Run pass finished")
  await completionReport(task.slug)
  if (plan.stop?.kind === "autonomy") Deno.exit(1)
}

// Without Orca every worker is a claude subagent: a step routed elsewhere runs as claude, said once per step
async function routeSubagents(plan: RunPlan, task: Task, cfg: Record<string, unknown>): Promise<{ plan: RunPlan; notes: string[] }> {
  const rcfg = routingCfg(cfg)
  const providers = rcfg.providers ?? DEFAULT_PROVIDERS
  const notes: string[] = []
  const dispatch = []
  for (const d of plan.dispatch) {
    // a step's agent that is not a provider id names a subagent type; the coordinator reads it as before
    const route = subagentRoute(d.kind, rcfg, { agent: d.agent && providers.includes(d.agent) ? d.agent : undefined, model: d.model, effort: d.effort })
    if (route.fallbackFrom) {
      const note = `step ${d.n}: routed to ${route.fallbackFrom}, running as claude ${route.model} (no Orca worker; tm run --via orca uses ${route.fallbackFrom})`
      if (await recordFallback(task, d.n, note)) notes.push(note)
    }
    dispatch.push({ ...d, model: route.model, route })
  }
  return { plan: { ...plan, dispatch }, notes }
}

// One coordinator decision, with its dispatches recorded before anyone starts:
// a restart sees the steps running and starts nothing twice
async function runPass(task0: Task, cfg: Record<string, unknown>, maxParallel: number): Promise<{ task: Task; plan: RunPlan }> {
  const head = await gitHead(checkoutOf(task0))
  // decide and record under one lock: two coordinators never start the same step
  const pass = await locked(async () => {
    let task = (await loadTask(task0.slug)) ?? task0
    const ts = new Date().toISOString()
    const spec = await loadSpecFor(task)
    const plan = decideRun(task, await loadDetails(task), spec, await readEvents(task.slug), {
      autonomy: effectiveAutonomy(spec, cfg.autonomy as string | undefined),
      maxParallel,
      head,
      claims: await claimsIn(task),   // under the store lock: no one starts an overlapping step meanwhile
    })
    for (const d of plan.dispatch) {
      await appendEvents(task.slug, [{ ts, task: task.id, type: "run.dispatch", step: d.n, id: d.id, attempt: d.attempt }])
      task = await changeStatus(task, d.n, "running", ts, d.id)
    }
    return { task, plan }
  })
  if (!pass.plan.stop && (pass.plan.dispatch.length || pass.plan.inFlight.length)) await nameOrcaCaller(pass.task)
  return pass
}

// ── tm run --via orca — the same coordinator, with Orca workers ──────────────

async function runViaOrca(task: Task, root: string, cfg: Record<string, unknown>, maxParallel: number, args: string[]): Promise<void> {
  const once = args.includes("--once")
  const ti = args.indexOf("--timeout")
  const timeoutMs = (ti === -1 ? 60 : Math.max(1, parseInt(args[ti + 1]) || 60)) * 60_000
  const started = Date.now()
  const exec = makeOrcaExec(root)
  const rcfg = routingCfg(cfg)
  const dir = taskFiles(task.slug).dir
  let state: OrcaState = parseOrcaState(await readFile(`${dir}/orca.json`)) ?? EMPTY_ORCA_STATE
  const save = () => writeFile(`${dir}/orca.json`, serialiseOrcaState(state))
  const reload = async () => (await loadTask(task.slug)) ?? task
  let lastShown = ""

  try {
    state = await ensureRepo(exec, state, root)
    state = await ensureTerminal(exec, state, root, Deno.env.get("ORCA_TERMINAL_HANDLE"), Deno.env.get("ORCA_AGENT_SESSION_ID"), (s) => writeFile(`${dir}/orca.json`, serialiseOrcaState(s)))
    state = await ensureRun(exec, state, `${task.id}: ${task.title}`)
    await save()
    console.log(`Orca run ${state.runId} · caller ${state.session ? "this agent session" : state.terminal}`)
    // Orca tasks for every step, and what Orca already knows about them, before anything starts
    const synced = await syncWithOrca(task, "full", exec)
    state = { ...parseOrcaState(await readFile(`${dir}/orca.json`)), ...(state.session ? { session: true } : {}) }
    if (synced?.created.length) console.log(`Orca: ${synced.created.length} step task(s) created`)
    task = await reload()

    for (;;) {
      // answers given in Orca (on the Mac or the phone) go back into tm
      for (const [n, answer] of await resolvedGates(exec, state)) {
        task = await reload()
        if (task.steps.find(s => s.n === n)?.status === "blocked") {
          const ts = new Date().toISOString()
          await appendNote(taskFiles(task.slug).stepDetailMd(n), `A: ${answer}`, ts)
          await appendEvents(task.slug, [{ ts, task: task.id, type: "step.answer", step: n, note: answer }])
          task = await changeStatus(task, n, "pending", ts, "answered in Orca")
          console.log(`✓ step ${n} answered in Orca: ${answer}`)
        }
        state = clearGate(state, n)
        await save()
      }

      const pass = await runPass(await reload(), cfg, maxParallel)
      task = pass.task
      const plan = pass.plan
      // steps tm shows running whose current attempt has no Orca worker yet (a dispatch that failed
      // half-way, or a run that stopped between tm and Orca) are started now, never twice
      const latest = dispatches(await readEvents(task.slug))
      const orphans = plan.inFlight
        .filter(f => f.id && state.steps[String(f.n)]?.tmDispatch !== f.id)
        .map(f => ({ n: f.n, title: f.title, id: f.id!, attempt: latest.get(f.n)?.attempt ?? 1 }))
      const details = await loadDetails(task)
      const installed = await installedAgents(exec)
      for (const d of [...plan.dispatch, ...orphans]) {
        const detail = details.get(d.n) ?? null
        const picked = pickRoute(detail?.kind, rcfg, installed, { agent: detail?.agent, model: detail?.model, effort: detail?.effort })
        // a replacement for a handed-off worker runs on what that worker ran on, whatever the config says now
        const kept = handoffCount(await readEvents(task.slug), d.n) ? keptRoute(state, d.n) : undefined
        const route = kept ? { kind: picked.kind, ...kept, fallbackFrom: undefined } : picked
        try {
          state = await dispatchStep(exec, state, {
            step: d.n, title: d.title, brief: await briefFor(task, d.n), tmDispatch: d.id, taskId: task.id, kind: route.kind,
            agent: route.agent, ...(route.model ? { model: route.model } : {}), ...(route.effort ? { effort: route.effort } : {}),
            ...(route.fallbackFrom ? { fallbackFrom: route.fallbackFrom } : {}),
            onFallback: async (note) => { await recordFallback(task, d.n, note); console.log(`  note: ${note}`) },
          }, async (text) => { const p = `${dir}/orca-step-${d.n}.md`; await writeFile(p, text); return p })
        } catch (e) {
          // no worker behind it: put the step back so the next pass can start it
          task = await changeStatus(await reload(), d.n, "pending", new Date().toISOString(), "orca dispatch failed")
          throw e
        }
        await save()
        const on = state.steps[String(d.n)].route
        console.log(`▶ step ${d.n} → Orca worker ${state.steps[String(d.n)].dispatchId} [${d.id}${on ? `, ${formatRoute(on)}` : ""}]`)
      }
      let gatesWaiting = 0
      for (const q of plan.questions) {
        if (!state.steps[String(q.n)] || state.steps[String(q.n)].gateId) continue
        state = await openGate(exec, state, q.n, q.question || `Step ${q.n} needs a decision`)
        await save()
        const gate = state.steps[String(q.n)].gateId
        if (gate) console.log(`? step ${q.n} asks (Orca gate ${gate}, answer in Orca or with tm ask ${q.n} --answer --task ${task.id}): ${q.question}`)
        else gatesWaiting++          // the asking worker has not settled yet
      }

      const shown = formatRun(plan)
      if (shown !== lastShown) { console.log(shown); lastShown = shown }
      commitStore(HOME, `tm run ${task.id}`)     // a long loop commits each pass
      if (once) return

      const gatesOpen = gatesWaiting > 0 || Object.values(state.steps).some(s => s.gateId)
      if (!plan.dispatch.length && !plan.inFlight.length && !gatesOpen) {
        if (plan.stop?.kind === "autonomy") Deno.exit(1)
        return
      }
      if (Date.now() - started > timeoutMs) {
        console.log(`Still running after the timeout. Run tm run --via orca --task ${task.id} again to reconnect; nothing starts twice.`)
        return
      }
      if (!plan.inFlight.length && !plan.dispatch.length) {
        await new Promise(r => setTimeout(r, gatesWaiting ? 5_000 : 15_000))     // only gates: wait for the worker to settle, or the user's answer
        continue
      }
      const messages = await waitForWorkers(exec, state, Math.min(10 * 60_000, timeoutMs))
      for (const m of messages) {
        const n = stepOfMessage(state, m)
        if (n === undefined) continue
        task = await reload()
        const status = task.steps.find(s => s.n === n)?.status
        const events = await readEvents(task.slug)
        const current = !m.payload?.dispatchId || m.payload.dispatchId === state.steps[String(n)]?.dispatchId
        // a handed-off worker has finished: now, and only now, the step is free for its replacement
        if (m.type === "worker_done" && current && status === "running" && handedOff(events, n)) {
          await releaseHandoff(task, n, new Date().toISOString())
          console.log(`· step ${n}: handed off`)
          continue
        }
        // a worker that gave up without telling tm: record it so the run does not wait forever.
        // An earlier worker's late report says nothing about the one running now
        if (current && m.payload?.outcome === "failed" && status === "running") {
          const ts = new Date().toISOString()
          const reason = (m.body || m.subject || "worker reported failure").trim()
          await appendNote(taskFiles(task.slug).stepDetailMd(n), `Failed: ${reason}`, ts)
          await appendEvents(task.slug, [{ ts, task: task.id, type: "step.fail", step: n, note: reason }])
          await changeStatus(task, n, "failed", ts, "orca worker failed")
        }
        console.log(`· step ${n}: ${m.type}${m.payload?.outcome ? ` ${m.payload.outcome}` : ""}`)
      }
    }
  } catch (e) {
    await save()
    if (!(e instanceof OrcaError)) throw e
    console.error(e.message)
    if (looksUnreachable(e.message)) console.error("Is Orca running? Try: orca open && orca status")
    Deno.exit(1)
  }
}

// tm sync [<task-id>] — create the Orca Run and one Orca Task per step, mirror Orca's status back. Needs Orca; tm works without it.
async function cmdSync(args: string[]): Promise<void> {
  if (IS_WORKER) { console.error("tm sync is for the coordinator; a worker (TM_ROLE=worker) cannot sync"); Deno.exit(1) }
  const { task } = await activeOrExit(args.find(a => !a.startsWith("--")))
  try {
    const r = await syncWithOrca(task, "full")
    if (!r) { console.log("Orca is not running or not installed: nothing to sync (tm works without it)."); return }
    if (r.skipped) { console.log(`Nothing synced: ${r.skipped}`); return }
    console.log(`Orca run ${r.state.runId}${r.runCreated ? " (created)" : ""} · caller ${r.state.session ? "this agent session" : r.state.terminal}`)
    console.log(`  tasks: ${r.created.length} created, ${r.adopted.length} adopted, ${task.steps.length - r.created.length - r.adopted.length} already linked`)
    for (const m of r.mirrored) console.log(`  step ${m.n} -> ${m.to}: ${m.note}`)
    if (r.pushed.length) console.log(`  Orca task closed for step ${r.pushed.join(", ")}`)
    for (const w of r.warnings) console.log(`  warning: ${w}`)
  } catch (e) {
    if (!(e instanceof OrcaError)) throw e
    console.error(e.message)
    if (looksUnreachable(e.message)) console.error("Is Orca running? Try: orca open && orca status")
    Deno.exit(1)
  }
}

// tm brief <n> — self-contained brief for the worker on step n
async function cmdBrief(args: string[]): Promise<void> {
  const { task } = await activeOrExit()
  const n = stepArg(task, args[0] ?? String(task.activeStep), "Usage: tm brief <n>")
  console.log(await briefFor(task, n))
  if (IS_WORKER) await recordSession(task, [n], "brief")
}

async function briefFor(task: Task, n: number): Promise<string> {
  const paths = taskFiles(task.slug)
  const details = await loadDetails(task)
  const detail = details.get(n) ?? null
  const deps = []
  for (const d of effectiveDeps(n, detail)) {
    const ev = (await readFile(paths.evidenceMd(d))) ?? ""
    const evidence = [section(ev, "Notes"), section(ev, "Unverified") && `Unverified: ${section(ev, "Unverified")}`]
      .filter(Boolean).join(" ")
    deps.push({ n: d, title: task.steps.find(s => s.n === d)?.title ?? "", evidence })
  }
  return buildBrief({
    task, step: n, detail, spec: await loadSpecFor(task), checkout: checkoutOf(task),
    stepNotes: section((await readFile(paths.stepDetailMd(n))) ?? "", "Notes"), deps,
    handoff: (await readFile(stepHandoffPath(task, n))) ?? "",
  })
}

const stepHandoffPath = (task: Task, n: number) => `${taskFiles(task.slug).dir}/handoff-step-${n}.md`

async function failForHandoffs(task: Task, n: number, ts: string): Promise<void> {
  await appendEvents(task.slug, [{ ts, task: task.id, type: "step.fail", step: n, note: tooManyHandoffs(n) }])
  await changeStatus(task, n, "failed", ts, "too many handoffs")
}

// The handed-off worker has finished: free the step for its replacement, unless it handed off too often
function releaseHandoff(task: Task, n: number, ts: string): Promise<void> {
  return locked(async () => {
    const events = await readEvents(task.slug)
    if (!handedOff(events, n)) return   // already handed to a new worker
    if (handoffCount(events, n) > MAX_HANDOFFS) await failForHandoffs(task, n, ts)
    else await changeStatus(task, n, "pending", ts, "handoff")
  })
}

// tm handoff <n> --from-stdin: a worker out of context leaves a note for its replacement. Not a failure:
// the step stays running until the worker has finished.
async function cmdStepHandoff(task: Task, raw: string): Promise<void> {
  const n = stepArg(task, raw, "Usage: tm handoff <n> --from-stdin")
  const note = (await new Response(Deno.stdin.readable).text()).trim()
  if (!note) { console.error("Empty handoff note: nothing saved"); Deno.exit(1) }
  const status = task.steps.find(s => s.n === n)!.status
  if (status !== "running") { console.error(`Step ${n} is ${status}, not running`); Deno.exit(1) }
  const ts = new Date().toISOString()
  await recordSession(task, [n], "handoff")
  const count = await locked(async () => {
    const events = await readEvents(task.slug)
    await appendText(stepHandoffPath(task, n), `### Handoff at ${ts}\n\n${note}\n\n`)
    await appendEvents(task.slug, [{ ts, task: task.id, type: "step.handoff", step: n, note: note.split("\n")[0].slice(0, 200) }])
    return handoffCount(events, n) + 1
  })
  console.log(count > MAX_HANDOFFS
    ? `Handoff saved. ${tooManyHandoffs(n, true)}. Report and stop.`
    : `Handoff saved for step ${n} (${count}/${MAX_HANDOFFS}). Report to the coordinator and stop.`)
  await stepCard(task.slug, `Step ${n} handed off to a new worker`)
}

// tm governor [on|off|status]: the setting and its limits. /tm-governor also knows one session's context and restarts.
async function cmdGovernor(args: string[]): Promise<void> {
  const arg = args[0] ?? "status"
  if (args.length > 1 || !["on", "off", "status"].includes(arg)) { console.error("Usage: tm governor [on|off|status]"); Deno.exit(1) }
  if (arg !== "status") return cmdConfig(["governor", arg])
  const cfg = { ...CONFIG_DEFAULTS, ...await readTmConfig() } as typeof CONFIG_DEFAULTS
  console.log(`governor: ${cfg.governor}\nsoft limit: ${cfg.softAt}% of the window or ${cfg.softTokens} tokens, whichever is less\nhard limit: ${cfg.hardAt}% or ${cfg.hardTokens} tokens`)
}

// tm hook <provider>          run after each tool call (stdin: the hook payload)
// tm hook install [provider]  add it to the provider's hook file or update it there, keeping the rest; trust it in Codex
async function cmdHook(args: string[]): Promise<void> {
  if (args[0] === "install") {
    const wanted = args.length > 1 ? args.slice(1) : [...HOOK_PROVIDERS]
    let failed = false
    for (const p of wanted) {
      if (!isHookProvider(p)) { console.error(`Unknown provider: ${p} (${HOOK_PROVIDERS.join(", ")})`); Deno.exit(1) }
      const path = hookFile(p, HOME)
      try {
        const old = await readFile(path)
        const next = withHook(p, old, HOME)
        if (next !== null) {
          await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true })
          await Deno.writeTextFile(path, next)
        }
        console.log(`${p}: hook ${next === null ? "already in" : findHook(p, old) ? "updated in" : "added to"} ${path}`)
      } catch (e) { console.error(`${p}: hook not installed: ${(e as Error).message}`); failed = true; continue }
      if (p !== "codex") continue
      try {
        console.log(`codex: hook ${await withCodex(HOME, rpc => trustCodexHook(rpc, HOME)) === "already" ? "already trusted" : "trusted"}`)
      } catch (e) {
        console.error(`codex: hook not trusted, so Codex skips it: ${(e as Error).message}. Start codex and trust it with /hooks`)
        failed = true
      }
    }
    if (failed) Deno.exit(1)
    return
  }
  const provider = args[0]
  if (!isHookProvider(provider)) { console.error("Usage: tm hook <claude|codex|copilot>  |  tm hook install [provider]"); Deno.exit(1) }
  let note: string | null = null
  // a hook must never break the tool call it follows
  try { note = await wrapUp(provider, await new Response(Deno.stdin.readable).text()) } catch (e) { console.error(`tm hook: ${(e as Error).message}`) }
  const out = hookOutput(provider, note)
  if (out) console.log(out)
}

async function wrapUp(provider: typeof HOOK_PROVIDERS[number], stdin: string): Promise<string | null> {
  const session = hookSession(provider, stdin, HOME)
  if (!session) return null
  const log = await readFile(session.log)
  if (log === null) return null
  await recordWorker(provider, session.sessionId, log)
  const cfg = { ...CONFIG_DEFAULTS, ...await readTmConfig() } as typeof CONFIG_DEFAULTS
  const { state } = decide(hookUsage(provider, log), cfg)
  if (state !== "hard" && state !== "soft") return null
  const worker = workerStep(provider, log)
  if (!worker) return provider === "claude" ? null : wrapUpMain(provider, session.sessionId, state)
  if (state !== "hard") return null
  const found = await findEntryAcrossProjects(worker.taskId)
  const task = found ? await loadTask(found.entry.slug) : null
  if (task?.steps.find(s => s.n === worker.step)?.status !== "running") return null
  const id = worker.dispatch ?? session.sessionId
  return locked(async () => {
    if ((await readEvents(task.slug)).some(e => e.type === "governor.wrapup" && e.id === id)) return null
    await appendEvents(task.slug, [{ ts: new Date().toISOString(), task: task.id, type: "governor.wrapup", step: worker.step, id }])
    return wrapUpText(worker)
  })
}

// A main session is told once per limit. Copilot gives its commands no session id: its task is the worktree's.
async function wrapUpMain(provider: "codex" | "copilot", sessionId: string, state: "soft" | "hard"): Promise<string | null> {
  const ref = provider === "codex"
    ? await readSessionPointer(pointerIo, HOME, `codex-${sessionId}`)
    : worktreeTask((await loadIndex()).tasks, CWD, HOME)?.id
  const found = ref ? findTask(await loadIndex(), ref) : null
  const task = found?.ok ? await loadTask(found.entry.slug) : null
  if (!task || task.status === "done") return null
  const id = `${sessionId}:${state}`
  return locked(async () => {
    if ((await readEvents(task.slug)).some(e => e.type === "governor.wrapup" && e.id === id)) return null
    await appendEvents(task.slug, [{ ts: new Date().toISOString(), task: task.id, type: "governor.wrapup", id }])
    return mainWrapUpText(provider, task.id, state === "hard")
  })
}

// tm ask <n> <question>           (worker) park the step until the user answers
// tm ask <n> --answer <text>      (coordinator) record the answer; the next tm run starts a new worker with it
async function cmdAsk(args: string[]): Promise<void> {
  const { task } = await activeOrExit()
  const n = stepArg(task, args[0], "Usage: tm ask <n> <question>  |  tm ask <n> --answer <text>")
  const ts = new Date().toISOString()
  const paths = taskFiles(task.slug)
  const answering = args[1] === "--answer"
  const text = args.slice(answering ? 2 : 1).join(" ").trim()
  if (!text) { console.error(answering ? "Usage: tm ask <n> --answer <text>" : "Usage: tm ask <n> <question>"); Deno.exit(1) }
  const status = task.steps.find(s => s.n === n)!.status

  if (answering) {
    if (status !== "blocked") { console.error(`Step ${n} has no open question`); Deno.exit(1) }
    await appendNote(paths.stepDetailMd(n), `A: ${text}`, ts)
    await appendEvents(task.slug, [{ ts, task: task.id, type: "step.answer", step: n, note: text }])
    await changeStatus(task, n, "pending", ts, "answered")
    console.log(`✓ Step ${n} answered; the next tm run ${task.id} starts it again with the answer in its brief`)
    await stepCard(task.slug, `Step ${n} answered`)
    return
  }
  await appendNote(paths.stepDetailMd(n), `Q: ${text}`, ts)
  await appendEvents(task.slug, [{ ts, task: task.id, type: "step.ask", step: n, note: text }])
  await changeStatus(task, n, "blocked", ts, "question")
  console.log(`? Step ${n} waits for an answer: ${text}`)
  await recordSession(task, [n], "ask")
  await stepCard(task.slug, `Step ${n} asks: ${text}`)
}

// tm fail <n> <reason> — the worker cannot finish; tm run --retry <n> puts it back
async function cmdFail(args: string[]): Promise<void> {
  const { task } = await activeOrExit()
  const n = stepArg(task, args[0], "Usage: tm fail <n> <reason>")
  const reason = args.slice(1).join(" ").trim()
  if (!reason) { console.error("Usage: tm fail <n> <reason>"); Deno.exit(1) }
  const ts = new Date().toISOString()
  await appendNote(taskFiles(task.slug).stepDetailMd(n), `Failed: ${reason}`, ts)
  await appendEvents(task.slug, [{ ts, task: task.id, type: "step.fail", step: n, note: reason }])
  await changeStatus(task, n, "failed", ts, "failed")
  console.log(`✗ Step ${n} failed: ${reason}\n  Retry after a fix: tm run --retry ${n} --task ${task.id}`)
  await recordSession(task, [n], "fail")
  await stepCard(task.slug, `Step ${n} failed: ${reason}`)
}

function appendNote(path: string, note: string, ts: string): Promise<void> {
  return locked(async () => {
    const existing = (await readFile(path)) ?? ""
    const sep = existing.includes("## Notes") ? "" : `${existing ? "\n\n" : ""}## Notes`
    await writeFile(path, existing.trimEnd() + `${sep}\n- ${ts.slice(0, 16)}: ${note}\n`)
  })
}

// ── tm reviewer — the review gate before the first push ──────────────────────

async function git(root: string, ...args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { success, stdout } = await new Deno.Command("git", { args, cwd: root, stdout: "piped", stderr: "null" }).output()
    return { ok: success, out: new TextDecoder().decode(stdout) }
  } catch {
    return { ok: false, out: "" }
  }
}

async function gitHead(root: string): Promise<string | undefined> {
  const r = await git(root, "rev-parse", "HEAD")
  return r.ok ? r.out.trim() : undefined
}

// Where the change starts: --base, else the merge base with origin's default branch, then main
async function reviewBase(root: string, explicit?: string): Promise<string> {
  if (explicit) return explicit
  for (const ref of ["origin/HEAD", "origin/main", "main"]) {
    const r = await git(root, "merge-base", "HEAD", ref)
    if (r.ok && r.out.trim()) return r.out.trim()
  }
  return "HEAD"
}

// tm reviewer brief [<task-id>] [--base <ref>]   — the read-only reviewer's prompt
// tm reviewer verdict [<task-id>] [<file>|-]     — record its JSON findings; blocking ones reopen steps
async function cmdReviewer(args: string[]): Promise<void> {
  const [sub, ...rest] = args
  const baseIdx = rest.indexOf("--base")
  const explicitBase = baseIdx === -1 ? undefined : rest[baseIdx + 1]
  const positional = rest.filter((a, i) => !a.startsWith("--") && (baseIdx === -1 || i !== baseIdx + 1))
  const id = positional.find(a => /^[A-Z]+-\d+/.test(a))
  const { task, root } = await activeOrExit(id)
  const ts = new Date().toISOString()
  const head = (await gitHead(root)) ?? "HEAD"

  if (sub === "brief") {
    const base = await reviewBase(root, explicitBase)
    const range = `${base}...${head}`
    const spec = await loadSpecFor(task)
    const checks = []
    for (const s of task.steps) {
      const ev = await readFile(taskFiles(task.slug).evidenceMd(s.n))
      checks.push({ step: s.n, passed: ev === null ? null : /\npassed: true\n/.test(ev) })
    }
    const details = await loadDetails(task)
    const stepAcceptance = task.steps.map(s => ({ step: s.n, title: s.title, items: details.get(s.n)?.acceptance ?? [] }))
    console.log(buildReviewerBrief({
      task, goal: spec?.goal, acceptance: spec?.acceptance ?? [], stepAcceptance, base, head, checkout: root,
      diffStat: (await git(root, "diff", "--stat", range)).out,
      diff: (await git(root, "diff", range)).out,
      checks,
    }))
    return
  }

  if (sub === "verdict") {
    if (IS_WORKER) { console.error("A worker cannot record a review verdict"); Deno.exit(1) }
    const src = positional.find(a => a !== id) ?? "-"
    const raw = src === "-" ? new TextDecoder().decode(await new Response(Deno.stdin.readable).arrayBuffer()) : await readFile(src)
    if (raw === null) { console.error(`Verdict file not found: ${src}`); Deno.exit(1) }
    // reviewers sometimes answer with absolute paths; owns globs are relative to the project root
    const parsed = parseVerdict(raw)
    const verdict = {
      ...parsed,
      findings: parsed.findings.map(f => f.file?.startsWith(`${root}/`) ? { ...f, file: f.file.slice(root.length + 1) } : f),
    }
    for (const r of verdict.rejected) console.error(`  discarded (${r.why}): ${JSON.stringify(r.finding).slice(0, 120)}`)
    const blocking = verdict.findings.filter(f => f.severity === "blocking")
    const paths = taskFiles(task.slug)
    const report = [
      `---\ntask: ${task.id}\nhead: ${head}\ndate: ${ts}\nblocking: ${blocking.length}\n---\n`,
      "## Findings",
      ...(verdict.findings.length ? verdict.findings.map(f => `- ${formatFinding(f)}`) : ["(none)"]),
      ...(verdict.rejected.length ? ["", "## Discarded (no file:line or repro)", ...verdict.rejected.map(r => `- ${r.why}: ${JSON.stringify(r.finding).slice(0, 200)}`)] : []),
      "",
    ].join("\n")
    await writeFile(`${paths.dir}/review.md`, report)
    await appendEvents(task.slug, [{
      ts, task: task.id, type: "review.verdict", id: head, note: blocking.length ? `${blocking.length} blocking` : "passed",
    }])
    for (const f of verdict.findings.filter(f => f.severity === "nit")) console.log(`  nit: ${formatFinding(f)}`)
    if (!blocking.length) { console.log(`✓ Review passed for ${head.slice(0, 12)}: the push may go ahead (review.md)`); await stepCard(task.slug, "Review passed"); return }

    // blocking findings reopen the steps that own them; the next tm run hands them back to workers
    const { byStep, unrouted } = routeFindings(blocking, task, await loadDetails(task))
    await locked(async () => {
      for (const [n, fs] of byStep) {
        for (const f of fs) await appendNote(paths.stepDetailMd(n), `Review: ${formatFinding(f)}`, ts)
      }
      await updateTask(task, t => {
        const reopened = [...byStep.keys()].reduce((u, n) => setStatus(u, n, "pending"), t)
        return byStep.size ? { ...reopened, status: "active" } : reopened
      }, ts, "review")
    })
    for (const [n, fs] of byStep) console.log(`↺ step ${n} reopened: ${fs.length} blocking finding(s)`)
    for (const f of unrouted) console.log(`! not owned by any step, for the coordinator: ${formatFinding(f)}`)
    console.log(`✗ Review blocked the push: ${blocking.length} blocking finding(s) (review.md). Next: tm run --task ${task.id}`)
    await stepCard(task.slug, "Review blocked the push")
    Deno.exit(1)
  }

  console.error("Usage: tm reviewer brief [--base <ref>]  |  tm reviewer verdict [<file>|-]")
  Deno.exit(1)
}

// ── tm pr — the PR tail at stop line pr ──────────────────────────────────────

async function sh(root: string, cmd: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  try {
    const { success, stdout, stderr } = await new Deno.Command(cmd, { args, cwd: root, stdout: "piped", stderr: "piped" }).output()
    const dec = new TextDecoder()
    return { ok: success, out: dec.decode(stdout), err: dec.decode(stderr) }
  } catch (e) {
    return { ok: false, out: "", err: String(e) }
  }
}

function prParts(url: string): { owner: string; repo: string; n: string } | null {
  const m = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/)
  return m ? { owner: m[1], repo: m[2], n: m[3] } : null
}

async function prComments(root: string, url: string): Promise<PrComment[]> {
  const p = prParts(url)!
  const get = async (path: string) => {
    const r = await sh(root, "gh", ["api", `repos/${p.owner}/${p.repo}/${path}?per_page=100`])
    try { return r.ok ? JSON.parse(r.out) as Record<string, unknown>[] : [] } catch { return [] }
  }
  const author = (c: Record<string, unknown>) => String((c.user as { login?: string } | undefined)?.login ?? "")
  return [
    ...(await get(`pulls/${p.n}/comments`)).filter(c => !c.in_reply_to_id).map(c => ({
      id: Number(c.id), author: author(c), body: String(c.body ?? ""), kind: "review" as const,
      ...(c.path ? { path: String(c.path) } : {}), ...(c.line ? { line: Number(c.line) } : {}),
    })),
    ...(await get(`issues/${p.n}/comments`)).map(c => ({ id: Number(c.id), author: author(c), body: String(c.body ?? ""), kind: "issue" as const })),
  ]
}

// tm pr open [--draft] [--title <t>] [--base <b>] | status [--json] | dispose <id> fix|decline|issue <text> | push
async function cmdPr(args: string[]): Promise<void> {
  if (IS_WORKER) { console.error("The PR tail is the coordinator's; a worker cannot run tm pr"); Deno.exit(1) }
  const [sub, ...rest] = args
  const opt = (name: string) => { const i = rest.indexOf(name); return i === -1 ? undefined : rest[i + 1] }
  const { task, root } = await activeOrExit(rest.find(a => /^[A-Z]+-\d+$/.test(a)))
  const events = await readEvents(task.slug)
  const ts = new Date().toISOString()
  const cfg = await readTmConfig()

  if (sub === "open") {
    const spec = await loadSpecFor(task)
    const plan = decideRun(task, await loadDetails(task), spec, events, {
      autonomy: "auto-task", head: await gitHead(root),
    })
    if (plan.stop?.kind !== "pr") {
      console.error(openedPr(events) ? `PR already open: ${openedPr(events)}` : `Not ready for a PR: ${plan.stop?.reason ?? "steps still running"}`)
      Deno.exit(1)
    }
    const branch = (await git(root, "rev-parse", "--abbrev-ref", "HEAD")).out.trim()
    const base = opt("--base") ?? ((await sh(root, "gh", ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"])).out.trim() || "main")
    if (!branch || branch === "HEAD" || branch === base) { console.error(`Open the PR from a feature branch, not ${branch || "a detached HEAD"}`); Deno.exit(1) }
    const evidence = []
    for (const s of task.steps) {
      const ev = await readFile(taskFiles(task.slug).evidenceMd(s.n))
      evidence.push({ step: s.n, passed: ev === null ? null : /\npassed: true\n/.test(ev), notes: ev ? section(ev, "Notes") : "" })
    }
    const review = (await readFile(`${taskFiles(task.slug).dir}/review.md`)) ?? ""
    const template = (await readFile(`${root}/.github/pull_request_template.md`)) ?? (await readFile(`${root}/.github/PULL_REQUEST_TEMPLATE.md`)) ?? undefined
    const title = opt("--title") ?? task.title
    const body = buildPrBody({ task, spec, evidence, reviewFindings: (review.match(/^- \[nit\]/gm) ?? []).length, ...(template ? { template } : {}) })
    const problems = conventionProblems({ branch, title, body }, cfg.prNoToolNames !== false)
    if (problems.length) { for (const p of problems) console.error(`✗ ${p}`); Deno.exit(1) }

    const push = await git(root, "push", "-u", "origin", "HEAD")
    if (!push.ok) { console.error("git push failed"); Deno.exit(1) }
    const bodyFile = `${taskFiles(task.slug).dir}/pr-body.md`
    await writeFile(bodyFile, body)
    const created = await sh(root, "gh", ["pr", "create", "--title", title, "--body-file", bodyFile, "--base", base, "--head", branch, ...(rest.includes("--draft") ? ["--draft"] : [])])
    const url = created.out.match(/https:\/\/\S+\/pull\/\d+/)?.[0]
    if (!created.ok || !url) { console.error(`gh pr create failed: ${(created.err || created.out).trim()}`); Deno.exit(1) }
    await appendEvents(task.slug, [{ ts, task: task.id, type: "pr.opened", id: url }])
    console.log(`✓ PR opened: ${url}\n  Merging is yours. Tend it with: tm pr status ${task.id}`)
    return
  }

  const url = openedPr(events)
  if (!url || !prParts(url)) { console.error(`No PR opened by tm for this task: tm pr open ${task.id}`); Deno.exit(1) }
  const p = prParts(url)!

  if (sub === "status") {
    const view = await sh(root, "gh", ["pr", "view", url, "--json", "state,reviewDecision,statusCheckRollup"])
    let info: { state?: string; reviewDecision?: string; statusCheckRollup?: CheckRun[] } = {}
    try { info = JSON.parse(view.out) } catch { /* gh failed: report what we have */ }
    const ci = summariseChecks(info.statusCheckRollup ?? [])
    const self = (await sh(root, "gh", ["api", "user", "--jq", ".login"])).out.trim()
    const done = dispositions(events)
    const pending = pendingComments(await prComments(root, url), done, self)
    const undelivered = [...done.values()].filter(d => !d.replied).length
    const next = prNextAction(task.id, ci, pending, undelivered)
    if (rest.includes("--json")) {
      console.log(JSON.stringify({ url, state: info.state, reviewDecision: info.reviewDecision, ci, pending, undelivered, next }, null, 2))
      return
    }
    console.log(`${url} · ${info.state ?? "?"} · review ${info.reviewDecision || "none"} · CI ${ci.state}${ci.failed.length ? ` (${ci.failed.join(", ")})` : ""}`)
    for (const c of pending) console.log(`  #${c.id} ${c.author}${c.path ? ` ${c.path}${c.line ? `:${c.line}` : ""}` : ""}: ${c.body.replace(/\s+/g, " ").slice(0, 160)}`)
    console.log(`Next: ${next}`)
    return
  }

  if (sub === "dispose") {
    const [idRaw, kind, ...text] = rest.filter(a => !/^[A-Z]+-\d+$/.test(a))
    const id = Number(idRaw)
    if (!id || !isDispositionKind(kind ?? "") || !text.join(" ").trim()) {
      console.error('Usage: tm pr dispose <comment-id> fix|decline|issue "<what changed | why not | follow-up title>"')
      Deno.exit(1)
    }
    const d: Disposition = { comment: id, kind: kind as DispositionKind, text: text.join(" ").trim() }
    await appendEvents(task.slug, [{ ts, task: task.id, type: "pr.disposition", id: String(id), note: JSON.stringify(d) }])
    console.log(`✓ #${id}: ${kind}. Replies go out with: tm pr push ${task.id}`)
    return
  }

  if (sub === "push") {
    const self = (await sh(root, "gh", ["api", "user", "--jq", ".login"])).out.trim()
    const comments = await prComments(root, url)
    const done = dispositions(events)
    const pending = pendingComments(comments, done, self)
    if (pending.length) {
      console.error(`${pending.length} comment(s) have no disposition yet (${pending.map(c => `#${c.id}`).join(", ")}): repairs go out as one batch`)
      Deno.exit(1)
    }
    const push = await git(root, "push")
    if (!push.ok) { console.error("git push failed"); Deno.exit(1) }
    for (const d of done.values()) {
      if (d.replied) continue
      let issue: string | undefined
      if (d.kind === "issue") {
        const r = await sh(root, "gh", ["issue", "create", "--title", d.text, "--body", `Follow-up from ${url} (comment ${d.comment}).`])
        issue = r.out.match(/https:\/\/\S+\/issues\/\d+/)?.[0]
        if (!issue) { console.error(`gh issue create failed for #${d.comment}: ${(r.err || r.out).trim()}`); continue }
      }
      const text = replyText({ ...d, ...(issue ? { issue } : {}) })
      const c = comments.find(x => x.id === d.comment)
      const r = c?.kind === "review"
        ? await sh(root, "gh", ["api", "-X", "POST", `repos/${p.owner}/${p.repo}/pulls/${p.n}/comments/${d.comment}/replies`, "-f", `body=${text}`])
        : await sh(root, "gh", ["api", "-X", "POST", `repos/${p.owner}/${p.repo}/issues/${p.n}/comments`, "-f", `body=${c ? `> ${c.body.split("\n")[0].slice(0, 200)}\n\n` : ""}${text}`])
      if (!r.ok) { console.error(`reply to #${d.comment} failed: ${r.err.trim()}`); continue }
      await appendEvents(task.slug, [{ ts, task: task.id, type: "pr.replied", id: String(d.comment), ...(issue ? { note: issue } : {}) }])
      console.log(`↩ #${d.comment}: ${text}`)
    }
    console.log("✓ Repairs pushed as one batch")
    return
  }

  console.error("Usage: tm pr open [--draft] [--title <t>] [--base <b>] | status [--json] | dispose <id> fix|decline|issue <text> | push")
  Deno.exit(1)
}

// tm next [<task-id>] [--json] — steps that can start now, and why the rest wait
async function cmdNext(args: string[]): Promise<void> {
  const json = args.includes("--json")
  let { task } = await activeOrExit(args.find(a => !a.startsWith("--")))

  const spec = await loadSpecFor(task)
  const autonomy = effectiveAutonomy(spec, (await readTmConfig()).autonomy as string | undefined)
  await syncWithOrca(task, "cheap")
  task = (await loadTask(task.slug)) ?? task
  const details = await loadDetails(task)
  const rcfg = routingCfg(await readTmConfig())
  const found = nextSteps(task, details, spec, await claimsIn(task))
  const next = { ...found, ready: found.ready.map(r => ({ ...r, route: plannedRoute(details.get(r.n), rcfg) })) }
  if (json) { console.log(JSON.stringify({ ...next, autonomy }, null, 2)); return }

  console.log(formatNext(task, next, autonomy))
  await stepCard(task.slug, "What can start now")
}

// tm stats [<task-id>] [--json]: progress, time and retries, read from the event log
async function cmdStats(args: string[]): Promise<void> {
  const { task } = await activeOrExit(args.find(a => !a.startsWith("--")))
  const details = await loadDetails(task)
  const rcfg = routingCfg(await readTmConfig())
  const routes = new Map(task.steps.map(s => [s.n, formatRoute(plannedRoute(details.get(s.n), rcfg))]))
  const events = parseEvents(await readFile(taskFiles(task.slug).eventsJsonl) ?? "")
  const stats = taskStats(task, events, Date.now(), routes)
  console.log(args.includes("--json") ? JSON.stringify(stats, null, 2) : formatStats(stats))
}

async function closeGhIssue(issue: number, root: string): Promise<void> {
  try {
    const cmd = new Deno.Command("gh", {
      args: ["issue", "close", String(issue)],
      cwd: root,
      stdout: "piped",
      stderr: "piped",
    })
    const { success, stderr } = await cmd.output()
    if (success) {
      console.log(`  ↳ GH issue #${issue} closed`)
    } else {
      console.warn(`  ↳ gh issue close failed: ${new TextDecoder().decode(stderr).trim()}`)
    }
  } catch {
    console.warn(`  ↳ gh not available — skipping issue close`)
  }
}

async function cmdShow(id: string): Promise<void> {
  const found = await locate(id)
  if (!found) { console.error(`Task not found: ${id}`); Deno.exit(1) }
  const { entry } = found

  const task = await loadTask(entry.slug)
  if (!task) { console.error("task.md not found"); Deno.exit(1) }

  console.log(`\n${task.id} — ${task.title}  [${task.status}]`)
  console.log(`Project: ${task.project}  |  Created: ${task.created}`)
  if (task.notes) console.log(`\n${task.notes}`)

  const paths = taskFiles(task.slug)
  console.log("")
  for (const s of task.steps) {
    const mark = s.status === "done" ? "✓" : s.status === "active" ? "▶" : "○"
    const detailRaw = await readFile(paths.stepDetailMd(s.n))
    const detail = detailRaw ? parseStepDetail(detailRaw, task.id) : null
    console.log(`  ${mark} ${s.n}. ${s.title}`)
    if (detail) {
      if (detail.kind || detail.agent || detail.model) {
        const p = plannedRoute(detail, routingCfg(await readTmConfig()))
        console.log(`       [${p.kind}: ${formatRoute(p)}]`)
      }
      if (detail.body) {
        for (const line of detail.body.split("\n")) console.log(`       ${line}`)
      }
      if (detail.acceptance.length) {
        for (const a of detail.acceptance) console.log(`       · ${a}`)
      }
      if (detail.refs.length) {
        for (const r of detail.refs) console.log(`       → ${r}`)
      }
    }
  }

  const handoff = await readFile(paths.handoffMd)
  if (handoff) console.log(`\n--- handoff ---\n${handoff}`)
}

// ── tm export ─────────────────────────────────────────────────────────────────

async function renderMermaid(src: string): Promise<string | null> {
  // Try mmdc from known install path, then PATH, then npx fallback
  const tmpIn  = `${Deno.env.get("TMPDIR") ?? "/tmp"}/tm-mmd-${Date.now()}.mmd`
  const tmpOut = tmpIn.replace(".mmd", ".svg")
  await Deno.writeTextFile(tmpIn, src)

  const candidates = [
    `${Deno.env.get("HOME")}/.local/share/tm/node_modules/.bin/mmdc`,
    "mmdc",
  ]

  for (const bin of candidates) {
    try {
      const r = await new Deno.Command(bin, {
        args: ["-i", tmpIn, "-o", tmpOut, "--backgroundColor", "transparent", "--theme", "neutral"],
        stderr: "piped", stdout: "piped",
      }).output()
      if (r.code === 0) {
        const svg = await Deno.readTextFile(tmpOut).catch(() => null)
        await Deno.remove(tmpIn).catch(() => {})
        await Deno.remove(tmpOut).catch(() => {})
        return svg
      }
    } catch { /* try next */ }
  }

  // npx fallback
  try {
    const r = await new Deno.Command("npx", {
      args: ["--yes", "@mermaid-js/mermaid-cli", "-i", tmpIn, "-o", tmpOut, "--backgroundColor", "transparent", "--theme", "neutral"],
      stderr: "piped", stdout: "piped",
    }).output()
    if (r.code === 0) {
      const svg = await Deno.readTextFile(tmpOut).catch(() => null)
      await Deno.remove(tmpIn).catch(() => {})
      await Deno.remove(tmpOut).catch(() => {})
      return svg
    }
  } catch { /* fall through */ }

  await Deno.remove(tmpIn).catch(() => {})
  return null  // caller will use client-side mermaid.js
}

// Very small Markdown→HTML: headings, bold, italic, code fences, inline code, links, lists, paragraphs
async function mdToHtml(md: string): Promise<{ html: string; hasMermaidFallback: boolean }> {
  const lines = md.split("\n")
  const out: string[] = []
  let inCode = false
  let codeLang = ""
  let codeBuf: string[] = []
  let inList = false
  let hasMermaidFallback = false

  const esc = (s: string) => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
  const inlineFormat = (s: string) => s
    .replace(/`([^`]+)`/g, (_,c) => `<code>${esc(c)}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, (_,c) => `<strong>${c}</strong>`)
    .replace(/\*([^*]+)\*/g, (_,c) => `<em>${c}</em>`)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_,text,href) => `<a href="${esc(href)}" target="_blank">${esc(text)}</a>`)

  const closeList = () => { if (inList) { out.push("</ul>"); inList = false } }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]

    // code fence
    if (!inCode && raw.match(/^```(\w*)/)) {
      closeList()
      codeLang = raw.match(/^```(\w*)/)?.[1] ?? ""
      codeBuf = []
      inCode = true
      continue
    }
    if (inCode && raw.startsWith("```")) {
      inCode = false
      const src = codeBuf.join("\n")
      if (codeLang === "mermaid") {
        const svg = await renderMermaid(src)
        if (svg) {
          // strip XML declaration if present, keep just the <svg>
          const clean = svg.replace(/<\?xml[^>]*\?>\s*/g, "").replace(/<!DOCTYPE[^>]*>\s*/g, "")
          out.push(`<figure class="mermaid-fig" onclick="this.classList.toggle('enlarged')">${clean}<figcaption>Click to enlarge</figcaption></figure>`)
        } else {
          hasMermaidFallback = true
          out.push(`<pre class="mermaid">${esc(src)}</pre>`)
        }
      } else {
        out.push(`<pre><code class="language-${esc(codeLang)}">${esc(src)}</code></pre>`)
      }
      codeBuf = []
      continue
    }
    if (inCode) { codeBuf.push(raw); continue }

    // headings
    const hm = raw.match(/^(#{1,6})\s+(.+)/)
    if (hm) { closeList(); out.push(`<h${hm[1].length}>${esc(hm[2])}</h${hm[1].length}>`); continue }

    // list items
    if (raw.match(/^[-*]\s+/) || raw.match(/^\d+\.\s+/)) {
      if (!inList) { out.push("<ul>"); inList = true }
      out.push(`<li>${inlineFormat(raw.replace(/^[-*]\s+/, "").replace(/^\d+\.\s+/, ""))}</li>`)
      continue
    }

    // blank line
    if (!raw.trim()) { closeList(); out.push(""); continue }

    // paragraph
    closeList()
    out.push(`<p>${inlineFormat(esc(raw))}</p>`)
  }
  closeList()

  return { html: out.join("\n"), hasMermaidFallback }
}

// ── HTML export helpers ───────────────────────────────────────────────────────

// Extract plain text from an HTML string (strip tags, decode entities)
function htmlToPlainText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&").replace(/&quot;/g,'"')
    .replace(/\s+/g, " ").trim()
}

// Serialise threads to a JSON blob embedded in the HTML <script>
function threadsJson(threads: Thread[]): string {
  return JSON.stringify(threads.map(t => ({
    id:      t.id,
    status:  t.status,
    section: t.anchor.section,
    quote:   t.anchor.quote,
    qHead:   t.anchor.quoteHead,
    msgs:    t.messages.map(m => ({ role: m.role, ts: m.ts, text: m.text })),
  })))
}

function exportHtml(
  task: Task,
  sections: Array<{ id: string; heading: string; html: string; plainText: string }>,
  threads: Thread[],
  hasMermaidFallback: boolean,
): string {
  const esc = (s: string) => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")

  // Sidebar nav
  const navItems = sections.map(s => {
    const threadCount = threads.filter(t => t.anchor.section === s.id && t.status === "open").length
    const dot = threadCount ? `<span class="nav-dot"></span>` : ""
    const cls = s.id === "desc" || s.id === "handoff" ? "" :
      task.steps.find(st => `step-${st.n}` === s.id)?.status === "done" ? "done" :
      task.steps.find(st => `step-${st.n}` === s.id)?.status === "active" ? "active" : ""
    const mark = cls === "done" ? "✓" : cls === "active" ? "▶" : s.id === "desc" || s.id === "handoff" ? "◈" : "○"
    return `<li><a href="#${s.id}" class="${cls}"><span class="mark">${mark}</span><span class="nav-label">${esc(s.heading)}</span>${dot}</a></li>`
  }).join("\n    ")

  // Main sections — each gets data-section-id for JS anchor matching
  const sectionsHtml = sections.map(s => {
    const cls = s.id === "desc" ? "" :
      task.steps.find(st => `step-${st.n}` === s.id)?.status === "done" ? "done" :
      task.steps.find(st => `step-${st.n}` === s.id)?.status === "active" ? "active" : ""
    const mark = cls === "done" ? "✓" : cls === "active" ? "▶" : s.id === "desc" || s.id === "handoff" ? "◈" : "○"
    return `<section id="${s.id}" data-section="${s.id}">
<div class="section-heading ${cls}"><span class="step-mark">${mark}</span>${esc(s.heading)}</div>
<div class="prose">${s.html}</div>
</section>`
  }).join("\n\n")

  const totalSteps = task.steps.length
  const doneSteps  = task.steps.filter(s => s.status === "done").length
  const pct = totalSteps ? Math.round(doneSteps / totalSteps * 100) : 0
  const openThreadCount = threads.filter(t => t.status === "open").length
  const orphanCount     = threads.filter(t => t.status === "orphaned").length

  const mermaidScript = hasMermaidFallback
    ? `<script type="module">import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';mermaid.initialize({startOnLoad:true,theme:'neutral'});document.querySelectorAll('pre.mermaid').forEach(el=>el.addEventListener('click',()=>el.classList.toggle('enlarged')))</script>`
    : ""

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(task.id)} — ${esc(task.title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
${mermaidScript}
<!-- tm export ${new Date().toISOString()} -->
<style>
:root{--bg:#0d0f17;--surface:#161923;--surface2:#1e2232;--border:#252a3a;--text:#dde3f0;--muted:#6b7694;--accent:#7c8cf8;--accent-dim:rgba(124,140,248,.12);--green:#4ade80;--green-dim:rgba(74,222,128,.12);--amber:#fbbf24;--amber-dim:rgba(251,191,36,.12)}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font:14px/1.65 'Inter',system-ui,sans-serif;min-height:100vh}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.layout{display:grid;grid-template-columns:220px 1fr;min-height:100vh}
.sidebar{background:var(--surface);border-right:1px solid var(--border);padding:1.25rem 0;position:sticky;top:0;height:100vh;overflow-y:auto}
.main{padding:2rem 2.5rem 4rem;max-width:820px}
.sidebar-header{padding:0 1.25rem 1rem;border-bottom:1px solid var(--border);margin-bottom:.75rem}
.sidebar-id{font-size:1rem;font-weight:700;color:var(--text)}
.sidebar-status{display:inline-flex;align-items:center;gap:.4rem;font-size:.75rem;font-weight:500;padding:.2rem .55rem;border-radius:20px;margin-top:.4rem;background:var(--green-dim);color:var(--green)}
.sidebar-status.active{background:var(--accent-dim);color:var(--accent)}
.thread-summary{display:flex;gap:.5rem;margin-top:.6rem;flex-wrap:wrap}
.tsummary-chip{font-size:.7rem;padding:.15rem .45rem;border-radius:20px;font-weight:600}
.tsummary-chip.open{background:var(--accent-dim);color:var(--accent)}
.tsummary-chip.orphan{background:var(--amber-dim);color:var(--amber)}
.step-nav{list-style:none}
.step-nav a{display:flex;align-items:baseline;gap:.5rem;padding:.35rem 1.25rem;font-size:.8rem;color:var(--muted);transition:background .1s,color .1s;text-decoration:none}
.step-nav a:hover{background:var(--surface2);color:var(--text)}
.step-nav a.done .mark{color:var(--green)}
.step-nav a.active{color:var(--text);background:var(--accent-dim)}
.step-nav a.active .mark{color:var(--accent)}
.mark{font-size:.8rem;flex-shrink:0;width:1rem;text-align:center}
.nav-label{flex:1;line-height:1.3}
.nav-dot{width:6px;height:6px;border-radius:50%;background:var(--accent);opacity:.8;flex-shrink:0}
.page-header{margin-bottom:2rem;padding-bottom:1.25rem;border-bottom:1px solid var(--border)}
.page-header h1{font-size:1.4rem;font-weight:700;line-height:1.3}
.page-meta{display:flex;gap:1rem;align-items:center;margin-top:.5rem;flex-wrap:wrap}
.meta-chip{font-size:.75rem;color:var(--muted);display:flex;align-items:center;gap:.3rem}
.progress-bar{display:flex;height:4px;border-radius:2px;overflow:hidden;background:var(--border);width:80px;flex-shrink:0}
.progress-fill{background:var(--green);border-radius:2px}
section{margin-bottom:2.5rem;scroll-margin-top:1rem}
.section-heading{font-size:.9rem;font-weight:600;color:var(--accent);margin-bottom:.9rem;padding-bottom:.5rem;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:.6rem}
.section-heading.done .step-mark{color:var(--green)}
.section-heading.active .step-mark{color:var(--accent)}
.section-heading.pending .step-mark,.section-heading .step-mark{color:var(--muted)}
.prose p{margin:.5rem 0}
.prose h4{font-size:.8rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:1rem 0 .4rem}
.prose ul{margin:.4rem 0 .4rem 1.25rem}
.prose li{margin:.2rem 0;font-size:.9rem}
.prose code{background:var(--surface2);border:1px solid var(--border);border-radius:3px;padding:.1em .35em;font-family:'JetBrains Mono',monospace;font-size:.8em}
.prose pre{background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:1rem;overflow-x:auto;margin:.75rem 0;font-family:'JetBrains Mono',monospace;font-size:.82rem;line-height:1.5}
.prose pre code{background:none;border:none;padding:0}
.prose strong{font-weight:600}
.mermaid-fig,pre.mermaid{background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:1.25rem;margin:.75rem 0;cursor:zoom-in;display:flex;flex-direction:column;align-items:center;gap:.5rem;transition:border-color .15s}
.mermaid-fig:hover,pre.mermaid:hover{border-color:var(--accent)}
.mermaid-fig svg,pre.mermaid svg{max-width:100%;height:auto}
figcaption{font-size:.72rem;color:var(--muted)}
.mermaid-fig.enlarged,pre.mermaid.enlarged{position:fixed;inset:1.5rem;z-index:999;cursor:zoom-out;overflow:auto;padding:2rem;background:var(--surface);border-color:var(--accent);border-radius:12px;box-shadow:0 0 0 1px var(--accent),0 20px 60px rgba(0,0,0,.7)}
.mermaid-fig.enlarged svg,pre.mermaid.enlarged svg{max-width:none;width:100%;height:auto}
/* threads */
.thread-highlight{background:rgba(124,140,248,.22);border-radius:2px;cursor:pointer}
.thread-highlight:hover{background:rgba(124,140,248,.35)}
.thread-highlight.orphaned{background:rgba(251,191,36,.18)}
#sel-bubble{position:fixed;z-index:9000;display:none;align-items:center;gap:.3rem;background:var(--surface2);border:1px solid var(--accent);border-radius:20px;padding:.25rem .6rem;box-shadow:0 4px 16px rgba(0,0,0,.5);animation:fadeUp .12s ease}
#sel-bubble.visible{display:flex}
@keyframes fadeUp{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
#sel-bubble button{background:var(--accent);color:white;border:none;border-radius:12px;padding:.2rem .55rem;font-size:.75rem;font-weight:600;cursor:pointer}
#sel-bubble button:hover{background:#9aaaf9}
#sel-quote{font-size:.72rem;color:var(--muted);max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.compose-thread{margin:.4rem 0 .8rem;border:1px solid var(--accent);border-radius:8px;overflow:hidden;display:none}
.compose-thread.open{display:block}
.compose-quote{padding:.45rem .75rem;background:var(--surface2);border-bottom:1px solid var(--border);font-size:.78rem;color:var(--muted);display:flex;gap:.5rem;align-items:baseline}
.compose-quote-mark{color:var(--accent);font-weight:700;flex-shrink:0}
.compose-quote-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-style:italic}
.compose-textarea{width:100%;background:var(--surface2);border:none;padding:.6rem .75rem;color:var(--text);font:14px/1.5 'Inter',sans-serif;resize:none;outline:none;min-height:60px}
.compose-actions{display:flex;gap:.5rem;padding:.5rem .75rem;background:var(--surface);border-top:1px solid var(--border);justify-content:flex-end}
.btn-sm{border-radius:6px;padding:.3rem .65rem;font-size:.78rem;font-weight:600;cursor:pointer;border:1px solid var(--border);background:transparent;color:var(--muted)}
.btn-sm:hover{color:var(--text)}
.btn-sm.primary{background:var(--accent);color:white;border-color:var(--accent)}
.btn-sm.primary:hover{background:#9aaaf9}
.thread{margin:.5rem 0 1rem .75rem;border:1px solid var(--border);border-radius:8px;overflow:hidden}
.thread-header{display:flex;align-items:center;gap:.6rem;padding:.5rem .75rem;background:var(--surface2);border-bottom:1px solid var(--border);cursor:pointer;user-select:none}
.thread-header:hover{background:var(--surface)}
.thread-status{font-size:.68rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;padding:.15rem .45rem;border-radius:20px}
.thread-status.open{background:var(--accent-dim);color:var(--accent)}
.thread-status.resolved{background:var(--green-dim);color:var(--green)}
.thread-status.orphaned{background:var(--amber-dim);color:var(--amber)}
.thread-status.wontfix{background:var(--border);color:var(--muted)}
.thread-anchor{font-size:.75rem;color:var(--muted);flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.thread-chevron{margin-left:auto;color:var(--muted);font-size:.75rem;transition:transform .2s;display:inline-block;flex-shrink:0}
.thread.collapsed .thread-chevron{transform:rotate(-90deg)}
.thread.collapsed .thread-msgs,.thread.collapsed .thread-reply{display:none}
.thread-msgs{display:flex;flex-direction:column}
.thread-msg{display:flex;gap:.6rem;padding:.6rem .75rem;border-bottom:1px solid var(--border)}
.thread-msg:last-child{border-bottom:none}
.msg-avatar{width:22px;height:22px;border-radius:50%;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:.65rem;font-weight:700;margin-top:.15rem}
.msg-avatar.user{background:var(--accent-dim);color:var(--accent)}
.msg-avatar.claude{background:var(--amber-dim);color:var(--amber)}
.msg-body{flex:1;min-width:0}
.msg-meta{font-size:.7rem;color:var(--muted);margin-bottom:.2rem}
.msg-text{font-size:.85rem;line-height:1.5}
.msg-text p{margin:.2rem 0}
.thread-reply{display:flex;gap:.5rem;padding:.6rem .75rem;background:var(--surface);border-top:1px solid var(--border)}
.thread-reply input{flex:1;background:var(--surface2);border:1px solid var(--border);border-radius:6px;padding:.4rem .65rem;color:var(--text);font-size:.82rem;outline:none}
.thread-reply input:focus{border-color:var(--accent)}
.thread-reply input::placeholder{color:var(--muted)}
.btn-reply{background:var(--accent-dim);color:var(--accent);border:1px solid var(--accent);border-radius:6px;padding:.35rem .7rem;font-size:.78rem;font-weight:600;cursor:pointer;white-space:nowrap}
.btn-reply:hover{background:var(--accent);color:white}
.toast-flash{position:fixed;bottom:1.5rem;right:1.5rem;z-index:9999;padding:.5rem 1rem;background:var(--green-dim);color:var(--green);border:1px solid var(--green);border-radius:8px;font-size:.82rem;font-weight:600;animation:fadeUp .15s ease}
</style>
</head>
<body data-task-id="${esc(task.id)}" data-task-status="${esc(task.status)}" data-task-title="${esc(task.title)}">
<div class="layout">
<nav class="sidebar">
  <div class="sidebar-header">
    <div class="sidebar-id">${esc(task.id)}</div>
    <div class="sidebar-status ${task.status === "active" ? "active" : ""}">${task.status === "done" ? "✓ done" : task.status === "active" ? "▶ active" : task.status}</div>
    ${openThreadCount || orphanCount ? `<div class="thread-summary">${openThreadCount ? `<span class="tsummary-chip open">${openThreadCount} open</span>` : ""}${orphanCount ? `<span class="tsummary-chip orphan">${orphanCount} orphaned</span>` : ""}</div>` : ""}
  </div>
  <ul class="step-nav">
    ${navItems}
  </ul>
</nav>
<main class="main">
  <header class="page-header">
    <h1>${esc(task.title)}</h1>
    <div class="page-meta">
      <span class="meta-chip">${esc(task.project)}</span>
      <span class="meta-chip">${esc(task.created)}</span>
      <span class="meta-chip"><div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>${doneSteps}/${totalSteps} steps</span>
    </div>
  </header>
  ${sectionsHtml}
</main>
</div>
</body>
</html>`
}

/** Returns a <script type="module"> block injected by tm serve — Preact-based rich layer */
function richScript(threads: Thread[], taskId: string, tmOrigin: string, tmToken: string): string {
  const threadsData = threadsJson(threads)
  return `<script type="module">
import { h, render, Fragment } from 'https://esm.sh/preact@10'
import { useState, useEffect, useRef, useSignal } from 'https://esm.sh/preact@10/hooks'
import { signal, computed, effect } from 'https://esm.sh/@preact/signals@1'

// ── config ────────────────────────────────────────────────────────────────────
const TM_ORIGIN = '${tmOrigin}'
const TM_TOKEN  = '${tmToken}'
const TASK_ID   = '${taskId}'
const authH = (extra = {}) => ({ 'X-TM-Token': TM_TOKEN, ...extra })

// ── state ─────────────────────────────────────────────────────────────────────
const threads   = signal(${threadsData})
const selection = signal(null)   // { text, range, sectionId }
const compose   = signal(null)   // { quote, sectionId, range, rect }
const activeThread = signal(null)
const reloadAvail  = signal(false)

// ── anchor matching ───────────────────────────────────────────────────────────
function normText(s){return s.replace(/\\s+/g,' ').trim().toLowerCase()}
function levenshtein(a,b,max){if(Math.abs(a.length-b.length)>max)return max+1;const dp=Array.from({length:a.length+1},(_,i)=>i);for(let j=1;j<=b.length;j++){let p=dp[0];dp[0]=j;for(let i=1;i<=a.length;i++){const t=dp[i];dp[i]=a[i-1]===b[j-1]?p:1+Math.min(p,dp[i],dp[i-1]);p=t}}return dp[a.length]}
function findApproxSub(needle,hay){const n=normText(needle),h=normText(hay);if(h.includes(n))return{dist:0};const wMin=Math.max(1,Math.floor(n.length*.8)),wMax=Math.ceil(n.length*1.2),words=h.split(' ');let best={dist:Infinity};for(let i=0;i<words.length;i++){let w='';for(let j=i;j<words.length;j++){w=w?w+' '+words[j]:words[j];if(w.length<wMin)continue;if(w.length>wMax)break;const d=levenshtein(n,w,Math.ceil(n.length*.3));if(d<best.dist)best={dist:d}}}return best}
function matchAnchor(t,text){const h=normText(text),qHead=normText((t.qHead||t.quote).slice(0,20));if(!h.includes(qHead.slice(0,10)))return false;return findApproxSub(t.quote,text).dist<=Math.ceil(t.quote.length*.25)}

function wrapOccurrence(proseEl, quote, tid, status) {
  const walker = document.createTreeWalker(proseEl, NodeFilter.SHOW_TEXT)
  let node
  while ((node = walker.nextNode())) {
    const low = (node.nodeValue || '').toLowerCase()
    const start = low.indexOf(quote.slice(0, 15).toLowerCase())
    if (start < 0) continue
    const end = Math.min(start + quote.length, low.length)
    const mark = document.createElement('mark')
    mark.className = 'thread-highlight' + (status === 'orphaned' ? ' orphaned' : '')
    mark.dataset.threadId = tid
    mark.onclick = () => activeThread.value = tid
    const r = document.createRange(); r.setStart(node, start); r.setEnd(node, end)
    try { r.surroundContents(mark) } catch (e) {}
    return true
  }
  return false
}

// ── components ────────────────────────────────────────────────────────────────
function Msg({ m }) {
  return h('div', { class: 'thread-msg' },
    h('div', { class: \`msg-avatar \${m.role}\` }, m.role === 'user' ? 'U' : 'C'),
    h('div', { class: 'msg-body' },
      h('div', { class: 'msg-meta' }, (m.role === 'claude' ? 'Claude' : 'You') + ' · ' + m.ts),
      h('div', { class: 'msg-text', dangerouslySetInnerHTML: { __html: m.text.replace(/</g,'&lt;').replace(/\\n/g,'<br>') } })
    )
  )
}

function ThreadCard({ t }) {
  const [collapsed, setCollapsed] = useState(t.status === 'resolved' || t.status === 'wontfix')
  const [reply, setReply] = useState('')
  const isActive = activeThread.value === t.id

  async function sendReply() {
    if (!reply.trim()) return
    const ts = new Date().toLocaleString('sv').slice(0, 16)
    const msg = { role: 'user', ts, text: reply.trim() }
    threads.value = threads.value.map(x => x.id === t.id ? { ...x, msgs: [...x.msgs, msg] } : x)
    setReply('')
    if (TM_ORIGIN) {
      try { await fetch(TM_ORIGIN+'/comments?task='+encodeURIComponent(TASK_ID), { method:'PATCH', headers: authH({'Content-Type':'application/json'}), body: JSON.stringify({ id: t.id, msg }) }) } catch(e) {}
    }
  }

  return h('div', { id: 'thread-'+t.id, class: 'thread' + (collapsed ? ' collapsed' : '') + (isActive ? ' active-thread' : '') },
    h('div', { class: 'thread-header', onClick: () => setCollapsed(c => !c) },
      h('span', { class: \`thread-status \${t.status}\` }, t.status),
      h('span', { class: 'thread-anchor' }, '\u201c' + (t.quote || '').slice(0, 60) + '\u2026\u201d'),
      h('span', { class: 'thread-chevron' }, '▾')
    ),
    !collapsed && h(Fragment, null,
      h('div', { class: 'thread-msgs' }, t.msgs.map(m => h(Msg, { key: m.ts+m.role, m }))),
      t.status !== 'resolved' && t.status !== 'wontfix' && h('div', { class: 'thread-reply' },
        h('input', { type: 'text', placeholder: 'Reply\u2026', value: reply, onInput: e => setReply(e.target.value),
          onKeyDown: e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendReply() } } }),
        h('button', { class: 'btn-reply', onClick: sendReply }, 'Reply')
      )
    )
  )
}

function SelectionBubble() {
  const sel = selection.value
  if (!sel) return null
  const { rect, text } = sel
  return h('div', {
    style: { position:'fixed', zIndex:9000, left: Math.min(rect.left+rect.width/2-80, window.innerWidth-200)+'px',
      top: (rect.top-44)+'px', display:'flex', alignItems:'center', gap:'.3rem',
      background:'var(--surface2)', border:'1px solid var(--accent)', borderRadius:'20px',
      padding:'.25rem .6rem', boxShadow:'0 4px 16px rgba(0,0,0,.5)' }
  },
    h('span', { style: { fontSize:'.72rem', color:'var(--muted)', maxWidth:'180px', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' } }, text.length > 40 ? text.slice(0,40)+'\u2026' : text),
    h('button', { style: { background:'var(--accent)', color:'white', border:'none', borderRadius:'12px', padding:'.2rem .55rem', fontSize:'.75rem', fontWeight:600, cursor:'pointer' },
      onClick: () => { compose.value = sel; selection.value = null } }, '+ Comment')
  )
}

function ComposeBox() {
  const c = compose.value
  if (!c) return null
  const [text, setText] = useState('')

  async function submit() {
    if (!text.trim()) return
    const ts = new Date().toLocaleString('sv').slice(0, 16)
    const tid = 't-' + Date.now()
    const newThread = { id: tid, status: 'open', section: c.sectionId, quote: c.text,
      qHead: c.text.slice(0, 20), msgs: [{ role: 'user', ts, text: text.trim() }] }
    try { const mark=document.createElement('mark'); mark.className='thread-highlight'; mark.dataset.threadId=tid; mark.onclick=()=>{ activeThread.value=tid }; c.range.surroundContents(mark) } catch(e) {}
    threads.value = [...threads.value, newThread]
    compose.value = null
    if (TM_ORIGIN) {
      try { await fetch(TM_ORIGIN+'/comments?task='+encodeURIComponent(TASK_ID), { method:'POST', headers: authH({'Content-Type':'application/json'}), body: JSON.stringify(newThread) }) } catch(e) {}
    }
  }

  return h('div', {
    style: { position:'fixed', zIndex:8999, width:'360px', top: (c.rect.bottom+8)+'px',
      left: Math.min(c.rect.left, window.innerWidth-376)+'px', border:'1px solid var(--accent)',
      borderRadius:'8px', overflow:'hidden', background:'var(--surface2)', boxShadow:'0 8px 24px rgba(0,0,0,.5)' }
  },
    h('div', { style: { padding:'.45rem .75rem', borderBottom:'1px solid var(--border)', fontSize:'.78rem', color:'var(--muted)' } },
      h('strong', { style: { color:'var(--accent)' } }, '\u201c'), ' ', c.text.slice(0, 80)
    ),
    h('textarea', { style: { width:'100%', background:'transparent', border:'none', padding:'.6rem .75rem', color:'var(--text)', font:'14px/1.5 Inter,sans-serif', resize:'none', outline:'none', minHeight:'60px' },
      placeholder: 'Add a comment\u2026', autoFocus: true,
      value: text, onInput: e => setText(e.target.value),
      onKeyDown: e => { if (e.key==='Enter' && (e.metaKey||e.ctrlKey)) submit(); if (e.key==='Escape') compose.value=null }
    }),
    h('div', { style: { display:'flex', gap:'.5rem', padding:'.5rem .75rem', background:'var(--surface)', borderTop:'1px solid var(--border)', justifyContent:'flex-end' } },
      h('button', { class: 'btn-sm', onClick: () => compose.value = null }, 'Cancel'),
      h('button', { class: 'btn-sm primary', onClick: submit }, 'Comment')
    )
  )
}

function ReloadBanner() {
  if (!reloadAvail.value) return null
  return h('div', { style: { position:'fixed', top:0, left:0, right:0, zIndex:9500, display:'flex', alignItems:'center', justifyContent:'center', gap:'.75rem', padding:'.45rem 1rem', background:'#1a2340', borderBottom:'1px solid var(--accent)', fontSize:'.8rem', color:'var(--text)' } },
    h('strong', { style: { color:'var(--accent)' } }, 'Updated'), ' File changed on disk.',
    h('button', { onClick: () => location.reload(), style: { background:'var(--accent)', color:'#fff', border:'none', borderRadius:'6px', padding:'.22rem .65rem', fontSize:'.75rem', fontWeight:600, cursor:'pointer' } }, 'Reload'),
    h('button', { onClick: () => reloadAvail.value = false, style: { background:'transparent', border:'none', color:'var(--muted)', cursor:'pointer' } }, '\u2715')
  )
}

function RichLayer() {
  // Mount floating UI
  useEffect(() => {
    // Selection listener
    const onUp = e => {
      setTimeout(() => {
        const sel = window.getSelection()
        const text = sel?.toString().trim()
        if (!text || text.length < 3) { selection.value = null; return }
        if (sel.anchorNode?.closest?.('.thread-reply, .thread-msg')) return
        const node = sel.anchorNode
        const sectionEl = node?.nodeType === 1 ? node.closest('[data-section]') : node?.parentElement?.closest('[data-section]')
        if (!sectionEl) { selection.value = null; return }
        const range = sel.getRangeAt(0).cloneRange()
        const rect = range.getBoundingClientRect()
        selection.value = { text, range, rect, sectionId: sectionEl.dataset.section }
      }, 10)
    }
    const onDown = e => {
      const el = e.target
      if (!el.closest?.('#tm-bubble') && !el.closest?.('#tm-compose')) selection.value = null
    }
    document.addEventListener('mouseup', onUp)
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mouseup', onUp); document.removeEventListener('mousedown', onDown) }
  }, [])

  // Live reload poller
  useEffect(() => {
    if (!TM_ORIGIN) return
    let knownVer = null
    const timer = setInterval(async () => {
      try {
        const r = await fetch(TM_ORIGIN+'/version?task='+encodeURIComponent(TASK_ID), { cache:'no-store', headers:authH(), signal: AbortSignal.timeout(1500) })
        if (!r.ok) return
        const { version } = await r.json()
        if (knownVer === null) { knownVer = version; return }
        if (version !== knownVer) reloadAvail.value = true
      } catch(e) {}
    }, 4000)
    return () => clearInterval(timer)
  }, [])

  // Anchor existing threads into DOM
  useEffect(() => {
    for (const t of threads.value) {
      const sectionEl = document.querySelector('[data-section="'+t.section+'"] .prose')
      if (sectionEl && matchAnchor(t, sectionEl.innerText)) wrapOccurrence(sectionEl, t.quote, t.id, t.status)
    }
  }, [])

  return h(Fragment, null,
    h('div', { id: 'tm-bubble' }, h(SelectionBubble)),
    h('div', { id: 'tm-compose' }, h(ComposeBox)),
    h(ReloadBanner)
  )
}

// Render floating layer into a portal div
const portal = document.createElement('div')
portal.id = 'tm-rich-portal'
document.body.appendChild(portal)
render(h(RichLayer), portal)

// Render thread cards inline after each section heading
effect(() => {
  for (const t of threads.value) {
    const existing = document.getElementById('thread-'+t.id)
    if (existing) {
      // re-render in place
      render(h(ThreadCard, { t }), existing.parentElement, existing)
    } else {
      const heading = document.querySelector('[data-section="'+t.section+'"] .section-heading')
      if (!heading) continue
      const container = document.createElement('div')
      container.id = 'thread-'+t.id
      heading.after(container)
      render(h(ThreadCard, { t }), container)
    }
  }
})

// Keyboard shortcuts
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    compose.value = null
    selection.value = null
    document.querySelectorAll('.enlarged').forEach(el => el.classList.remove('enlarged'))
  }
})
</script>`
}

async function buildTaskHtml(slug: string): Promise<{ html: string; threads: Thread[]; taskId: string }> {
  const task = await loadTask(slug)
  if (!task) throw new Error("task.md not found")

  const paths = taskFiles(task.slug)
  const sections: Array<{ id: string; heading: string; html: string; plainText: string }> = []
  let hasMermaidFallback = false

  if (task.notes) {
    const { html, hasMermaidFallback: f } = await mdToHtml(task.notes)
    if (f) hasMermaidFallback = true
    sections.push({ id: "desc", heading: "Description", html, plainText: htmlToPlainText(html) })
  }

  for (const step of task.steps) {
    const detailRaw = await readFile(paths.stepDetailMd(step.n))
    const detail = detailRaw ? parseStepDetail(detailRaw, task.id) : null
    const heading = `Step ${step.n}: ${step.title}`
    const parts: string[] = []

    if (detail?.body) {
      const { html, hasMermaidFallback: f } = await mdToHtml(detail.body)
      if (f) hasMermaidFallback = true
      parts.push(html)
    }
    if (detail?.acceptance?.length) {
      parts.push(`<h4>Acceptance criteria</h4><ul>${detail.acceptance.map(a => `<li>${a}</li>`).join("")}</ul>`)
    }
    if (detail?.refs?.length) {
      const esc = (s: string) => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
      parts.push(`<h4>References</h4><ul>${detail.refs.map(r => {
        const isUrl = r.startsWith("http")
        return `<li>${isUrl ? `<a href="${esc(r)}" target="_blank">${esc(r)}</a>` : esc(r)}</li>`
      }).join("")}</ul>`)
    }
    if (detailRaw?.includes("## Notes")) {
      const notesSection = detailRaw.split("## Notes")[1]?.trim() ?? ""
      if (notesSection) {
        const { html, hasMermaidFallback: f } = await mdToHtml(notesSection)
        if (f) hasMermaidFallback = true
        parts.push(`<h4>Notes</h4>${html}`)
      }
    }
    sections.push({ id: `step-${step.n}`, heading, html: parts.join("\n") || "<p><em>No detail yet.</em></p>", plainText: htmlToPlainText(parts.join("\n")) })
  }

  const handoff = await readFile(paths.handoffMd)
  if (handoff) {
    const { html, hasMermaidFallback: f } = await mdToHtml(handoff)
    if (f) hasMermaidFallback = true
    sections.push({ id: "handoff", heading: "Handoff", html, plainText: htmlToPlainText(html) })
  }

  const sectionTexts: Record<string, string> = {}
  for (const s of sections) sectionTexts[s.id] = s.plainText
  const comments = await locked(async () => {
    const commentsRaw = await readFile(paths.commentsJson)
    const reconciled = reconcileThreads((commentsRaw ? parseComments(commentsRaw) : null) ?? emptyComments(task.id), sectionTexts)
    if (commentsRaw) await writeFile(paths.commentsJson, serialiseComments(reconciled))
    return reconciled
  })

  const threads = [...comments.threads] as Thread[]
  return { html: exportHtml(task, sections, threads, hasMermaidFallback), threads, taskId: task.id }
}

async function cmdExport(id: string): Promise<void> {
  const found = await locate(id)
  if (!found) { console.error(`Task not found: ${id ?? "(active)"}`); Deno.exit(1) }
  const { entry } = found

  const { html } = await buildTaskHtml(entry.slug)
  const outPath = `${taskFiles(entry.slug).dir}/review.html`
  await writeFile(outPath, html)
  console.log(`✓ Exported to ${outPath}`)
  console.log(`  open "${outPath}"`)
}

// Show or edit a single step's detail
// ── tm review ─────────────────────────────────────────────────────────────────
// Print unresolved threads (open + orphaned) as a structured prompt for Claude.
// With --write, reads Claude's JSON reply from stdin and persists replies back
// to comments.json, then re-exports the HTML.
async function cmdReview(id: string | undefined, write: boolean): Promise<void> {
  const found = await locate(id)
  if (!found) { console.error(`Task not found: ${id ?? "(active)"}`); Deno.exit(1) }
  const { entry } = found

  const task = await loadTask(entry.slug)
  if (!task) { console.error("task.md not found"); Deno.exit(1) }

  const paths = taskFiles(task.slug)

  if (write) {
    // Read JSON array from stdin: [{id, text}]
    const decoder = new TextDecoder()
    const chunks: Uint8Array[] = []
    for await (const chunk of Deno.stdin.readable) chunks.push(chunk)
    const raw = decoder.decode(new Uint8Array(chunks.flatMap(c => [...c])))
    let replies: Array<{ id: string; text: string }> = []
    try { replies = JSON.parse(raw.trim()) } catch { console.error("Invalid JSON on stdin"); Deno.exit(1) }

    await locked(async () => {
      const commentsRaw = await readFile(paths.commentsJson)
      let comments = (commentsRaw ? parseComments(commentsRaw) : null) ?? emptyComments(task.id)
      const ts = new Date().toLocaleString("sv").slice(0, 16)

      for (const { id: tid, text } of replies) {
        comments = replyToThread(comments, tid, { role: "claude", ts, text })
        comments = setThreadStatus(comments, tid, "resolved")
      }
      await writeFile(paths.commentsJson, serialiseComments(comments))
    })
    console.log(`✓ Wrote ${replies.length} Claude reply(ies) to ${paths.commentsJson}`)
    // Re-export HTML
    await cmdExport(task.id)
    return
  }

  // Print review prompt
  const commentsRaw = await readFile(paths.commentsJson)
  if (!commentsRaw) { console.log("No comments.json — nothing to review"); return }
  const comments = parseComments(commentsRaw) ?? emptyComments(task.id)
  const open = comments.threads.filter(t => t.status === "open" || t.status === "orphaned")
  if (!open.length) { console.log("No open threads."); return }

  console.log(`# Review: ${task.id} — ${task.title}\n`)
  console.log(`${open.length} thread(s) need a response.\n`)
  for (const t of open) {
    console.log(`---\nThread ${t.id} [${t.status}] (section: ${t.anchor.section})`)
    console.log(`Anchor: "${t.anchor.quote}"`)
    for (const m of t.messages) console.log(`  [${m.role}] ${m.ts}: ${m.text}`)
  }
  console.log("\n---")
  console.log("To reply, pipe Claude output as JSON:")
  console.log(`  tm review ${task.id} --write << 'EOF'\n  [{\"id\":\"<thread-id>\",\"text\":\"your reply\"}]\nEOF`)
}

async function cmdStep(args: string[]): Promise<void> {
  // usage: tm step [<task-id>] <step-n>
  //        tm step [<task-id>] <step-n> --from-stdin   (write JSON detail)
  const fromStdin = args.includes("--from-stdin")
  const cleanArgs = args.filter(a => a !== "--from-stdin")

  // resolve task + step number
  let task: Task | null = null
  let stepN: number

  if (cleanArgs.length >= 2) {
    // tm step TM-001 2
    const entry = (await findEntryAcrossProjects(cleanArgs[0]))?.entry
    if (!entry) { console.error(`Task not found: ${cleanArgs[0]}`); Deno.exit(1) }
    task = await loadTask(entry.slug)
    stepN = parseInt(cleanArgs[1])
  } else {
    // tm step 2  — active task
    task = (await activeOrExit()).task
    stepN = parseInt(cleanArgs[0])
  }

  if (!task || isNaN(stepN)) { console.error("Usage: tm step [<id>] <n> [--from-stdin]"); Deno.exit(1) }
  const step = task.steps.find(s => s.n === stepN)
  if (!step) { console.error(`Step ${stepN} not found`); Deno.exit(1) }

  const paths = taskFiles(task.slug)
  const detailPath = paths.stepDetailMd(stepN)

  if (fromStdin) {
    // read JSON { body?, acceptance?, refs? } and write/merge step file
    const raw = new TextDecoder().decode(await new Response(Deno.stdin.readable).arrayBuffer())
    let patch: Partial<Omit<StepDetail, "step" | "task" | "title">>
    try { patch = JSON.parse(raw) } catch {
      console.error("--from-stdin: expected JSON { body?, acceptance?, refs?, deps?, owns?, checks?, gate?, kind?, model?, agent?, effort? }")
      Deno.exit(1)
    }
    checkKinds([patch])
    await locked(async () => {
      const existing = await readFile(detailPath)
      const base = existing ? parseStepDetail(existing, task.id) : null
      const detail: StepDetail = {
        step: stepN,
        task: task.id,
        title: step.title,
        body: patch.body ?? base?.body,
        acceptance: patch.acceptance ?? base?.acceptance ?? [],
        refs: patch.refs ?? base?.refs ?? [],
        ...stepGraphFields({ ...base, ...patch }),
      }
      await writeFile(detailPath, serialiseStepDetail(detail))
      const after = parseStepDetail(serialiseStepDetail(detail), task.id)
      const fields = (["body", "acceptance", "refs", "deps", "owns", "checks", "gate", "kind", "model", "agent", "effort"] as const)
        .filter(k => JSON.stringify(after?.[k] ?? []) !== JSON.stringify(base?.[k] ?? []))
      if (fields.length) await appendEvents(task.slug, [{ ts: new Date().toISOString(), task: task.id, type: "step.changed", step: stepN, note: fields.join(", ") }])
    })
    console.log(`✓ step-${stepN}.md written`)
    return
  }

  // show step detail
  const detailRaw = await readFile(detailPath)
  const detail = detailRaw ? parseStepDetail(detailRaw, task.id) : null
  const mark = step.status === "done" ? "✓" : step.status === "active" ? "▶" : "○"
  console.log(`\n${task.id} · step ${stepN}/${task.steps.length}`)
  console.log(`${mark} ${step.title}`)
  if (detail?.body)            console.log(`\n${detail.body}`)
  if (detail?.acceptance.length) {
    console.log("\nAcceptance:")
    for (const a of detail.acceptance) console.log(`  · ${a}`)
  }
  if (detail?.refs.length) {
    console.log("\nRefs:")
    for (const r of detail.refs) console.log(`  → ${r}`)
  }
  const deps = effectiveDeps(stepN, detail)
  console.log(`\nDeps: ${deps.length ? deps.join(", ") : "none"}${detail?.deps ? "" : " (default: previous step)"}`)
  if (detail?.gate)          console.log(`Gate: ${detail.gate}`)
  if (detail?.owns?.length)   console.log(`Owns: ${detail.owns.join(", ")}`)
  if (detail?.checks?.length) {
    console.log("Checks:")
    for (const c of detail.checks) console.log(`  $ ${c}`)
  }
  const rcfg = routingCfg(await readTmConfig())
  const planned = plannedRoute(detail, rcfg)
  console.log(`Kind: ${planned.kind}${detail?.kind ? "" : " (default)"}`)
  console.log(`Runs on: ${formatRoute(planned)}${planned.fallbackFrom ? ` (${planned.fallbackFrom} is not enabled)` : ""}${detail?.agent || detail?.model || detail?.effort ? " (set on the step)" : ""}`)
  if (!detail) console.log("\n(no detail — write with: tm step [id] N --from-stdin)")
}

// ── tm plan ───────────────────────────────────────────────────────────────────
// tm plan [<task-id>] --from-stdin   write an approved /tm-plan: JSON
//   { "steps": [ "title" | { title, body?, acceptance?, deps?, owns?, checks?, gate?, kind?, model?, agent?, effort? } ],
//     "goal"?: "...", "openQuestions"?: ["..."] }
// Replaces the step list while no step has gone past active; the goal is set only if the spec has none.

async function cmdPlan(args: string[]): Promise<void> {
  const usage = "Usage: tm plan [<task-id>] --from-stdin   (JSON: {steps: [{title, kind?, agent?, model?, effort?, ...}], goal?, openQuestions?})"
  const save = args.includes("--from-stdin")
  const idArg = args.find(a => /^[A-Z]+-\d+/.test(a))
  const { task } = await activeOrExit(idArg)

  if (!save) {
    console.log(`${PLAN_SYSTEM}\n\n${planRequest(task.id, task.title, task.steps, args.filter(a => a !== idArg).join(" "), routingCfg(await readTmConfig()))}`)
    console.log(`\n---\nShow the user this plan, with each step's kind and route. Once they approve, save it: tm plan ${task.id} --from-stdin  (JSON {"steps": [{title, body, deps, owns, checks, gate, kind, agent, model, effort}], "goal": "...", "openQuestions": ["..."]})`)
    return
  }

  const raw = new TextDecoder().decode(await new Response(Deno.stdin.readable).arrayBuffer())
  let input: { steps?: NewStepInput[]; goal?: string; openQuestions?: string[] }
  try { input = JSON.parse(raw) } catch { console.error(`--from-stdin: expected JSON. ${usage}`); Deno.exit(1) }
  checkKinds(input.steps ?? [])
  const { r, spec } = await locked(async () => {
    const now = (await loadTask(task.slug)) ?? task
    const r = replanSteps(now, (input.steps ?? []).map(stepTitle))
    if (!r.ok) { console.error(`Not planned: ${r.error}`); Deno.exit(1) }

    await saveTask(r.task)
    await writeStepDetails(now.slug, now.id, input.steps!, now.steps.length)

    let spec = await loadSpecFor(now) ?? emptySpec(now.id, now.title, now.notes)
    if (input.goal?.trim() && !spec.goal.trim()) spec = setGoal(spec, input.goal)
    for (const q of input.openQuestions ?? []) if (q.trim() && !spec.openQuestions.includes(q.trim())) spec = addQuestion(spec, q)
    await writeFile(taskFiles(now.slug).specMd, serialiseSpec(spec))
    await appendEvents(now.slug, [{ ts: new Date().toISOString(), task: now.id, type: "task.planned", note: `${r.task.steps.length} steps` }])
    return { r, spec }
  })

  console.log(`✓ ${task.id}: ${r.task.steps.length} steps planned`)
  const rcfg = routingCfg(await readTmConfig())
  const planned = await loadDetails(r.task)
  for (const s of r.task.steps) {
    const d = planned.get(s.n) ?? null
    const route = d?.kind || d?.agent || d?.model ? `  · ${plannedRoute(d, rcfg).kind}: ${formatRoute(plannedRoute(d, rcfg))}` : ""
    console.log(`  ${s.status === "active" ? "▶" : "○"} ${s.n}. ${s.title}${route}`)
  }
  const orca = await syncWithOrca(r.task, "auto")
  if (orca?.created.length) console.log(`  Orca: run ${orca.state.runId}, ${orca.created.length} task(s) created`)
  console.log(`  ${formatSpecStatus(spec)}`)
  console.log(`\nNext: /tm-spec to review the spec${spec.openQuestions.length ? ", answer each question with /tm-spec answer <n> <text>" : ""}${spec.goal.trim() ? "" : ", set the goal with /tm-spec goal <text>"}, then /tm-spec approve`)
}

// ── tm spec ───────────────────────────────────────────────────────────────────
// tm spec [<task-id>]                     show the spec
// tm spec [<task-id>] approve             approve (refused while questions are open)
// tm spec [<task-id>] answer <n> <text>   answer question n: it moves to Decisions, the rest renumber
// tm spec [<task-id>] ask <text>          add an open question
// tm spec [<task-id>] stop <line>         set the stop line: plan | local | pr | merged
// tm spec [<task-id>] autonomy <level>    guided | auto-step | auto-task | default (follow /tm-config)
// tm spec [<task-id>] goal <text>         set the goal

// the task is chosen before the lock is taken, so a pick list never holds it
async function cmdSpec(args: string[]): Promise<void> {
  const id = args[0] && /^[A-Z]+-\d+/.test(args[0]) ? args[0] : undefined
  const { task } = await activeOrExit(id)
  await locked(() => specCommand(task, id ? args.slice(1) : args))
}

async function specCommand(task: Task, rest: string[]): Promise<void> {
  const path = taskFiles(task.slug).specMd
  const spec = parseSpec(await readFile(path) ?? "") ?? emptySpec(task.id, task.title, task.notes)
  const today = new Date().toISOString().slice(0, 10)
  const save = async (next: Spec, msg: string, type: TmEvent["type"] = "spec.changed") => {
    await writeFile(path, serialiseSpec(next))
    await appendEvents(task.slug, [{ ts: new Date().toISOString(), task: task.id, type, note: msg }])
    console.log(`✓ ${msg}`)
    console.log(`  ${formatSpecStatus(next)}`)
  }
  const fail = (msg: string): never => { console.error(msg); Deno.exit(1) }

  const [sub, ...more] = rest
  switch (sub) {
    case undefined:
    case "show": {
      console.log(serialiseSpec(spec).replace(/^---\n[\s\S]*?\n---\n\n?/, ""))
      console.log(formatSpecStatus(spec))
      return
    }
    case "approve": {
      const r = approveSpec(spec, today)
      if (!r.ok) fail(`Not approved: ${r.error}`)
      else await save(r.spec, `${task.id} spec approved`, "spec.approved")
      return
    }
    case "answer": {
      const n = parseInt(more[0])
      const r = answerQuestion(spec, n, more.slice(1).join(" "), today)
      if (!r.ok) fail(`Not answered: ${r.error}`)
      else await save(r.spec, `Question ${n} answered and moved to Decisions`, "spec.answered")
      return
    }
    case "ask": {
      const q = more.join(" ").trim()
      if (!q) fail("Usage: tm spec ask <question>")
      await save(addQuestion(spec, q), `Question ${spec.openQuestions.length + 1} added`)
      return
    }
    case "stop": {
      const line = more[0] ?? ""
      if (!isStopLine(line)) fail("Usage: tm spec stop plan|local|pr|merged")
      await save(setStopLine(spec, line as StopLine), `Stop line set to ${line}`)
      return
    }
    case "goal": {
      const g = more.join(" ").trim()
      if (!g) fail("Usage: tm spec goal <text>")
      await save(setGoal(spec, g), "Goal set")
      return
    }
    case "autonomy": {
      const level = more[0] ?? ""
      if (level === "default") { await save(setAutonomy(spec, undefined), "Autonomy follows /tm-config again"); return }
      if (!isAutonomy(level)) fail("Usage: tm spec autonomy guided|auto-step|auto-task|default")
      await save(setAutonomy(spec, level as Autonomy), `Autonomy for ${task.id} set to ${level}`)
      return
    }
    default:
      fail("Usage: tm spec [<id>] [show|approve|goal <text>|answer <n> <text>|ask <text>|stop <line>|autonomy <level>]")
  }
}

// from: the task to pause, when it was named; else the one this session holds
async function cmdSwitch(id: string, from: string): Promise<void> {
  if (!id) { console.error("Usage: tm switch <task-id>"); Deno.exit(1) }
  const found = await findEntryAcrossProjects(id)
  if (!found) { console.error(`Task not found: ${id}`); Deno.exit(1) }
  const { entry, root } = found
  await refuseSecondTask(entry.id)

  const task = await locked(async () => {
    // Pause the current active task. Without a session, only one that was named: never a guessed one
    const current = POINTER_ID || HOOK_TASK || from ? await resolveActiveTask(from) : null
    if (current && projectOf(current.task) === root && current.task.id !== entry.id) {
      await writeHandoff(current.task, current.task.activeStep)
      await saveTask({ ...current.task, status: "paused" })
    }

    // Activate the target task
    const task = await loadTask(entry.slug)
    if (!task) { console.error("task.md not found"); Deno.exit(1) }
    await saveTask({ ...task, status: "active" })
    return task
  })
  await setActive(entry.id)
  console.log(`Switched to ${id}: ${task.title}`)
  console.log(`Step ${task.activeStep}/${task.steps.length} active`)
  if (!POINTER_ID) console.log(`No session here: name it per command, e.g. tm status --task ${entry.id}`)
}

// ── tm handoff / config / audit / cost ──────────────────────────────────────

type NewSnapshot = Omit<Snapshot, "handoff">
const snapshotOf = (task: Task, asOf?: Date): Promise<NewSnapshot> => {
  const root = checkoutOf(task)
  return takeSnapshot(git, root, realPath(root), asOf)
}

// --as-of <iso>: when the handoff on stdin began to be written. Taken out of args.
function takeAsOf(args: string[]): Date | undefined {
  const i = args.findIndex(a => a === "--as-of" || a.startsWith("--as-of="))
  if (i === -1) return
  const value = args[i] === "--as-of" ? args.splice(i, 2)[1] ?? "" : args.splice(i, 1)[0]!.slice("--as-of=".length)
  const at = new Date(/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value) ? value : NaN)
  if (at.getTime() <= Date.now()) return at
  console.error("--as-of needs a time with offset that is not in the future, like 2030-01-02T14:03:05Z")
  Deno.exit(1)
}

// written: a handoff body a model wrote from its conversation; a terminal has none, and keeps what is there
function writeHandoff(task: Task, stepN: number, isClosing = false, written: string | null = null, snap: NewSnapshot | null = null): Promise<string> {
  return locked(async () => {
    const { handoffMd: path, snapshotJson } = taskFiles(task.slug)
    const at = snap ? new Date(snap.at) : new Date()
    const { text, kind } = composeHandoff({ id: task.id, slug: task.slug, step: stepN, isClosing }, await readFile(path), written, isoLocal(at))
    await writeFile(path, text)
    if (kind === "written" && snap) await writeFile(snapshotJson, JSON.stringify({ ...snap, handoff: await handoffHash(text) }, null, 1) + "\n")
    return HANDOFF_RESULT[kind]
  })
}

async function cmdHandoff(args: string[]): Promise<void> {
  const asOf = takeAsOf(args)
  const { task } = await activeOrExit()
  const step = args.find(a => /^\d+$/.test(a))
  if (step) return cmdStepHandoff(task, step)
  await recordSession(task, [task.activeStep], "handoff")
  const written = args.includes("--from-stdin") ? await new Response(Deno.stdin.readable).text() : null
  const result = await writeHandoff(task, task.activeStep, false, written, written === null ? null : await snapshotOf(task, asOf))
  console.log(`${result}\n${taskFiles(task.slug).handoffMd}`)
  for (const w of warningLines(await readFile(taskFiles(task.slug).handoffMd))) console.log(w)
  await stepCard(task.slug, "Handoff written")
}

// ── tm checkpoint / resume ───────────────────────────────────────────────────

// tm checkpoint [<id>] "<line>" [--handoff-stdin [--as-of <iso>]]: one command saves the log line and the handoff
async function cmdCheckpoint(args: string[]): Promise<void> {
  const flags = args.slice(0, args.length - TEXT_COUNT), text = args.slice(flags.length)
  const asOf = takeAsOf(flags)
  const words = flags.filter(a => a !== "--handoff-stdin")
  const usage = () => { console.error('Usage: tm checkpoint [<task-id>] "<line>" [--handoff-stdin [--as-of <iso>]]'); Deno.exit(1) }
  if (words.some(a => /^--\S*$/.test(a))) usage()
  const all = [...words, ...text]
  const ref = words[0] ?? ""
  const found = findTask(await loadIndex(), ref)
  const named = found.ok || !!found.error || /^TM-\d+$/.test(ref)
  const line = all.slice(named ? 1 : 0).join(" ").trim()
  if (!line) usage()
  const { task } = await activeOrExit(named ? ref : undefined)
  const written = flags.includes("--handoff-stdin") ? await new Response(Deno.stdin.readable).text() : null
  const paths = taskFiles(task.slug)
  const snap = written === null ? null : await snapshotOf(task, asOf)
  const result = await locked(async () => {
    // the handoff's own time: this line is no news after it
    await appendText(paths.logMd, logEntry(line, snap ? isoLocal(new Date(snap.at)) : undefined))
    return snap && await writeHandoff(task, task.activeStep, false, written, snap)
  })
  await recordSession(task, [task.activeStep], "checkpoint")
  console.log(`checkpoint saved: ${task.id}`)
  if (result === HANDOFF_RESULT.written) console.log(result)
  else {
    console.log(`handoff.md was not rewritten for this checkpoint: ${
      result === null ? `if the state changed, pipe the new one to tm checkpoint ${task.id} --handoff-stdin "<line>"`
      : result === HANDOFF_RESULT.kept ? "the text on stdin is no handoff or the same one, so the previous one is kept and marked stale"
      : "there is only the empty template: fill it in"}`)
  }
  for (const w of warningLines(await readFile(paths.handoffMd))) console.log(w)
  await stepCard(task.slug, "Checkpoint saved")
}

// Of these files (changed now, or gone from that list) the ones that count as news for this task, and how to
// print the changed ones. Another task's do not count, but only when this one clearly does not own them.
async function sortFiles(task: Task, root: string, all: readonly string[], isNew: (f: string) => boolean, gone: readonly string[]): Promise<{ lines: string[]; gone: string[]; changed: boolean }> {
  if (!all.length && !gone.length) return { lines: [], gone: [], changed: false }
  const marks = new Map<string, string>()
  const idx = loadIndexSync()
  const mine = new Set<string>(), mineOpen = new Set<string>()
  const openOwns: string[] = [], theirOwns: string[] = []
  let unclear = !task.steps.length   // a step that names no paths may have changed anything
  // steps often share paths: ask git once for each
  const seen = new Map<string, string[]>()
  const under = async (spec: string) => seen.get(spec) ?? seen.set(spec, (await changedFiles(root, [spec]))?.all ?? []).get(spec)!
  for (const e of idx.tasks) {
    if (e.id !== task.id && (e.status === "done" || !e.projectRoot || realPath(checkoutOf(e, idx)) !== realPath(root))) continue
    const other = e.id === task.id ? task : await loadTask(e.slug)
    if (!other) continue
    const details = await loadDetails(other)
    for (const s of other.steps) {
      const owns = details.get(s.n)?.owns ?? [], specs = ownsPathspecs(owns)
      const open = s.status !== "done" && s.status !== "skipped"
      if (e.id !== task.id) theirOwns.push(...owns)
      else {
        if (!specs.length) unclear = true
        if (open) openOwns.push(...owns)
      }
      for (const spec of specs) {
        for (const f of await under(spec)) {
          if (e.id !== task.id) marks.set(f, `${other.id} step ${s.n} owns it`)
          else { mine.add(f); if (open) mineOpen.add(f) }
        }
      }
    }
  }
  for (const f of mine) marks.delete(f)
  for (const [f, who] of await foreignFiles(root, await othersIn(task))) marks.set(f, `${who} owns it, in progress`)
  const news = new Set(all.filter(f => isNew(f) && (unclear || !marks.has(f) || mineOpen.has(f))))
  // git cannot match a file that is gone: only plain paths and folders say for sure whose it was
  const isTheirs = (f: string) => theirOwns.some(o => {
    const path = o.trim().replace(/^\.\//, "").replace(/\/(\*\*)?$/, "")
    return !/[*?[]/.test(path) && (f === path || f.startsWith(`${path}/`))
  })
  const left = gone.filter(f => unclear || !isTheirs(f) || (openOwns.length > 0 && ownsOverlap(openOwns, [f])))
  const rank = (f: string) => news.has(f) ? 0 : marks.has(f) ? 2 : 1
  return {
    lines: [...all].sort((a, b) => rank(a) - rank(b)).map(f => marks.has(f) ? `${f} (${marks.get(f)})` : f),
    gone: left, changed: news.size > 0 || left.length > 0,
  }
}

async function pushState(root: string): Promise<string> {
  const branch = (await git(root, "symbolic-ref", "--short", "-q", "HEAD")).out.trim()
  if (!branch) return "Not pushed: unknown, a detached HEAD has no upstream."
  const n = await git(root, "rev-list", "--count", "@{upstream}..HEAD")
  return n.ok ? `Not pushed: ${n.out.trim()} commit(s) on ${branch}.` : `Not pushed: unknown, ${branch} has no upstream.`
}

const COMMITS_MAX = 200

// What happened after the handoff. Reads only: nothing is fetched, pushed or changed in the project.
async function sinceHandoff(task: Task, handoff: string | null): Promise<Since> {
  const paths = taskFiles(task.slug)
  const mtime = await Deno.stat(paths.handoffMd).then(s => s.mtime?.getTime(), () => undefined)
  const snap = await parseSnapshot(await readFile(paths.snapshotJson), handoff)
  const at = snap ? Date.parse(snap.at) : handoffTime(handoff, mtime)
  const from = at || Date.parse(task.created) || 0
  const events = await readEvents(task.slug)
  const fresh = events.filter(e => !(Date.parse(e.ts) <= from))
  const logged = parseLog(await readFile(paths.logMd) ?? "").filter(l => l.at > from).map(l => l.line)
  // housekeeping is not news
  const news = fresh.filter(e => !["step.commit", "orca.sync", "route.fallback"].includes(e.type)).map(eventText)
  const commits = fresh.filter(e => e.type === "step.commit").map(e => `${e.id ?? "?"} ${e.note ?? ""}`)

  const root = checkoutOf(task)
  const base = { at, logged, events: news, commits }
  const inGit = isDir(root) && (await git(root, "rev-parse", "--is-inside-work-tree")).out.trim() === "true"
  if (!inGit) {
    const changed = !!(logged.length || news.length || commits.length)
    return { ...base, others: [], moved: "", dirty: [], gone: [], changed, push: `${root} is not a git folder: no commits or uncommitted files to report.` }
  }
  // the state the handoff saw, when it was this checkout's; else only the time is left to go by
  const was = snap?.checkout === realPath(root) ? snap.git : null
  const mine = (was ? fresh : events).flatMap(e => e.type === "step.commit" && e.id ? [e.id] : [])
  const theirs: { sha: string; task: string }[] = []
  for (const e of (await loadIndex()).tasks) {
    if (e.id === task.id) continue
    for (const ev of await readEvents(e.slug)) if (ev.type === "step.commit" && ev.id) theirs.push({ sha: ev.id, task: e.id })
  }
  const ownerOf = (sha: string) => theirs.find(t => sha.startsWith(t.sha))?.task
  const now = await readRefs(git, root) ?? { head: "", branch: "", branches: {} }
  const tips = [...(now.head ? ["HEAD"] : []), "--branches"]
  const range = was
    ? ["--ignore-missing", ...tips, "--not", ...new Set([was.head, ...Object.values(was.branches)].filter(Boolean))]
    : [`--since=@${Math.floor(from / 1000)}`, ...tips]
  const hasCommits = !!now.head || Object.keys(now.branches).length > 0
  const log = hasCommits ? await git(root, "log", "--no-show-signature", "-n", `${COMMITS_MAX}`, "--format=%H %s", ...range) : { ok: true, out: "" }
  const found = log.out.split("\n").filter(Boolean)
  let unknown = log.ok && found.length < COMMITS_MAX ? 0 : 1
  const others = found.filter(l => !mine.some(sha => l.startsWith(sha))).map(l => {
    const sha = l.slice(0, l.indexOf(" "))
    const owner = ownerOf(sha)
    if (!owner) unknown++
    return `${sha.slice(0, 12)} ${l.slice(sha.length + 1)}${owner ? ` (${owner})` : ""}`
  })
  if (!log.ok) others.push("unknown: git log failed")
  const move = was && await headMove(git, root, was, now, sha => !!ownerOf(sha))

  const files = await fileStates(git, root)
  // a file that is no longer changed because a commit took it is told by that commit
  const taken = was?.head && now.head !== was.head
    ? new Set((await git(root, "diff", "--name-only", "--no-renames", "--relative", "-z", was.head, "HEAD")).out.split("\0")) : new Set<string>()
  const dirty = await sortFiles(task, root, [...files?.keys() ?? []],
    f => was ? was.files[f] !== files!.get(f)!.state : files!.get(f)!.touched > from,
    files && was ? Object.keys(was.files).filter(f => !files.has(f) && !taken.has(f)) : [])
  return {
    ...base, others, moved: move?.line ?? "", gone: dirty.gone, push: await pushState(root),
    dirty: files ? dirty.lines : ["unknown: git status failed"],
    changed: !!(logged.length || news.length || commits.length || unknown || move?.isNews || dirty.changed || !files),
  }
}

// tm resume [<id>]: with a session it attaches the task, without one it only prints
async function cmdResume(id: string): Promise<void> {
  let { task } = await activeOrExit(id || undefined)
  let status = "No session here: printed only, not attached."
  if (task.status === "done") status = "This task is done: printed to read, not attached."
  else if (POINTER_ID) {
    await refuseSecondTask(task.id)
    task = await locked(async () => {
      const now = (await loadTask(task.slug)) ?? task
      const next = now.status === "paused" ? { ...now, status: "active" as const } : now
      if (next !== now) await saveTask(next)
      await setActive(next.id)
      return next
    })
    status = "Attached to this session."
    if (!IS_WORKER) await nameOrcaCaller(task)
  }
  const paths = taskFiles(task.slug)
  const handoff = await readFile(paths.handoffMd)
  console.log(renderResume({
    task, status,
    checkout: checkoutOf(task),
    spec: await loadSpecFor(task),
    detail: (await loadDetails(task)).get(task.activeStep) ?? null,
    stepFile: await readFile(paths.stepDetailMd(task.activeStep)),
    handoff, handoffPath: paths.handoffMd,
    log: (await readFile(paths.logMd) ?? "").split("\n").filter(Boolean),
    since: await sinceHandoff(task, handoff),
    warnings: warningLines(handoff),
  }))
}

// Read-only health check of tm and its provider routing; exit 1 only on a FAIL
async function cmdDoctor(args: string[]): Promise<void> {
  const pi = args.indexOf("--provider")
  const provider = pi === -1 ? undefined : args[pi + 1]
  if (pi !== -1 && (!provider || provider.startsWith("--"))) { console.error("Usage: tm doctor [--json] [--provider <agent>]"); Deno.exit(1) }
  const root = findProjectRoot()
  const report = await runDoctor({
    exec: makeOrcaExec(root, 5000), env: (k) => Deno.env.get(k), home: HOME, root, readFile,
    version: versionLine(BUILD), codexHook: () => withCodex(HOME, rpc => codexHook(rpc, HOME), 4500),
    dirState: async (p) => { try { for await (const _ of Deno.readDir(p)) break; return "ok" } catch (e) { return e instanceof Deno.errors.NotFound ? "missing" : "unreadable" } },
    current: async () => {
      const hit = await resolveActiveTask()
      return hit ? { mode: hit.how, id: hit.task.id, dir: taskFiles(hit.task.slug).dir } : { mode: "none" }
    },
  }, { provider })
  console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatDoctor(report))
  if (!report.ok) Deno.exit(1)
}

// Shows the defaults plus what tm config saved; plugin.json userConfig seeds are not visible here
async function cmdConfig(args: string[]): Promise<void> {
  let saved = await readTmConfig()
  const cfg = { ...CONFIG_DEFAULTS, ...saved } as TmConfig
  if (!args.length) { console.log(formatConfig(cfg, "tm config")); return }
  const [key, ...rest] = args
  const raw = rest.join(" ")
  if (!raw) { console.error("Usage: tm config <key> <value>"); Deno.exit(1) }
  if (IS_WORKER) { console.error("A worker cannot change tm config"); Deno.exit(1) }
  const set = setConfig(cfg, key, raw)
  if (!set.ok) { console.error(set.error); Deno.exit(1) }
  await locked(async () => {
    saved = await readTmConfig()
    await writeFile(STORE.configJson, JSON.stringify({ ...saved, [key]: set.stored }, null, 2))
  })
  console.log(`✓ ${key} = ${set.value}  (new Claude Code sessions pick it up)`)
}

// The transcript of --session <id>, else of the session running this command
async function transcriptOrExit(args: string[]): Promise<Record<string, unknown>[]> {
  const i = args.indexOf("--session")
  const id = i === -1 ? SESSION_ID : args[i + 1]
  if (!id) { console.error("No session: run this inside Claude Code, or pass --session <id>"); Deno.exit(1) }
  const projects = `${HOME}/.claude/projects`
  try {
    for await (const dir of Deno.readDir(projects)) {
      const raw = await readFile(`${projects}/${dir.name}/${id}.jsonl`)
      if (raw !== null) return parseJsonl(raw)
    }
  } catch { /* no transcripts yet */ }
  console.error(`No transcript found for session ${id}`)
  Deno.exit(1)
}

async function cmdAudit(args: string[]): Promise<void> {
  const calls = transcriptCalls(await transcriptOrExit(args))
  console.log(formatAudit(auditCalls(calls), calls.length))
}

async function cmdCost(args: string[]): Promise<void> {
  const tokens = contextTokens(await transcriptOrExit(args))
  console.log(`Context: ${tokens?.toLocaleString("en-US") ?? "?"} tokens`)
}

// ── Which task a command is about ────────────────────────────────────────────

const pointerIo: PointerIo = {
  read: (p) => Deno.readTextFile(p),
  write: async (p, d) => { await Deno.mkdir(p.replace(/\/[^/]+$/, ""), { recursive: true }); await Deno.writeTextFile(p, d) },
  rename: (a, b) => Deno.rename(a, b),
  list: async (dir) => {
    const out: { name: string; mtimeMs: number }[] = []
    for await (const e of Deno.readDir(dir)) {
      const info = e.isFile && await Deno.stat(`${dir}/${e.name}`).catch(() => null)  // gone meanwhile: skip it, not the list
      if (info) out.push({ name: e.name, mtimeMs: info.mtime?.getTime() ?? Date.now() })
    }
    return out
  },
  remove: (p) => Deno.remove(p),
}

// Only a session can hold a task
async function setActive(taskId: string): Promise<void> {
  if (POINTER_ID) await locked(() => writeSessionPointer(pointerIo, HOME, POINTER_ID, taskId))
}

// A chat takes one task, so another one never starts in a context full of the last. Returns the task this chat holds.
async function chatHeldElsewhere(id: string): Promise<string> {
  if (!POINTER_ID || IS_WORKER) return ""
  const held = await readSessionPointer(pointerIo, HOME, POINTER_ID)
  return held && held !== id && await findEntryAcrossProjects(held) ? held : ""
}

// How to take the other task: Claude clears by itself, a Codex chat is cleared by the user
const newChatFor = (id: string) => SESSION_ID ? `type /tm-switch ${id}` : `type /clear, then: tm resume ${id}`

async function refuseSecondTask(id: string): Promise<void> {
  const held = await chatHeldElsewhere(id)
  if (!held) return
  console.error(`This chat is on ${held}, and ${id} needs a new chat: ${newChatFor(id)}`)
  Deno.exit(1)
}

type Active = { task: Task; root: string; how: "task" | "session" | "worktree" }

let toldWorktree = false
// Never a guess: --task or the hook's, else this session's pointer, else (no session) the worktree cwd is in
async function resolveActiveTask(flag = TASK_FLAG): Promise<Active | null> {
  const byRef = async (ref: string, how: Active["how"]): Promise<Active | null> => {
    const found = await findEntryAcrossProjects(ref)
    const task = found && await loadTask(found.entry.slug)
    return task ? { task, root: checkoutOf(task), how } : null
  }
  if (flag) return await byRef(flag, "task") ?? (console.error(`Task not found: ${flag}`), Deno.exit(1))
  if (HOOK_TASK) return byRef(HOOK_TASK, "task")
  if (POINTER_ID) {
    const id = await readSessionPointer(pointerIo, HOME, POINTER_ID)
    const held = id ? await byRef(id, "session") : null
    return held && held.task.status !== "done" ? held : null
  }
  const here = worktreeTask((await loadIndex()).tasks, CWD, HOME)
  if (!here) return null
  if (!toldWorktree) console.error(`tm: using ${here.id}, the task of this worktree`)
  toldWorktree = true
  return byRef(here.id, "worktree")
}

const choices = async () => taskChoices((await loadIndex()).tasks, findProjectRoot(), HOME)
const choiceLine = (t: IndexEntry) => `${t.id}  ${t.title}  [${folderName(expandHome(t.projectRoot, HOME))}]`
const PICK_MAX = 10

function noTask(list: readonly IndexEntry[]): string {
  const head = POINTER_ID ? "No active task in this session." : "No active task: a terminal assumes none."
  if (!list.length) return `${head} Start one with /tm-new <title> or tm new "<title>".`
  const more = list.length > PICK_MAX ? [`  ... ${list.length - PICK_MAX} more: tm list`] : []
  const how = POINTER_ID ? "tm attach <id>, or add --task <id> to the command" : "add --task <id> to the command"
  return [head, ...list.slice(0, PICK_MAX).map(t => `  ${choiceLine(t)}`), ...more, `Choose one: ${how}`].join("\n")
}

// A short pick list, only for a person at a terminal without a session; empty when nothing was picked
async function pickTask(list: readonly IndexEntry[]): Promise<string | undefined> {
  if (POINTER_ID || !list.length || !Deno.stdin.isTerminal() || !Deno.stderr.isTerminal()) return
  const shown = list.slice(0, PICK_MAX)
  console.error(shown.map((t, i) => `  ${i + 1}) ${choiceLine(t)}`).join("\n"))
  await Deno.stderr.write(new TextEncoder().encode("Which task? [number, Enter to cancel]: "))
  const buf = new Uint8Array(64)
  const n = await Deno.stdin.read(buf)
  return shown[Number(new TextDecoder().decode(buf.subarray(0, n ?? 0)).trim()) - 1]?.id
}

// The task named by id, else the active one, with its project
async function locate(id?: string): Promise<{ entry: { id: string; slug: string }; root: string } | null> {
  if (id) return findEntryAcrossProjects(id)
  const { task, root } = await activeOrExit()
  return { entry: task, root }
}

// A task of any project. Stops the command when the ref fits several.
async function findEntryAcrossProjects(id: string): Promise<{ entry: IndexEntry; root: string } | null> {
  const r = findTask(await loadIndex(), id)
  if (r.ok) return { entry: r.entry, root: projectOf(r.entry) }
  if (r.error) { console.error(r.error); Deno.exit(1) }
  return null
}

async function cmdNote(note: string): Promise<void> {
  if (!note) { console.error("Usage: tm note \"your note\""); Deno.exit(1) }
  const { task } = await activeOrExit()

  const stepN = task.activeStep
  await appendNote(taskFiles(task.slug).stepDetailMd(stepN), note, new Date().toISOString().replace("T", " "))
  console.log(`✓ Note added to step ${stepN}`)
  await stepCard(task.slug, `Note added to step ${stepN}`)
}

async function cmdAttach(id: string): Promise<void> {
  if (!id) { console.error("Usage: tm attach <task-id>"); Deno.exit(1) }

  const result = await findEntryAcrossProjects(id)
  if (!result) { console.error(`Task not found: ${id}`); Deno.exit(1) }
  const { entry } = result
  if (!POINTER_ID) {
    console.error(`No session here, so there is nothing to attach: name the task per command, e.g. tm status --task ${entry.id}`)
    Deno.exit(1)
  }
  if ((await loadTask(entry.slug))?.status === "done") { console.error(`${entry.id} is done and cannot be attached; read it with tm show ${entry.id}`); Deno.exit(1) }
  await refuseSecondTask(entry.id)
  await setActive(entry.id)
  if (!IS_WORKER) await nameOrcaCaller(entry)
  console.log(`Attached to ${entry.id}: ${entry.title}`)
  console.log(`Step ${entry.activeStep}/${entry.totalSteps} active`)
  await stepCard(entry.slug, "Attached")
}

async function cmdWorktree(id: string): Promise<void> {
  if (!id) { console.error("Usage: tm worktree <task-id>"); Deno.exit(1) }
  const found = await findEntryAcrossProjects(id)
  if (!found) { console.error(`Task not found: ${id}`); Deno.exit(1) }
  const { entry, root } = found

  const branch    = `task/${entry.id.toLowerCase()}`
  // beside the repo; a project in a subfolder keeps that place inside the worktree
  const top       = (await git(root, "rev-parse", "--show-toplevel")).out.trim() || root
  const inside    = (await git(root, "rev-parse", "--show-prefix")).out.trim().replace(/\/$/, "")
  const worktree  = `${top}-${entry.id.toLowerCase()}`

  console.log(`→ Creating worktree at ${worktree} on branch ${branch}`)

  // create branch if it doesn't exist
  const gitBranch = new Deno.Command("git", {
    args: ["-C", root, "branch", "--list", branch],
    stdout: "piped",
  })
  const { stdout } = await gitBranch.output()
  const branchExists = new TextDecoder().decode(stdout).trim().length > 0

  // -f only for a folder deleted by hand, which git still has on its list
  const listed = (await git(root, "worktree", "list", "--porcelain")).out.split("\n").includes(`worktree ${worktree}`)
  const force = listed && !existsOnDisk(worktree) ? ["-f"] : []
  const worktreeArgs = branchExists
    ? ["-C", root, "worktree", "add", ...force, worktree, branch]
    : ["-C", root, "worktree", "add", ...force, "-b", branch, worktree]

  const addWorktree = new Deno.Command("git", { args: worktreeArgs, stdout: "piped", stderr: "piped" })
  const result = await addWorktree.output()
  if (!result.success) {
    console.error(`git worktree add failed: ${new TextDecoder().decode(result.stderr).trim()}`)
    Deno.exit(1)
  }

  if (entry.status !== "done" && !(await chatHeldElsewhere(entry.id))) await setActive(entry.id)

  // update index entry with worktree path: the real one, because that is what a shell or session in it reports
  const place    = inside && existsOnDisk(`${worktree}/${inside}`) ? `${worktree}/${inside}` : worktree
  const recorded = await Deno.realPath(place).catch(() => place)
  await locked(async () => {
    const idx = await loadIndex()
    await saveIndex({ ...idx, tasks: idx.tasks.map(t => t.id === entry.id ? { ...t, worktreePath: recorded } : t) })
  })

  console.log(`✓ Worktree created: ${worktree}`)
  console.log(`  Branch: ${branch}`)
  console.log(`  cd ${place}`)
  console.log(`  claude  # a new session there starts on ${entry.id}, while no other open task uses the folder`)
}

async function cmdContext(note: string): Promise<void> {
  if (!note) { console.error("Usage: tm context \"your note\""); Deno.exit(1) }
  const { task } = await activeOrExit()

  const file = `${taskFiles(task.slug).contextDir}/${new Date().toISOString().slice(0, 10)}.md`
  await locked(async () => await writeFile(file, (await readFile(file) ?? "") + `\n- ${note}\n`))
  console.log(`Note added to ${task.slug}/context/`)
}

// ── Completion scripts ────────────────────────────────────────────────────────

function cmdCompletion(shell: string): void {
  if (shell === "zsh") {
    console.log(`# Add to ~/.zshrc:  eval "$(tm completion zsh)"
_tm() {
  local -a cmds ids
  cmds=(import list new status next run brief sync ask fail reviewer pr done accept show step plan spec handoff config audit cost learn note switch attach checkpoint resume worktree context completion help)
  ids=(\${(f)"$(tm list --json 2>/dev/null | command grep -o '"id": *"[^"]*"' | command sed 's/.*: *"//;s/"//')"})
  local state
  _arguments \\
    '--task[the task the command is about]:task id:(\$ids)' \\
    '1: :->cmd' \\
    '2: :->arg' && return 0
  case \$state in
    cmd) _describe 'command' cmds ;;
    arg)
      case \$words[2] in
        show|switch|attach|checkpoint|resume|worktree) _describe 'task id' ids ;;
      esac
    ;;
  esac
}
compdef _tm tm`)
  } else if (shell === "bash") {
    console.log(`# Add to ~/.bashrc:  eval "$(tm completion bash)"
_tm_complete() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  local prev="\${COMP_WORDS[COMP_CWORD-1]}"
  local cmds="list new status next run brief sync ask fail reviewer pr done accept show step plan spec handoff config audit cost learn note switch attach checkpoint resume worktree context completion help"
  case "\$prev" in
    --task|show|switch|attach|checkpoint|resume|worktree)
      local ids
      ids=\$(tm list --json 2>/dev/null | grep -o '"id": *"[^"]*"' | sed 's/.*: *"//;s/"//')
      COMPREPLY=( \$(compgen -W "\$ids" -- "\$cur") )
      return ;;
  esac
  [[ "\$cur" == -* ]] && cmds="--task"
  COMPREPLY=( \$(compgen -W "\$cmds" -- "\$cur") )
}
complete -F _tm_complete tm`)
  } else if (shell === "fish") {
    console.log(`# Add to ~/.config/fish/completions/tm.fish (or pipe there):
# tm completion fish > ~/.config/fish/completions/tm.fish
function __tm_ids
  tm list --json 2>/dev/null | string match -r '"id": *"[^"]*"' | string replace -r '.*: *"(.*)"' '$1'
end
set -l cmds list new status done show switch attach checkpoint resume worktree context completion
complete -c tm -f -n "__fish_use_subcommand" -a "\$cmds"
complete -c tm -l task -x -a "(__tm_ids)" -d "the task the command is about"
for sub in show switch attach checkpoint resume worktree
  complete -c tm -f -n "__fish_seen_subcommand_from \$sub" -a "(__tm_ids)"
end`)
  } else {
    console.error(`Unknown shell: ${shell}`)
    console.error("Usage: tm completion zsh|bash|fish")
    Deno.exit(1)
  }
}

// ── tm serve ──────────────────────────────────────────────────────────────────

const TM_PORT = 7373

function dashboardHtml(tasks: Array<IndexEntry & { source: string }>, tmToken = ""): string {
  const statusColor: Record<string, string> = {
    active: "#7c8cf8", paused: "#fbbf24", done: "#4ade80", pending: "#6b7694",
  }
  const statusIcon: Record<string, string> = {
    active: "▶", paused: "⏸", done: "✓", pending: "○",
  }

  const cards = tasks.map(t => {
    const pct = t.totalSteps ? Math.round((t.activeStep / t.totalSteps) * 100) : 0
    const col = statusColor[t.status] ?? "#6b7694"
    const icon = statusIcon[t.status] ?? "○"
    return `
<div class="card" data-id="${t.id}">
  <div class="card-header">
    <span class="task-id">${t.id}</span>
    <div class="status-pill" style="color:${col};border-color:${col}40;background:${col}18"
         onclick="cycleStatus('${t.id}',this)" title="Click to change status">
      <span class="status-icon">${icon}</span>
      <span class="status-label">${t.status}</span>
    </div>
  </div>
  <div class="card-title">${t.title.replace(/</g,"&lt;")}</div>
  <div class="card-meta">
    <span>${t.source === "project" ? "📁" : "🌐"} ${t.source}</span>
    <span>step ${t.activeStep}/${t.totalSteps}</span>
  </div>
  <div class="progress-wrap">
    <div class="progress-track"><div class="progress-fill" style="width:${pct}%;background:${col}"></div></div>
    <span class="progress-pct">${pct}%</span>
  </div>
  <div class="card-actions">
    <a class="btn-link" href="/review/${t.id}">Review →</a>
    <button class="btn-sm" onclick="openStep('${t.id}')">Steps</button>
  </div>
</div>`
  }).join("\n")

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>tm — dashboard</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root{--bg:#0d0f17;--surface:#161923;--surface2:#1e2232;--border:#252a3a;--text:#dde3f0;--muted:#6b7694;--accent:#7c8cf8;--green:#4ade80;--amber:#fbbf24}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font:14px/1.6 'Inter',system-ui,sans-serif;min-height:100vh}
::-webkit-scrollbar{width:6px;height:6px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:rgba(255,255,255,.18);border-radius:3px}
::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.32)}
*{scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.18) transparent}
.topbar{display:flex;align-items:center;gap:1rem;padding:.8rem 1.5rem;background:var(--surface);border-bottom:1px solid var(--border);position:sticky;top:0;z-index:10}
.topbar-title{font-size:1rem;font-weight:700;color:var(--text);letter-spacing:-.01em}
.topbar-title span{color:var(--accent)}
.topbar-sep{flex:1}
.btn{border:1px solid var(--border);background:transparent;color:var(--muted);border-radius:7px;padding:.38rem .9rem;font-size:.82rem;font-weight:600;cursor:pointer;transition:all .15s}
.btn:hover{border-color:var(--accent);color:var(--accent)}
.btn.primary{background:var(--accent);color:#fff;border-color:var(--accent)}
.btn.primary:hover{background:#9aaaf9;border-color:#9aaaf9}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:1rem;padding:1.5rem}
.card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:1.1rem 1.2rem;display:flex;flex-direction:column;gap:.6rem;transition:border-color .15s}
.card:hover{border-color:rgba(124,140,248,.35)}
.card-header{display:flex;align-items:center;gap:.6rem}
.task-id{font-size:.72rem;font-weight:700;font-family:monospace;color:var(--muted);letter-spacing:.04em}
.status-pill{display:inline-flex;align-items:center;gap:.35rem;border:1px solid;border-radius:20px;padding:.15rem .55rem;font-size:.72rem;font-weight:600;cursor:pointer;transition:opacity .15s;user-select:none;margin-left:auto}
.status-pill:hover{opacity:.75}
.card-title{font-size:.92rem;font-weight:600;line-height:1.35;color:var(--text)}
.card-meta{display:flex;gap:1rem;font-size:.72rem;color:var(--muted)}
.progress-wrap{display:flex;align-items:center;gap:.5rem}
.progress-track{flex:1;height:4px;background:var(--border);border-radius:2px;overflow:hidden}
.progress-fill{height:100%;border-radius:2px;transition:width .3s}
.progress-pct{font-size:.7rem;color:var(--muted);min-width:2.5rem;text-align:right}
.card-actions{display:flex;gap:.5rem;margin-top:.2rem}
.btn-link{color:var(--accent);font-size:.8rem;font-weight:600;text-decoration:none;padding:.3rem .6rem;border-radius:6px;border:1px solid transparent;transition:all .15s}
.btn-link:hover{border-color:var(--accent);background:rgba(124,140,248,.1)}
.btn-sm{background:transparent;border:1px solid var(--border);color:var(--muted);border-radius:6px;padding:.28rem .6rem;font-size:.78rem;font-weight:500;cursor:pointer;transition:all .15s}
.btn-sm:hover{border-color:var(--accent);color:var(--accent)}
.empty{padding:4rem;text-align:center;color:var(--muted);font-size:.9rem}
/* modal */
.overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,.7);z-index:100;align-items:center;justify-content:center}
.overlay.open{display:flex}
.modal{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:1.5rem;width:min(520px,95vw);max-height:90vh;overflow-y:auto;display:flex;flex-direction:column;gap:1rem}
.modal h2{font-size:1rem;font-weight:700}
.field{display:flex;flex-direction:column;gap:.35rem}
.field label{font-size:.78rem;font-weight:600;color:var(--muted)}
.field input,.field textarea{background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:.5rem .75rem;color:var(--text);font:14px/1.5 'Inter',sans-serif;outline:none;transition:border-color .15s}
.field input:focus,.field textarea:focus{border-color:var(--accent)}
.field textarea{resize:vertical;min-height:70px}
.steps-list{display:flex;flex-direction:column;gap:.4rem}
.step-row{display:flex;gap:.4rem;align-items:center}
.step-row input{flex:1}
.step-row button{background:transparent;border:1px solid var(--border);border-radius:6px;color:var(--muted);padding:.3rem .55rem;font-size:.78rem;cursor:pointer}
.step-row button:hover{border-color:#ef4444;color:#ef4444}
.modal-actions{display:flex;gap:.5rem;justify-content:flex-end;margin-top:.5rem}
/* toast */
.toast{position:fixed;bottom:1.5rem;right:1.5rem;z-index:999;padding:.55rem 1.1rem;border-radius:8px;font-size:.82rem;font-weight:600;animation:fadeUp .15s ease;pointer-events:none}
.toast.success{background:rgba(74,222,128,.15);color:var(--green);border:1px solid var(--green)}
.toast.error{background:rgba(239,68,68,.15);color:#ef4444;border:1px solid #ef4444}
@keyframes fadeUp{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
</style>
</head>
<body>
<div class="topbar">
  <div class="topbar-title">tm <span>dashboard</span></div>
  <div class="topbar-sep"></div>
  <button class="btn primary" onclick="document.getElementById('new-modal').classList.add('open')">+ New task</button>
</div>

<div class="grid" id="grid">
${cards || '<div class="empty">No tasks yet — create one with the button above.</div>'}
</div>

<!-- New task modal -->
<div class="overlay" id="new-modal">
<div class="modal">
  <h2>New task</h2>
  <div class="field">
    <label>Title *</label>
    <input id="nt-title" placeholder="e.g. Add OAuth login" autofocus>
  </div>
  <div class="field">
    <label>Description</label>
    <textarea id="nt-body" placeholder="What needs to be done and why…" rows="3"></textarea>
  </div>
  <div class="field">
    <label>Steps *</label>
    <div class="steps-list" id="steps-list">
      <div class="step-row">
        <input placeholder="Step 1 title" class="step-input">
        <button onclick="removeStep(this)">✕</button>
      </div>
    </div>
    <button class="btn-sm" style="margin-top:.4rem;align-self:flex-start" onclick="addStep()">+ Add step</button>
  </div>
  <div class="modal-actions">
    <button class="btn" onclick="document.getElementById('new-modal').classList.remove('open')">Cancel</button>
    <button class="btn primary" onclick="submitNew()">Create task</button>
  </div>
</div>
</div>

<script>
const TM_TOKEN = '${tmToken}'
const authHeaders = h => ({...h, 'X-TM-Token': TM_TOKEN})
const STATUS_CYCLE = ['active','paused','done','pending']
const STATUS_ICON  = {active:'▶',paused:'⏸',done:'✓',pending:'○'}
const STATUS_COLOR = {active:'#7c8cf8',paused:'#fbbf24',done:'#4ade80',pending:'#6b7694'}

async function cycleStatus(id, el) {
  const cur = el.querySelector('.status-label').textContent.trim()
  const next = STATUS_CYCLE[(STATUS_CYCLE.indexOf(cur)+1) % STATUS_CYCLE.length]
  try {
    const r = await fetch('/status?task='+encodeURIComponent(id), {
      method:'PATCH', headers: authHeaders({'Content-Type':'application/json'}),
      body: JSON.stringify({status:next})
    })
    if (!r.ok) throw new Error(await r.text())
    const col = STATUS_COLOR[next]
    el.style.color = col
    el.style.borderColor = col+'40'
    el.style.background = col+'18'
    el.querySelector('.status-icon').textContent = STATUS_ICON[next]
    el.querySelector('.status-label').textContent = next
    toast('Status → '+next, 'success')
  } catch(e) { toast(e.message, 'error') }
}

function addStep() {
  const list = document.getElementById('steps-list')
  const n = list.children.length + 1
  const row = document.createElement('div')
  row.className = 'step-row'
  row.innerHTML = '<input placeholder="Step '+n+' title" class="step-input"><button onclick="removeStep(this)">✕</button>'
  list.appendChild(row)
  row.querySelector('input').focus()
}
function removeStep(btn) {
  const list = document.getElementById('steps-list')
  if (list.children.length <= 1) return
  btn.closest('.step-row').remove()
}

async function submitNew() {
  const title = document.getElementById('nt-title').value.trim()
  const body  = document.getElementById('nt-body').value.trim()
  const steps = [...document.querySelectorAll('.step-input')].map(i=>i.value.trim()).filter(Boolean)
  if (!title) { toast('Title required', 'error'); return }
  if (!steps.length) { toast('At least one step required', 'error'); return }
  try {
    const r = await fetch('/new', {
      method:'POST', headers: authHeaders({'Content-Type':'application/json'}),
      body: JSON.stringify({title, body: body||undefined, steps})
    })
    if (!r.ok) throw new Error(await r.text())
    const data = await r.json()
    toast('Created '+data.id, 'success')
    document.getElementById('new-modal').classList.remove('open')
    setTimeout(()=>location.reload(), 800)
  } catch(e) { toast(e.message, 'error') }
}

function openStep(id) {
  window.location.href = '/review/'+id
}

function toast(msg, type='success') {
  const el = document.createElement('div')
  el.className = 'toast '+type
  el.textContent = msg
  document.body.appendChild(el)
  setTimeout(()=>el.remove(), 2500)
}

document.getElementById('new-modal').addEventListener('click', e => {
  if (e.target === e.currentTarget) e.currentTarget.classList.remove('open')
})
document.addEventListener('keydown', e => {
  if (e.key==='Escape') document.querySelectorAll('.overlay.open').forEach(el=>el.classList.remove('open'))
  if ((e.metaKey||e.ctrlKey) && e.key==='Enter') submitNew()
})
</script>
</body>
</html>`
}

const TM_PID_FILE      = `${Deno.env.get("HOME") ?? "/tmp"}/.local/share/tm/serve.pid`
const TM_KEYCHAIN_SVC  = "tm-serve"
const TM_KEYCHAIN_ACCT = "token"

async function keychainGet(): Promise<string | null> {
  try {
    const p = new Deno.Command("security", {
      args: ["find-generic-password", "-s", TM_KEYCHAIN_SVC, "-a", TM_KEYCHAIN_ACCT, "-w"],
      stdout: "piped", stderr: "null",
    })
    const { success, stdout } = await p.output()
    if (!success) return null
    return new TextDecoder().decode(stdout).trim() || null
  } catch { return null }
}

async function keychainSet(token: string): Promise<void> {
  // delete first (add fails if entry exists)
  const del = new Deno.Command("security", {
    args: ["delete-generic-password", "-s", TM_KEYCHAIN_SVC, "-a", TM_KEYCHAIN_ACCT],
    stdout: "null", stderr: "null",
  })
  await del.output().catch(() => {})
  const add = new Deno.Command("security", {
    args: ["add-generic-password", "-s", TM_KEYCHAIN_SVC, "-a", TM_KEYCHAIN_ACCT, "-w", token],
    stdout: "null", stderr: "piped",
  })
  const { success, stderr } = await add.output()
  if (!success) {
    console.error("Keychain write failed:", new TextDecoder().decode(stderr))
    throw new Error("Could not store token in Keychain")
  }
}

async function readOrCreateToken(): Promise<string> {
  const existing = await keychainGet()
  if (existing && existing.length >= 32) return existing
  const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "")
  await keychainSet(token)
  return token
}

/** CLI helper: print the token so scripts/the plugin can read it */
async function cmdToken(): Promise<void> {
  const t = await keychainGet()
  if (!t) { console.error("No token found — run `tm serve` first"); Deno.exit(1) }
  console.log(t)
}

// Pages open without a token, because they carry it for their own calls; isOwnRequest keeps other sites out
const isPublic = (path: string) => path === "/" || path === "/ping" || path.startsWith("/review/")

function checkAuth(req: Request, token: string): boolean {
  // Authorization: Bearer <token>
  const auth = req.headers.get("Authorization") ?? ""
  if (auth === `Bearer ${token}`) return true
  // X-TM-Token: <token>  (easier to set from fetch())
  if ((req.headers.get("X-TM-Token") ?? "") === token) return true
  // ?token=<token> in URL (for EventSource / SSE if we add it later)
  const urlToken = new URL(req.url).searchParams.get("token")
  if (urlToken === token) return true
  return false
}

async function killExistingServer(): Promise<void> {
  // Try PID file first
  try {
    const pid = parseInt((await Deno.readTextFile(TM_PID_FILE)).trim())
    if (pid && !isNaN(pid)) {
      try {
        Deno.kill(pid, "SIGTERM")
        console.log(`  Stopped previous server (pid ${pid})`)
        await new Promise(r => setTimeout(r, 300))
      } catch { /* already dead */ }
    }
    await Deno.remove(TM_PID_FILE).catch(() => {})
  } catch { /* no pid file */ }

  // Also try hitting /quit if still alive (use existing token if available)
  try {
    const t = await keychainGet()
    const headers: Record<string, string> = t ? { "X-TM-Token": t } : {}
    await fetch(`http://localhost:${TM_PORT}/quit`, { method: "POST", headers, signal: AbortSignal.timeout(600) })
    await new Promise(r => setTimeout(r, 300))
  } catch { /* not running or already stopped */ }
}

async function writePid(): Promise<void> {
  await Deno.mkdir(TM_PID_FILE.replace(/\/[^/]+$/, ""), { recursive: true })
  await Deno.writeTextFile(TM_PID_FILE, String(Deno.pid))
}

async function cmdServe(): Promise<void> {
  const root = findProjectRoot()

  await killExistingServer()
  await writePid()

  const token = await readOrCreateToken()

  console.log(`tm serve  →  http://localhost:${TM_PORT}`)
  console.log(`Project root: ${root}`)
  console.log(`PID: ${Deno.pid}`)
  console.log(`Token: ${token.slice(0, 8)}…  (Keychain: ${TM_KEYCHAIN_SVC})`)

  // Clean up pid file on exit
  const cleanup = () => { try { Deno.removeSync(TM_PID_FILE) } catch { /* ignore */ } }
  Deno.addSignalListener("SIGINT",  () => { cleanup(); Deno.exit(0) })
  Deno.addSignalListener("SIGTERM", () => { cleanup(); Deno.exit(0) })

  // Track file mtimes for /version polling
  const mtimes: Map<string, number> = new Map()

  async function getTaskMtime(slug: string): Promise<number> {
    const paths = taskFiles(slug)
    try {
      const stat = await Deno.stat(paths.taskMd)
      return stat.mtime?.getTime() ?? Date.now()
    } catch { return 0 }
  }

  async function findTaskEntry(id: string): Promise<{ entry: IndexEntry } | null> {
    const r = findTask(await loadIndex(), id)
    return r.ok ? r : null
  }

  async function handler(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const path = url.pathname
    const base = { "X-Frame-Options": "DENY" }

    // No CORS headers: the pages are served from here, and no other site may read them
    if (!isOwnRequest(req.headers, TM_PORT)) return new Response("Forbidden", { status: 403, headers: base })

    // POST /quit — always requires auth so random processes can't kill us
    if (path === "/quit" && req.method === "POST") {
      if (!checkAuth(req, token)) return new Response("Unauthorized", { status: 401, headers: base })
      setTimeout(() => { cleanup(); Deno.exit(0) }, 50)
      return Response.json({ ok: true }, { headers: base })
    }

    // GET /ping — public (lets review page detect connected mode without a token)
    if (path === "/ping" && req.method === "GET") {
      return Response.json({ ok: true, pid: Deno.pid }, { headers: base })
    }

    // All other routes require auth
    if (!isPublic(path) && !checkAuth(req, token)) {
      return new Response("Unauthorized — pass X-TM-Token header or ?token= query param", { status: 401, headers: base })
    }

    // GET / — dashboard (public but we pass token so the page JS can call authed routes)
    if ((path === "/" || path === "") && req.method === "GET") {
      const all = await allTasks()
      const html = dashboardHtml(all, token)
      return new Response(html, { headers: { ...base, "Content-Type": "text/html" } })
    }

    // GET /tasks — JSON list
    if (path === "/tasks" && req.method === "GET") {
      const all = await allTasks()
      return Response.json(all, { headers: base })
    }

    // GET /version?task=ID
    if (path === "/version" && req.method === "GET") {
      const id = url.searchParams.get("task")
      if (!id) return new Response("missing task", { status: 400, headers: base })
      const found = await findTaskEntry(id)
      if (!found) return new Response("not found", { status: 404, headers: base })
      const mtime = await getTaskMtime(found.entry.slug)
      return Response.json({ version: mtime }, { headers: base })
    }

    // PATCH /save?task=ID  body=markdown
    if (path === "/save" && req.method === "PATCH") {
      const id = url.searchParams.get("task")
      if (!id) return new Response("missing task", { status: 400, headers: base })
      const found = await findTaskEntry(id)
      if (!found) return new Response("not found", { status: 404, headers: base })
      const md = await req.text()
      const edited = parseTask(md)
      if (edited?.id !== found.entry.id || edited.slug !== found.entry.slug) {
        return new Response("not this task's task.md: id and slug must stay", { status: 400, headers: base })
      }
      await locked(async () => {
        await saveTask(edited)
        await writeFile(taskFiles(edited.slug).taskMd, md)   // as typed, not as tm would format it
      })
      mtimes.set(id, Date.now())
      return Response.json({ ok: true }, { headers: base })
    }

    // PATCH /status?task=ID  body={status}
    if (path === "/status" && req.method === "PATCH") {
      const id = url.searchParams.get("task")
      if (!id) return new Response("missing task", { status: 400, headers: base })
      const found = await findTaskEntry(id)
      if (!found) return new Response("not found", { status: 404, headers: base })
      const { status } = await req.json() as { status: string }
      const validStatuses = ["active", "paused", "done", "pending"]
      if (!validStatuses.includes(status)) return new Response("invalid status", { status: 400, headers: base })
      const saved = await locked(async () => {
        const task = await loadTask(found.entry.slug)
        if (task) await saveTask({ ...task, status: status as Task["status"] })
        return !!task
      })
      if (!saved) return new Response("task.md not found", { status: 404, headers: base })
      return Response.json({ ok: true, status }, { headers: base })
    }

    // POST /new  body={title,body?,steps[]}
    if (path === "/new" && req.method === "POST") {
      const input = await req.json() as { title: string; body?: string; steps: string[] }
      if (!input.title || !input.steps?.length) {
        return new Response("title and steps required", { status: 400, headers: base })
      }
      const steps: Step[] = input.steps.map((s, i) => ({
        n: i + 1, title: s, status: (i === 0 ? "active" : "pending") as Step["status"],
      }))
      const { id, slug } = await locked(async () => {
        const id = nextTaskId(await loadIndex())
        const slug = makeSlug(id, input.title)
        await saveTask({
          id, slug, title: input.title, status: "active",
          project: folderName(root), projectRoot: root,
          created: new Date().toISOString().slice(0, 10),
          activeStep: 1, steps,
          notes: input.body ?? "",
        })
        return { id, slug }
      })
      return Response.json({ id, slug }, { headers: base })
    }

    // GET /review/:id — dumb HTML + injected rich script
    if (path.startsWith("/review/") && req.method === "GET") {
      const id = path.slice("/review/".length)
      const found = await findTaskEntry(id)
      if (!found) return new Response("not found", { status: 404, headers: base })
      try {
        const { html, threads, taskId } = await buildTaskHtml(found.entry.slug)
        const rich = richScript(threads, taskId, `http://${req.headers.get("Host")}`, token)
        const page = html.replace("</body>", `${rich}\n</body>`)
        return new Response(page, { headers: { ...base, "Content-Type": "text/html" } })
      } catch (e) {
        return new Response(`Error: ${e}`, { status: 500, headers: base })
      }
    }

    // GET /export/:id — dumb HTML as download attachment
    if (path.startsWith("/export/") && req.method === "GET") {
      const id = path.slice("/export/".length)
      const found = await findTaskEntry(id)
      if (!found) return new Response("not found", { status: 404, headers: base })
      try {
        const { html, taskId } = await buildTaskHtml(found.entry.slug)
        const pdf = url.searchParams.get("pdf") === "1"

        if (pdf) {
          // wkhtmltopdf: pipe HTML via stdin, get PDF on stdout
          const tmp = await Deno.makeTempFile({ suffix: ".html" })
          await Deno.writeTextFile(tmp, html)
          const p = new Deno.Command("wkhtmltopdf", {
            args: ["--quiet", "--print-media-type", tmp, "-"],
            stdout: "piped", stderr: "null",
          })
          const { success, stdout } = await p.output()
          await Deno.remove(tmp).catch(() => {})
          if (!success) return new Response("wkhtmltopdf failed — is it installed?", { status: 500, headers: base })
          return new Response(stdout, {
            headers: {
              ...base,
              "Content-Type": "application/pdf",
              "Content-Disposition": `attachment; filename="${taskId}.pdf"`,
            },
          })
        }

        return new Response(html, {
          headers: {
            ...base,
            "Content-Type": "text/html",
            "Content-Disposition": `attachment; filename="${taskId}.html"`,
          },
        })
      } catch (e) {
        return new Response(`Error: ${e}`, { status: 500, headers: base })
      }
    }

    return new Response("not found", { status: 404, headers: base })
  }

  Deno.serve({ port: TM_PORT, hostname: "localhost" }, async (req) => {
    const res = await handler(req)
    commitStore(HOME, `tm serve ${req.method} ${new URL(req.url).pathname}`)
    return res
  })
}

// ── Session tracking helper ───────────────────────────────────────────────────

async function recordSession(task: Task, steps: number[], note: string, key = LOG_KEY): Promise<void> {
  if (!validSessionId(key)) return
  const logPath = sessionLogPath(taskFiles(task.slug).dir)
  const ref: SessionRef = {
    sessionId:   key,
    startedAt:   new Date().toISOString(),
    projectRoot: projectOf(task),
    steps,
    note,
  }
  await locked(async () => {
    const raw = await readFile(logPath)
    await writeFile(logPath, serialiseSessionLog(appendSession(raw ? parseSessionLog(raw) : null, task.id, ref)))
  })
}

// A worker that stops without running a tm command is still on its step: the hook records it once
async function recordWorker(provider: Provider, sessionId: string, log: string): Promise<void> {
  const worker = workerStep(provider, log)
  if (!worker) return
  const found = await findEntryAcrossProjects(worker.taskId)
  const task = found ? await loadTask(found.entry.slug) : null
  if (!task) return
  const key = logKeyOf(provider, sessionId)
  const raw = await readFile(sessionLogPath(taskFiles(task.slug).dir))
  const known = raw ? parseSessionLog(raw)?.sessions.find(s => s.sessionId === key) : undefined
  if (!known?.steps.includes(worker.step)) await recordSession(task, [worker.step], "worker", key)
}

// ── The step list card and tm report ─────────────────────────────────────────

async function writeCard(name: string, html: string, title: string): Promise<void> {
  const dir = Deno.env.get("ORCA_CHAT_SCRATCH_DIR")
  if (!dir) return
  const file = `${name}-${Date.now()}.html`
  await Deno.writeTextFile(`${dir}/${file}`, html)
  console.log(`Put this line in your reply, outside a code block:\n${cardLine(file, title)}`)
}

// Shown after every step change. A card that cannot be drawn never fails the command.
async function stepCard(slug: string, changed: string): Promise<void> {
  try {
    const task = await loadTask(slug)
    if (!task) return
    const next = nextLine(task)
    const details = detailLines(task, await readFile(taskFiles(slug).handoffMd))
    console.log(`\n${stepListText(task, changed, next, details)}`)
    await writeCard(`${task.id}-steps`, stepCardHtml(task, changed, next, details), `${task.id} steps`)
  } catch (e) { console.error(`step card not drawn: ${(e as Error).message}`) }
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = []
  try {
    for await (const e of Deno.readDir(dir)) {
      if (e.isDirectory) out.push(...await filesUnder(`${dir}/${e.name}`))
      else if (e.name.endsWith(".jsonl")) out.push(`${dir}/${e.name}`)
    }
  } catch { /* no such folder: nothing logged there */ }
  return out
}

type Entries = ReturnType<typeof parseJsonl>

// The session's own transcript first, then its subagents'
async function claudeLogs(id: string): Promise<string[]> {
  const projects = `${HOME}/.claude/projects`
  const logs: string[] = []
  try {
    for await (const dir of Deno.readDir(projects)) {
      const own = await readFile(`${projects}/${dir.name}/${id}.jsonl`)
      if (own !== null) logs.push(own)
      for (const path of await filesUnder(`${projects}/${dir.name}/${id}/subagents`)) logs.push(await readFile(path) ?? "")
    }
  } catch { /* no transcripts on this machine */ }
  return logs
}

// Codex keeps a subagent in its own rollout, which names its parent. Only files written since the task began are read.
async function codexLogs(ids: readonly string[], since: number): Promise<Map<string, string[]>> {
  const rollouts: { id: string; parent?: string; log: string }[] = []
  if (ids.length) {
    for (const path of await filesUnder(`${HOME}/.codex/sessions`)) {
      const info = await Deno.stat(path).catch(() => null)
      if (!info || (info.mtime?.getTime() ?? since) < since) continue
      const log = await readFile(path) ?? ""
      const meta = parseJsonl(log.slice(0, log.indexOf("\n") + 1 || log.length))[0]?.payload as { id?: string; parent_thread_id?: string } | undefined
      if (meta?.id) rollouts.push({ id: meta.id, parent: meta.parent_thread_id, log })
    }
  }
  const under = (id: string): string[] => rollouts.filter(r => r.parent === id).flatMap(r => [r.log, ...under(r.id)])
  return new Map(ids.map(id => {
    const own = rollouts.find(r => r.id === id)
    return [id, own ? [own.log, ...under(id)] : []]
  }))
}

async function collectReport(task: Task): Promise<Report> {
  const events = await readEvents(task.slug)
  const raw = await readFile(sessionLogPath(taskFiles(task.slug).dir))
  const refs = [...(raw ? parseSessionLog(raw)?.sessions ?? [] : [])]
  // the session asking counts too, when it holds this task
  if (validSessionId(LOG_KEY) && !refs.some(r => r.sessionId === LOG_KEY) && (await resolveActiveTask())?.task.id === task.id) {
    refs.push({ sessionId: LOG_KEY, startedAt: new Date().toISOString(), projectRoot: projectOf(task), steps: [] })
  }
  const known = refs.map(r => ({ ...splitSessionKey(r.sessionId), steps: [...r.steps] })).filter(r => validSessionId(r.id))
  const since = Date.parse(events[0]?.ts ?? task.created) - 24 * 3600_000
  const codex = await codexLogs(known.filter(r => r.provider === "codex").map(r => r.id), since)

  const audit = { reReads: 0, redundantCmds: 0, pollingCalls: 0, toolSearchRepeats: 0, blobDumps: 0, repeatReads: 0, examples: [] as string[], calls: 0 }
  const sessions: SessionInput[] = []
  for (const s of known) {
    let usage: SessionInput["usage"] = null
    if (s.provider === "claude") {
      const logs = await claudeLogs(s.id)
      if (logs.length) usage = claudeSessionUse(logs)
      // every transcript is its own context, so each is audited on its own
      for (const log of logs) {
        const calls = transcriptCalls((parseJsonl(log) as Entries).map(e => ({ ...e, isSidechain: false })))
        const found = auditCalls(calls)
        audit.calls += calls.length
        for (const k of ["reReads", "redundantCmds", "pollingCalls", "toolSearchRepeats", "blobDumps", "repeatReads"] as const) audit[k] += found[k]
        audit.examples.push(...found.examples)
      }
    } else if (s.provider === "codex") {
      const logs = codex.get(s.id) ?? []
      if (logs.length) usage = codexSessionUse(logs)
    } else {
      const log = await readFile(`${HOME}/.copilot/session-state/${s.id}/events.jsonl`)
      if (log !== null) usage = copilotSessionUse(log)
    }
    sessions.push({ provider: s.provider, id: s.id, steps: s.steps, usage })
  }
  return buildReport(taskStats(task, events, Date.now()), audit, sessions)
}

// Shown once, by whoever finishes the task: tm done, tm accept, or the coordinator's next tm run when a worker
// closed the last step. report.json marks it shown. A report that fails never fails the command.
async function completionReport(slug: string): Promise<void> {
  if (IS_WORKER) return
  try {
    const task = await loadTask(slug)
    if (task?.status !== "done") return
    const marker = `${taskFiles(slug).dir}/report.json`
    if (await readFile(marker) !== null) return
    const report = await collectReport(task)
    console.log(`\n${formatReport(report)}`)
    await writeCard(`${task.id}-report`, reportHtml(report), `${task.id} report`)
    await writeFile(marker, JSON.stringify(report, null, 2))
    console.log(`Analyse it for waste: tm analyse ${task.id}`)
  } catch (e) { console.error(`completion report not drawn: ${(e as Error).message}`) }
}

// tm report [<task-id>] [--json]: what the task took. In an Orca chat the same data is also a card.
async function cmdReport(args: string[]): Promise<void> {
  const { task } = await activeOrExit(args.find(a => !a.startsWith("--")))
  const report = await collectReport(task)
  if (args.includes("--json")) { console.log(JSON.stringify(report, null, 2)); return }
  console.log(formatReport(report))
  await writeCard(`${task.id}-report`, reportHtml(report), `${task.id} report`)
}

// ── tm learn ─────────────────────────────────────────────────────────────────
// The record behind the tm-learn skill. It never touches a project or tm's own files.

async function cmdLearn(args: string[]): Promise<void> {
  const usage = "Usage: tm learn <task-id> [offer <file|-> | accept|reject <cause> <target> <change>]"
  if (IS_WORKER) { console.error("tm learn asks the user: not for workers"); Deno.exit(1) }
  const [id, verb, ...rest] = args
  const fail = (why: string): never => { console.error(why); Deno.exit(1) }
  if (!id) fail(usage)
  const { task } = await activeOrExit(id)
  if (task.status !== "done") fail(`${task.id} is not finished: tm learn starts from the completion report`)
  const file = `${STORE.root}/learn.jsonl`
  const decisions = parseDecisions(await readFile(file) ?? "")

  if (!verb) {
    console.log(JSON.stringify({ rejected: rejected(decisions, task.project) }, null, 2))
  } else if (verb === "offer") {
    const src = rest[0] ?? "-"
    const raw = src === "-" ? new TextDecoder().decode(await new Response(Deno.stdin.readable).arrayBuffer()) : await readFile(src)
    let proposals: unknown
    try { proposals = JSON.parse(raw ?? "") } catch { fail("offer: expected a JSON array of {cause, target, change}") }
    if (!Array.isArray(proposals)) fail("offer: expected a JSON array of {cause, target, change}")
    console.log(JSON.stringify(offer(proposals as Proposal[], decisions, task.project), null, 2))
  } else if (verb === "accept" || verb === "reject") {
    const [cause, target, ...words] = rest
    const proposal = { cause: cause ?? "", target: target ?? "", change: words.join(" ") }
    const why = proposalError(proposal)
    if (why) fail(why)
    const decision = verb === "accept" ? "accepted" : "rejected"
    await appendText(file, JSON.stringify({ ...proposal, decision, task: task.id, project: task.project, at: new Date().toISOString() }) + "\n")
    console.log(`${decision}: ${proposal.cause} → ${proposal.target}`)
  } else fail(usage)
}

// ── tm analyse ────────────────────────────────────────────────────────────────

async function cmdAnalyse(id?: string): Promise<void> {
  const taskEntry = id
    ? (await loadIndex()).tasks.find(t => t.slug === id || t.id.toLowerCase() === id.toLowerCase())
    : (await activeOrExit()).task

  if (!taskEntry) { console.error(`Task not found: ${id}`); Deno.exit(1) }

  console.log(`\n🔍 Analysing ${taskEntry.id}: ${taskEntry.title}`)

  const paths   = taskFiles(taskEntry.slug)
  const logPath = sessionLogPath(paths.dir)
  const logRaw  = await readFile(logPath)
  const log     = logRaw ? parseSessionLog(logRaw) : null

  // Find JSONL files: from sessions.json, from current session, or scan ~/.claude
  const sessionIds = new Set<string>()
  if (log) log.sessions.forEach(s => { if (splitSessionKey(s.sessionId).provider === "claude") sessionIds.add(s.sessionId) })
  if (SESSION_ID) sessionIds.add(SESSION_ID)  // always include current session

  // Find JSONL paths for known sessions
  const jsonlPaths: string[] = []
  const projectsDir = `${HOME}/.claude/projects`
  if (!await Deno.stat(projectsDir).catch(() => null)) {
    console.log("  No Claude transcripts on this machine: the analysis reads only those.")
    return
  }

  if (sessionIds.size > 0) {
    for await (const projectEntry of Deno.readDir(projectsDir)) {
      if (!projectEntry.isDirectory) continue
      const dir = `${projectsDir}/${projectEntry.name}`
      for await (const f of Deno.readDir(dir)) {
        if (!f.name.endsWith(".jsonl")) continue
        const sid = f.name.replace(".jsonl", "")
        if (sessionIds.has(sid)) {
          jsonlPaths.push(`${dir}/${f.name}`)
        }
      }
    }
  }

  // If no sessions.json yet (first run, or new task), scan all sessions for task references
  if (jsonlPaths.length === 0) {
    console.log(`  No sessions.json found — scanning all sessions for ${taskEntry.id}…`)
    for await (const projectEntry of Deno.readDir(projectsDir)) {
      if (!projectEntry.isDirectory) continue
      const dir = `${projectsDir}/${projectEntry.name}`
      for await (const f of Deno.readDir(dir)) {
        if (!f.name.endsWith(".jsonl")) continue
        try {
          const raw = await Deno.readTextFile(`${dir}/${f.name}`)
          if (raw.includes(taskEntry.id)) {
            jsonlPaths.push(`${dir}/${f.name}`)
          }
        } catch { /* skip unreadable */ }
      }
    }
    console.log(`  Found ${jsonlPaths.length} session(s) referencing ${taskEntry.id}`)
  }

  if (jsonlPaths.length === 0) {
    console.log(`  No sessions found for ${taskEntry.id}. Run tasks with tm to auto-track sessions.`)
    console.log(`  You can manually link sessions: sessions.json at ${logPath}`)
    return
  }

  // Extract summaries
  const summaries = []
  for (const p of jsonlPaths) {
    console.log(`  Parsing ${p.split("/").slice(-2).join("/")}…`)
    try {
      const raw    = await Deno.readTextFile(p)
      const events = parseJsonl(raw)
      const summary = extractSessionSummary(events)
      summaries.push(summary)
    } catch (e) {
      console.warn(`  Warning: could not parse ${p}: ${e}`)
    }
  }

  const analysis = aggregateSessions(taskEntry.id, summaries)
  printAnalysis(analysis)
}

function printAnalysis(a: TaskAnalysis): void {
  const bar = (n: number, max: number, width = 20): string => {
    const filled = Math.round((n / Math.max(max, 1)) * width)
    return "█".repeat(filled) + "░".repeat(width - filled)
  }

  console.log(`\n${"═".repeat(60)}`)
  console.log(`  Task Analysis: ${a.taskId}`)
  console.log(`${"═".repeat(60)}`)
  console.log(`  Sessions:    ${a.sessions.length}`)
  console.log(`  Total time:  ${a.totalMinutes} min`)
  console.log(`  Total turns: ${a.totalTurns}`)
  console.log(`  Tool calls:  ${a.totalToolCalls}`)
  if (a.sessions.some(s => s.compacted)) {
    console.log(`  ⚠ One or more sessions were compacted (context limit hit)`)
  }

  console.log(`\n  Top tools:`)
  const maxCount = a.topTools[0]?.count ?? 1
  for (const { tool, count } of a.topTools.slice(0, 8)) {
    console.log(`    ${tool.padEnd(30)} ${bar(count, maxCount)} ${count}`)
  }

  if (a.allWastePatterns.length) {
    console.log(`\n  Waste patterns detected:`)
    for (const wp of a.allWastePatterns) {
      console.log(`    ⚠ ${wp.kind} (${wp.count}×)`)
      for (const ex of wp.examples.slice(0, 2)) {
        console.log(`      · ${ex}`)
      }
    }
  } else {
    console.log(`\n  ✓ No waste patterns detected`)
  }

  console.log(`\n  Recommendations:`)
  for (const r of a.recommendations) {
    console.log(`    → ${r}`)
  }

  console.log(`\n  Per-session breakdown:`)
  for (const s of a.sessions) {
    console.log(`\n    Session ${s.sessionId.slice(0, 8)}…`)
    if (s.aiTitle) console.log(`      Title:  ${s.aiTitle}`)
    console.log(`      Time:   ${s.durationMinutes} min | Turns: ${s.turns} | Calls: ${s.totalToolCalls}`)
    if (s.compacted) console.log(`      ⚠ compacted`)
    if (s.wastePatterns.length) {
      console.log(`      Waste:  ${s.wastePatterns.map(w => `${w.kind}(${w.count})`).join(", ")}`)
    }
  }
  console.log(`\n${"═".repeat(60)}\n`)
}

// tm import [<folder>] [--dry-run] — the folder that holds the old task folder; default: the nearest one
async function cmdImport(args: string[]): Promise<void> {
  const given = args.find(a => !a.startsWith("--"))
  const hasOld = (dir: string) => { try { return Deno.statSync(legacyTasksDir(dir)).isDirectory } catch { return false } }
  const folder = given ? expandHome(given, HOME) : rootCandidates(CWD, HOME).find(hasOld) ?? CWD
  try {
    console.log((await importTasks(HOME, await Deno.realPath(folder), args.includes("--dry-run"))).join("\n"))
  } catch (e) {
    console.error(e instanceof Error ? e.message : e)
    Deno.exit(1)
  }
}

// ── tm version / tm update ────────────────────────────────────────────────────

// scripts/tm-plugin.sh embeds tm-build.json in the binary; a run from source has no build
const BUILD = buildInfo(() => Deno.build.standalone ? Deno.readTextFileSync(new URL("./tm-build.json", import.meta.url)) : null)

// The same two steps as `dot update`, without the rest of the dotfiles install
async function cmdUpdate(): Promise<void> {
  // the same clone as `dot update`, not whichever checkout the binary was last built from
  const main = `${HOME}/.dotfiles`
  const clone = Deno.env.get("DOTFILES") ?? (await Deno.stat(`${main}/.git`).then(() => main, () => BUILD?.clone ?? main))
  const { code } = await new Deno.Command("sh", {
    args: ["-c", UPDATE_SCRIPT, "tm-update", clone], stdin: "inherit", stdout: "inherit", stderr: "inherit",
  }).output()
  if (code !== 0) { console.error("tm update failed: see the message above"); Deno.exit(code) }
}

// ── Main ──────────────────────────────────────────────────────────────────────

const [cmd, ...rest] = ["--version", "-v"].includes(ARGS[0]) ? ["version"] : ARGS

// Help goes to stdout with exit 0, before any command runs
const help = cliHelp(ARGS.slice(0, ARGS.length - TEXT_COUNT))  // a help flag after -- is text
if (help !== null) { console.log(help); Deno.exit(0) }

// one commit per command, also when it stops early with Deno.exit
addEventListener("unload", () => commitStore(HOME, `tm ${cmd}`))

switch (cmd) {
  case "list":       await cmdList(rest.includes("--json"), {
                       status: rest.find(a => a.startsWith("--status="))?.split("=")[1],
                       query:  rest.find(a => a.startsWith("--query="))?.split("=")[1],
                     }); break
  case "search":     await cmdSearch(rest.join(" ")); break
  case "new":        await cmdNew(rest); break
  case "status":     await cmdStatus(); break
  case "stats":      await cmdStats(rest); break
  case "report":     await cmdReport(rest); break
  case "learn":      await cmdLearn(rest); break
  case "done":       await cmdDone(rest); break
  case "accept":     await cmdAccept(rest); break
  case "next":       await cmdNext(rest); break
  case "run":        await cmdRun(rest); break
  case "brief":      await cmdBrief(rest); break
  case "sync":       await cmdSync(rest); break
  case "ask":        await cmdAsk(rest); break
  case "fail":       await cmdFail(rest); break
  case "reviewer":   await cmdReviewer(rest); break
  case "pr":         await cmdPr(rest); break
  case "show":       await cmdShow(rest[0]); break
  case "switch":     await cmdSwitch(rest[0] ?? TASK_FLAG, rest[0] ? TASK_FLAG : ""); break
  case "attach":     await cmdAttach(rest[0] ?? TASK_FLAG); break
  case "worktree":   await cmdWorktree(rest[0] ?? TASK_FLAG); break
  case "context":    await cmdContext(rest.join(" ")); break
  case "note":       await cmdNote(rest.join(" ")); break
  case "step":       await cmdStep(rest); break
  case "spec":       await cmdSpec(rest); break
  case "plan":       await cmdPlan(rest); break
  case "handoff":    await cmdHandoff(rest); break
  case "checkpoint": await cmdCheckpoint(rest); break
  case "resume":     await cmdResume(rest[0] ?? TASK_FLAG); break
  case "config":     await cmdConfig(rest); break
  case "doctor":     await cmdDoctor(rest); break
  case "hook":       await cmdHook(rest); break
  case "governor":   await cmdGovernor(rest); break
  case "audit":      await cmdAudit(rest); break
  case "cost":       await cmdCost(rest); break
  case "completion": cmdCompletion(rest[0]); break
  case undefined:
  case "":           await cmdList(false); break
  case "export":     await cmdExport(rest[0]); break
  case "review":     await cmdReview(rest.find(r => !r.startsWith("--")), rest.includes("--write")); break
  case "serve":      await cmdServe(); break
  case "import":     await cmdImport(rest); break
  case "version":    console.log(versionLine(BUILD)); break
  case "update":     await cmdUpdate(); break
  case "token":      await cmdToken(); break
  case "analyse":
  case "analyze":    await cmdAnalyse(rest[0]); break
  default:
    console.error(`Unknown command: ${cmd}`)
    console.error(`Commands: ${Object.keys(COMMANDS).join(", ")}\nRun: tm help`)
    Deno.exit(1)
}
