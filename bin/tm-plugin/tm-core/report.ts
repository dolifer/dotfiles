// tm-core/report.ts — the completion report and the step list card. Pure: the CLI reads the files.
// Every view (terminal, Orca card) renders from the Report that tm report --json prints.

import type { AuditReport } from "./audit.ts"
import { formatDuration, MARKS, type TaskStats } from "./stats.ts"
import type { StepStatus, Task } from "./types.ts"

type Json = Record<string, any>

export type Provider = "claude" | "codex" | "copilot"

// input is uncached input only, so the four add up to the total
export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number }

export type ModelUse = Tokens & {
  provider: Provider
  model: string
  aiUnits?: number   // Copilot only
  usd?: number       // Claude Code's own estimate, only where it wrote one
}

export type SessionUse = {
  use: ModelUse[]
  usdFor: string[]   // models the usd estimate covers
}

export type SessionReport = {
  provider: Provider
  id: string
  steps: number[]
  found: boolean     // false: no log on this machine, or one without usage
}

export type Report = {
  task: string
  title: string
  stats: TaskStats
  audit: AuditReport & { calls: number }
  sessions: SessionReport[]
  models: ModelUse[]
  total: Tokens & { aiUnits: number | null; usd: number | null }
  usdPartial: boolean     // some Claude sessions have no estimate
  missing: string[]       // session ids whose usage could not be read
}

// ── Session ids ──────────────────────────────────────────────────────────────

// sessions.json names Codex and Copilot sessions with a prefix; a bare id is Claude's
export function sessionKey(provider: Provider, id: string): string {
  return provider === "claude" ? id : `${provider}-${id}`
}

export function splitSessionKey(key: string): { provider: Provider; id: string } {
  const m = key.match(/^(codex|copilot)-(.+)$/)
  return m ? { provider: m[1] as Provider, id: m[2] } : { provider: "claude", id: key }
}

// ── Usage, one reader per provider ───────────────────────────────────────────

const entries = (log: string): Json[] =>
  log.split("\n").flatMap(line => {
    try {
      const e = JSON.parse(line)
      return e && typeof e === "object" ? [e] : []
    } catch {
      return []
    }
  })

const num = (v: unknown): number => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0

const zero = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

function addTokens(into: Tokens, t: Tokens): void {
  into.input += t.input
  into.output += t.output
  into.cacheRead += t.cacheRead
  into.cacheWrite += t.cacheWrite
}

export const sumTokens = (t: Tokens): number => t.input + t.output + t.cacheRead + t.cacheWrite

export function mergeUse(all: readonly ModelUse[]): ModelUse[] {
  const by = new Map<string, ModelUse>()
  for (const u of all) {
    const key = `${u.provider} ${u.model}`
    const into = by.get(key)
    if (!into) {
      by.set(key, { ...u })
      continue
    }
    addTokens(into, u)
    if (u.aiUnits !== undefined) into.aiUnits = (into.aiUnits ?? 0) + u.aiUnits
    if (u.usd !== undefined) into.usd = (into.usd ?? 0) + u.usd
  }
  return [...by.values()].sort((a, b) => a.provider.localeCompare(b.provider) || sumTokens(b) - sumTokens(a))
}

// Claude: the session transcript and its subagents'. A reply is written once per content block,
// each copy with the same usage, so count each message id once.
export function claudeSessionUse(logs: readonly string[]): SessionUse {
  const replies = new Map<string, ModelUse>()
  let cost: Json | undefined
  let n = 0
  for (const log of logs) {
    for (const e of entries(log)) {
      if (e.type === "cost-state") cost = e   // cumulative: the last one holds the session
      const u = e.type === "assistant" ? e.message?.usage : null
      if (!u || e.message.model === "<synthetic>") continue
      replies.set(e.message.id ?? `line-${n++}`, {
        provider: "claude",
        model: e.message.model ?? "unknown",
        input: num(u.input_tokens),
        output: num(u.output_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens),
      })
    }
  }
  const use = mergeUse([...replies.values()])
  const usdFor: string[] = []
  for (const u of use) {
    const usd = cost?.modelUsage?.[u.model]?.costUSD
    if (typeof usd !== "number") continue
    u.usd = usd
    usdFor.push(u.model)
  }
  return { use, usdFor }
}

