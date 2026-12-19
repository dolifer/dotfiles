// tm-core/store.ts — pure read/write functions, no side effects except the two
// explicit write calls. Deno runtime; imported by CLI directly, by plugin via adapter.

import type { Task, Step, StepStatus, Index, IndexEntry, TaskPaths, Handoff } from "./types.ts"

// ── Path resolution ──────────────────────────────────────────────────────────

export function taskPaths(projectRoot: string, slug: string): TaskPaths {
  const dir = `${projectRoot}/.claude/tasks/${slug}`
  return {
    dir,
    taskMd:     `${dir}/task.md`,
    handoffMd:  `${dir}/handoff.md`,
    contextDir: `${dir}/context`,
    indexJson:  `${projectRoot}/.claude/tasks/index.json`,
  }
}

export function globalIndexPath(home: string): string {
  return `${home}/.claude/tasks/index.json`
}

export function currentFilePath(root: string): string {
  return `${root}/.claude/tasks/.current`
}

export function globalCurrentPath(home: string): string {
  return `${home}/.claude/tasks/.current`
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
//   - [>] 2. <active step>   (> = active, space = pending, x = done, - = skipped)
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

function parseSteps(raw: string): Step[] {
  const section = raw.match(/## Steps\n([\s\S]*?)(?=\n## |\n$|$)/)
  if (!section) return []
  return section[1].split("\n")
    .map(line => line.match(STEP_RE))
    .filter(Boolean)
    .map(m => {
      const mark = m![1]
      const status: StepStatus =
        mark === "x" ? "done"
        : mark === ">" ? "active"
        : mark === "-" ? "skipped"
        : "pending"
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
  return s === "done" ? "x" : s === "active" ? ">" : s === "skipped" ? "-" : " "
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
    worktreePath,
  }
}

export function upsertIndexEntry(idx: Index, entry: IndexEntry): Index {
  const tasks = idx.tasks.filter(e => e.id !== entry.id)
  return { ...idx, tasks: [...tasks, entry] }
}

// ── step mutations (pure — return new Task) ──────────────────────────────────

export function markStepDone(task: Task, stepN: number, now: string): Task {
  const steps = task.steps.map(s =>
    s.n === stepN ? { ...s, status: "done" as StepStatus, doneAt: now } : s
  )
  const next = steps.find(s => s.status === "pending")
  return {
    ...task,
    steps,
    activeStep: next?.n ?? task.activeStep,
    status: next ? "active" : "done",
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
    decisions:      section("Decisions made"),
    traps:          section("Traps to avoid"),
    filesTouched:   section("Files touched"),
    nextStepPrompt: promptM ? promptM[1].trim() : "",
  }
}

// ── next ID generator ─────────────────────────────────────────────────────────

export function nextTaskId(idx: Index): string {
  const nums = idx.tasks
    .map(e => parseInt(e.id.replace(/^TM-/, "")))
    .filter(n => !isNaN(n))
  const max = nums.length ? Math.max(...nums) : 0
  return `TM-${String(max + 1).padStart(3, "0")}`
}

export function makeSlug(id: string, title: string): string {
  const safe = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)
  return `${id}-${safe}`
}
