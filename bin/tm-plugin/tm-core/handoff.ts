// tm-core/handoff.ts — the handoff written by /tm-handoff, /tm-done, /tm-switch and their `tm` forms.
// A written handoff is never replaced by an empty one: without new content the old one stays, marked stale.

import { parseHandoff, serialiseHandoff, taskPaths } from "./store.ts"

export type HandoffStep = {
  readonly id: string
  readonly slug: string
  readonly step: number
  readonly isClosing?: boolean   // the step is being closed, so the next session enters the one after it
}
export type HandoffKind = "written" | "kept" | "empty"

const today = () => new Date().toISOString().slice(0, 10)

export function stubHandoff(id: string, slug: string, stepN: number): string {
  return serialiseHandoff({
    task: id, step: stepN, updated: today(),
    decisions: [], traps: [], filesTouched: [],
    nextStepPrompt: `Resume ${id} step ${stepN + 1}.\nRead: ${taskPaths("~", slug).taskMd}\nRead: ${taskPaths("~", slug).handoffMd}`,
  })
}

const FRONTMATTER = /^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/

// The body a model wrote, without a fence around the whole reply or frontmatter of its own
function bodyOf(text: string): string {
  const inner = /^\s*```(?:markdown|md)\r?\n([\s\S]*)\r?\n```\s*$/.exec(text)?.[1] ?? text
  return inner.replace(FRONTMATTER, "").trim()
}

// False for a missing file and for one that only holds the empty template
export function hasContent(raw: string | null): boolean {
  if (!raw || !bodyOf(raw)) return false
  const h = parseHandoff(raw)
  if (!h) return true   // not the tm format: someone wrote it, so keep it
  if (h.decisions.length || h.traps.length || h.filesTouched.length) return true
  const rest = bodyOf(raw)
    .replace(/^# Handoff — .*$/m, "")
    .replace(/^## (Decisions made|Traps to avoid|Files touched|Next step — paste to resume)$/gm, "")
    .replace(/^_none( recorded)?_$/gm, "")
    .replace(/```\nResume \S+ step \d+\.\nRead: \S+\nRead: \S+\n```/, "")
  return rest.trim() !== ""
}

// A refusal or bare headings must not count as a handoff
const isHandoffBody = (body: string) =>
  /^## (Decisions made|Traps to avoid|Files touched|Next step)/m.test(body) && hasContent(`---\ntask: x\n---\n${body}`)

function markStale(raw: string, date: string): string {
  const m = /^(\s*---\r?\n)([\s\S]*?)(\r?\n---)/.exec(raw)
  if (!m) return `---\nstale: ${date}\n---\n\n${raw}`
  const fields = m[2].split(/\r?\n/).filter(l => !l.startsWith("stale:"))
  return `${m[1]}${[...fields, `stale: ${date}`].join("\n")}${m[3]}${raw.slice(m[0].length)}`
}

export function handoffPrompt(s: HandoffStep): string {
  const where = s.isClosing
    ? `Step ${s.step} was just finished; the next session starts step ${s.step + 1}.`
    : `Step ${s.step} is still in progress; the next session continues it.`
  return `Write the handoff for task ${s.id} from this conversation, for a session that has not seen it. ${where}
Use exactly these sections, with "- " bullets in the first three:
## Decisions made
## Traps to avoid
## Files touched
## Next step — paste to resume
The last section is one fenced block that names the task and step, tells it to read ${taskPaths("~", s.slug).taskMd} and handoff.md, and says in 2-3 sentences what to do first.
Only facts about this task, at most 400 words. Leave out secrets and tokens. Reply with the Markdown only: no frontmatter, no comments.`
}

export function composeHandoff(s: HandoffStep, previous: string | null, written: string | null, date = today()): { text: string; kind: HandoffKind } {
  const body = written ? bodyOf(written) : ""
  if (isHandoffBody(body)) {
    const title = s.isClosing ? `entering Step ${s.step + 1}` : `Step ${s.step} in progress`
    const head = body.startsWith("# ") ? "" : `# Handoff — ${s.id}, ${title}\n\n`
    return { kind: "written", text: `---\ntask: ${s.id}\nstep: ${s.step}\nupdated: ${date}\n---\n\n${head}${body}\n` }
  }
  if (previous && hasContent(previous)) return { kind: "kept", text: markStale(previous, date) }
  return { kind: "empty", text: stubHandoff(s.id, s.slug, s.isClosing ? s.step : s.step - 1) }
}

export const HANDOFF_RESULT: Record<HandoffKind, string> = {
  written: "Handoff written",
  kept: "No new handoff content: kept the previous one and marked it stale",
  empty: "Only an empty handoff template was written: fill it in",
}
