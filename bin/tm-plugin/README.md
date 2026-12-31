# tm — Task Manager for Claude Code, Codex and GitHub Copilot

Step-by-step task tracking with handoffs, session health monitoring, and ADHD-optimized responses.

## Codex

From the dotfiles checkout, run `bash scripts/tm-plugin.sh --codex-only` with Deno installed. This builds `~/.local/bin/tm` and links the two [Codex skills](https://developers.openai.com/codex/skills/) under `~/.agents/skills`. Keep the checkout in place and `~/.local/bin` on PATH. The normal installer includes these links when it finds `codex`. Existing unrelated skills are preserved.

In a new Codex thread, select the skill from the `$` picker. Codex CLI 0.179.0 shows these links with the plugin prefix.

- `$tm:tm status` shows the current task. Try `$tm:tm plan TM-007` to propose steps.
- `$tm:tm-run TM-007` coordinates an approved auto-task. Codex uses `tm run TM-007 --json --max 1` because parallel completions can overwrite each other. Without a worker it can execute one brief inline. Independent review still requires a separate reviewer.

Claude Code and Codex use the same CLI, configuration and `~/.tm` store. Codex uses `codex-<CODEX_THREAD_ID>` for its session pointer, falling back to `CODEX_SESSION_ID`. Claude session IDs take precedence. The rest of this guide describes the Claude UI. Its slash commands, pane and transcript reports stay in Claude Code; the [context governor](#context-governor) covers Codex too, through `tm hook`.

## GitHub Copilot

From the dotfiles checkout, run `bash scripts/tm-plugin.sh --copilot-only` with Deno installed. This builds `~/.local/bin/tm` and links the `tm`, `tm-run` and `tm-learn` skills under `~/.copilot/skills`. The normal installer links them when the `copilot` CLI is on `PATH`. Keep the checkout in place and `~/.local/bin` on `PATH`.

Copilot loads the task-management skill for ordinary `tm` requests and `tm-run` for autonomous coordination. The coordinator uses `tm run <id> --json --max 1` and Copilot's native subagent delegation when available. The Claude pane and transcript reports remain Claude-specific; the [context governor](#context-governor) covers Copilot too, through `tm hook`.

The CLI does not use a Copilot session ID, so a Copilot session holds no current task: name it in every command, with the positional id or `--task <id>`.

## Claude Code installation

```
tm update
```

This gets the newest dotfiles (local edits are kept), rebuilds `~/.local/bin/tm`, refreshes the Claude Code plugin and the Codex and Copilot skills, [installs and trusts the hook](#install-the-hook), and checks that Claude Code took the new version. It also repairs an earlier install: a marketplace registered from another folder is registered again, a disabled plugin is enabled, a plugin that will not update is installed again, and dead or other-clone skill links are replaced. The clone is `$DOTFILES`, else `~/.dotfiles`, else the one `tm` was built from. `dot update` does the same as part of the full dotfiles install. The first install is `dot install`, or `bash ~/.dotfiles/scripts/tm-plugin.sh` for tm alone. In open Claude sessions, run `/reload-plugins` or restart afterwards.

The version is semver from [GitVersion](https://gitversion.net) (`GitVersion.yml`), worked out when `tm` is built, plus the commit: `0.3.0+<commit>` on the tag `v0.3.0`, `0.3.1-4+<commit>` four commits later, with `.edits` added for uncommitted changes. To release, tag main: `git tag v0.4.0 && git push origin v0.4.0`. `+semver: minor` or `+semver: major` in a commit message raises that part. Without GitVersion the installer uses `git describe`. `tm version` shows the version; `claude plugin list` shows the commit part. `plugin.json` has no version number on purpose, because Claude Code skips an update when the number stays the same.

The same script builds the `tm` CLI into `~/.local/bin/tm` with Deno (in the Brewfile), so `dot install` keeps both current. `tm help` lists the commands; `tm <command> --help` shows one. Every `/tm-<name>` command also exists as `tm <name>`, for agents (they cannot run slash commands); a test fails if one is missing.

## Task store

All tasks live in one store in your home folder, whatever project they belong to:

```
~/.tm/
  tasks/index.json     the one index
  tasks/<id-slug>/     task.md, spec.md, handoff.md, step-N.md, evidence, events.jsonl, context/, ...
  config.json          what tm config saves
  sessions/            each session's current-task pointer
```

A task remembers its project (`projectRoot`): checks, step commits, `git` and `gh` run there, or in the task's `tm worktree` folder while that exists, never in the store, also when you call `tm` from another folder or worktree. Nothing is written into the project. Ids come from the one index, so `tm show TM-007` or `tm attach TM-007` works anywhere.

Writes are atomic (temp file plus rename) and every read-modify-write holds a lock on `~/.tm/store.lock`. It is an OS lock, so a process that dies releases it. `~/.tm` is its own local git repository with one commit per write command, made with a fixed `tm` identity and without your git config, hooks or signing. tm never adds a remote or pushes; pointers, locks and temp files are not committed. If git fails, tm warns and keeps the change. Claude hooks cannot lock, so they change the store by running the `tm` CLI, which must be on `PATH`. Sandboxed agents (Codex `workspace-write`) need `~/.tm` as a writable root.

Tasks from an older tm, which kept them in `.claude/tasks` inside each folder, are copied in on request:

```
tm import [<folder>] --dry-run    # report only
tm import [<folder>]              # <folder> holds .claude/tasks; default: the nearest one
```

The originals stay untouched and tm no longer reads them. Everything in each task folder is copied; a taken id gets a new one and is reported; running it again adds nothing. Import the home folder to bring its settings too. Current-task pointers are not carried over: `tm attach <id>`.

### Which task is current

The active task belongs to a session, never to a repo, branch or worktree. Sessions in one repo, or in one worktree, each hold their own.

- With a session id (`CLAUDE_CODE_SESSION_ID`, else `CLAUDE_SESSION_ID`, else Codex's) only the pointer `~/.tm/sessions/<session id>` counts. `new`, `attach`, `resume`, `switch`, `worktree` and `/tm-new` write it. No pointer means no task.
- `--task <id>` names the task of one command, with or without a session. Commands that take a positional id still do.
- Without a session id (a plain terminal, Copilot) nothing is assumed. At a terminal tm offers a short list of unfinished tasks, this project's first; elsewhere it exits 1 and lists them. `attach` has nothing to attach there.
- One exception: inside a folder `tm worktree` made, when exactly one unfinished task records it, a command without a session id uses that task and says so on stderr, and a new Claude Code session started there attaches to it.
- `/clear` starts a new conversation without a task; the task itself stays open (`/tm-resume <id>` picks it up). `/tm-switch`, `/compact` and a fork keep one. In a `tm worktree` folder a newly started session begins on that worktree's task.
- Finishing a task (last step done, or status `done` from any command or `tm serve`) removes it from every session's pointer. A session that held it then has no task and says so; read the finished task by id.

The CLI deletes pointers older than 30 days when it writes one. The shared `current` files of older versions are no longer read.

## Layout

There is one copy of the shared code: `bin/tm-plugin/tm-core/` (task store, types, audit, session analyser). The plugin loads it from its own folder, and the CLI (`bin/tm.ts`) imports it from there too. Don't add a second copy outside the plugin folder; a test fails if one appears or if a hook imports from outside the plugin.

Tests live next to the code:

```
deno test --allow-all bin/tm-plugin/tm-core/ bin/tm-rich/
```

## What it does

`/tm` prints the help: what to do next for the active task, how to start one, and every command. A test fails if a registered command or plugin skill is missing from it.

### Start a task

1. `/tm-new <title>` creates the task with an empty draft spec and makes it active (also for the `tm` CLI).
2. `/tm-plan [notes]` proposes steps (deps, owned files, checks, gates) and open questions. Reply "approve" and Claude saves the plan with `tm plan <id> --from-stdin` (JSON `{steps, goal?, openQuestions?}`). Re-planning replaces the steps while none has gone past active.
3. `/tm-spec` shows the spec. Set the goal with `/tm-spec goal <text>` if the plan didn't, answer each question with `/tm-spec answer <n> <text>`, then `/tm-spec approve`.
4. Either go step by step with `/tm-next` and `/tm-done` (guided), or `/tm-spec autonomy auto-task` and `/tm-run` for parallel workers up to the stop line.

From a terminal, `tm new --from-stdin` does steps 1 and 2 in one go.

### Other commands

- `/tm-status` — current task, step, spec state, context usage %
- `/tm-next` — steps that can start now, and why the others wait
- `/tm-done` — marks step complete, writes a handoff doc, advances to next step (guided mode)
- `/tm-note <text>` — add a note to the active step
- `/tm-handoff` — write the handoff now, from this conversation (decisions, traps, files touched, next-step prompt). If that gives nothing, the previous handoff stays and gets a `stale:` date; a filled handoff is never replaced by an empty one. `tm handoff` in a terminal has no conversation, so it only does the second part
- `/tm-checkpoint <line>` — add the line to the task's `log.md` and save a new handoff written from this conversation, in one step
- `/tm-resume <id>` — start a fresh session on a task: attaches it and gives Claude the output of `tm resume`
- `/tm-list`, `/tm-attach <id>`, `/tm-switch <id>` — list tasks, pick one up in this session, or switch: saves the handoff, clears the conversation and resumes the other task in the same session
- A `/tm-…` command pasted with a space or an empty line before the slash still runs. Claude Code then shows its output as "Prompt dropped by a hook: tm: …"
- `/tm-governor on|off|status` — context limits: this session's limits, tokens and restarts, or turn the governor on or off (see Context governor)
- `/tm-config`, `/tm-audit`, `/tm-cost` — settings, session efficiency report, token usage
- `tm stats [<id>] [--json]` — done/blocked/failed, clock time, retries and planned route per step. The tm pane shows the same numbers; `orca-panel/` is an Orca sidebar panel for them
- `/tm-doctor` — read-only health check (see Providers and Orca)

### Checkpoint and resume

A fresh session starts with `tm resume <id>` (or `/tm-resume <id>`).

- `tm checkpoint [<id>] "<line>"` appends one timestamped line to the task's `log.md`. With `--handoff-stdin` it also saves the handoff from stdin, as `tm handoff --from-stdin` does; the same text as before counts as no new handoff. `--as-of <iso>` says when that text began to be written, so that what happened since then still shows up as new (the slash commands pass it). Commits, step closes, questions and failures are already in `events.jsonl`, so they need no line. Checkpoint after a finding or a rejected approach.
- `tm resume [<id>]` prints the spec's goal, decisions and constraints, the steps, the active step, the handoff and the last log lines. With a session id it also attaches the task (a paused one becomes active, a done one is only printed). Then it says `Handoff is current.` or lists what happened since the handoff: log lines, events, this task's commits, other commits in the checkout, uncommitted files (other tasks' marked), commits not pushed and open steps. It only reads the project: no fetch, no push.
- A saved handoff gets a snapshot next to it, `handoff.snapshot.json`: its exact time, HEAD, the local branches and the changed files. `tm resume` compares the checkout with it, so dates do not matter: merged older commits, a reset, a `chmod` or an unstaged file all show up. It counts only for the same checkout and an unedited `handoff.md`; else tm goes by the time in `updated:`, and for an older date-only value by the file's time when it is from that day, else the start of the day. It may list too much, never too little.
- Another task's files do not count as new, unless this task has a step without `owns` or an open step that owns them.
- The handoff is printed whole; over 20,000 characters only its start and its next step, and tm says so. Secrets are masked in the whole output.
- `checkpoint`, `handoff` and `resume` warn about a handoff that is too long, keeps dated entries, has no next step, is still the empty template or seems to hold a secret (by line number).

## Spec and step graph

Every task has a `spec.md` next to `task.md`: Goal, Non-goals, Constraints, Decisions, Acceptance, Open questions, and a stop line (`plan`, `local`, `pr` by default, `merged`) that autonomy never passes.

- `tm spec` shows it; `tm spec answer <n> <text>` answers a question: the answer moves to Decisions with today's date and the remaining questions renumber, so the list only holds what is still open.
- `tm spec approve` is refused while questions are open. Any later change (an answer, a new question, a stop line, a hand edit) puts the spec back to draft.
- `tm spec ask <text>`, `tm spec goal <text>` and `tm spec stop <line>` add a question, set the goal and set the stop line. In a session: `/tm-spec` with the same subcommands, plus `autonomy <level>`.

Steps can carry `deps` (default: the previous step), `owns` (paths it may edit), `checks` (commands that must pass), `gate` (`none`, `review`, `human`), `kind`, `model`, `agent` and `effort`. Set them in `tm new --from-stdin` JSON, `tm plan --from-stdin` JSON or `tm step <n> --from-stdin`; `tm step <n>` and `tm show` show them (and the provider the step runs on). `/tm-plan` proposes them, with a kind and route per step, along with open questions. An unknown `kind` is refused; a step without one is `other`.

## Autonomy and evidence

`autonomy` decides who closes a step: `guided` (default, you run `/tm-done`), `auto-step` (Claude closes it with evidence, then stops) or `auto-task` (Claude also starts the next ready step). Set it with `/tm-config autonomy <level>`, or per task with `tm spec autonomy <level|default>`; the spec wins.

- `tm next [--json]` lists ready steps (deps done, spec approved, no open questions, no `owns` overlap with a running step, here or in another task of the same checkout) and says why the rest wait.
- `tm done [<n>] --evidence <file|->` re-runs the step's checks in the project root and writes `step-N.evidence.md`. A failing check keeps the step open. In auto modes evidence is required, and every acceptance item needs a proof:

  ```json
  {"acceptance":[{"item":"tests pass","proof":"deno test: 129 passed"}],"unverified":["Mac compile"],"sources":["test.log","src/a.ts:12"],"notes":"..."}
  ```

  YAML (same fields) and markdown work too. In markdown, write bullets `- <item>: <proof>` under `## Acceptance` and bullets under `## Unverified` and `## Sources`; everything else is notes. The format comes from the file extension (`.json`, `.yaml`/`.yml`, `.md`), else from the text.

  `sources` lists what the proofs point at: files (`src/a.ts`, `src/a.ts:12`, `docs/x.md#L3`), logs, code, URLs or artifact links. Local paths must exist under the project root, or the step stays open; URLs are not checked. Any other text file (a log, a script, a screenshot) goes in as a source, not as the evidence itself.

- When the checks pass and the stop line allows commits (`local`, `pr`, `merged`), `tm done` commits the files the step owns as `<task> step <n>: <title>`, so the review gate and the PR see the change. It never pushes. A step without `owns` is left for you to commit. Turn it off with `/tm-config commitSteps false`. Only those files: whatever else is staged stays staged and uncommitted. A file staged with `git rm --cached` is left for you, because committing it by path would track it again. Changed files the step does not own are listed as not committed (five, then a count).

- A step with `gate: review` or `human` goes to `review` (`?`) after `tm done` in auto modes, and dependents wait until `tm accept [<n>]`.
- Every status change, spec approval, answer and evidence lands in `events.jsonl` next to `task.md`, one JSON line each.

## Several tasks in one checkout

Tasks can share one repo, branch and worktree. A task's checkout is its `tm worktree` folder while that exists, else its project; two tasks share it when the real path is the same.

- A step waits while a step **in progress** in another task there owns overlapping paths, and `tm next` and `tm run` name that task and step. `tm run` checks and marks steps running under the store lock, so two coordinators cannot start overlapping steps.
- In progress means `running`, or `active` in a task some session holds (the session ran a tm command in the last 24 hours). Paused, finished and unheld tasks block nobody, except that a `running` step counts whoever holds it until it is closed, failed or its task paused.
- A running step is never made to wait, and between two active steps the older task goes first, so two tasks cannot wait for each other.
- A step without `owns` neither blocks nor waits; `tm next` only notes the other work.
- Step commits take a per-checkout lock and leave out a file another task's step in progress also owns, saying so. When the checks ran next to changes the step does not own, the output and the evidence name the other tasks. Checks take no lock.
- To get out of a wait, give the task its own checkout: `tm worktree <task-id>`.

## Coordinator (auto-task)

A chat takes one task. In Claude Code, `/tm-new`, `/tm-attach`, `/tm-resume` and `/tm-switch` for another task save the handoff, clear the conversation and continue there (in an Orca native chat you start a new chat yourself, see [Context governor](#context-governor)). The shell commands `tm attach`, `tm resume`, `tm switch` and `tm run <id>` refuse a second task and say what to type: `/tm-switch <id>` in Claude, `/clear` then `tm resume <id>` in Codex. `tm new` still creates the task and leaves the chat on the old one. Copilot gives tm no session id, so this rule does not cover it.

When `tm attach`, `tm resume` or `tm run` picks up a task in Orca, it names the calling chat or terminal tab after the task, for example `TM-007: 2. Build auth flow` while step 2 is active and `TM-007 · Build auth flow` with no active step. `tm done` and `tm accept` update it. This also works with `--json`, `--redispatch` and `--via orca`. The name stays after completion. A stopped run, a worker or a shell without an Orca session or terminal handle leaves the title alone. Naming is best effort and never changes the workspace name.

`/tm-run` makes the session a coordinator: it loops on `tm run --json` and starts each ready step as a parallel `step-worker` subagent, up to `maxParallel` (default 3), until a gate or the stop line. tm decides; the session only carries it out.

- `tm run [<task-id>] [--json]` starts ready steps (marks them `running` and logs a dispatch id like `TM-001-s2-a1` before any worker starts, so a restart never starts a step twice), lists what is in flight, and says why it stops: `gate`, `blocked`, `review`, `pr`, `done` or `plan`. It needs autonomy `auto-task`.
- `tm brief <n> --task <id>` prints a self-contained worker brief (spec goal, constraints, decisions, the step, notes from the steps it depends on, answers so far, finish protocol), capped at about 2,000 tokens.
- Workers run tm as `TM_ROLE=worker tm ...` and finish with `tm done <n> --evidence -`, `tm ask <n> "<question>"` or `tm fail <n> "<reason>"`, each with `--task <id>` as the brief prints them: an Orca, Codex or Copilot worker has a session of its own, which holds no task. A worker can't start `tm run`.
- `tm ask <n> --answer <text>` records the user's answer; the next `tm run` starts the step again with it in the brief. `tm run --retry <n>` puts a failed step back; `tm run --redispatch <n>` hands a running step whose worker is gone to a new one.
- The stop line is enforced in what `tm run` permits: `local` commits and never pushes, `pr` opens the PR and never merges, `plan` runs no steps.

## Orca workers

`tm run --via orca` is the same coordinator with [Orca](https://orca.dev) workers instead of subagents (Orca 1.4 or later, in the Brewfile; the app must be running: `orca open`). No Orca account is needed on the Mac.

- One Orca Run per task, one Orca Task per step; each attempt is a new worker on that step's task (`--retry-of` the earlier dispatch). Workers start in the current checkout (`--worktree current`): steps own disjoint paths, and tm's task folder is in the store. The task's spec points at `orca-step-<n>.md` in the task folder, which tm rewrites at every dispatch: the brief plus how to report back through Orca.
- The worker runs on the step's route (see Providers and Orca): `--agent`, `--model` and `--effort` come from it.
- A worker's `tm ask` becomes an Orca decision gate, so the question reaches the Orca phone app. Resolve it there (or `tm ask <n> --answer`), and the step starts again with the answer. Orca opens the gate only once the asking worker has settled, so it can show up a few seconds after the question. From a shell, `orca orchestration gate-resolve` needs `--from` set to the caller terminal in `orca.json`.
- A step whose worker could not be started goes back to pending; a step tm shows running with no Orca worker for its current attempt is started on the next pass.
- The loop waits on Orca's `worker_done` messages, records a worker that failed without telling tm, and ends at a gate, the stop line or `--timeout <minutes>` (default 60). `--once` does a single pass.
- Orca ids (caller terminal, run, tasks, dispatches, gates, and per step the title and route the task was made for) are kept in `orca.json` next to `task.md`, so running it again reconnects and starts nothing twice. Older `orca.json` files still read. Every Orca call lives in `tm-core/executors/orca.ts`.
- Outside an Orca terminal, tm creates a caller terminal for the project (`orca terminal create`); inside one it uses `ORCA_TERMINAL_HANDLE`.

## Providers and Orca

tm picks the agent and model per step, so each subscription (Claude, Codex, Copilot, whatever Orca lists) does the work it suits. Every step has a `kind`; the routing table maps a kind to `agent model [effort]`.

| Kind | Default route |
|------|---------------|
| `plan`, `review`, `security` | `claude opus high` |
| `infra` | `claude opus low` (infra and production changes stay on Claude) |
| `implement`, `test`, `docs` | `codex gpt-6.3-astra` |
| `search` | `copilot auto` |
| `other` (and any step without a kind) | `claude opus low` |

- Change it with `/tm-config routing <kind> <agent> <model> [effort]` (`routing <kind> default` resets one kind) and `/tm-config providers claude,codex,copilot` (the enabled agents; claude is always the fallback). Model ids are free strings, so a new model needs no tm change. Bad kinds, agent ids and models are refused with the valid values.
- Order of choice: the step's own `agent`/`model`/`effort` win over the table. An agent that is unknown, not in `providers` or not installed falls back to claude (the kind's claude model and effort, or `opus low` for kinds routed elsewhere by default), and tm says so: a `route.fallback` event in `events.jsonl`, once per step.
- `/tm-plan` shows the table to the planner, which gives each step a kind and proposes its route; you approve them with the plan. `tm next` and `tm show` print the route.
- Without Orca (guided mode, `/tm-run` subagents, plain sessions) every worker is a Claude subagent. A step routed to another agent runs as claude with its model mapped to `haiku`, `sonnet` or `opus`, and `tm run` notes that once. Nothing else changes: tm's files stay the source of truth and every command works as before.
- With Orca, `tm run --via orca` starts the worker on the routed agent, model and effort, using any agent id `orca agent installed` lists (read once per command).

`tm doctor [--json] [--provider <agent>]` (`/tm-doctor`) checks that this routing can really run here, read-only: tm's config and current task, then Orca (app running, caller, the orchestration commands tm uses, the task's `orca.json`), then each enabled provider (installed, every routed model listed by `orca agent models`, account). Each check is PASS, WARN or FAIL with one fix; Orca absent is a single WARN. The exit code is 1 only on a FAIL. `--provider` limits the provider checks; `--json` prints the same report for scripts. Each Orca call is capped at 5 s and run in parallel.

```
tm doctor

A. tm
  PASS  tm 0.3.1-4+1a2b3c4d5e6f 2026-01-31 (deno 2.9.9, aarch64-apple-darwin)
  PASS  config loads: providers and routing valid
B. Orca
  PASS  Orca app running (1.4.316)
  PASS  all 8 orchestration commands tm uses are present
C. Providers
  FAIL  implement, test, docs -> codex gpt-6.3-astra: Orca does not list this model
        fix: /tm-config routing implement codex <model>; Orca lists: gpt-6.3-sol, ...
  INFO  copilot: login not checkable here (Orca keeps no account record for it)

D. Summary: 9 pass, 0 warn, 1 fail, 2 info. Kinds run on: ...
Result: FAIL
```

Orca mapping: tm's task is an Orca Run, each step one Orca Task (deps as Orca deps, routed agent in the spec). `tm sync [<task-id>]` creates what is missing, adopts tasks it made before a crash by title, and reconciles status: an Orca task that failed while tm shows its step running fails the step; one that completed without tm evidence puts the step in `review` (`tm accept` after you check it); a step tm closed is never reopened, and completes its Orca task. Running it twice creates nothing twice. It also runs at plan save (only when an Orca caller terminal is already known: inside an Orca terminal, or after a first `tm sync`), at the start of `tm run --via orca`, and in `tm status` and `tm next` for a task already linked (about 0.4 s, 2 s cap). When Orca is not running or not installed all of these do nothing, silently; only `tm sync` says so.

## tm serve

`tm serve` answers only its own pages: a request with a foreign `Origin` or `Host` gets 403, and there are no CORS headers, because the dashboard and `/review/<id>` carry the access token. Everything else needs the token (`tm token`).

## Review gate

When every step is done and the stop line allows a push (`pr`, `merged`), `tm run` stops with `review` until a read-only reviewer has passed the current commit.

- `tm reviewer brief [--base <ref>]` prints the reviewer's prompt: base, head, diff stat and diff (cut at 24,000 characters), each step's check result and the spec's acceptance criteria. It holds no worker briefs, so the reviewer judges the code, not the reasoning. The base defaults to the merge base with `origin/HEAD`, `origin/main` or `main`.
- `tm reviewer verdict [<file>|-]` records the reviewer's JSON (`{"findings":[{"severity","issue","file","line","repro","step"}]}`) in `review.md`. A finding without `file` + `line` or a `repro` is discarded. Blocking findings reopen the step that names them, or whose `owns` covers the file; the next `tm run` hands it back to a worker with the finding in its brief.
- A verdict counts only for the commit it reviewed: a fix after a review needs a new one.
- `reviewAgent` picks the reviewer: `claude` (the `step-reviewer` agent, default) or `codex`.

## PR tail

After the review passes at stop line `pr` or `merged`, `tm run` stops with `pr`.

- `tm pr open [--draft] [--title <t>] [--base <b>]` pushes the branch and opens the PR with `gh`. The body comes from the spec goal, each step (with its evidence notes), the check results and the review, and mirrors the headings of `.github/pull_request_template.md` if the repo has one. With `prNoToolNames` (default on) it refuses a branch, title or body that names the tool or carries an attribution line. Merging stays yours: `tm run` then reports `done`.
- `tm pr status [--json]` shows CI, the review decision, every comment that still needs a disposition, and the next action.
- `tm pr dispose <comment-id> fix|decline|issue "<text>"` gives a comment exactly one disposition: what was fixed, why not, or a follow-up issue title.
- `tm pr push` refuses while any comment lacks a disposition, then pushes all repairs at once and posts one reply per comment, creating the follow-up issues.

## Context governor

A session or worker with a tm task hands off and goes on in a fresh context before its own fills up, so a task can run through as many contexts as it needs without auto-compaction. A session without a task is never stopped. The pane shows the context % and both limits.

There are two limits, each a % of the context window and a number of tokens; the lower one counts.

| Limit | Default | What happens |
|---|---|---|
| Soft | 40% or 120,000 tokens | Work goes on until a step closes, then the session hands off |
| Hard | 60% or 180,000 tokens | It stops mid-step and hands off |

Change them with `/tm-config softTokens 100000` or `tm config softTokens 100000` (also `hardTokens`, `softAt`, `hardAt`). Saved limits apply to every session on this Mac. `/tm-governor on|off|status` or `tm governor on|off|status` switches it or shows the limits.

| Who | At the limit |
|---|---|
| Claude main session | Further work tools are refused (`tm` commands still run, except `tm run`). When the turn ends, tm writes the handoff from the conversation, runs `/clear`, resumes the task and starts the next turn. It waits for running subagents first. In an Orca native chat it stops after the handoff and asks you to start a new chat (see below). Elsewhere it goes on by itself, also after a closed step; `auto-task` goes on with `/tm-run`. A `/tm-resume` or `/tm-switch` you type ends with a short summary and a question instead |
| Orca worker on Claude, Codex or Copilot | Hard limit only. `tm hook` tells it once to reach a clean point, save a note with `tm handoff <n> --from-stdin`, report and stop. When it has reported, `tm run --via orca` starts a new worker on the same step, agent, model and effort, with the note in its brief |
| Claude subagent worker (`/tm-run`) | Hard limit only, the same message. Its step is not handed out again before it has returned |
| Codex or Copilot main session | It cannot clear itself. It is told to save the handoff and to give you the command for a new session: `tm resume <id>` |

An Orca native chat (`ORCA_STRUCTURED_SESSION` is set; a terminal in Orca is not one) keeps the session id it started with: after a mod's `/clear` it drops the new session's messages and resumes the old history. So there tm neither clears nor compacts: it saves the handoff and asks you to start a new chat and type `/tm-resume <id>`. `/tm-switch` (also `/tm-new`, `/tm-attach` and `/tm-resume` for another task) does the same.

It does not loop. After two restarts with no step closed, a main session says so and stops restarting until a step closes or you run `/tm-governor on`. The third handoff of one step fails the step: make it smaller with `tm step <n> --from-stdin`, then run `tm run --retry <n>`. For a subagent worker, first run `tm run --redispatch <n>` once it has returned: that marks the step failed. If the handoff cannot be written, nothing is cleared.

### Install the hook

```
tm hook install              # all three; or: tm hook install codex
tm doctor                    # says if a hook is missing, not trusted or turned off
```

`tm update` and `dot update` do this for each of the three agents on `PATH`. The hook goes after the hooks that are already in `~/.claude/settings.json`, `~/.codex/hooks.json` and `~/.copilot/hooks/tm.json`; an older tm entry is updated where it is, and running it again changes nothing. The Claude main session and subagents need only the plugin.

Claude Code and Codex show the hook as "tm context governor" (`statusMessage`). Copilot's hook format has no name or message field, so there you see only the command.

Codex skips a hook that is not trusted, and changing or moving its entry in `hooks.json` loses the trust. The install therefore also trusts it, without asking you: it takes the hook's current hash from `codex app-server` and has Codex save it, the same as `/hooks` in Codex. It does this only for tm's own command and never for other hooks. **This means that a `tm update` can change what the hook runs without a new question from Codex.** If you turned the hook off in `/hooks`, it stays off. If Codex cannot be asked, the install fails with a message: trust the hook in `/hooks`. Claude Code and Copilot have no trust step for hooks in your own home folder.

### Limitations

- Keep the limits well above the size a session starts with. With many MCP servers and skills a Claude session can hold about 60,000 tokens after its first tool calls; a limit below that only leads to the pause. Codex and Copilot workers started at about 15,000 and 21,000 tokens.
- The governor stops when the last step closes: the task is then done and no session holds it, so the review and the PR run without restarts. If that session fills up, run `/tm-run <id>` in a new one.
- `tm hook` runs after a tool call and reads the usage of the call before it, so a worker can go over the limit by one or two calls.
- A Claude worker's transcript does not give its window size. The hook assumes 200,000 tokens, so the hard limit is 120,000 by default, also on a 1M model.
- Nothing forces a worker to obey: one that ignores the message keeps running. In tests Haiku took it for a prompt injection, so do not route long steps to Haiku.
- A note is only as good as the model that writes it. In a live test a Copilot worker claimed one line too many, and the step's check caught it. Give long steps `checks`.
- Copilot gives its commands no session id, so its main session is only covered inside a `tm worktree` folder.
- The Codex and Copilot log formats that the hook reads are not stable interfaces. When the usage cannot be read, the hook does nothing.

### As an example of a Claude Code mod

`hooks/register.tsx` shows a few things that are easy to get wrong:

- Run `/clear` from a `$.clock.after(0, …)` timer, not from a hook or command that the turn waits for.
- `/clear` empties `$.state`. Keep what must survive it, such as the restart count, in `$.store`.
- `/clear` answers before the new conversation's `classic.SessionStart` hook has finished. Wait for that hook before you use state it sets.
- `$.prompt.submit` refuses text that starts with `/`. Start a command or skill with `$.command.run`.
- When `tool.call` returns `deny`, say that no part of the call ran, or the model may record it as done.
- A `turn.step` with an `agentId` gives a subagent's usage; `$.session.append` with that `agentId` sends it a message without stopping it.

## ADHD mode

On by default: every session gets compact, action-first response rules (from `ADHD_RULES` in `hooks/register.tsx`), including skills and agents. Turn off with `/tm-config adhdMode off`; it is saved to `~/.tm/config.json` and sticks across sessions. There is no separate skill to invoke. The rules reach the main session, not subagents.

## Work rules

On by default: every session also gets a few token-budget rules (`WORK_RULES` in `hooks/register.tsx`): run multi-file reviews as an agent with subagents, read each file once, never move files by printing base64, keep command output small. They come from what `/tm-audit` kept finding. Turn off with `/tm-config workRules off`.

`/tm-audit` checks the current session for: re-reads after edit, repeat reads of an unchanged file (Read or `cat`/`sed -n`/`head`), the same command run twice, sleep-wait loops, ToolSearch repeats, and base64 or large byte ranges printed into the transcript. Sleeps in code being written, sampling loops and retries with backoff don't count.

## Learning from a finished task

`/tm-learn <id>` (the `tm-learn` skill, in Claude Code, Codex and Copilot) reads the completion report and names at most five causes of waste or retries with their evidence. Each gets a fix as a diff: tm config or routing, the project's CLAUDE.md, or tm's own prompts and rules. It asks about each one, applies only the approved ones and never commits or pushes. Transcript findings (`tm analyse`, the audit) cover Claude sessions only.

`tm learn` keeps the record in `~/.tm/learn.jsonl`, and a rejected fix is not offered again. A fix is matched by its cause and target, not its wording; a CLAUDE.md rejection holds for that project only. To get a fix offered again, record it as accepted (`tm learn <id> accept <cause> <target> "<change>"`) or delete its line.

## Configuration

Set plugin options via `/config tm.*` or in `.claude/settings.json` under `pluginConfigs.tm.options`. `providers` and `routing` are structured values; set them with `/tm-config` or `tm config`. `/tm-config <key> <value>` overrides plugin options and persists across sessions:

| Key | Default | Description |
|-----|---------|-------------|
| `adhdMode` | `on` | Compact responses |
| `workRules` | `on` | Token-budget rules (subagents for reviews, read once, no base64 transfers) |
| `governor` | `on` | Hand off and continue in a fresh context before it fills (see Context governor) |
| `softAt` | `40` | Context % to finish the step, then hand off |
| `hardAt` | `60` | Context % to stop mid-step |
| `softTokens` | `120000` | Soft limit in tokens; the lower of the two wins |
| `hardTokens` | `180000` | Hard limit in tokens; the lower of the two wins |
| `autoAdvance` | `false` | Auto-mark step done |
| `stopOnStepComplete` | `true` | Pause after each step completion for review |
| `stepModel` | `sonnet` | Model for step planner |
| `auditMode` | `badge` | Audit verbosity |
| `ghIssues` | `false` | Link to GitHub Issues |
| `autonomy` | `guided` | `guided`, `auto-step` or `auto-task` (a task's spec can override) |
| `maxParallel` | `3` | Steps `tm run` starts at once |
| `reviewAgent` | `claude` | Reviewer before the first push: `claude` or `codex` |
| `prNoToolNames` | `true` | `tm pr open` refuses tool names and attribution lines |
| `commitSteps` | `true` | A step that closes with passing checks commits the files it owns |
| `providers` | `claude,codex,copilot` | Agents steps may be routed to |
| `routing` | table above | Per kind: `agent model [effort]`; set with `/tm-config routing <kind> <agent> <model> [effort]` |

## Step tables

Every command that shows or changes a task prints its steps, progress, handoff state and the next command. A terminal, Codex and Copilot get a text table. In an Orca chat the same is an HTML card: an agent running `tm` puts the card line in its reply, and after a `/tm-*` command the Claude mod starts a short reply that posts it (one extra model turn).
