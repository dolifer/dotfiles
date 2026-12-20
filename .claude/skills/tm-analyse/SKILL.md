# tm analyse skill

Triggered by: `/tm analyse [task-id]`

Analyses all Claude sessions that touched a tm task — across sessions, resumes, and pauses — and publishes a detailed analysis artifact.

## What you do

1. **Run the CLI extractor** (cheap, deterministic):
   ```
   tm analyse <task-id>
   ```
   Capture its stdout. This prints the analysis in terminal format.

2. **Identify the JSONL files** by re-running with `--json` flag if available, or by parsing the terminal output for session IDs and counts.

3. **Build the artifact** using `mcp__claude-artifacts__publish_version` (or `edit_version` if updating an existing one). The artifact is a single-page HTML analysis report. See the layout below.

4. **Store the artifact URL** — mention it to the user and suggest adding it to the task's notes with `tm note <url>`.

## Artifact layout

The analysis artifact is a dark-themed single-page HTML with:

### Header
- Task ID + title
- Summary row: N sessions · M total turns · K tool calls · X minutes

### Waste patterns section
- Each pattern as a card: kind badge + count + 2–3 concrete examples from the CLI output
- Colour code: red for poll-loop, amber for re-read, yellow for re-read-after-edit

### Recommendations
- Numbered list, each with an action verb ("Batch reads at session start", "Split at step boundaries")

### Per-session timeline
- One row per session:
  - Session ID (first 8 chars)
  - AI title if available
  - Duration bar (proportional to longest session)
  - Turn count, tool call count
  - Compacted badge if applicable
  - Waste summary chips

### Tool use breakdown
- Horizontal bar chart of top 8 tools
- Two columns: tool name + count + bar

## Style guide

- Dark: `#0d0f17` bg, `#dde3f0` text, `#7c8cf8` accent
- Waste severity colours: `#ef4444` (poll), `#fbbf24` (re-read), `#f97316` (re-read-after-edit)
- Font: Inter or system-ui, 13–14px
- Keep it under 400 lines of HTML

## Notes

- This skill runs in the user's terminal session via the tm CLI, which does the heavy JSONL parsing.
- Do NOT re-implement the JSONL parsing yourself — the CLI output is the source of truth.
- If `tm analyse` returns "No sessions found", tell the user that sessions are auto-tracked going forward from `tm new` and `tm done`, and that existing sessions can be linked by scanning for the task ID (which `tm analyse` already does on first run).
- Both `analyse` and `analyze` spellings work.
