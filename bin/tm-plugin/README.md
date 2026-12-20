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

## What it does

- `/tm new "task name"` — Claude drafts steps, you approve, task starts
- `/tm done` — marks step complete, writes a handoff doc, advances to next step
- `/tm list` — shows open tasks with step progress bar
- `/tm status` — current task + step + context usage %
- `/tm handoff` — write handoff doc manually (decisions, traps, files touched, next-step prompt)
- `/tm cost` — token usage breakdown

## Session health

Shows context usage % in the pane. At configurable thresholds:
- 70% — amber badge in pane
- 85% — toast + offer to write handoff
- 95% — blocks next prompt until handoff is written

## ADHD mode

On by default: every session gets compact, action-first response rules (from `ADHD_RULES` in `hooks/register.tsx`), including skills and agents. Turn off with `/tm-config adhdMode off`; it is saved to `~/.claude/tasks/.tm-config.json` and sticks across sessions. There is no separate skill to invoke. The rules reach the main session, not subagents.

## Configuration

Set via `/config tm.*` or in `.claude/settings.json` under `pluginConfigs.tm.options`. `/tm-config <key> <value>` overrides those and persists across sessions:

| Key | Default | Description |
|-----|---------|-------------|
| `adhdMode` | `on` | Compact responses |
| `warnAt` | `70` | Context % for amber badge |
| `proposeAt` | `85` | Context % to propose handoff |
| `blockAt` | `95` | Context % to block prompts |
| `autoAdvance` | `false` | Auto-mark step done |
| `stepModel` | `sonnet` | Model for step planner |
| `auditMode` | `badge` | Audit verbosity |
| `ghIssues` | `false` | Link to GitHub Issues |
