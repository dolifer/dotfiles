---
name: tm-learn
description: Learn from a finished tm task. Use for /tm-learn, or when the user says yes to analysing a completion report or asks to propose fixes for a finished task's waste or retries.
---

# Propose fixes from a finished task

Nothing changes without the user's yes to that one fix. Never commit or push.
If `TM_ROLE=worker` is set, stop.

## 1. Read

- `tm learn <id>`: fails if the task is not finished (then stop). Lists the fixes rejected before.
- `tm report <id> --json`: time and retries per step, tokens per model, audit findings, unread sessions.
- `tm analyse <id>`: waste per session. Claude transcripts only; say so if the task also ran on Codex or Copilot.
- `~/.tm/tasks/<id>-*/log.md`: always read it. It says why a step was retried or failed, and can hold
  what the report does not count.

Unknown figures stay unknown: do not estimate them. An audit that checked 0 calls says nothing.

## 2. Propose

Name at most five causes, the costliest first. Each needs evidence quoted from step 1
(a count, a step number, a log line). No evidence, no cause. No causes: say so and stop.

For each, one fix. If a rule against it already exists, change that rule rather than add another.

| target | what changes | how to apply |
|---|---|---|
| `claude-md` | the project's CLAUDE.md (AGENTS.md if CLAUDE.md only imports it) | edit the file in the task's checkout |
| `config:<key>` | one tm setting | `tm config <key> <value>` |
| `routing:<kind>` | agent, model or effort for a kind of step | `tm config routing <kind> <agent> <model> [effort]` |
| `tm:<path>` | a prompt or rule of tm itself, path from the clone's root | edit that file in the tm clone (`~/.dotfiles`, or the checkout you work on) |

`cause` is one of `re-read`, `repeat-command`, `sleep-wait`, `tool-search`, `blob-dump`,
`compaction`, `handoff`, `retry`, `failed-step`, `review-findings`, `model-cost`.

Then drop what was rejected before. Ask only about what comes back in `offered`:

```sh
tm learn <id> offer - <<'JSON'
[{"cause":"re-read","target":"claude-md","change":"Say to read each file once"}]
JSON
```

## 3. Ask, one fix at a time

Show the cause, its evidence and the change as a diff (for config and routing: the current
value and the new one, from `tm config`). Then ask: apply or reject. Use the host's question
tool, else ask in the reply and wait.

- Yes: apply exactly that diff, then `tm learn <id> accept <cause> <target> "<change>"`.
- No: change nothing, then `tm learn <id> reject <cause> <target> "<change>"`.
- No answer or "later": change nothing and record nothing.

A file in the tm clone is linked into `$HOME`, so an edit there is live at once: say so when asking.

## 4. Close

List what was applied, what was rejected and which files are now uncommitted.
