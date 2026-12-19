// tm-core/types.ts — shared types for CLI (Deno) and plugin adapter (Node)

export type StepStatus = "pending" | "active" | "done" | "skipped"

export type Step = {
  readonly n: number          // 1-based
  readonly title: string
  readonly status: StepStatus
  readonly doneAt?: string    // ISO date
  readonly tokens?: number    // cost tracking: tokens used in this step
  readonly costUsd?: number
}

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
}

export type Index = {
  readonly version: 1
  readonly project: string
  readonly projectRoot: string
  readonly tasks: readonly IndexEntry[]
}

export type Handoff = {
  readonly task: string        // task id
  readonly step: number        // step number this handoff covers
  readonly updated: string     // ISO date
  readonly decisions: readonly string[]
  readonly traps: readonly string[]
  readonly filesTouched: readonly string[]
  readonly nextStepPrompt: string
}

// Path helpers — resolved at runtime, never stored
export type TaskPaths = {
  readonly dir: string         // <root>/.claude/tasks/<slug>/
  readonly taskMd: string      // .../task.md
  readonly handoffMd: string   // .../handoff.md
  readonly contextDir: string  // .../context/
  readonly indexJson: string   // <root>/.claude/tasks/index.json
}
