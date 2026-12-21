// tm-core/spec.ts — spec.md parse/serialise and pure spec mutations.
//
// Format:
//   ---
//   task: TM-001
//   status: draft            (draft | approved)
//   stop_line: pr            (plan | local | pr | merged)
//   approved_hash:
//   approved_at:
//   ---
//
//   # Spec — <title>
//
//   ## Goal
//   <paragraph>
//
//   ## Non-goals / ## Constraints / ## Acceptance
//   - <item>
//
//   ## Decisions
//   - 2026-12-20: <text>
//
//   ## Open questions
//   1. <question>
//
// Open questions hold only unanswered items. answerQuestion moves the answer into Decisions
// and the rest renumber, so the list never carries half-done or outdated entries.

import type { Autonomy, Decision, Spec, SpecState, StopLine, StepDetail } from "./types.ts"
import { AUTONOMY_LEVELS, STOP_LINES } from "./types.ts"

export const DEFAULT_STOP_LINE: StopLine = "pr"

export function isStopLine(s: string): s is StopLine {
  return (STOP_LINES as readonly string[]).includes(s)
}

export function isAutonomy(s: string): s is Autonomy {
  return (AUTONOMY_LEVELS as readonly string[]).includes(s)
}

// The task's own setting wins over the global /tm-config one
export function effectiveAutonomy(spec: Spec | null, configured: string | undefined): Autonomy {
  if (spec?.autonomy) return spec.autonomy
  return configured && isAutonomy(configured) ? configured : "guided"
}

export function emptySpec(task: string, title: string, goal = "", stopLine: StopLine = DEFAULT_STOP_LINE): Spec {
  return {
    task, title, status: "draft", stopLine, goal,
    nonGoals: [], constraints: [], decisions: [], acceptance: [], openQuestions: [],
  }
}

// ── parse / serialise ────────────────────────────────────────────────────────

const FM_RE = /^---\n([\s\S]*?)\n---\n/

function frontmatter(raw: string): Record<string, string> {
  const m = raw.match(FM_RE)
  if (!m) return {}
  const out: Record<string, string> = {}
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/)
    if (kv) out[kv[1]] = kv[2].trim()
  }
  return out
}

function section(raw: string, name: string): string {
  const body = raw.replace(FM_RE, "")
  const re = new RegExp(`^## ${name}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m")
  const m = body.match(re)
  return m ? m[1].trim() : ""
}

function bullets(text: string): string[] {
  return text.split("\n").map(l => l.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)$/)?.[1]?.trim() ?? "")
    .filter(Boolean)
}

export function parseSpec(raw: string): Spec | null {
  const fm = frontmatter(raw)
  if (!fm.task) return null
  const titleM = raw.replace(FM_RE, "").match(/^# Spec — (.+)$/m)
  const decisions: Decision[] = bullets(section(raw, "Decisions")).map(d => {
    const m = d.match(/^(\d{4}-\d{2}-\d{2}):\s*(.*)$/)
    return m ? { date: m[1], text: m[2] } : { date: "", text: d }
  })
  return clean({
    task: fm.task,
    title: titleM ? titleM[1].trim() : "",
    status: fm.status === "approved" ? "approved" : "draft",
    stopLine: isStopLine(fm.stop_line ?? "") ? fm.stop_line as StopLine : DEFAULT_STOP_LINE,
    ...(isAutonomy(fm.autonomy ?? "") ? { autonomy: fm.autonomy as Autonomy } : {}),
    ...(fm.approved_hash ? { approvedHash: fm.approved_hash } : {}),
    ...(fm.approved_at ? { approvedAt: fm.approved_at } : {}),
    goal: section(raw, "Goal"),
    nonGoals: bullets(section(raw, "Non-goals")),
    constraints: bullets(section(raw, "Constraints")),
    decisions,
    acceptance: bullets(section(raw, "Acceptance")),
    openQuestions: bullets(section(raw, "Open questions")),
  })
}

// The part of a spec that approval covers: everything a human reads, not the approval fields
function specBody(s: Spec): string {
  const list = (items: readonly string[]) => items.length ? items.map(i => `- ${i}`).join("\n") : "- (none)"
  const lines = [
    `# Spec — ${s.title}`,
    "",
    "## Goal",
    s.goal || "(not written yet)",
    "",
    "## Non-goals",
    list(s.nonGoals),
    "",
    "## Constraints",
    list(s.constraints),
    "",
    "## Decisions",
    list(s.decisions.map(d => d.date ? `${d.date}: ${d.text}` : d.text)),
    "",
    "## Acceptance",
    list(s.acceptance),
    "",
    "## Open questions",
    s.openQuestions.length ? s.openQuestions.map((q, i) => `${i + 1}. ${q}`).join("\n") : "(none)",
    "",
  ]
  return lines.join("\n")
}

