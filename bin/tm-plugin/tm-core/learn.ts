// tm-core/learn.ts — what tm learn remembers: which proposed fixes were accepted or rejected.
// Pure: tm.ts reads and writes ~/.tm/learn.jsonl; the tm-learn skill writes the proposals.

// Fixed names, so a later run matches an earlier rejection whatever words it uses
export const CAUSES = [
  "re-read", "repeat-command", "sleep-wait", "tool-search", "blob-dump",
  "compaction", "handoff", "retry", "failed-step", "review-findings", "model-cost",
] as const
export const MAX_PROPOSALS = 5

export type Proposal = { cause: string; target: string; change: string }
export type Decision = Proposal & { decision: "accepted" | "rejected"; task: string; project: string; at: string }

// claude-md is the project's own file, so a rejection there holds for that project only.
// config:, routing: and tm: change tm everywhere.
const TARGET = /^(claude-md|config:\S+|routing:\S+|tm:\S+)$/

export function proposalError(p: Partial<Proposal>): string | null {
  if (!(CAUSES as readonly string[]).includes(p.cause ?? "")) return `cause must be one of: ${CAUSES.join(", ")}`
  if (!TARGET.test(p.target ?? "")) return "target must be claude-md, config:<key>, routing:<kind> or tm:<file in the tm clone>"
  if (!p.change?.trim()) return "change must say in one line what the fix does"
  return null
}

const key = (p: Proposal, project: string) => [p.cause, p.target, p.target === "claude-md" ? project : ""].join("|")

export function parseDecisions(raw: string): Decision[] {
  return raw.split("\n").filter(l => l.trim()).flatMap(l => {
    try { return [JSON.parse(l) as Decision] } catch { return [] }
  })
}

// The last decision on a fix counts: accepting one later lifts its rejection
export function rejected(decisions: readonly Decision[], project: string): Decision[] {
  const last = new Map(decisions.map(d => [key(d, d.project), d]))
  return [...last.values()].filter(d => d.decision === "rejected" && (d.target !== "claude-md" || d.project === project))
}

// What may be asked about: valid, not rejected before, one per cause and target, five at most
export function offer<P extends Proposal>(proposals: readonly P[], decisions: readonly Decision[], project: string) {
  const no = new Set(rejected(decisions, project).map(d => key(d, d.project)))
  const offered: P[] = [], skipped: Array<P & { why: string }> = []
  const seen = new Set<string>()
  for (const p of proposals) {
    const k = key(p, project)
    const why = proposalError(p) ?? (no.has(k) ? "rejected before" : seen.has(k) ? "same fix twice"
      : offered.length === MAX_PROPOSALS ? `over the limit of ${MAX_PROPOSALS}` : null)
    seen.add(k)
    if (why) skipped.push({ ...p, why })
    else offered.push(p)
  }
  return { offered, skipped }
}
