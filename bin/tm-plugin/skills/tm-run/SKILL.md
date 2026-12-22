---
name: tm-run
description: Coordinate the active tm task in auto-task mode - start ready steps as parallel worker subagents, handle their questions and failures, and stop at gates and the task's stop line. Use when the user says /tm-run, "run the task" or "work through the steps".
---

# Coordinate a tm task

You are the coordinator. tm decides what happens; you carry it out. Never decide readiness yourself.

If `TM_ROLE=worker` is set in your environment, stop: workers never coordinate.

## Loop

1. Run `tm run --json`. It records the steps it starts before you start them, so running it again never starts a step twice.
2. If it exits 1 with stop kind `autonomy`, tell the user the task needs `tm spec autonomy auto-task` and stop.
3. For each entry in `dispatch`: get the brief with `tm brief <n>` and start one subagent per step, in parallel (one message, several Agent calls), using the `step-worker` agent, or the entry's `agent` if it names one, and its `model` if set (tm already mapped it to haiku, sonnet or opus). The prompt is the brief, unchanged. If the output has `notes` (a step routed to another provider runs as claude here), pass them on to the user once.
4. Wait for the workers. Each ends with `done <n>`, `asked <n>: ...` or `failed <n>: ...`.
5. Go back to 1.

## When tm run says stop

- `gate`: a step waits in review. Show the user its `step-N.evidence.md` summary and ask them to run `tm accept <n>` (or accept it if they tell you to). Stop.
- `blocked` with `questions`: put each question to the user in one message. Record each answer with `tm ask <n> --answer "<text>"`, then continue the loop; the step restarts with the answer in its brief.
- `blocked` with `failed`: read the reason in the step's notes. Fix the cause if it is small and inside the step's paths, then `tm run --retry <n>`; otherwise tell the user. A step gets one retry from you.
- `blocked` otherwise (spec not approved, open questions): tell the user what tm says and stop.
- `review`: every step is done and the stop line allows a push, so the change gets a read-only review first. Get the prompt with `tm reviewer brief`. If `reviewAgent` is `claude`, start one `step-reviewer` subagent with it; if `codex` and the `codex` CLI is installed, run Codex read-only with it. Pipe the reviewer's JSON to `tm reviewer verdict -`. Blocking findings reopen the steps that own the files: continue the loop. Findings tm prints as not owned by any step are yours to fix or to put to the user. Never push while tm run says `review`.
- `pr`: everything is done and reviewed. Run `tm pr open` (it pushes the branch and opens the PR with a body built from the spec, the steps and their evidence, mirroring the repo's PR template; it refuses tool names in the branch, title or body). Tell the user the link.
- `done`: `local`: commit if needed, never push. `pr`: the PR is open; tend it (below), never merge. Then tell the user the task is finished.

## Tending the PR

`tm pr status` shows CI, the review decision and every comment that still needs a disposition, plus the next action. For each comment pick one: `tm pr dispose <id> fix "<what changed>"` (make the change in the owning step's paths and commit), `decline "<reason>"`, or `issue "<follow-up title>"`. When none is left, `tm pr push` pushes all repairs at once and posts one reply per comment (creating follow-up issues). On red CI, fix the cause and `tm pr push`. Never merge, approve, or force-push.

## With Orca

If the user wants Orca workers (or `tm run --via orca` was used before: an `orca.json` sits in the task folder), don't start subagents. Run `tm run --via orca` instead: it starts Orca workers on each step's routed agent and model (Codex, Copilot, ...), turns questions into Orca gates for the phone, and waits for them. When it returns, act on its last stop line as above, then run it again.

## Resuming

If a step shows in `inFlight` but no worker of yours is working on it (you restarted, the session ended), run `tm run --redispatch <n>` and start a worker with a fresh `tm brief <n>`.

Keep your own context small: read `tm run --json` output and worker one-line replies, not the workers' transcripts.
