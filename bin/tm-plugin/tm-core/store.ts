// tm-core/store.ts — pure read/write functions, no side effects except the two
// explicit write calls. Deno runtime; imported by CLI directly, by plugin via adapter.

import type { Task, Step, StepStatus, StepDetail, Index, IndexEntry, TaskPaths, Handoff, Thread, ThreadAnchor, ThreadMessage, ThreadStatus, ReviewComments, SessionRef, SessionLog } from "./types.ts"
import { isStepKind } from "./routing.ts"

// ── Path resolution ──────────────────────────────────────────────────────────

// The store is one folder in the home folder. Every path into it is built here, from home.
// A task's projectRoot is where its code lives (checks, git, gh); it never holds task files.

export function storePaths(home: string) {
  const root = `${home}/.tm`
  return {
    root,
    tasks:      `${root}/tasks`,
    indexJson:  `${root}/tasks/index.json`,
    configJson: `${root}/config.json`,
    sessions:   `${root}/sessions`,    // per-session current-task pointers
    current:    `${root}/current`,     // shared .current pointers, one per project
  }
}

export function taskPaths(home: string, slug: string): TaskPaths {
  const dir = `${storePaths(home).tasks}/${slug}`
  return {
    dir,
    taskMd:        `${dir}/task.md`,
    handoffMd:     `${dir}/handoff.md`,
    contextDir:    `${dir}/context`,
    commentsJson:  `${dir}/comments.json`,
    specMd:        `${dir}/spec.md`,
    eventsJsonl:   `${dir}/events.jsonl`,
    evidenceMd:    (n: number) => `${dir}/step-${n}.evidence.md`,
    stepDetailMd:  (n: number) => `${dir}/step-${n}.md`,
  }
}

// The per-folder store tm used before; only tm import and doctor look at it
export const legacyTasksDir = (folder: string) => `${folder}/.claude/tasks`

export const expandHome = (path: string, home: string) => path === "~" || path.startsWith("~/") ? home + path.slice(1) : path

// Folders to search for the project root, nearest first. The home folder is left out unless
// you are in it: a home folder under git would swallow every folder below it.
export function rootCandidates(cwd: string, home: string): string[] {
  const out: string[] = []
  for (let dir = cwd; dir && dir !== "/"; dir = dir.slice(0, dir.lastIndexOf("/"))) {
    if (dir === home && dir !== cwd) break
    out.push(dir)
  }
  return out
}

// The shared .current file of a project. Projects are told apart by a hash of their path.
export function currentFilePath(home: string, projectRoot: string): string {
  let hash = 0x811c9dc5
  for (const c of projectRoot) hash = Math.imul(hash ^ c.codePointAt(0)!, 0x01000193) >>> 0
  const name = projectRoot.slice(projectRoot.lastIndexOf("/") + 1).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40)
  return `${storePaths(home).current}/${name}-${hash.toString(16)}`
}

export function globalCurrentPath(home: string): string {
  return currentFilePath(home, home)
}

// ── task.md parsing ──────────────────────────────────────────────────────────
// Format:
//   ---
//   id: TM-001
//   slug: TM-001-build-tm-plugin
//   title: Build the tm task manager
//   status: active
//   project: dotfiles
//   projectRoot: ~/projects/dotfiles
//   created: 2026-12-17
//   active_step: 1
//   gh_issue:
//   ---
//
//   # TM-001 — <title>
//
//   ## Steps
//   - [x] 1. <done step>
//   - [>] 2. <active step>   (> = active, space = pending, x = done, - = skipped,
//                             ~ = running, ? = review, ! = blocked, F = failed)
//   - [ ] 3. <pending step>
//
//   ## Notes
//   <free-form>

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n/

function parseFrontmatter(raw: string): Record<string, string> {
  const m = raw.match(FRONTMATTER_RE)
  if (!m) return {}
  return Object.fromEntries(
    m[1].split("\n")
      .map(line => line.match(/^(\w+):\s*(.*)$/))
      .filter(Boolean)
      .map(m => [m![1], m![2].trim()])
  )
}

const STEP_RE = /^- \[(.)\] (\d+)\. (.+)$/

const STATUS_MARK: Record<StepStatus, string> = {
  pending: " ", active: ">", done: "x", skipped: "-",
  running: "~", review: "?", blocked: "!", failed: "F",
}
const MARK_STATUS: Record<string, StepStatus> = Object.fromEntries(
  Object.entries(STATUS_MARK).map(([status, mark]) => [mark, status as StepStatus]),
)

