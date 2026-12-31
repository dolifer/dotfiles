// tm-core/cli-help.ts — help for the `tm` CLI (help.ts is the text of the /tm slash command)

// command → [arguments, what it does]. cli-help.test.ts checks this matches the switch in bin/tm.ts.
export const COMMANDS: Readonly<Record<string, readonly [string, string]>> = {
  list:       ["[--json] [--status=<s>] [--query=<q>]", "all tasks with progress (default command)"],
  new:        ['"<title>" [--body <text>] [--gh <n>] | --from-stdin', "create a task (steps optional: plan them with tm plan)"],
  status:     ["", "active task, step and spec"],
  stats:      ["[<task-id>] [--json]", "progress, time and retries per step"],
  report:     ["[<task-id>] [--json]", "completion report: steps, audit findings and tokens of every recorded session"],
  next:       ["[<task-id>] [--json]", "steps that can start now, and why the rest wait"],
  run:        ["[<task-id>] [--json] [--max <n>] [--retry <n>] [--redispatch <n>] [--via orca [--once] [--timeout <min>]]", "coordinator's next move"],
  brief:      ["[<n>]", "brief for the worker on step n"],
  sync:       ["[<task-id>]", "mirror the task into Orca (run, one task per step) and read its status back; needs Orca"],
  ask:        ["<n> <question> | <n> --answer <text>", "ask or answer a step question"],
  fail:       ["<n> <reason>", "mark a step failed"],
  reviewer:   ["brief [--base <ref>] | verdict [<file>|-]", "review gate before the first push"],
  pr:         ["open [--draft] [--title <t>] [--base <b>] | status [--json] | dispose <id> fix|decline|issue <text> | push", "open and tend the PR"],
  done:       ["[<n>] [--evidence <file|->]", "close a step"],
  accept:     ["[<n>]", "accept a step waiting in review"],
  show:       ["[<task-id>]", "task with all steps"],
  step:       ["[<task-id>] <n> [--from-stdin]", "show or write one step's detail (kind, agent, model, effort)"],
  plan:       ["[<task-id>] [notes] | [<task-id>] --from-stdin", "print the planning brief, or save the step list"],
  spec:       ["[<task-id>] [show|approve|goal <text>|answer <n> <text>|ask <text>|stop <line>|autonomy <level>]", "read or change the spec"],
  handoff:    ["[--from-stdin [--as-of <iso>]] | <n> --from-stdin", "write the handoff doc for the current step; <n>: a worker's note for its replacement"],
  checkpoint: ['[<task-id>] "<line>" [--handoff-stdin [--as-of <iso>]]', "add a line to log.md and, from stdin, save the new handoff (--as-of: when it began to be written)"],
  resume:     ["[<task-id>]", "everything a fresh session needs, and what changed since the handoff (attaches the session)"],
  hook:       ["<claude|codex|copilot> | install [<provider>...]", "run after each tool call (tells an over-limit worker, or a Codex or Copilot main session, to hand off); install adds it to the hook files, or updates it there, and trusts it in Codex"],
  config:     ["[<key> <value>]", "show or set settings (providers, routing <kind> <agent> <model> [effort])"],
  governor:   ["[on|off|status]", "stop a session with a task at its context limits, hand off and go on (limits: tm config softAt, hardAt, softTokens, hardTokens)"],
  doctor:     ["[--json] [--provider <agent>]", "read-only check that tm and its provider routing can run here (exit 1 on a FAIL)"],
  audit:      ["[--session <id>]", "wasteful tool calls in this session"],
  cost:       ["[--session <id>]", "context tokens used by this session"],
  switch:     ["<task-id>", "pause the active task and activate another"],
  attach:     ["<task-id>", "make a task this session's current one"],
  worktree:   ["<task-id>", "create a git worktree for a task: its checks and commits run there"],
  context:    ['"<note>"', "add a note to the task's context"],
  note:       ['"<note>"', "add a note to the active step"],
  search:     ["<query>", "find tasks by id, title or step text"],
  export:     ["[<task-id>]", "export a task to HTML"],
  review:     ["[<task-id>] [--write]", "answer open review comments"],
  import:     ["[<folder>] [--dry-run]", "copy tasks from an old per-folder task folder into the store"],
  serve:      ["", "local dashboard on port 7373"],
  token:      ["", "print the serve token"],
  learn:      ["<task-id> [offer <file|-> | accept|reject <cause> <target> <change>]", "proposed fixes for a finished task: what was rejected, what to ask, record a decision"],
  analyse:    ["[<task-id>]", "session efficiency report (also: analyze)"],
  version:    ["", "version of this tm, from git (also: --version, -v)"],
  update:     ["", "get the newest dotfiles, rebuild tm and refresh the Claude, Codex and Copilot parts"],
  completion: ["zsh|bash|fish", "shell completion script"],
  help:       ["[<command>]", "this help (also: --help, -h, -?, '/?')"],
}

const ALIASES: Readonly<Record<string, string>> = { analyze: "analyse" }
const HELP_FLAGS = new Set(["--help", "-h", "-help", "-?", "/?", "/help"])

function lookup(name: string): string | undefined {
  const key = ALIASES[name] ?? name
  return Object.hasOwn(COMMANDS, key) ? key : undefined
}

function commandHelp(name: string): string {
  const [args, what] = COMMANDS[name]
  return `Usage: tm ${name}${args ? ` ${args}` : ""}\n  ${what}`
}

function overview(): string {
  const rows = Object.entries(COMMANDS).map(([name, [, what]]) => `  ${name.padEnd(12)}${what}`)
  return ["tm — task manager", "Usage: tm <command> [args]   (tm help <command> for its arguments)", "", ...rows, "",
    "Which task: each Claude or Codex session holds its own (new, attach, switch, worktree). --task <id>",
    "names one for a single command. Without a session nothing is assumed: pick from the list, pass --task,",
    "or run tm inside a tm worktree that only one open task uses."].join("\n")
}

// The help to print for these CLI args, or null when they ask for no help.
// A help flag anywhere after a command wins, so `tm done --help` never closes a step.
// The bare word "help" counts only first: `tm note help` is a note.
export function cliHelp(argv: readonly string[]): string | null {
  const [cmd, ...rest] = argv
  if (cmd === undefined) return null
  if (cmd === "help" || HELP_FLAGS.has(cmd)) {
    const topic = rest.map(lookup).find(t => t !== undefined)
    return topic ? commandHelp(topic) : overview()
  }
  const name = lookup(cmd)
  return name && rest.some(a => HELP_FLAGS.has(a)) ? commandHelp(name) : null
}
