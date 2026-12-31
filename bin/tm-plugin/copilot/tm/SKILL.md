---
name: tm
description: Manage tasks in the tm CLI. Use for requests to create, plan, inspect, attach, update or hand off a tm task, including TM-123 references and /tm-* commands other than /tm-run.
---

Run `tm` in the task's checkout. Use `tm help <command>` for syntax. Translate
Claude's `/tm-<command>` to `tm <command>` except for `/tm-run`, which requires
the `tm-run` skill. The pane, context meter, audit and transcript analysis are
Claude-specific.

Tasks live in one store, `~/.tm/tasks/`, not in the checkout; change them
through `tm`, not by editing its files. Tasks left in a folder's `.claude/tasks`
by an older tm come in with `tm import <folder> --dry-run`, then `tm import
<folder>`, when the user asks.

- A fresh session starts with `tm resume <id>`: Copilot holds no current task, so always name it. it prints the task and
  what changed since the handoff. Follow its ACTION line first. Then give a short
  summary (task, step n of m, where it stopped) and ask whether to go on.
- After a milestone (commit, decision, finding, rejected approach) run
  `tm checkpoint <id> --handoff-stdin "<one line>"` with the new handoff on
  stdin (`## Decisions made`, `## Traps to avoid`, `## Files touched`,
  `## Next step`); without `--handoff-stdin` it only adds the log line.
- Inspect with `tm status`, `tm list --json`, `tm show <id>` or `tm next <id> --json`.
  Copilot has no session id, so there is no current task and `tm attach` does
  not apply: name the task in every command, with its positional id or
  `--task <id>` (`tm status --task TM-007`). Ask the user which one if unclear.
- Create a draft with `tm new "Title" </dev/null`. For a known plan, pass JSON
  with `title`, nonempty `steps` and optional `body` and `spec` to
  `tm new --from-stdin` using a quoted heredoc.
- For planning, use `tm plan <id>` as the brief. Show the proposed steps and
  save the agreed plan using the JSON format it prints. Spec approval is a
  separate user decision. Answer questions with `tm spec answer <n> "text"`
  and reread `tm spec` after each answer because the questions renumber.
- For guided work, respect `tm next --json`, the stop line and `tm step <n>`.
  Never execute steps past a `plan` stop. Close guided steps on request only
  when the active step matches. Bare `tm done <n>` can ignore the number.
  For auto-step, follow `tm brief <n> --task <id>` for one ready step and stop.
  Evidence can trigger a commit of all owned changes.
  Another task's step in progress in the same checkout can make a step wait, or
  keep a file out of the commit: report it, and do not commit it by hand.
  `tm worktree <id>` gives a task its own checkout.
  Completing a linked task can close its GitHub issue. Check authorization first.
  Preserve existing handoff notes before `tm handoff`, `tm switch` or guided
  completion because each can replace the file with a stub.
- For a request to run the task autonomously, load `tm-run` with the task ID.
  A status or planning request never starts workers.
- To learn from a finished task (analyse it and propose fixes), load `tm:tm-learn`
  (or `tm-learn`) with the task ID.
