// tm-core/help.ts — the /tm help text. help.test.ts checks it lists every registered command.

export type HelpContext = {
  readonly taskId?: string
  readonly taskTitle?: string
  readonly steps?: number          // steps the active task has
  readonly specStatus?: string     // e.g. "draft" | "approved"
}

const START = `Start a task
  1. /tm-new <title>              create it (empty draft spec)
  2. /tm-plan [notes]             Claude proposes steps, deps, owned files, checks,
                                  gates, a kind per step (plan, review, security,
                                  infra, implement, test, docs, search, other) with
                                  its provider and model, and open questions; reply
                                  "approve" and it saves them (tm plan --from-stdin)
  3. /tm-spec                     read the spec
     /tm-spec goal <text>         set the goal, if the plan didn't
     /tm-spec answer <n> <text>   answer each open question
     /tm-spec approve             lock it (needs a goal and no open questions)
  4. Work the steps, either way:
     /tm-next, then /tm-done      you drive, one step at a time (guided)
     /tm-spec autonomy auto-task, then /tm-run
                                  parallel workers run it up to the stop line`

const WORK = `While working
  /tm-status                      active task, step, spec, context %
  /tm-next                        steps ready now, and why others wait
  /tm-done                        close the step + handoff (guided; auto modes: tm done --evidence)
  /tm-note <text>                 add a note to the active step
  /tm-handoff                     write the handoff doc now
  /tm-checkpoint <line>           log one line and save a new handoff
  /tm-learn <id>                  finished task: propose fixes, apply the ones you approve
  /tm-resume <id>                 in a fresh session: attach and load the task`

const SPEC = `Spec
  /tm-spec ask <text>             add an open question
  /tm-spec stop plan|local|pr|merged
                                  how far autonomy may go (default pr)
  /tm-spec autonomy <level>       guided | auto-step | auto-task | default`

const TASKS = `Tasks
  /tm-list                        all tasks with progress
  /tm-attach <id>                 work on a task from another session or repo
  /tm-switch <id>                 save the handoff, clear, resume another task here
  /clear                          new conversation, no task (it stays open)
  Each session holds its own task; finishing a task releases it everywhere.
  Tasks in one checkout wait for each other's owned paths; tm worktree <id>
  gives a task its own.
  In a terminal: tm <command> --task <id>`

const MORE = `More
  /tm-config [key] [value]        settings (autonomy, adhdMode, workRules, ...)
  /tm-config providers <list>     agents steps may run on (default claude,codex,copilot)
  /tm-config routing <kind> <agent> <model> [effort]
                                  which agent and model a kind of step uses
  /tm-governor on|off|status      full context: hand off, clear, continue the task
  /tm-doctor                      check tm, Orca and the providers it routes to
  tm sync                         mirror the task into Orca (CLI; needs Orca)
  /tm-audit                       session efficiency report
  /tm-cost                        token usage`

function now(ctx: HelpContext): string {
  if (!ctx.taskId) return "No active task. Start with /tm-new <title>, or /tm-list and /tm-attach <id>."
  const head = `Active: ${ctx.taskId}${ctx.taskTitle ? ` ${ctx.taskTitle}` : ""}`
  if (!ctx.steps) return `${head}\nNext: /tm-plan to propose the steps.`
  if (ctx.specStatus && ctx.specStatus !== "approved") return `${head}\nNext: /tm-spec, then /tm-spec approve.`
  return `${head}\nNext: /tm-next to see what can start.`
}

export function helpText(ctx: HelpContext = {}): string {
  return ["tm — task manager", now(ctx), START, WORK, SPEC, TASKS, MORE].join("\n\n")
}