export function serialiseSpec(s: Spec): string {
  const fm = [
    "---",
    `task: ${s.task}`,
    `status: ${s.status}`,
    `stop_line: ${s.stopLine}`,
    ...(s.autonomy ? [`autonomy: ${s.autonomy}`] : []),
    `approved_hash: ${s.approvedHash ?? ""}`,
    `approved_at: ${s.approvedAt ?? ""}`,
    "---",
    "",
  ].join("\n")
  return fm + specBody(s)
}

// "(none)" placeholders parse back as items; drop them so round-trips are lossless
function clean(s: Spec): Spec {
  const real = (xs: readonly string[]) => xs.filter(x => x !== "(none)")
  return {
    ...s,
    goal: s.goal === "(not written yet)" ? "" : s.goal,
    nonGoals: real(s.nonGoals), constraints: real(s.constraints), acceptance: real(s.acceptance),
    openQuestions: real(s.openQuestions),
    decisions: s.decisions.filter(d => d.text !== "(none)"),
  }
}

// ── approval ─────────────────────────────────────────────────────────────────

// FNV-1a, 32 bit: no crypto API needed, so the CLI (Deno) and the plugin compute the same value
export function specHash(s: Spec): string {
  const text = specBody(s) + `\nstop_line: ${s.stopLine}\n` + (s.autonomy ? `autonomy: ${s.autonomy}\n` : "")
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

export function specState(s: Spec): SpecState {
  if (s.status !== "approved") return "draft"
  return s.approvedHash === specHash(s) ? "approved" : "stale"
}

export type SpecResult = { readonly ok: true; readonly spec: Spec } | { readonly ok: false; readonly error: string }

export function approveSpec(s: Spec, now: string): SpecResult {
  if (s.openQuestions.length) {
    return { ok: false, error: `${s.openQuestions.length} open question(s) left; answer them first` }
  }
  if (!s.goal.trim()) return { ok: false, error: "spec has no goal yet" }
  return { ok: true, spec: { ...s, status: "approved", approvedHash: specHash(s), approvedAt: now } }
}

// Any change to what approval covers puts the spec back to draft
function edited(s: Spec): Spec {
  const { approvedHash: _h, approvedAt: _a, ...rest } = s
  return { ...rest, status: "draft" }
}

// Answer open question n (1-based): the question leaves the list, the answer joins Decisions
export function answerQuestion(s: Spec, n: number, answer: string, now: string): SpecResult {
  if (!Number.isInteger(n) || n < 1 || n > s.openQuestions.length) {
    return { ok: false, error: `no open question ${n} (there are ${s.openQuestions.length})` }
  }
  const text = answer.trim()
  if (!text) return { ok: false, error: "answer is empty" }
  const q = s.openQuestions[n - 1].replace(/\?$/, "")
  return {
    ok: true,
    spec: edited({
      ...s,
      openQuestions: s.openQuestions.filter((_, i) => i !== n - 1),
      decisions: [...s.decisions, { date: now, text: `${q}: ${text}` }],
    }),
  }
}

export function addQuestion(s: Spec, question: string): Spec {
  return edited({ ...s, openQuestions: [...s.openQuestions, question.trim()] })
}

export function setGoal(s: Spec, goal: string): Spec {
  const g = goal.trim()
  return s.goal === g ? s : edited({ ...s, goal: g })
}

export function setAutonomy(s: Spec, autonomy: Autonomy | undefined): Spec {
  if (s.autonomy === autonomy) return s
  const { autonomy: _old, ...rest } = s
  return edited(autonomy ? { ...rest, autonomy } : rest)
}

export function setStopLine(s: Spec, stopLine: StopLine): Spec {
  return s.stopLine === stopLine ? s : edited({ ...s, stopLine })
}

// ── step graph helpers ───────────────────────────────────────────────────────

// A step with no deps listed depends on the step before it, so old linear tasks keep their order
export function effectiveDeps(n: number, detail?: StepDetail | null): readonly number[] {
  if (detail?.deps) return detail.deps
  return n > 1 ? [n - 1] : []
}

export function formatSpecStatus(s: Spec): string {
  const state = specState(s)
  const label = state === "stale" ? "draft (edited after approval)" : state
  const qs = s.openQuestions.length ? ` · ${s.openQuestions.length} open question(s)` : ""
  const auto = s.autonomy ? ` · autonomy ${s.autonomy}` : ""
  return `spec ${label} · stop line ${s.stopLine}${auto}${qs}`
}
