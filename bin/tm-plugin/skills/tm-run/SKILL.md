---
name: tm-run
description: Run a tm task in auto-task mode with the tm CLI. Use for /tm-run or a request to execute the steps of a tm task through its gates and stop line.
---

# Coordinate a tm task

Use the CLI to decide readiness and the next action.

If `TM_ROLE=worker` is set in your environment, stop. Workers never coordinate.

## Select the task

A fresh session starts with `tm resume <id>`: it prints the task and what changed since the handoff.

Use the requested ID or take `task` from `tm next --json`. Keep that ID throughout the run, including after the final step when the active task can change. Work in its checkout. Before dispatch, check `tm next <id> --json` for an approved spec and its stop line. Stop if the spec is missing, stale, unapproved, has open questions or sets the stop line to `plan`. Name the task in every command: the positional id where the command takes one, else `--task <id>`. A worker or a session without an id (Copilot) holds no current task, and finishing the last step releases it from every session. In Claude Code and Codex also `tm attach <id>` for an unfinished task. Give each separate worker the brief, which carries `--task <id>`, and require it to keep that flag on every `done`, `ask` or `fail` command.

For Orca-managed tasks with authorized delegation, follow the Orca section before dispatch. Include `<id>` on every Orca run and `--max 1` in Codex. Otherwise use the loop for your host.

## Codex

Run `tm run <id> --json --max 1` on each pass, including retries. Workers currently rewrite the same task file. Before dispatch, check `tm list --json` for `ghIssue` and inspect owned paths for unrelated edits. Evidence can commit those files, and completing a linked task can close its GitHub issue. Verify authorization for those effects.

1. Read `stop.kind` even on exit 0. For `autonomy`, report that the task needs `tm spec <id> autonomy auto-task` and renewed approval, then stop. For other stops use the sections below.
2. Only start entries in `dispatch`. Get `tm brief <n> --task <id>`. Give the brief to a native Codex worker when delegation is available and authorized. Otherwise execute that one brief inline, using `TM_ROLE=worker` only on its worker commands. Claude agent names and model aliases do not select Codex agents. Respect explicit worker requirements and report unavailable ones.
3. After the worker finishes, resume as coordinator and repeat with the same ID. If only `inFlight` remains, check the resuming instructions.

## GitHub Copilot

Run `tm run <id> --json --max 1` on each pass, including retries. Workers currently rewrite the same task file. Before dispatch, check `tm list --json` for `ghIssue` and inspect owned paths for unrelated edits. Evidence can commit those files, and completing a linked task can close its GitHub issue. Verify authorization for those effects.

1. Read `stop.kind` even on exit 0. For `autonomy`, report that the task needs `tm spec <id> autonomy auto-task` and renewed approval, then stop. For other stops use the sections below.
2. Only start entries in `dispatch`. Get `tm brief <n> --task <id>` and give the complete brief to one fresh Copilot subagent using the host's native delegation feature. The brief contains the worker protocol; do not use Claude agent names or model aliases to select a Copilot worker. If delegation is unavailable, execute that one brief inline, using `TM_ROLE=worker` only on its worker commands. Respect explicit worker requirements and report unavailable ones.
3. After the worker finishes, resume as coordinator and repeat with the same ID. If only `inFlight` remains, check the resuming instructions.

## Claude Code loop

1. Run `tm run <id> --json`. Check `stop.kind` even on exit 0. For `autonomy`, report that the task needs `tm spec <id> autonomy auto-task` and renewed approval, then stop. Handle any other stop below.
2. If it exits 1 with stop kind `autonomy`, tell the user the task needs `tm spec <id> autonomy auto-task` and stop.
3. For each entry in `dispatch`: get the brief with `tm brief <n> --task <id>` and start one subagent per step, in parallel (one message, several Agent calls), using the `step-worker` agent, or the entry's `agent` if it names one, and its `model` if set (tm already mapped it to haiku, sonnet or opus). If the entry's `route.effort` is set, pass it as the subagent's `effort`. The prompt is the brief, unchanged. If the output has `notes` (a step routed to another provider runs as claude here), pass them on to the user once.
4. Wait for the workers. Each ends with `done <n>`, `asked <n>: ...`, `failed <n>: ...` or `handoff <n>: ...`.
5. `handoff <n>` means the worker ran out of context and saved a note; it is not a failure. Only after that worker has returned, run `tm run <id> --redispatch <n>`, get a fresh `tm brief <n> --task <id>` (it now holds the note) and start a new subagent with the same agent, model and effort. Never resume the old worker with a message. If tm answers `■ stop`, the step handed off too often: treat it as `failed`. The tm mod refuses a second worker for a step while the first still runs: wait, don't work around it.
6. Go back to 1.

## Gates and blockers

- At `gate`, a step waits in review. Show the user its `step-N.evidence.md` summary and ask them to run `tm accept <n> --task <id>` (or accept it if they tell you to). Stop.
- For `blocked` with `questions`, present the questions together. Record each answer with `tm ask <n> --answer "<text>" --task <id>` and continue the loop.
- For `blocked` with `failed`, read the reason in the step's notes. Fix the cause if it is small and inside the step's paths, then include `--retry <n>` on the next run and process its dispatch immediately. Otherwise tell the user. A step gets one retry from you.
- A step that waits on another task's step (several tasks can share a checkout) is not yours to force. Run it again once that step closes, or suggest `tm worktree <id>` to the user. Never commit files tm left out as another task's.
- For any other `blocked` result, tell the user what tm says and stop.

## Review and completion

- `review` requires an independent read-only review of `tm reviewer brief <id>`. In Claude Code use the configured reviewer (`step-reviewer` or Codex). In Codex use a fresh read-only reviewer with just the brief. If unavailable, stop at review. Check that HEAD still matches the brief and the response is valid JSON with a `findings` array and proof for every finding. Only then pass it to `tm reviewer verdict <id> -`. Continue the loop for reopened steps. Report unowned blockers. Never push during review.
- `pr` allows `tm pr open <id>` if the user authorized publication, the spec is still approved and the intended changes are committed and reviewed. Report the link.
- `done` ends execution. Verify the actual commit state. Never push for `local`. Tend an open PR only within the user's authorization. Never merge.

## Tending the PR

`tm pr status <id>` shows CI, the review decision and every comment that still needs a disposition, plus the next action. Record each decision with `tm pr dispose <task-id> <comment-id> fix "<what changed>"` (make the change in the owning step's paths and commit), `decline "<reason>"`, or `issue "<follow-up title>"`. When none is left, `tm pr push <id>` pushes all repairs at once and posts one reply per comment (creating follow-up issues). On red CI, fix the cause and `tm pr push <id>`. Never merge, approve, or force-push.

## With Orca

If the user wants Orca workers (or `tm run <id> --via orca` was used before: an `orca.json` sits in the task folder, `~/.tm/tasks/<slug>/`), don't start subagents. Run `tm run <id> --via orca` instead: it starts Orca workers on each step's routed agent and model (Codex, Copilot, ...), turns questions into Orca gates for the phone, and waits for them. When it returns, act on its last stop line as above, then run it again.

## Resuming

Confirm the previous worker for an `inFlight` step is gone before redispatch. Then run `tm run <id> --redispatch <n>` (add `--max 1` in Codex) and start a worker with a fresh `tm brief <n> --task <id>`.

Keep your own context small: read `tm run --json` output and worker one-line replies, not the workers' transcripts.
