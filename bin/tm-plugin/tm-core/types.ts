// tm-core/types.ts — shared types for CLI (Deno) and plugin adapter (Node)

import type { StepKind } from "./routing.ts"

// running/review/blocked/failed are set by the coordinator; guided tasks only use the first four
export type StepStatus = "pending" | "active" | "done" | "skipped" | "running" | "review" | "blocked" | "failed"

// How far autonomy may take a task. Nothing ever goes past it.
export type StopLine = "plan" | "local" | "pr" | "merged"
export const STOP_LINES: readonly StopLine[] = ["plan", "local", "pr", "merged"]

// guided: you run tm done; auto-step: a step closes itself on passing evidence;
// auto-task: a coordinator runs the whole graph up to the stop line
export type Autonomy = "guided" | "auto-step" | "auto-task"
export const AUTONOMY_LEVELS: readonly Autonomy[] = ["guided", "auto-step", "auto-task"]

// Who must accept a step before its dependents start
export type Gate = "none" | "review" | "human"

export type Step = {
  readonly n: number          // 1-based
  readonly title: string
  readonly status: StepStatus
  readonly doneAt?: string    // ISO date
  readonly tokens?: number    // cost tracking: tokens used in this step
  readonly costUsd?: number
}

// Rich step detail — stored in step-N.md alongside task.md, optional
export type StepDetail = {
  readonly step: number       // matches Step.n
  readonly task: string       // task id
  readonly title: string      // mirrors Step.title for self-contained reads
  readonly body?: string      // what this step involves / implementation notes
  readonly acceptance: readonly string[]  // [ ] checklist items
  readonly refs: readonly string[]        // URLs, RFC numbers, file paths
  readonly deps?: readonly number[]       // steps that must be done first; absent = the previous step
  readonly owns?: readonly string[]       // paths this step may edit (globs)
  readonly checks?: readonly string[]     // commands that must pass before the step closes
  readonly gate?: Gate
  readonly model?: string
  readonly agent?: string
  readonly kind?: StepKind      // routes the step to a provider; absent = other
  readonly effort?: string
}

// ── Spec ─────────────────────────────────────────────────────────────────────
// Stored at <task-dir>/spec.md. Open questions hold only unanswered items: an answer moves
// into decisions and the remaining questions renumber.

export type SpecStatus = "draft" | "approved"

export type Decision = {
  readonly date: string        // YYYY-MM-DD
  readonly text: string
}

export type Spec = {
  readonly task: string        // task id
  readonly title: string
  readonly status: SpecStatus
  readonly stopLine: StopLine
  readonly autonomy?: Autonomy   // overrides the /tm-config autonomy setting for this task
  readonly approvedHash?: string
  readonly approvedAt?: string
  readonly goal: string
  readonly nonGoals: readonly string[]
  readonly constraints: readonly string[]
  readonly decisions: readonly Decision[]
  readonly acceptance: readonly string[]
  readonly openQuestions: readonly string[]
}

// ── Evidence and events ──────────────────────────────────────────────────────

export type CheckResult = {
  readonly cmd: string
  readonly code: number
  readonly tail: string        // last lines of combined output
}

// Stored at <task-dir>/step-N.evidence.md: what proves a step is done
export type Evidence = {
  readonly task: string
  readonly step: number
  readonly date: string        // ISO timestamp
  readonly passed: boolean     // every check exited 0
  readonly checks: readonly CheckResult[]
  readonly shared?: string      // other tasks' changes were in the checkout while the checks ran
  readonly acceptance: readonly { readonly item: string; readonly proof: string }[]
  readonly unverified: readonly string[]
  readonly sources?: readonly string[]   // files (path, path:line), URLs, artifact links the proofs point at
  readonly notes: string
}

// One line of <task-dir>/events.jsonl. Append-only; task state can be rebuilt from it.
export type TmEvent = {
  readonly ts: string
  readonly task: string
  readonly type:
    | "task.created" | "task.planned" | "step.status" | "spec.approved" | "spec.answered" | "spec.changed" | "evidence"
    | "run.dispatch" | "step.ask" | "step.answer" | "step.fail" | "review.verdict"
    | "pr.opened" | "pr.disposition" | "pr.replied" | "step.commit"
    | "route.fallback" | "orca.sync" | "step.changed"
    | "step.handoff" | "governor.wrapup"
  readonly step?: number
  readonly id?: string          // run.dispatch: worker dispatch id; review.verdict: the head it reviewed; step.commit: the commit
  readonly attempt?: number     // run.dispatch: 1 for the first worker on a step
  readonly from?: StepStatus
  readonly to?: StepStatus
  readonly note?: string
}