// Codex: token_count holds the running total of a rollout. Each rise goes to the model of the turn.
export function codexSessionUse(rollouts: readonly string[]): SessionUse {
  const use: ModelUse[] = []
  for (const log of rollouts) {
    let model = "unknown"
    let before = { input: 0, cached: 0, write: 0, output: 0 }
    for (const e of entries(log)) {
      if (e.type === "turn_context" && typeof e.payload?.model === "string") model = e.payload.model
      const total = e.payload?.type === "token_count" ? e.payload.info?.total_token_usage : null
      if (!total) continue
      const now = {
        input: num(total.input_tokens),
        cached: num(total.cached_input_tokens),
        write: num(total.cache_write_input_tokens),
        output: num(total.output_tokens),
      }
      const rise = (k: keyof typeof now) => Math.max(0, now[k] - before[k])
      const t: ModelUse = {
        provider: "codex",
        model,
        input: Math.max(0, rise("input") - rise("cached") - rise("write")),   // input_tokens holds both
        output: rise("output"),
        cacheRead: rise("cached"),
        cacheWrite: rise("write"),
      }
      before = now
      if (sumTokens(t)) use.push(t)
    }
  }
  return { use: mergeUse(use), usdFor: [] }
}

// Copilot: one usage_record per model call, sub-agents included
export function copilotSessionUse(events: string): SessionUse {
  const calls = new Map<string, ModelUse>()
  let n = 0
  for (const e of entries(events)) {
    const u = e.type === "session.usage_record" ? e.data?.usage : null
    if (!u) continue
    const cacheRead = num(u.cacheReadTokens)
    const cacheWrite = num(u.cacheWriteTokens)
    const nano = u.copilotUsage?.totalNanoAiu
    calls.set(u.accounting?.usageId ?? `line-${n++}`, {
      provider: "copilot",
      model: u.model ?? "unknown",
      input: Math.max(0, num(u.inputTokens) - cacheRead - cacheWrite),   // inputTokens holds both
      output: num(u.outputTokens),
      cacheRead,
      cacheWrite,
      ...(typeof nano === "number" ? { aiUnits: nano / 1e9 } : {}),
    })
  }
  return { use: mergeUse([...calls.values()]), usdFor: [] }
}

// ── The report ───────────────────────────────────────────────────────────────

export type SessionInput = {
  provider: Provider
  id: string
  steps: number[]
  usage: SessionUse | null   // null: no log found
}

export function buildReport(
  stats: TaskStats,
  audit: AuditReport & { calls: number },
  sessions: readonly SessionInput[],
): Report {
  const found = (s: SessionInput) => (s.usage?.use.length ?? 0) > 0
  const models = mergeUse(sessions.flatMap(s => s.usage?.use ?? []))
  const total = { ...zero(), aiUnits: null as number | null, usd: null as number | null }
  for (const m of models) {
    addTokens(total, m)
    if (m.aiUnits !== undefined) total.aiUnits = (total.aiUnits ?? 0) + m.aiUnits
    if (m.usd !== undefined) total.usd = (total.usd ?? 0) + m.usd
  }
  const claude = sessions.filter(s => s.provider === "claude")
  const estimated = (s: SessionInput) => found(s) && s.usage!.use.every(u => s.usage!.usdFor.includes(u.model))
  return {
    task: stats.task,
    title: stats.title,
    stats,
    audit,
    sessions: sessions.map(s => ({ provider: s.provider, id: s.id, steps: s.steps, found: found(s) })),
    models,
    total,
    usdPartial: total.usd !== null && !claude.every(estimated),
    missing: sessions.filter(s => !found(s)).map(s => sessionKey(s.provider, s.id)),
  }
}

// ── Terminal view ────────────────────────────────────────────────────────────

