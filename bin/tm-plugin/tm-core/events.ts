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

// What a worker hands to `tm done --evidence`: JSON, or free markdown kept as notes
export type EvidenceInput = {
  readonly acceptance?: readonly { readonly item: string; readonly proof: string }[]
  readonly unverified?: readonly string[]
  readonly notes?: string
}

export function parseEvidenceInput(raw: string): EvidenceInput {
  const text = raw.trim()
  if (text.startsWith("{")) {
    try {
      const j = JSON.parse(text)
      return {
        acceptance: Array.isArray(j.acceptance)
          ? j.acceptance.filter((a: unknown) => a && typeof a === "object")
            .map((a: { item?: unknown; proof?: unknown }) => ({ item: String(a.item ?? ""), proof: String(a.proof ?? "") }))
          : [],
        unverified: Array.isArray(j.unverified) ? j.unverified.map(String) : [],
        notes: typeof j.notes === "string" ? j.notes : "",
      }
    } catch { /* not JSON after all: keep it as notes */ }
  }
  return { acceptance: [], unverified: [], notes: text }
}

// Acceptance items the evidence does not prove (matched by text, case and spacing ignored)
export function unprovenItems(required: readonly string[], ev: EvidenceInput): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim()
  const proven = new Set((ev.acceptance ?? []).filter(a => a.proof.trim()).map(a => norm(a.item)))
  return required.filter(r => !proven.has(norm(r)))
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