function parseSteps(raw: string): Step[] {
  const section = raw.match(/## Steps\n([\s\S]*?)(?=\n## |\n$|$)/)
  if (!section) return []
  return section[1].split("\n")
    .map(line => line.match(STEP_RE))
    .filter(Boolean)
    .map(m => {
      const mark = m![1]
      const status: StepStatus = MARK_STATUS[mark] ?? "pending"
      return { n: parseInt(m![2]), title: m![3], status } satisfies Step
    })
}

function parseNotes(raw: string): string {
  const m = raw.match(/## Notes\n([\s\S]*)$/)
  return m ? m[1].trim() : ""
}

export function parseTask(raw: string): Task | null {
  const fm = parseFrontmatter(raw)
  if (!fm.id) return null
  const steps = parseSteps(raw)
  return {
    id:          fm.id,
    slug:        fm.slug ?? fm.id.toLowerCase(),
    title:       fm.title ?? "",
    status:      (fm.status ?? "active") as Task["status"],
    project:     fm.project ?? "unknown",
    projectRoot: fm.projectRoot ?? fm.project_root ?? "",
    created:     fm.created ?? new Date().toISOString().slice(0, 10),
    activeStep:  parseInt(fm.active_step ?? "1"),
    steps,
    ghIssue:     fm.gh_issue ? parseInt(fm.gh_issue) : undefined,
    notes:       parseNotes(raw),
  }
}

// ── task.md serialisation ────────────────────────────────────────────────────

function stepMark(s: StepStatus): string {
  return STATUS_MARK[s] ?? " "
}

export function serialiseTask(t: Task): string {
  const fm = [
    "---",
    `id: ${t.id}`,
    `slug: ${t.slug}`,
    `title: ${t.title}`,
    `status: ${t.status}`,
    `project: ${t.project}`,
    `projectRoot: ${t.projectRoot}`,
    `created: ${t.created}`,
    `active_step: ${t.activeStep}`,
    `gh_issue: ${t.ghIssue ?? ""}`,
    "---",
  ].join("\n")

  const steps = t.steps
    .map(s => `- [${stepMark(s.status)}] ${s.n}. ${s.title}`)
    .join("\n")

  return `${fm}\n\n# ${t.id} — ${t.title}\n\n## Steps\n${steps}\n\n## Notes\n${t.notes}\n`
}

// ── index.json ───────────────────────────────────────────────────────────────

export function parseIndex(raw: string): Index | null {
  try { return JSON.parse(raw) as Index } catch { return null }
}

export function serialiseIndex(idx: Index): string {
  return JSON.stringify(idx, null, 2) + "\n"
}

export function indexEntryFrom(t: Task, worktreePath?: string): IndexEntry {
  return {
    id:           t.id,
    slug:         t.slug,
    title:        t.title,
    status:       t.status,
    activeStep:   t.activeStep,
    totalSteps:   t.steps.length,
    created:      t.created,
    ghIssue:      t.ghIssue,
    projectRoot:  t.projectRoot,
    ...(worktreePath ? { worktreePath } : {}),
  }
}

export function upsertIndexEntry(idx: Index, entry: IndexEntry): Index {
  const old = idx.tasks.find(e => e.id === entry.id)
  const tasks = idx.tasks.filter(e => e.id !== entry.id)
  // fields the task file does not hold (worktreePath, importedFrom) stay
  return { ...idx, tasks: [...tasks, { ...old, ...entry }] }
}

// ── step mutations (pure — return new Task) ──────────────────────────────────

export function markStepDone(task: Task, stepN: number, now: string): Task {
  const marked = task.steps.map(s =>
    s.n === stepN ? { ...s, status: "done" as StepStatus, doneAt: now } : s
  )
  // keep an existing active step (steps can finish out of order); otherwise promote the next pending
  const current = marked.find(s => s.status === "active")
  const next = current ? undefined : marked.find(s => s.status === "pending")
  const steps = next ? marked.map(s => s.n === next.n ? { ...s, status: "active" as StepStatus } : s) : marked
  const finished = steps.every(s => s.status === "done" || s.status === "skipped")
  return {
    ...task,
    steps,
    activeStep: current?.n ?? next?.n ?? task.activeStep,
    status: finished ? "done" : "active",
  }
}

export function markStepActive(task: Task, stepN: number): Task {
  const steps = task.steps.map(s =>
    s.n === stepN   ? { ...s, status: "active"  as StepStatus }
    : s.status === "active" ? { ...s, status: "pending" as StepStatus }
    : s
  )
  return { ...task, steps, activeStep: stepN }
}

export function addStep(task: Task, title: string): Task {
  const n = task.steps.length + 1
  const step: Step = { n, title, status: "pending" }
  return { ...task, steps: [...task.steps, step] }
}

// Replace the step list with a fresh plan (from /tm-plan). Refused once any step is past
// pending/active, so done or running steps are never renumbered under a worker.
export function replanSteps(task: Task, titles: string[]): { ok: true; task: Task } | { ok: false; error: string } {
  const clean = titles.map(t => t.trim()).filter(Boolean)
  if (!clean.length) return { ok: false, error: "the plan has no steps" }
  const moved = task.steps.find(s => s.status !== "pending" && s.status !== "active")
  if (moved) {
    return { ok: false, error: `step ${moved.n} is ${moved.status}; change single steps with tm step <n> --from-stdin instead` }
  }
  const steps: Step[] = clean.map((title, i) => ({ n: i + 1, title, status: i === 0 ? "active" : "pending" }))
  return { ok: true, task: { ...task, steps, activeStep: 1, status: "active" } }
}

// ── handoff.md parsing / serialisation ───────────────────────────────────────

export function serialiseHandoff(h: Handoff): string {
  const decisions = h.decisions.map(d => `- ${d}`).join("\n")
  const traps     = h.traps.map(t => `- ${t}`).join("\n")
  const files     = h.filesTouched.map(f => `- ${f}`).join("\n")
  return [
    "---",
    `task: ${h.task}`,
    `step: ${h.step}`,
    `updated: ${h.updated}`,
    ...(h.sessionId ? [`sessionId: ${h.sessionId}`] : []),
    "---",
    "",
    `# Handoff — ${h.task}, entering Step ${h.step + 1}`,
    "",
    "## Decisions made",
    decisions || "_none recorded_",
    "",
    "## Traps to avoid",
    traps || "_none recorded_",
    "",
    "## Files touched",
    files || "_none_",
    "",
    "## Next step — paste to resume",
    "```",
    h.nextStepPrompt,
    "```",
    "",
  ].join("\n")
}

export function parseHandoff(raw: string): Handoff | null {
  const fm = parseFrontmatter(raw)
  if (!fm.task) return null

  const section = (heading: string) => {
    const m = raw.match(new RegExp(`## ${heading}\\n([\\s\\S]*?)(?=\\n## |\\n\`\`\`|$)`))
    if (!m) return []
    return m[1].split("\n").filter(l => l.startsWith("- ")).map(l => l.slice(2).trim())
  }

  const promptM = raw.match(/```\n([\s\S]*?)\n```/)

  return {
    task:           fm.task,
    step:           parseInt(fm.step ?? "0"),
    updated:        fm.updated ?? "",
    ...(fm.sessionId ? { sessionId: fm.sessionId } : {}),
    decisions:      section("Decisions made"),
    traps:          section("Traps to avoid"),
    filesTouched:   section("Files touched"),
    nextStepPrompt: promptM ? promptM[1].trim() : "",
  }
}

// ── step-N.md parse / serialise ──────────────────────────────────────────────
// Format:
//   ---
//   step: 2
//   task: TM-001
//   ---
//
//   ## <title>
//
//   <body prose — optional>
//
//   ## Acceptance
//   - [ ] criterion one
//   - [ ] criterion two
//
//   ## Refs
//   - https://...
//   - RFC 7519

export function serialiseStepDetail(d: StepDetail): string {
  const lines: string[] = [
    "---",
    `step: ${d.step}`,
    `task: ${d.task}`,
    ...(d.deps ? [`deps: ${d.deps.join(", ")}`] : []),
    ...(d.gate ? [`gate: ${d.gate}`] : []),
    ...(d.model ? [`model: ${d.model}`] : []),
    ...(d.agent ? [`agent: ${d.agent}`] : []),
    ...(d.kind ? [`kind: ${d.kind}`] : []),
    ...(d.effort ? [`effort: ${d.effort}`] : []),
    "---",
    "",
    `## ${d.title}`,
  ]
  if (d.body) {
    lines.push("", d.body)
  }
  if (d.acceptance.length) {
    lines.push("", "## Acceptance")
    for (const a of d.acceptance) lines.push(`- [ ] ${a.replace(/^-?\s*\[.?\]\s*/, "")}`)
  }
  if (d.refs.length) {
    lines.push("", "## Refs")
    for (const r of d.refs) lines.push(`- ${r}`)
  }
  if (d.owns?.length) {
    lines.push("", "## Owns")
    for (const o of d.owns) lines.push(`- ${o}`)
  }
  if (d.checks?.length) {
    lines.push("", "## Checks")
    for (const c of d.checks) lines.push(`- \`${c}\``)
  }
  lines.push("")
  return lines.join("\n")
}

export function parseStepDetail(raw: string, fallbackTask = ""): StepDetail | null {
  const fm = parseFrontmatter(raw)
  const stepN = parseInt(fm.step ?? "0")
  if (!stepN) return null

  const titleM = raw.match(/^## (.+)$/m)
  const title = titleM ? titleM[1].trim() : ""

  // body: text between the ## title and the next ## heading (or end)
  const afterTitle = raw.replace(FRONTMATTER_RE, "").replace(/^[\s\S]*?^## .+$/m, "")
  const body = afterTitle.split(/^## /m)[0].trim()

  const acceptanceM = raw.match(/## Acceptance\n([\s\S]*?)(?=\n## |$)/)
  const acceptance = acceptanceM
    ? acceptanceM[1].split("\n").filter(l => /^- /.test(l)).map(l => l.replace(/^- \[.?\] /, "").trim())
    : []

  const listOf = (name: string) => {
    const m = raw.match(new RegExp(`## ${name}\\n([\\s\\S]*?)(?=\\n## |$)`))
    return m ? m[1].split("\n").filter(l => /^- /.test(l)).map(l => l.slice(2).trim()) : []
  }
  const refs = listOf("Refs")
  const owns = listOf("Owns")
  const checks = listOf("Checks").map(c => c.replace(/^`(.*)`$/, "$1"))
  const deps = fm.deps === undefined ? undefined
    : fm.deps.split(",").map(x => parseInt(x.trim())).filter(n => n > 0)
  const gate = fm.gate === "none" || fm.gate === "review" || fm.gate === "human" ? fm.gate : undefined

  return {
    step: stepN,
    task: fm.task ?? fallbackTask,
    title,
    ...(body ? { body } : {}),
    acceptance,
    refs,
    ...(deps ? { deps } : {}),
    ...(owns.length ? { owns } : {}),
    ...(checks.length ? { checks } : {}),
    ...(gate ? { gate } : {}),
    ...(fm.model ? { model: fm.model } : {}),
    ...(fm.agent ? { agent: fm.agent } : {}),
    ...(isStepKind(fm.kind) ? { kind: fm.kind } : {}),
    ...(fm.effort ? { effort: fm.effort } : {}),
  }
}

// ── next ID generator ─────────────────────────────────────────────────────────

export function nextTaskId(idx: Index): string {
  const nums = idx.tasks
    .map(e => parseInt(e.id.replace(/^TM-/, "")))
    .filter(n => !isNaN(n))
  const max = Math.max(idx.last ?? 0, ...nums)
  return `TM-${String(max + 1).padStart(3, "0")}`
}

export function makeSlug(id: string, title: string): string {
  const safe = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)
  return `${id}-${safe}`
}

// ── comments.json — review threads ───────────────────────────────────────────

export function parseComments(raw: string): ReviewComments | null {
  try { return JSON.parse(raw) as ReviewComments } catch { return null }
}

export function serialiseComments(c: ReviewComments): string {
  return JSON.stringify(c, null, 2) + "\n"
}

export function emptyComments(taskId: string): ReviewComments {
  return { version: 1, task: taskId, threads: [] }
}

export function makeThreadId(): string {
  return `t-${crypto.randomUUID()}`
}

export function makeAnchor(quote: string, section: string): ThreadAnchor {
  return { quote, section, quoteHead: quote.slice(0, 20) }
}

export function addThread(
  comments: ReviewComments,
  anchor: ThreadAnchor,
  firstMessage: ThreadMessage,
): ReviewComments {
  const thread: Thread = {
    id:       makeThreadId(),
    anchor,
    status:   "open",
    created:  firstMessage.ts,
    messages: [firstMessage],
  }
  return { ...comments, threads: [...comments.threads, thread] }
}

export function replyToThread(
  comments: ReviewComments,
  threadId: string,
  msg: ThreadMessage,
): ReviewComments {
  return {
    ...comments,
    threads: comments.threads.map(t =>
      t.id === threadId ? { ...t, messages: [...t.messages, msg] } : t
    ),
  }
}

export function setThreadStatus(
  comments: ReviewComments,
  threadId: string,
  status: ThreadStatus,
): ReviewComments {
  return {
    ...comments,
    threads: comments.threads.map(t =>
      t.id === threadId ? { ...t, status } : t
    ),
  }
}

// ── anchor matching (Option A: quote + section, fuzzy) ───────────────────────
// Used by both the CLI (for tm review output) and embedded in review.html JS.
// The JS version in the HTML is a self-contained port of matchAnchor().

export type MatchResult =
  | { found: true;  score: number; text: string }  // score 0–1, 1 = exact
  | { found: false }

// Levenshtein distance — bounded at maxDist for speed
function levenshtein(a: string, b: string, maxDist = 30): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1
  const m = a.length, n = b.length
  const dp = Array.from({ length: m + 1 }, (_, i) => i)
  for (let j = 1; j <= n; j++) {
    let prev = dp[0]
    dp[0] = j
    for (let i = 1; i <= m; i++) {
      const temp = dp[i]
      dp[i] = a[i-1] === b[j-1] ? prev : 1 + Math.min(prev, dp[i], dp[i-1])
      prev = temp
    }
  }
  return dp[m]
}

// Normalise text for matching: collapse whitespace, lowercase
export function normaliseText(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase()
}

// Find all substrings of `haystack` that are approximately equal to `needle`.
// Returns the best match (lowest edit distance) among all windows.
function findApproxSubstring(needle: string, haystack: string): { dist: number; matched: string } {
  const nNorm = normaliseText(needle)
  const hNorm = normaliseText(haystack)
  if (hNorm.includes(nNorm)) return { dist: 0, matched: needle }

  // Slide a window of needle.length ± 20% over haystack
  const wMin = Math.max(1, Math.floor(nNorm.length * 0.8))
  const wMax = Math.ceil(nNorm.length * 1.2)
  let best = { dist: Infinity, matched: "" }

  // Work on words to avoid O(n²) char-level sliding
  const words = hNorm.split(" ")
  const needleWords = nNorm.split(" ")
  for (let i = 0; i < words.length; i++) {
    let window = ""
    for (let j = i; j < words.length; j++) {
      window = window ? window + " " + words[j] : words[j]
      if (window.length < wMin) continue
      if (window.length > wMax) break
      const dist = levenshtein(nNorm, window, Math.ceil(nNorm.length * 0.3))
      if (dist < best.dist) best = { dist, matched: window }
    }
  }
  return best
}

export function matchAnchor(anchor: ThreadAnchor, sectionText: string): MatchResult {
  // Fast pre-filter: quoteHead must appear (normalised) somewhere in section
  const normSection = normaliseText(sectionText)
  const normHead    = normaliseText(anchor.quoteHead)
  if (!normSection.includes(normHead.slice(0, 10))) return { found: false }

  const { dist, matched } = findApproxSubstring(anchor.quote, sectionText)
  const maxAllowedDist = Math.ceil(anchor.quote.length * 0.25) // 25% edit tolerance
  if (dist > maxAllowedDist) return { found: false }

  const score = 1 - dist / Math.max(anchor.quote.length, 1)
  return { found: true, score, text: matched }
}

// Mark threads as orphaned when their anchor no longer matches any section text
export function reconcileThreads(
  comments: ReviewComments,
  sectionTexts: Record<string, string>,  // { "step-6": "plain text of step 6 section" }
): ReviewComments {
  const threads = comments.threads.map(t => {
    if (t.status === "resolved" || t.status === "wontfix") return t
    const sectionText = sectionTexts[t.anchor.section] ?? ""
    const result = matchAnchor(t.anchor, sectionText)
    if (!result.found && t.status !== "orphaned") return { ...t, status: "orphaned" as ThreadStatus }
    if (result.found  && t.status === "orphaned") return { ...t, status: "open"    as ThreadStatus }
    return t
  })
  return { ...comments, threads }
}

// ── Session log (sessions.json) ───────────────────────────────────────────────

export function sessionLogPath(taskDir: string): string {
  return `${taskDir}/sessions.json`
}

export function parseSessionLog(raw: string): SessionLog | null {
  try {
    const obj = JSON.parse(raw)
    if (obj.version !== 1 || !obj.task || !Array.isArray(obj.sessions)) return null
    return obj as SessionLog
  } catch { return null }
}

export function serialiseSessionLog(log: SessionLog): string {
  return JSON.stringify(log, null, 2) + "\n"
}

export function appendSession(log: SessionLog | null, taskId: string, ref: SessionRef): SessionLog {
  const existing = log ?? { version: 1, task: taskId, sessions: [] }
  // avoid duplicate: if same sessionId already recorded, merge steps
  const idx = existing.sessions.findIndex(s => s.sessionId === ref.sessionId)
  if (idx !== -1) {
    const prev = existing.sessions[idx]
    const mergedSteps = [...new Set([...prev.steps, ...ref.steps])].sort((a, b) => a - b)
    const sessions = [
      ...existing.sessions.slice(0, idx),
      { ...prev, steps: mergedSteps, note: ref.note ?? prev.note },
      ...existing.sessions.slice(idx + 1),
    ]
    return { ...existing, sessions }
  }
  return { ...existing, sessions: [...existing.sessions, ref] }
}