export function count(n: number): string {
  if (n < 1000) return String(n)
  if (n < 999_950) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

const units = (n: number) => n.toFixed(n < 10 ? 2 : 0)

export function bar(value: number, max: number, width = 10): string {
  const filled = max > 0 && value > 0 ? Math.max(1, Math.round(value / max * width)) : 0
  return "█".repeat(filled) + "░".repeat(width - filled)
}

const clip = (s: string, width: number) => s.length > width ? `${s.slice(0, width - 1)}…` : s
const cell = (s: string, width: number) => clip(s, width).padEnd(width)

const FINDINGS: readonly [keyof AuditReport, string][] = [
  ["reReads", "re-reads after edit"],
  ["redundantCmds", "redundant commands"],
  ["pollingCalls", "polling calls"],
  ["toolSearchRepeats", "ToolSearch repeats"],
  ["blobDumps", "blobs in output"],
  ["repeatReads", "repeat reads"],
]

export const findings = (a: AuditReport): { label: string; count: number }[] =>
  FINDINGS.flatMap(([key, label]) => a[key] ? [{ label, count: a[key] as number }] : [])

const headline = (s: TaskStats): string => [
  `${s.done}/${s.total} steps done`,
  formatDuration(s.ms),
  ...(s.blocked ? [`${s.blocked} blocked`] : []),
  ...(s.failed ? [`${s.failed} failed`] : []),
  ...(s.retries ? [`${s.retries} retries`] : []),
].join(" · ")

export function costs(r: Report): string[] {
  const usd = r.total.usd === null ? "unknown"
    : `$${r.total.usd.toFixed(2)}${r.usdPartial ? " (some sessions not included)" : ""}`
  return [
    ...(r.models.some(m => m.provider === "claude") || r.total.usd !== null ? [`Claude estimate: ${usd}`] : []),
    ...(r.total.aiUnits !== null ? [`Copilot: ${units(r.total.aiUnits)} AI units`] : []),
    ...(r.models.some(m => m.provider === "codex") ? ["Codex: tokens only"] : []),
  ]
}

// Fits 80 columns, and says everything without colour
export function formatReport(r: Report): string {
  const s = r.stats
  const longest = Math.max(0, ...s.steps.map(x => x.ms ?? 0))
  const out = [
    clip(`📊 ${r.task} — ${r.title}`, 79),
    headline(s),
    "",
    "⏱️  Steps",
    ...s.steps.map(x =>
      `  ${MARKS[x.status]} ${cell(`${x.n}. ${x.title}`, 42)} ${bar(x.ms ?? 0, longest)} ${formatDuration(x.ms).padStart(8)}` +
      (x.retries ? ` ↻${x.retries}` : "")
    ),
    "",
    "🪙 Tokens",
  ]
  if (r.models.length) {
    const most = Math.max(...r.models.map(sumTokens))
    const row = (name: string, t: Tokens, graph: string) =>
      `  ${cell(name, 30)} ${[t.input, t.output, t.cacheRead, t.cacheWrite].map(v => count(v).padStart(7)).join(" ")} ${graph}`
    out.push(`  ${cell("provider · model", 30)} ${["input", "output", "cache r", "cache w"].map(h => h.padStart(7)).join(" ")}`)
    for (const m of r.models) out.push(row(`${m.provider} · ${m.model}`, m, bar(sumTokens(m), most)))
    out.push(row("total", r.total, ""), ...costs(r).map(c => `  ${c}`))
  } else {
    out.push("  unknown: no session log with usage was found")
  }
  const read = r.sessions.length - r.missing.length
  out.push(`  ${read} of ${r.sessions.length} session(s) read`)
  if (r.missing.length) {
    out.push(...r.missing.map(id => `  ⚠️  no usage for session ${clip(id, 52)}`))
  }
  out.push("", `🔍 Audit (${r.audit.calls} tool calls checked, Claude only)`)
  const found = findings(r.audit)
  if (!r.audit.calls) out.push("  unknown: no tool calls could be read")
  else if (!found.length) out.push("  no findings")
  else {
    const most = Math.max(...found.map(f => f.count))
    out.push(...found.map(f => `  ${cell(f.label, 24)} ${String(f.count).padStart(5)} ${bar(f.count, most)}`))
    out.push(...r.audit.examples.slice(0, 5).map(e => clip(`  · ${e.replace(/\s+/g, " ")}`, 79)))
  }
  return out.map(l => l.trimEnd()).join("\n")
}

// ── Orca cards ───────────────────────────────────────────────────────────────

const escape = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)

