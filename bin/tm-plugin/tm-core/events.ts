// tm-core/events.ts — the append-only event log and step evidence files.

import type { Evidence, StepStatus, Task, TmEvent } from "./types.ts"

// ── events.jsonl ─────────────────────────────────────────────────────────────

export function eventLine(e: TmEvent): string {
  return JSON.stringify(e) + "\n"
}

export function parseEvents(raw: string): TmEvent[] {
  const out: TmEvent[] = []
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line)
      if (e && typeof e.type === "string" && typeof e.task === "string") out.push(e as TmEvent)
    } catch { /* a torn last line from an interrupted write is skipped */ }
  }
  return out
}

// Rebuild step statuses from the log: the last step.status event per step wins
export function replayStatuses(task: Task, events: readonly TmEvent[]): Map<number, StepStatus> {
  const statuses = new Map<number, StepStatus>(task.steps.map(s => [s.n, "pending" as StepStatus]))
  if (task.steps.length) statuses.set(task.steps[0].n, "active")
  for (const e of events) {
    if (e.type === "step.status" && e.step !== undefined && e.to && statuses.has(e.step)) statuses.set(e.step, e.to)
  }
  return statuses
}

// Events for every step whose status differs between two versions of a task
export function statusEvents(before: Task, after: Task, ts: string, note?: string): TmEvent[] {
  const old = new Map(before.steps.map(s => [s.n, s.status]))
  return after.steps
    .filter(s => old.get(s.n) !== s.status)
    .map(s => ({
      ts, task: after.id, type: "step.status" as const, step: s.n,
      from: old.get(s.n) ?? "pending", to: s.status,
      ...(note ? { note } : {}),
    }))
}

// ── evidence ─────────────────────────────────────────────────────────────────

// What a worker hands to `tm done --evidence`: JSON, YAML or markdown with the same fields.
// Sources are what the proofs point at: files (path or path:line), URLs, artifact links.
export type EvidenceInput = {
  readonly acceptance?: readonly { readonly item: string; readonly proof: string }[]
  readonly unverified?: readonly string[]
  readonly sources?: readonly string[]
  readonly notes?: string
}

export type EvidenceFormat = "json" | "yaml" | "markdown"

