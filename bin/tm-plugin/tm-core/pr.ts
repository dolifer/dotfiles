// tm-core/pr.ts — the PR tail: open a ready PR at stop line pr, then give every review comment
// one disposition (fix, decline with a reason, or a follow-up issue) and push repairs as one batch.
// Pure: the CLI talks to git and gh; this decides what to write and what is still open.

import type { Spec, Task, TmEvent } from "./types.ts"

// ── conventions ──────────────────────────────────────────────────────────────

// Repo rule (dotfiles): no tool attribution in branches, commits, PR titles or bodies
export function conventionProblems(parts: { readonly branch: string; readonly title: string; readonly body: string }, noToolNames: boolean): string[] {
  if (!noToolNames) return []
  const out: string[] = []
  const bad = /\bclaude\b|generated with|co-authored-by/i
  if (bad.test(parts.branch)) out.push(`branch name "${parts.branch}" mentions the tool`)
  if (bad.test(parts.title)) out.push("PR title mentions the tool")
  if (bad.test(parts.body)) out.push("PR body mentions the tool or carries an attribution line")
  return out
}

// ── body ─────────────────────────────────────────────────────────────────────

export type PrBodyInput = {
  readonly task: Task
  readonly spec: Spec | null
  readonly evidence: readonly { readonly step: number; readonly passed: boolean | null; readonly notes: string }[]
  readonly reviewFindings: number            // nits left by the reviewer (blocking ones were fixed before the push)
  readonly template?: string                 // .github/pull_request_template.md: its headings are kept
}

export function buildPrBody(input: PrBodyInput): string {
  const { task, spec } = input
  const summary = (spec?.goal || task.notes || task.title).trim()
  const changes = task.steps.map(s => {
    const ev = input.evidence.find(e => e.step === s.n)
    const note = ev?.notes.trim() ? ` — ${ev.notes.trim().replace(/\s*\n\s*/g, " ").slice(0, 200)}` : ""
    return `- ${s.title}${s.status === "skipped" ? " (skipped)" : ""}${note}`
  })
  const testing = input.evidence.map(e => `- step ${e.step}: ${e.passed === null ? "no evidence" : e.passed ? "checks passed" : "checks FAILED"}`)
  const acceptance = (spec?.acceptance ?? []).map(a => `- ${a}`)
  const sections: Record<string, string[]> = {
    summary: [summary],
    changes,
    testing: [...testing, ...(input.reviewFindings ? [`- read-only review passed; ${input.reviewFindings} nit(s) noted in review.md`] : ["- read-only review passed"])],
    acceptance,
  }

  if (input.template?.trim()) {
    // mirror the template's headings; fill the ones we know, keep the rest for the author
    const headings = [...input.template.matchAll(/^#{1,3} +(.+)$/gm)].map(m => m[1].trim())
    if (headings.length) {
      return headings.map(h => {
        const key = /summar|what|descr|why/i.test(h) ? "summary"
          : /change/i.test(h) ? "changes"
          : /test|verif|how/i.test(h) ? "testing"
          : /accept|check ?list/i.test(h) ? "acceptance"
          : ""
        const body = key ? sections[key] : []
        return `## ${h}\n\n${body.length ? body.join("\n") : "(n/a)"}`
      }).join("\n\n") + "\n"
    }
  }
  return [
    summary, "",
    "## Changes", ...changes, "",
    "## Testing", ...sections.testing,
    ...(acceptance.length ? ["", "## Acceptance", ...acceptance] : []),
    "",
  ].join("\n")
}

// ── state from events ────────────────────────────────────────────────────────

export function openedPr(events: readonly TmEvent[]): string | undefined {
  const e = [...events].reverse().find(x => x.type === "pr.opened")
  return e?.id
}

// ── review comments ──────────────────────────────────────────────────────────

export type PrComment = {
  readonly id: number
  readonly author: string
  readonly body: string
  readonly path?: string
  readonly line?: number
  readonly kind: "review" | "issue"          // inline review comment, or a conversation comment
}

export type DispositionKind = "fix" | "decline" | "issue"

export type Disposition = {
  readonly comment: number
  readonly kind: DispositionKind
  readonly text: string                      // fix: what changed; decline: the reason; issue: the follow-up title
  readonly replied?: boolean
  readonly issue?: string                    // url of the follow-up issue, once created
}

export function isDispositionKind(s: string): s is DispositionKind {
  return s === "fix" || s === "decline" || s === "issue"
}

// Dispositions live in events, one per comment (the latest wins)
export function dispositions(events: readonly TmEvent[]): Map<number, Disposition> {
  const out = new Map<number, Disposition>()
  for (const e of events) {
    if (e.type === "pr.disposition" && e.id) {
      try { const d = JSON.parse(e.note ?? "") as Disposition; out.set(d.comment, d) } catch { /* torn line */ }
    }
    if (e.type === "pr.replied" && e.id) {
      const n = Number(e.id)
      const d = out.get(n)
      if (d) out.set(n, { ...d, replied: true, ...(e.note ? { issue: e.note } : {}) })
    }
  }
  return out
}

// Comments that still need a disposition: not ours, not a bot's status line, not already disposed
export function pendingComments(comments: readonly PrComment[], done: ReadonlyMap<number, Disposition>, self: string): PrComment[] {
  return comments.filter(c => c.author !== self && !c.author.endsWith("[bot]") && !done.has(c.id))
}

export function replyText(d: Disposition): string {
  switch (d.kind) {
    case "fix": return `Fixed: ${d.text}`
    case "decline": return `Not changing this: ${d.text}`
    case "issue": return `Follow-up: ${d.issue ?? d.text}`
  }
}

// ── CI ───────────────────────────────────────────────────────────────────────

export type CheckRun = { readonly name: string; readonly status?: string; readonly conclusion?: string | null; readonly state?: string }

export type CiSummary = { readonly state: "none" | "pending" | "passed" | "failed"; readonly failed: readonly string[] }

// gh's statusCheckRollup mixes check runs (status/conclusion) and commit statuses (state)
export function summariseChecks(rollup: readonly CheckRun[]): CiSummary {
  if (!rollup.length) return { state: "none", failed: [] }
  const failed = rollup.filter(c => /^(failure|timed_out|cancelled|action_required|error)$/i.test(c.conclusion ?? c.state ?? "")).map(c => c.name)
  if (failed.length) return { state: "failed", failed }
  const pending = rollup.some(c => (c.status && c.status.toUpperCase() !== "COMPLETED") || /^(pending|expected)$/i.test(c.state ?? ""))
  return { state: pending ? "pending" : "passed", failed: [] }
}

// What the coordinator does next on an open PR
export function prNextAction(taskId: string, ci: CiSummary, pending: readonly PrComment[], undelivered: number): string {
  if (ci.state === "failed") return `CI failed (${ci.failed.join(", ")}): fix the cause, then tm pr push ${taskId}`
  if (pending.length) return `${pending.length} comment(s) need a disposition: tm pr dispose ${taskId} <comment-id> fix|decline|issue "<text>"`
  if (undelivered) return `${undelivered} disposition(s) ready: tm pr push ${taskId} (pushes the repairs once, then replies)`
  if (ci.state === "pending") return "CI running: check again later"
  return "nothing to do: the PR waits for the user's review and merge"
}
