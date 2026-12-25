// tm-core/handoff.ts — the handoff written by /tm-handoff, /tm-done, /tm-switch and their `tm` forms.
// A written handoff is never replaced by an empty one: without new content the old one stays, marked stale.

import { isoLocal, parseHandoff, serialiseHandoff, taskPaths } from "./store.ts"

export type HandoffStep = {
  readonly id: string
  readonly slug: string
  readonly step: number
  readonly isClosing?: boolean   // the step is being closed, so the next session enters the one after it
}
export type HandoffKind = "written" | "kept" | "empty"

export function stubHandoff(id: string, slug: string, stepN: number): string {
  return serialiseHandoff({
    task: id, step: stepN, updated: isoLocal(),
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

// The body as tm resume prints it: masked, title or not
const asPrinted = (raw: string) => closeFence(maskSecrets(bodyOf(raw).replace(/^# Handoff — .*\n/, ""))).replace(/\s+/g, " ").trim()

export function composeHandoff(s: HandoffStep, previous: string | null, written: string | null, at = isoLocal()): { text: string; kind: HandoffKind } {
  const body = written ? bodyOf(written) : ""
  const isUnchanged = previous !== null && hasContent(previous) && asPrinted(previous) === asPrinted(body)
  if (isHandoffBody(body) && !isUnchanged) {
    const title = s.isClosing ? `entering Step ${s.step + 1}` : `Step ${s.step} in progress`
    const head = body.startsWith("# ") ? "" : `# Handoff — ${s.id}, ${title}\n\n`
    return { kind: "written", text: `---\ntask: ${s.id}\nstep: ${s.step}\nupdated: ${at}\n---\n\n${head}${body}\n` }
  }
  if (previous && hasContent(previous)) return { kind: "kept", text: markStale(previous, at.slice(0, 10)) }
  return { kind: "empty", text: stubHandoff(s.id, s.slug, s.isClosing ? s.step : s.step - 1) }
}

export const HANDOFF_RESULT: Record<HandoffKind, string> = {
  written: "Handoff written",
  kept: "No new handoff content: kept the previous one and marked it stale",
  empty: "Only an empty handoff template was written: fill it in",
}

// ── Reading a handoff ────────────────────────────────────────────────────────

// Which lines are inside a code fence, and the line that closes one left open at the end ("" if none is)
function fences(text: string): { inside: boolean[]; close: string } {
  let open = "", close = ""
  const inside = text.split("\n").map(line => {
    const m = /^((?:\s|>|[-*+]\s|\d+[.)]\s)*)(`{3,}|~{3,})([^\n]*)$/.exec(line)
    const was = open !== ""
    if (m && !open && !(m[2]!.startsWith("`") && m[3]!.includes("`"))) {
      open = m[2]!
      close = m[1]!.replace(/[^>\s]/g, " ") + open   // in a list item the closing line is indented
    } else if (m && open && m[2]!.startsWith(open) && !m[3]!.trim()) open = close = ""
    return was
  })
  return { inside, close }
}

export function closeFence(text: string): string {
  const { close } = fences(text)
  return close ? `${text}\n${close}` : text
}

// The "## Next step" section, headings inside its code block included
function nextStep(text: string): string {
  const find = (inside: readonly boolean[]) => {
    let level = 0
    return text.split("\n").filter((line, i) => {
      const h = inside[i] ? null : /^(#{1,4}) +(.*)/.exec(line)
      if (h && !(level && h[1]!.length > level)) level = /^next\b/i.test(h[2]!) ? h[1]!.length : 0
      return level > 0
    }).join("\n")
  }
  return find(fences(text).inside) || find([])   // a fence left open earlier hides every heading
}

const PRINT_MAX = 20_000   // characters

// handoff.md for tm resume: whole, or for an extreme size its start and its next step
export function printedHandoff(raw: string, path: string): string {
  const text = maskSecrets(raw.trim())
  if (text.length <= PRINT_MAX) return closeFence(text)
  const start = text.slice(0, PRINT_MAX).replace(/\n[^\n]*$/, "")
  const next = nextStep(text)
  return [
    closeFence(start), "",
    `CUT: handoff.md has ${text.length} characters, so only its start${next ? " and its next step are" : " is"} printed. Read the whole file before you rewrite it: ${path}`,
    ...(next ? ["", closeFence(next)] : []),
  ].join("\n")
}

// ── Format warnings ──────────────────────────────────────────────────────────

const WORDS_MAX = 450   // the prompt asks for 400
const LINES_MAX = 80
const CHARS_MAX = 6000

const KEY = "PRIVATE KEY(?: BLOCK)?-----"

const SECRETS: readonly RegExp[] = [
  new RegExp(`-----BEGIN [A-Z0-9 ]*${KEY}(?:(?!-----BEGIN |\\n# )[\\s\\S])*?-----END [A-Z0-9 ]*${KEY}`, "g"),
  // no END: the rest of the line and the lines that can belong to a key
  new RegExp(`-----BEGIN [A-Z0-9 ]*${KEY}[^\\n]*(?:\\n[ \\t>*|-]*(?:[A-Za-z0-9+/=]+|(?:Proc-Type|DEK-Info|Version|Comment): [^\\n]*)?[ \\t\\r]*(?=\\n|$))*`, "g"),
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-)[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g,
  /\bBearer\s+(?=[A-Za-z._~+\/=-]*\d)[A-Za-z0-9._~+\/=-]{16,}/g,
  /:\/\/[^\/\s:@]+:[^\/\s@<$]+@/g,
  /(?:password|passwd|secret|token|api[_-]?key)["'`]?\s*[:=]\s*["'`]?(?=[^\s"'`<$]*\d)[^\s"'`<$]{8,}/gi,
]

export const maskSecrets = (text: string) => SECRETS.reduce((t, re) => t.replace(re, "[hidden]"), text)

// What is wrong with a handoff as a note for the next session; a secret is named by its line only
export function handoffWarnings(raw: string | null): string[] {
  if (raw === null) return []
  const out: string[] = []
  const secret = raw.split("\n").flatMap((l, i) => maskSecrets(l) === l ? [] : [i + 1])
  if (secret.length) out.push(`line ${secret.join(", ")} looks like a secret or token: take it out`)
  if (!hasContent(raw)) return [...out, "it is still the empty template"]
  const body = bodyOf(raw)
  const words = body.split(/\s+/).filter(Boolean).length
  const lines = body.split("\n").filter(l => l.trim()).length
  if (words > WORDS_MAX || lines > LINES_MAX || body.length > CHARS_MAX) {
    out.push(`${words} words in ${lines} lines (keep it under about 400 words and ${LINES_MAX} lines)`)
  }
  const heads = body.replace(/```[\s\S]*?```/g, "").split("\n").filter(l => /^#{1,4} /.test(l))
  const dated = heads.some(l => /\d{4}-\d\d-\d\d|\b\d{1,2}\.\d{1,2}\b.*\d{1,2}:\d\d|^#+ update\b/i.test(l))
  const prepended = heads.length > 0 && !/^#{1,4} /.test(body) || new Set(heads).size < heads.length || heads.filter(l => l.startsWith("# ")).length > 1
  if (dated || prepended) out.push("dated or prepended entries: rewrite it as the current state (history goes to tm checkpoint lines)")
  if (!nextStep(body).replace(/^.*\n?/, "").replace(/```/g, "").trim()) out.push("no next step (## Next step)")
  return out
}

export const warningLines = (raw: string | null) => handoffWarnings(raw).map(w => `WARNING: handoff.md: ${w}`)