// draft: never approved, or answered/edited since; stale: approved, then edited by hand
export type SpecState = "draft" | "approved" | "stale"

export type TaskStatus = "active" | "done" | "paused" | "abandoned"

export type Task = {
  readonly id: string         // e.g. "TM-001"
  readonly slug: string       // e.g. "TM-001-build-tm-plugin"
  readonly title: string
  readonly status: TaskStatus
  readonly project: string    // repo name or "global"
  readonly projectRoot: string // absolute path
  readonly created: string    // ISO date
  readonly activeStep: number  // 1-based, 0 = not started
  readonly steps: readonly Step[]
  readonly ghIssue?: number
  readonly notes: string      // free-form Markdown after the steps list
}

export type IndexEntry = {
  readonly id: string
  readonly slug: string
  readonly title: string
  readonly status: TaskStatus
  readonly activeStep: number
  readonly totalSteps: number
  readonly created: string
  readonly ghIssue?: number
  readonly worktreePath?: string  // absolute path to git worktree for this task
  readonly projectRoot: string    // repo root this task belongs to
  readonly importedFrom?: string  // old task folder tm import copied it from
}

export type Index = {
  readonly version: 1
  readonly last?: number          // highest id number handed out
  readonly project?: string       // only in old per-folder indexes
  readonly projectRoot?: string   // only in old per-folder indexes
  readonly tasks: readonly IndexEntry[]
}

export type Handoff = {
  readonly task: string        // task id
  readonly step: number        // step number this handoff covers
  readonly updated: string     // ISO time with offset; older files hold a date only
  readonly sessionId?: string  // Claude Code session ID that wrote this handoff
  readonly decisions: readonly string[]
  readonly traps: readonly string[]
  readonly filesTouched: readonly string[]
  readonly nextStepPrompt: string
}

// ── Session tracking ──────────────────────────────────────────────────────────

export type SessionRef = {
  readonly sessionId: string   // Claude Code session UUID
  readonly startedAt: string   // ISO timestamp
  readonly projectRoot: string // cwd when session touched this task
  readonly steps: readonly number[]  // which step numbers were active
  readonly note?: string       // "new" | "resume" | "done" | free text
}

// Stored at <task-dir>/sessions.json
export type SessionLog = {
  readonly version: 1
  readonly task: string        // task id
  readonly sessions: readonly SessionRef[]
}

// ── Review comments ──────────────────────────────────────────────────────────

export type ThreadStatus = "open" | "resolved" | "wontfix" | "orphaned"

export type ThreadMessage = {
  readonly role: "user" | "claude"
  readonly ts: string        // "2026-12-17 14:22"
  readonly text: string
}

// Anchor: quote + section. Re-matched on each HTML load via fuzzy text search.
export type ThreadAnchor = {
  readonly quote: string     // exact selected text at time of creation
  readonly section: string   // e.g. "step-6", "desc", "handoff"
  readonly quoteHead: string // first 20 chars — fast pre-filter
}

export type Thread = {
  readonly id: string        // e.g. "t-1734441762843"
  readonly anchor: ThreadAnchor
  readonly status: ThreadStatus
  readonly created: string   // ISO ts
  readonly messages: readonly ThreadMessage[]
}

export type ReviewComments = {
  readonly version: 1
  readonly task: string      // task id
  readonly threads: readonly Thread[]
}

// Path helpers — resolved at runtime, never stored
export type TaskPaths = {
  readonly dir: string         // <home>/.tm/tasks/<slug>/
  readonly taskMd: string      // .../task.md
  readonly handoffMd: string   // .../handoff.md
  readonly contextDir: string  // .../context/
  readonly commentsJson: string // .../comments.json
  readonly specMd: string      // .../spec.md
  readonly eventsJsonl: string // .../events.jsonl
  readonly logMd: string       // .../log.md, one timestamped line per entry
  readonly snapshotJson: string // .../handoff.snapshot.json, the checkout when the handoff was written
  evidenceMd: (n: number) => string    // .../step-N.evidence.md
  stepDetailMd: (n: number) => string  // .../step-N.md
}
