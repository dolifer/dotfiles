// tm-core/resume.ts — what a fresh session needs: the time the handoff was written, log.md, and the
// text of tm resume. Pure; the CLI reads the store and runs git.

import { closeFence, hasContent, maskSecrets, printedHandoff } from "./handoff.ts"
import { isoLocal } from "./store.ts"
import type { Spec, StepDetail, Task, TmEvent } from "./types.ts"

// ── log.md ───────────────────────────────────────────────────────────────────

export const logEntry = (text: string, at = isoLocal()) => `- ${at} ${text.replace(/\s+/g, " ").trim()}\n`

// Imported logs hold "YYYY-MM-DD HH:MM" in local time
export function parseLog(raw: string): { at: number; line: string }[] {
  return raw.split("\n").flatMap(line => {
    const m = /^- (\d{4}-\d\d-\d\d(?:T[\d:.]+(?:Z|[+-]\d\d:\d\d)?| \d\d:\d\d)) /.exec(line)
    const at = m ? Date.parse(m[1].replace(" ", "T")) : NaN
    return Number.isNaN(at) ? [] : [{ at, line: line.slice(2) }]
  })
}

// ── When the handoff was written ─────────────────────────────────────────────

// Everything after this time is news. Null: there is no handoff. Where the file does not say exactly,
// the answer errs early, so at worst too much is reported. Used when no snapshot belongs to the handoff.
export function handoffTime(raw: string | null, mtimeMs: number | undefined, now = Date.now()): number | null {
  if (!raw || !hasContent(raw)) return null
  const at = writtenAt(raw, mtimeMs)
  return at > now ? 0 : at   // a time to come is no time: unknown
}

function writtenAt(raw: string, mtimeMs: number | undefined): number {
  const fm = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] ?? ""
  const updated = /^updated:[ \t]*(.*?)\s*$/m.exec(fm)?.[1]
  const stale = /^stale:/m.test(fm)   // marking it stale rewrote the file, so its time says nothing
  if (!updated) return stale ? 0 : mtimeMs ?? 0
  const day = /^(\d{4}-\d\d-\d\d)$/.exec(updated)?.[1]
  // a file older than the time in it: that time is wrong, such as local time written with Z
  if (!day) {
    const at = Date.parse(updated) || 0
    return mtimeMs === undefined || at <= mtimeMs ? at : stale ? 0 : mtimeMs
  }
  // a date only (older tm, UTC or typed by hand): the file's time if it is from that day, else the day's start
  const starts = [Date.parse(`${day}T00:00:00Z`), Date.parse(`${day}T00:00:00`)]
  if (starts.some(Number.isNaN)) return 0
  const from = Math.min(...starts), to = Math.max(...starts) + 24 * 3600 * 1000
  return !stale && mtimeMs !== undefined && mtimeMs >= from && mtimeMs < to ? mtimeMs : from
}

// ── tm resume ────────────────────────────────────────────────────────────────

const MAX = 10          // entries of a list
const STEPS_MAX = 20
const WIDTH = 200

const clip = (s: string) => s.length > WIDTH ? `${s.slice(0, WIDTH)}…` : s

// The first (or latest) max entries, and how many are left out. Masked first: a cut could hide what makes
// a secret look like one.
export function capped(entries: readonly string[], max = MAX, keep: "first" | "last" = "first"): string[] {
  const items = entries.length ? maskSecrets(entries.join("\n")).split("\n") : []
  const left = items.length - max
  const shown = (keep === "first" ? items.slice(0, max) : items.slice(-max)).map(clip)
  const lines = shown.length ? closeFence(shown.join("\n")).split("\n") : []
  if (left <= 0) return lines
  return keep === "first" ? [...lines, `… ${left} more left out`] : [`… ${left} earlier left out`, ...lines]
}

const textLines = (s: string) => s.split("\n").filter(l => l.trim())
const block = (title: string, lines: readonly string[]) => lines.length ? ["", title, ...lines] : []
const bulletsOf = (items: readonly string[], keep: "first" | "last" = "first") =>
  capped(items.map(i => `- ${i}`), MAX, keep)

const isOpen = (s: { status: string }) => s.status !== "done" && s.status !== "skipped"
export const openSteps = (task: Task) => task.steps.filter(isOpen).map(s => `${s.n}. ${s.title} (${s.status})`)

function stepList(task: Task): string[] {
  const all = task.steps
  const shown = all.length > STEPS_MAX ? all.filter(isOpen) : all
  const lines = capped(shown.map(s => `${s.n}. [${s.status}] ${s.title}`), STEPS_MAX)
  return shown.length < all.length ? [...lines, `… ${all.length - shown.length} closed steps left out`] : lines
}