// The format from a file name, else from the text itself
export function evidenceFormat(text: string, fileName?: string): EvidenceFormat {
  const ext = fileName?.toLowerCase().match(/\.([a-z]+)$/)?.[1]
  if (ext === "json") return "json"
  if (ext === "yaml" || ext === "yml") return "yaml"
  if (ext === "md" || ext === "markdown") return "markdown"
  const t = text.trim()
  if (t.startsWith("{")) return "json"
  if (/^(---\s*\n)?(acceptance|unverified|sources|notes)\s*:/m.test(t) && !/^#{1,3}\s/m.test(t)) return "yaml"
  return "markdown"
}

// yaml: a YAML parser, passed in so tm-core stays dependency-free
export function parseEvidenceInput(raw: string, opts: { fileName?: string; yaml?: (text: string) => unknown } = {}): EvidenceInput {
  const text = raw.trim()
  const format = evidenceFormat(text, opts.fileName)
  if (format === "json" || (format === "yaml" && opts.yaml)) {
    try {
      const j = format === "json" ? JSON.parse(text) : opts.yaml!(text)
      if (j && typeof j === "object" && !Array.isArray(j)) return evidenceFromObject(j as Record<string, unknown>)
    } catch { /* not parseable after all: read it as markdown */ }
  }
  return parseEvidenceMarkdown(text)
}

function evidenceFromObject(j: Record<string, unknown>): EvidenceInput {
  const list = (v: unknown) => Array.isArray(v) ? v.filter(x => x !== null && x !== undefined).map(String) : []
  return {
    acceptance: Array.isArray(j.acceptance)
      ? j.acceptance.filter((a: unknown) => a && typeof a === "object")
        .map((a: { item?: unknown; proof?: unknown }) => ({ item: String(a.item ?? ""), proof: String(a.proof ?? "") }))
      : [],
    unverified: list(j.unverified),
    sources: list(j.sources),
    notes: typeof j.notes === "string" ? j.notes : "",
  }
}

// Local sources that do not exist. URLs and artifact links (anything with a scheme) are not checked;
// "path:12" and "path#L12" check the path.
export function missingSources(sources: readonly string[] | undefined, exists: (path: string) => boolean): string[] {
  return (sources ?? []).filter(src => {
    const s = src.trim().replace(/^`|`$/g, "")
    if (!s || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return false
    return !exists(s.replace(/#L?\d+(-L?\d+)?$/, "").replace(/:\d+(-\d+)?$/, ""))
  })
}

// Markdown evidence: "## Acceptance" bullets "- <item>: <proof>", "## Unverified" and "## Sources" bullets, the rest is notes
function parseEvidenceMarkdown(text: string): EvidenceInput {
  const acceptance: { item: string; proof: string }[] = []
  const unverified: string[] = []
  const sources: string[] = []
  const notes: string[] = []
  let section = ""
  for (const line of text.split("\n")) {
    const h = line.match(/^#{2,3}\s+(.+?)\s*$/)
    if (h) { section = h[1].toLowerCase(); continue }
    const b = line.match(/^\s*[-*]\s+(?:\[[ x]\]\s+)?(.+)$/)
    if (b && section.startsWith("acceptance")) {
      const cut = b[1].search(/:\s|\s[—–]\s/)
      acceptance.push(cut === -1
        ? { item: b[1].trim(), proof: "" }
        : { item: b[1].slice(0, cut).trim(), proof: b[1].slice(cut).replace(/^(:|\s[—–])\s*/, "").trim() })
    } else if (b && section.startsWith("unverified")) {
      unverified.push(b[1].trim())
    } else if (b && /^(sources|references|refs)\b/.test(section)) {
      sources.push(b[1].trim())
    } else if (line.trim()) {
      notes.push(line)
    }
  }
  return { acceptance, unverified, sources, notes: notes.join("\n") }
}

// Acceptance items the evidence does not prove (matched by text, case and spacing ignored)
export function unprovenItems(required: readonly string[], ev: EvidenceInput): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim()
  const proofs = (ev.acceptance ?? []).filter(a => a.proof.trim())
  // An item may itself hold ": " — then the proof line reads "<item>: <proof>" with the cut too early
  const proves = (r: string) => proofs.some(a => norm(a.item) === norm(r) || norm(`${a.item}: ${a.proof}`).startsWith(norm(r) + ":"))
  return required.filter(r => !proves(r))
}

export function serialiseEvidence(e: Evidence): string {
  const lines = [
    "---",
    `task: ${e.task}`,
    `step: ${e.step}`,
    `date: ${e.date}`,
    `passed: ${e.passed}`,
    "---",
    "",
    "## Checks",
    ...(e.checks.length ? [] : ["(none)"]),
  ]
  if (e.shared) lines.push(`Note: ${e.shared}`)
  for (const c of e.checks) {
    lines.push(`- \`${c.cmd}\` → exit ${c.code}`)
    if (c.tail.trim()) lines.push("", "```", c.tail.trimEnd(), "```", "")
  }
  lines.push("", "## Acceptance")
  if (!e.acceptance.length) lines.push("(none)")
  for (const a of e.acceptance) lines.push(`- ${a.item}: ${a.proof}`)
  lines.push("", "## Unverified")
  if (!e.unverified.length) lines.push("(none)")
  for (const u of e.unverified) lines.push(`- ${u}`)
  if (e.sources?.length) lines.push("", "## Sources", ...e.sources.map(src => `- ${src}`))
  if (e.notes.trim()) lines.push("", "## Notes", e.notes.trim())
  lines.push("")
  return lines.join("\n")
}

// Last n lines, so a long test run does not flood the evidence file or the transcript.
// Colour codes are dropped: the evidence is read as plain markdown.
export function tailLines(text: string, n = 20): string {
  // deno-lint-ignore no-control-regex
  const lines = text.replace(/\x1b\[[0-9;]*m/g, "").trimEnd().split("\n")
  return lines.slice(-n).join("\n")
}
