# tm — Task Manager for Claude Code

Step-by-step task tracking with handoffs, session health monitoring, and ADHD-optimized responses.

## Install

`dot install` and `dot update` install the plugin for every session and keep it current. By hand:

```
bash ~/.dotfiles/scripts/tm-plugin.sh
```

No version bump is needed after a change: Claude Code reads the plugin straight from the clone, so new sessions pick it up.

The `tm` CLI is compiled separately:

```
deno compile --allow-read --allow-write --allow-env --allow-run=gh,git,fzf,mmdc,npx --output ~/.local/bin/tm ~/.dotfiles/bin/tm.ts
```

## Layout

There is one copy of the shared code: `bin/tm-plugin/tm-core/` (task store, types, audit, session analyser). The plugin loads it from its own folder, and the CLI (`bin/tm.ts`) imports it from there too. Don't add a second copy outside the plugin folder; a test fails if one appears or if a hook imports from outside the plugin.

Tests live next to the code:

```
deno test --allow-all bin/tm-plugin/tm-core/ bin/tm-rich/
```

## What it does

- `/tm new "task name"` — Claude drafts steps, you approve, task starts
- `/tm done` — marks step complete, writes a handoff doc, advances to next step
- `/tm list` — shows open tasks with step progress bar
- `/tm status` — current task + step + context usage %
- `/tm handoff` — write handoff doc manually (decisions, traps, files touched, next-step prompt)
- `/tm cost` — token usage breakdown

## Spec and step graph

Every task has a `spec.md` next to `task.md`: Goal, Non-goals, Constraints, Decisions, Acceptance, Open questions, and a stop line (`plan`, `local`, `pr` by default, `merged`) that autonomy never passes.

- `tm spec` shows it; `tm spec answer <n> <text>` answers a question: the answer moves to Decisions with today's date and the remaining questions renumber, so the list only holds what is still open.
- `tm spec approve` is refused while questions are open. Any later change (an answer, a new question, a stop line, a hand edit) puts the spec back to draft.
- `tm spec ask <text>` and `tm spec stop <line>` add a question and set the stop line. In a session: `/tm-spec` with the same subcommands.

Steps can carry `deps` (default: the previous step), `owns` (paths it may edit), `checks` (commands that must pass), `gate` (`none`, `review`, `human`), `model` and `agent`. Set them in `tm new --from-stdin` JSON or `tm step <n> --from-stdin`; `tm step <n>` shows them. `/tm-plan` proposes them along with open questions.

## Session health

Shows context usage % in the pane. At configurable thresholds:
- 70% — amber badge in pane
- 85% — toast + offer to write handoff
- 95% — blocks next prompt until handoff is written

## ADHD mode

On by default: every session gets compact, action-first response rules (from `ADHD_RULES` in `hooks/register.tsx`), including skills and agents. Turn off with `/tm-config adhdMode off`; it is saved to `~/.claude/tasks/.tm-config.json` and sticks across sessions. There is no separate skill to invoke. The rules reach the main session, not subagents.

## Work rules

On by default: every session also gets a few token-budget rules (`WORK_RULES` in `hooks/register.tsx`): run multi-file reviews as an agent with subagents, read each file once, never move files by printing base64, keep command output small. They come from what `/tm-audit` kept finding. Turn off with `/tm-config workRules off`.

`/tm-audit` checks the current session for: re-reads after edit, repeat reads of an unchanged file (Read or `cat`/`sed -n`/`head`), the same command run twice, sleep-wait loops, ToolSearch repeats, and base64 or large byte ranges printed into the transcript. Sleeps in code being written, sampling loops and retries with backoff don't count.

## Configuration

Set via `/config tm.*` or in `.claude/settings.json` under `pluginConfigs.tm.options`. `/tm-config <key> <value>` overrides those and persists across sessions:

| Key | Default | Description |
|-----|---------|-------------|
| `adhdMode` | `on` | Compact responses |
| `workRules` | `on` | Token-budget rules (subagents for reviews, read once, no base64 transfers) |
| `warnAt` | `70` | Context % for amber badge |
| `proposeAt` | `85` | Context % to propose handoff |
| `blockAt` | `95` | Context % to block prompts |
| `autoAdvance` | `false` | Auto-mark step done |
| `stepModel` | `sonnet` | Model for step planner |
| `auditMode` | `badge` | Audit verbosity |
| `ghIssues` | `false` | Link to GitHub Issues |
