// tm-core/review.ts — the review gate before the first push.
// A read-only reviewer sees base, head, the diff and the check results, never the authors' briefs.
// Every finding needs a file:line or a repro; blocking ones reopen the step that owns the file.

import type { StepDetail, Task, TmEvent } from "./types.ts"
import { ownsOverlap } from "./graph.ts"

export const REVIEW_DIFF_MAX_CHARS = 24000

export type Severity = "blocking" | "nit"

export type Finding = {
  readonly severity: Severity
  readonly issue: string
  readonly file?: string
  readonly line?: number
  readonly repro?: string
  readonly step?: number
}

export type Verdict = {
  readonly findings: readonly Finding[]
  readonly rejected: readonly { readonly finding: unknown; readonly why: string }[]
}

// Findings without proof are rejected, so "looks risky" never blocks a push
export function parseVerdict(raw: string): Verdict {
  let data: unknown
  try { data = JSON.parse(raw) } catch { return { findings: [], rejected: [{ finding: raw.slice(0, 200), why: "not JSON" }] } }
  const list = Array.isArray(data) ? data : (data as { findings?: unknown })?.findings
  if (!Array.isArray(list)) return { findings: [], rejected: [{ finding: data, why: "expected {\"findings\": [...]}" }] }

  const findings: Finding[] = []
  const rejected: { finding: unknown; why: string }[] = []
  for (const f of list as Record<string, unknown>[]) {
    const issue = typeof f?.issue === "string" ? f.issue.trim() : ""
    const file = typeof f?.file === "string" && f.file.trim() ? f.file.trim() : undefined
    const line = typeof f?.line === "number" && f.line > 0 ? f.line : undefined
    const repro = typeof f?.repro === "string" && f.repro.trim() ? f.repro.trim() : undefined
    const severity: Severity = f?.severity === "nit" ? "nit" : "blocking"
    if (!issue) { rejected.push({ finding: f, why: "no issue text" }); continue }
    if (!(file && line) && !repro) { rejected.push({ finding: f, why: "needs file and line, or a repro" }); continue }
    findings.push({
      severity, issue,
      ...(file ? { file } : {}), ...(line ? { line } : {}), ...(repro ? { repro } : {}),
      ...(typeof f?.step === "number" ? { step: f.step } : {}),
    })
  }
  return { findings, rejected }
}

// The step a finding goes back to: the one it names, else the one whose owns covers the file
export function routeFindings(
  findings: readonly Finding[],
  task: Task,
  details: ReadonlyMap<number, StepDetail | null>,
): { readonly byStep: Map<number, Finding[]>; readonly unrouted: Finding[] } {
  const byStep = new Map<number, Finding[]>()
  const unrouted: Finding[] = []
  const steps = new Set(task.steps.map(s => s.n))
  for (const f of findings) {
    let n = f.step !== undefined && steps.has(f.step) ? f.step : undefined
    if (n === undefined && f.file) {
      const owner = task.steps.find(s => (details.get(s.n)?.owns ?? []).length && ownsOverlap([f.file!], details.get(s.n)!.owns!))
      n = owner?.n
    }
    if (n === undefined) { unrouted.push(f); continue }
    byStep.set(n, [...(byStep.get(n) ?? []), f])
  }
  return { byStep, unrouted }
}

// The gate is open when the latest verdict for this head passed
export function reviewPassed(events: readonly TmEvent[], head?: string): boolean {
  const verdicts = events.filter(e => e.type === "review.verdict" && (!head || !e.id || e.id === head))
  return verdicts.length > 0 && verdicts[verdicts.length - 1].note === "passed"
}

export function formatFinding(f: Finding): string {
  const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : ""
  return `[${f.severity}] ${f.issue}${where ? ` (${where})` : ""}${f.repro ? ` — repro: ${f.repro}` : ""}`
}

export type ReviewerBriefInput = {
  readonly task: Task
  readonly goal?: string                          // the spec's goal: what the change is for
  readonly acceptance: readonly string[]          // the spec's acceptance criteria
  readonly stepAcceptance?: readonly { readonly step: number; readonly title: string; readonly items: readonly string[] }[]
  readonly base: string
  readonly head: string
  readonly checkout?: string
  readonly diffStat: string
  readonly diff: string
  readonly checks: readonly { readonly step: number; readonly passed: boolean | null }[]
}

export function buildReviewerBrief(input: ReviewerBriefInput): string {
  const { task, base, head } = input
  const diff = input.diff.length > REVIEW_DIFF_MAX_CHARS
    ? input.diff.slice(0, REVIEW_DIFF_MAX_CHARS) + `\n… diff cut at ${REVIEW_DIFF_MAX_CHARS} characters: read the rest with git diff ${base}...${head} -- <path>`
    : input.diff
  return [
    `# Review: ${task.id} — ${task.title}`,
    "",
    "You are a read-only reviewer. Do not edit files, commit or push. You get the change, not the authors' reasoning: judge the code.",
    "",
    `Base: ${base}`,
    `Head: ${head}`,
    ...(input.checkout ? [`Checkout: ${input.checkout}`] : []),
    "",
    // requirements, not reasoning: without them a reviewer cannot tell a bug from intent
    ...(input.goal?.trim() ? ["## Goal", input.goal.trim().slice(0, 800), ""] : []),
    ...(input.acceptance.length ? ["## The task must deliver", ...input.acceptance.map(a => `- ${a}`), ""] : []),
    ...((input.stepAcceptance ?? []).some(s => s.items.length)
      ? ["## Step acceptance", ...(input.stepAcceptance ?? []).flatMap(s => s.items.map(i => `- step ${s.step} (${s.title}): ${i}`)), ""]
      : []),
    "## Checks",
    ...(input.checks.length
      ? input.checks.map(c => `- step ${c.step}: ${c.passed === null ? "no evidence" : c.passed ? "passed" : "FAILED"}`)
      : ["(no step evidence)"]),
    "",
    "## Diff stat",
    "```", input.diffStat.trimEnd() || "(empty)", "```",
    "",
    "## Diff",
    "```diff", diff.trimEnd() || "(empty)", "```",
    "",
    "## Report",
    "Find bugs, missed acceptance criteria, broken repo rules and unsafe changes. Every finding needs `file` + `line`, or a `repro` command; findings without one are discarded.",
    "Reply with JSON only:",
    '{"findings":[{"severity":"blocking|nit","issue":"<what is wrong>","file":"<path>","line":<n>,"repro":"<command>","step":<n, optional>}]}',
    'No findings: {"findings":[]}. Use blocking only for what must change before the push.',
  ].join("\n")
}
