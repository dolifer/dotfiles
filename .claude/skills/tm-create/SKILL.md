# tm-create

Extract task details from the conversation and create a task via `tm new --from-stdin`.

## When to use

Invoked as `/tm-create` or when the user says "create a task for this", "make a tm task",
"track this as a task", "add this to tm".

## What to do

1. Extract from the conversation (or the user's message directly):
   - **title** — short imperative phrase, max ~60 chars (e.g. "Build auth flow", not "Authentication")
   - **body** — one sentence describing the goal/context (optional but preferred)
   - **steps** — ordered implementation steps, 3–7 items, each a short imperative phrase
   - **project** — if the user named a project other than the current one, resolve it:
     - Try `~/projects/<name>` first
     - If not found there, ask the user to confirm the path
     - Omit (use current project) if not specified
   - **ghIssue** — GitHub issue number if mentioned (e.g. "for issue #42")

2. If anything is unclear or missing, ask ONE focused question to fill the gap —
   but prefer to infer from context rather than asking.

3. Build the JSON payload:

```json
{
  "title": "Build auth flow",
  "body": "JWT-based auth for the mobile API, replacing session cookies.",
  "steps": [
    "Design token schema and expiry policy",
    {
      "title": "Implement /auth/login and /auth/refresh endpoints",
      "body": "POST /auth/login → { access_token, refresh_token }. POST /auth/refresh rotates both.",
      "acceptance": [
        "Returns 401 on bad credentials",
        "Tokens expire per config",
        "Refresh rotates the refresh token"
      ],
      "refs": ["RFC 7519", "docs/api-spec.md"],
      "deps": [1],
      "owns": ["src/auth/**"],
      "checks": ["npm test -- auth"],
      "gate": "review"
    },
    "Add middleware to validate bearer tokens",
    "Write integration tests for auth flows",
    "Update API docs"
  ],
  "project": "/Users/user/projects/paper-net",
  "spec": {
    "goal": "Mobile clients authenticate with short-lived JWTs instead of session cookies.",
    "constraints": ["No new auth provider"],
    "acceptance": ["Mobile app logs in and refreshes without cookies"],
    "openQuestions": ["Access token lifetime: 15 or 60 minutes?"],
    "stopLine": "pr"
  }
}
```

   - Each step is either a plain string (title only) or a rich object
   - Use rich objects for steps with known implementation detail, acceptance criteria, or reference links
   - `body`: 1–3 sentences of implementation context — what to do and key constraints
   - `acceptance`: concrete, testable criteria (not vague goals)
   - `refs`: file paths, URLs, RFC numbers — things Claude should read when starting the step
   - `deps`, `owns`, `checks`, `gate` (optional): steps it needs first (default: the previous step), paths it edits,
     commands that prove it works, and `none` / `review` / `human`
   - `spec` (optional): goal (defaults to `body`), non-goals, constraints, acceptance, open questions (only what the user
     must decide) and stop line (`plan`, `local`, `pr` default, `merged`). Every task gets a draft spec in `spec.md`
   - `project` is an absolute path or omitted (current dir)
   - `ghIssue` is a number or omitted
   - `steps` must be non-empty

4. Run:

```bash
echo '<JSON>' | tm new --from-stdin
```

   Show the full output to the user (task ID, steps summary, root path).

5. After creation, offer:
   - `tm attach <id>` — make this the active task in this session
   - `tm worktree <id>` — open a git worktree for isolated work
   - `tm step <id> <n> --from-stdin` — add or update rich detail for a step later
   - `tm show <id>` — see full task with all step details
   - `tm spec answer <n> <text>` — answer an open question (it moves to Decisions; the rest renumber), then `tm spec approve`

## Constraints

- Never invent steps that contradict what the user said — infer, don't fabricate.
- If the conversation has no implementation detail, ask for the steps explicitly
  rather than guessing.
- Do not ask about `ghIssue` unless the user mentioned an issue number.
- Steps should be work units, not meta-steps like "research" or "review" unless
  the user asked for them.

## Step size — one step = one session

Each step must fit in a single Claude session without hitting the context limit (~90 min of focused work, ≤ 3–4 files touched). A step that compacts mid-execution loses context and causes re-reads.

Split steps when they:
- Touch more than 3–4 files
- Have more than one conceptual concern ("implement X and test X" → two steps)
- Include a large file read AND significant edits in the same step
- Would plausibly take more than 90 minutes

The handoff between steps is the interface. Each step should start with a clear `nextStepPrompt` (what to read, what to build) and end with a verifiable artifact.