const page = (title: string, body: string) => `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>
  body { font: 13px/1.45 var(--font-sans, system-ui, sans-serif); margin: 0; color: var(--foreground, #171717); background: var(--background, #fff) }
  h1 { font-size: 15px; margin: 0 0 2px }
  h2 { font-size: 13px; margin: 14px 0 4px }
  p { margin: 2px 0; color: var(--muted-foreground, #666) }
  tr.current { color: var(--chart-1, #2563eb); font-weight: 600 }
  tr.done { color: var(--muted-foreground, #666) }
  tr.failed, tr.blocked { color: var(--destructive, #d9534f) }
  table { border-collapse: collapse; width: 100% }
  th, td { text-align: right; padding: 2px 6px; vertical-align: middle; border-bottom: 1px solid var(--border, #ddd) }
  th:first-child, td:first-child { text-align: left }
  td.bar { width: 90px }
  table.steps th, table.steps td { text-align: left; padding: 6px 8px }
  table.steps td:nth-child(-n+2), table.steps th:nth-child(-n+2) { width: 1%; white-space: nowrap }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--border, #ddd) }
  tr.current .pill { border-color: var(--chart-1, #2563eb) }
  .progress { display: flex; align-items: center; gap: 10px; margin: 10px 0 6px }
  .track { flex: 1; height: 8px; border-radius: 4px; background: var(--muted, #eee); overflow: hidden }
  .next { margin: 12px 0 6px; padding: 8px 16px; border-radius: var(--radius, 8px); background: var(--muted, #f4f4f4); font-weight: 600 }
  p.warn { color: var(--destructive, #d9534f) }
  code { font-family: var(--font-mono, ui-monospace, monospace); padding: 1px 6px; border-radius: 4px; background: var(--muted, #eee) }
  i { display: block; height: 7px; border-radius: 3px; background: var(--chart-1, #2563eb) }
</style>
${body}
`

const stepClass: Record<StepStatus, string> = {
  pending: "waiting", active: "current", running: "current", review: "current",
  done: "done", skipped: "done", blocked: "blocked", failed: "failed",
}

// The step list as a table: box lines in a terminal (78 columns), HTML in a card
const stateOf = (s: Task["steps"][number]) => `${MARKS[s.status]} ${s.status}`

// What a command's output says besides the list: how far the task is, the handoff, and what to type now
export function detailLines(task: Task, handoff: string | null, done = "tm done"): string[] {
  const closed = task.steps.filter(s => s.status === "done" || s.status === "skipped").length
  const saved = /^updated:\s*(\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d))?/m.exec(handoff ?? "")
  const at = saved ? [saved[1], saved[2]].filter(Boolean).join(" ") : ""
  const state = !saved ? "none yet" : /^stale:/m.test(handoff ?? "") ? `stale, last saved ${at} (run tm handoff)` : `saved ${at}`
  const of = (status: StepStatus) => task.steps.find(s => s.status === status)
  const failed = of("failed"), review = of("review"), current = of("active") ?? of("pending")
  const command = failed ? `tm run --retry ${failed.n} --task ${task.id}`
    : review ? `tm accept ${review.n} --task ${task.id}`
    : closed === task.steps.length ? `tm analyse ${task.id}`
    : of("blocked") || of("running") || !current ? ""
    : `${done} when step ${current.n} is finished`
  return [`Progress: ${closed}/${task.steps.length} steps done`, `Handoff: ${state}`, ...(command ? [`Do: ${command}`] : [])]
}

export function stepListText(task: Task, changed: string, next: string, details: readonly string[] = []): string {
  const widths = [3, 10, 55]
  const rule = (l: string, m: string, r: string) => l + widths.map(w => "─".repeat(w + 2)).join(m) + r
  const row = (cells: string[]) => `│ ${cells.map((c, i) => cell(c, widths[i]!)).join(" │ ")} │`
  return [
    `${task.id} · ${changed}`,
    rule("┌", "┬", "┐"), row(["#", "state", "step"]), rule("├", "┼", "┤"),
    ...task.steps.map(s => row([String(s.n), stateOf(s), s.title])),
    rule("└", "┴", "┘"),
    `Next: ${next}`,
    ...details,
  ].join("\n")
}