export function eventText(e: TmEvent): string {
  const what = e.type === "step.status" ? `step ${e.step}: ${e.from} -> ${e.to}` : `${e.type}${e.step ? ` step ${e.step}` : ""}`
  return `${isoLocal(new Date(e.ts)).slice(0, 16).replace("T", " ")} ${what}${e.note ? ` (${e.note.replace(/\s+/g, " ")})` : ""}`
}

export type Since = {
  readonly at: number | null           // the handoff's time
  readonly logged: readonly string[]
  readonly events: readonly string[]
  readonly commits: readonly string[]  // this task's, from its step.commit events
  readonly others: readonly string[]   // other commits in the checkout, possibly not this task's
  readonly moved: string               // HEAD or its branch is elsewhere: from what to what
  readonly dirty: readonly string[]    // uncommitted files, other tasks' marked, news first
  readonly gone: readonly string[]     // changed at the handoff, not any more, and not committed
  readonly push: string
  readonly changed: boolean            // something here is newer than the handoff
}

const isCurrent = (s: Since) => s.at !== null && !s.changed

function sinceLines(task: Task, s: Since): string[] {
  const files = s.dirty.length ? bulletsOf(s.dirty) : []
  const moved = s.moved ? ["", s.moved] : []
  if (isCurrent(s)) {
    return ["Handoff is current.", ...moved, ...block(`Uncommitted (${s.dirty.length}):`, files), s.push]
  }
  const action = task.status === "done" ? [] : [
    "",
    `ACTION: before other work, rewrite the handoff from this digest and save it: tm checkpoint ${task.id} --handoff-stdin "<what changed>"`,
    "with the new handoff on stdin (## Decisions made, ## Traps to avoid, ## Files touched, ## Next step).",
  ]
  return [
    `# Since the handoff (${s.at === null ? "there is none yet: since the task started" : s.at ? isoLocal(new Date(s.at)) : "its time is unknown"})`,
    ...block("Log:", capped(s.logged, MAX, "last")),
    ...block("Events:", capped(s.events, MAX, "last")),
    ...block("This task's commits:", capped(s.commits, MAX, "last")),
    ...block("Other commits in the checkout (possibly not this task's):", capped(s.others)),
    ...moved,
    ...block(`Uncommitted (${s.dirty.length}):`, files),
    ...block("No longer changed (reverted, moved or deleted):", bulletsOf(s.gone)),
    ...block("Steps still open:", capped(openSteps(task))),
    "",
    s.push,
    ...action,
  ]
}

export function renderResume(r: {
  readonly task: Task
  readonly status: string              // what resume did about this session
  readonly checkout: string
  readonly spec: Spec | null
  readonly detail: StepDetail | null
  readonly stepFile: string | null
  readonly handoff: string | null
  readonly handoffPath: string
  readonly log: readonly string[]
  readonly since: Since
  readonly warnings: readonly string[]
}): string {
  const { task, spec, detail } = r
  const step = task.steps.find(s => s.n === task.activeStep)
  const notes = textLines(r.stepFile?.split(/^## Notes$/m)[1] ?? "")
  // the first three lines have fixed places: /tm-resume reads them, whatever the text below holds
  return maskSecrets([
    `# Task ${task.id} — ${task.title}  [${task.status}]`,
    r.status,
    `Handoff state: ${isCurrent(r.since) ? "current" : "behind"}`,
    `Checkout: ${r.checkout}`,
    ...block("## Goal", capped(textLines(spec?.goal || task.notes))),
    ...block("## Decisions", bulletsOf((spec?.decisions ?? []).map(d => `${d.date ? `${d.date}: ` : ""}${d.text}`), "last")),
    ...block("## Constraints", bulletsOf(spec?.constraints ?? [])),
    ...block("## Open questions", bulletsOf(spec?.openQuestions ?? [])),
    ...block(`## Steps (${task.steps.length - openSteps(task).length}/${task.steps.length} closed)`, stepList(task)),
    ...(step && isOpen(step) ? [
      "", `## Step ${step.n}: ${step.title}`,
      ...capped(textLines(detail?.body ?? ""), 15),
      ...block("Acceptance:", bulletsOf(detail?.acceptance ?? [])),
      ...block("Owns:", bulletsOf(detail?.owns ?? [])),
      ...block("Checks:", bulletsOf(detail?.checks ?? [])),
      ...block("Notes:", capped(notes, 5, "last")),
    ] : []),
    "",
    "# Handoff (handoff.md)",
    r.handoff?.trim() ? printedHandoff(r.handoff, r.handoffPath) : "(none)",
    ...block("# Last log lines", capped(r.log, 5, "last")),
    "",
    ...sinceLines(task, r.since),
    ...block("", r.warnings),
  ].join("\n"))
}