export function stepCardHtml(task: Task, changed: string, next: string, details: readonly string[] = []): string {
  const rows = task.steps.map(s =>
    `<tr class="${stepClass[s.status]}"><td>${s.n}</td><td><span class="pill">${stateOf(s)}</span></td><td>${escape(s.title)}</td></tr>`
  ).join("\n")
  const closed = task.steps.filter(s => stepClass[s.status] === "done").length
  const percent = Math.round(closed / (task.steps.length || 1) * 100)
  // the bar says the progress; the command to type is set apart
  const lines = details.filter(l => !l.startsWith("Progress:")).map(l =>
    l.startsWith("Do: ") ? `<p>Do: <code>${escape(l.slice(4))}</code></p>` : `<p${l.includes("stale") ? ' class="warn"' : ""}>${escape(l)}</p>`)
  return page(`${task.id} steps`, `<h1>${escape(`${task.id} — ${task.title}`)}</h1>
<p>${escape(changed)}</p>
<div class="progress"><div class="track"><i style="width:${percent}%"></i></div><strong>${closed}/${task.steps.length} done</strong></div>
<table class="steps">
<tr><th>#</th><th>state</th><th>step</th></tr>
${rows}
</table>
<div class="next">Next: ${escape(next)}</div>
${lines.join("\n")}`)
}

// What happens now, in one line
export function nextLine(task: Task): string {
  const of = (...status: StepStatus[]) => task.steps.filter(s => status.includes(s.status))
  const name = (s: Task["steps"][number]) => `step ${s.n}: ${s.title}`
  const failed = of("failed")[0]
  if (failed) return `fix ${name(failed)}, then tm run --retry ${failed.n}`
  const blocked = of("blocked")[0]
  if (blocked) return `answer the question on ${name(blocked)}`
  const review = of("review")[0]
  if (review) return `accept ${name(review)}`
  const current = of("running", "active")[0] ?? of("pending")[0]
  return current ? name(current) : "nothing: every step is closed"
}

const html = (width: number) => `<td class="bar"><i style="width:${Math.round(width * 100)}%"></i></td>`

export function reportHtml(r: Report): string {
  const share = (v: number, max: number) => max > 0 ? v / max : 0
  const longest = Math.max(0, ...r.stats.steps.map(x => x.ms ?? 0))
  const most = Math.max(0, ...r.models.map(sumTokens))
  const table = (head: string[], rows: string[]) =>
    `<table><tr>${head.map(h => `<th>${h}</th>`).join("")}</tr>\n${rows.join("\n")}\n</table>`
  const tokens = (t: Tokens) => [t.input, t.output, t.cacheRead, t.cacheWrite].map(v => `<td>${count(v)}</td>`).join("")
  const found = findings(r.audit)
  return page(`${r.task} report`, [
    `<h1>📊 ${escape(`${r.task} — ${r.title}`)}</h1>`,
    `<p>${headline(r.stats)}</p>`,
    "<h2>⏱️ Steps</h2>",
    table(["step", "time", "retries", ""], r.stats.steps.map(x =>
      `<tr><td>${MARKS[x.status]} ${x.n}. ${escape(x.title)}</td><td>${formatDuration(x.ms)}</td><td>${x.retries}</td>${html(share(x.ms ?? 0, longest))}</tr>`
    )),
    "<h2>🪙 Tokens</h2>",
    r.models.length
      ? table(["provider · model", "input", "output", "cache read", "cache write", ""], [
        ...r.models.map(m => `<tr><td>${escape(`${m.provider} · ${m.model}`)}</td>${tokens(m)}${html(share(sumTokens(m), most))}</tr>`),
        `<tr><th>total</th>${tokens(r.total)}<td></td></tr>`,
      ]) + `\n<p>${costs(r).join(" · ")}</p>`
      : "<p>unknown: no session log with usage was found</p>",
    `<p>${r.sessions.length - r.missing.length} of ${r.sessions.length} session(s) read</p>`,
    ...r.missing.map(id => `<p>⚠️ no usage for session ${escape(id)}</p>`),
    `<h2>🔍 Audit (${r.audit.calls} tool calls checked, Claude only)</h2>`,
    !r.audit.calls ? "<p>unknown: no tool calls could be read</p>"
      : !found.length ? "<p>no findings</p>"
      : table(["finding", "count"], found.map(f => `<tr><td>${f.label}</td><td>${f.count}</td></tr>`)),
  ].join("\n"))
}

// The line the agent puts in its reply so Orca shows the file
export const cardLine = (file: string, title: string) => `::orca-visual{file="${file}" title="${title.replace(/["{}]/g, "")}"}`
