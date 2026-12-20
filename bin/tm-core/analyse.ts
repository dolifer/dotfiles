// tm-core/analyse.ts — JSONL session analyser for tm analyse

import { isBlobDump, isSleepWait } from "../tm-plugin/tm-core/audit.ts"

export type ToolCall = {
  toolUseId: string
  name: string
  input: Record<string, unknown>
  timestamp: string
  durationMs?: number
}

export type Turn = {
  turnIndex: number
  startTs: string
  durationMs: number
  messageCount: number
  toolCalls: ToolCall[]
  model?: string
  promptTokens?: number
  outputTokens?: number
}

export type WastePattern = {
  kind: "re-read"       // same file read twice without an intervening write
      | "poll-loop"     // same tool+input repeated N times
      | "edit-revert"   // file edited then restored to prior content
      | "abandon"       // tool call started but no result recorded
      | "re-read-after-edit"  // file re-read immediately after editing it
      | "blob-dump"     // base64 or a large byte range printed into the transcript
  count: number
  examples: string[]    // human-readable description of instances
}

export type SessionSummary = {
  sessionId: string
  projectRoot: string
  aiTitle?: string
  startTs: string
  endTs: string
  durationMinutes: number
  turns: number
  totalToolCalls: number
  uniqueTools: string[]
  topTools: Array<{ tool: string; count: number }>
  wastePatterns: WastePattern[]
  taskRefs: string[]    // TM-NNN ids found in user messages or tool inputs
  compacted: boolean    // session was compacted (compact boundary or derived-from via compact)
}

// ── JSONL parsing ─────────────────────────────────────────────────────────────

type JsonlEvent = Record<string, unknown>

export function parseJsonl(raw: string): JsonlEvent[] {
  return raw.split("\n")
    .filter(l => l.trim())
    .flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
}

function toolCallsOf(ev: JsonlEvent): ToolCall[] {
  const timestamp = ev.timestamp
  if (typeof timestamp !== "string") return []
  if (ev.type === "call-started") {
    return [{
      toolUseId: ev.toolUseId as string,
      name: ev.name as string,
      input: (ev.input ?? {}) as Record<string, unknown>,
      timestamp,
    }]
  }
  const content = (ev.message as { content?: unknown } | undefined)?.content
  if (ev.type !== "assistant" || !Array.isArray(content)) return []
  return content.filter(b => b?.type === "tool_use").map(b => ({
    toolUseId: b.id, name: b.name, input: b.input ?? {}, timestamp,
  }))
}

// ── Session summary extraction ────────────────────────────────────────────────

const TASK_ID_RE = /TM-\d{3,4}/g

export function extractSessionSummary(events: JsonlEvent[]): SessionSummary {
  const sessionId = (events[0]?.sessionId ?? events[0]?.["sessionId"] ?? "unknown") as string

  let aiTitle: string | undefined
  let projectRoot = ""
  let compacted = false
  const timestamps: string[] = []
  const toolCalls: ToolCall[] = []
  const seenCalls = new Set<string>()
  const taskRefs = new Set<string>()
  const turns: Array<{ durationMs: number; messageCount: number; ts: string }> = []
  let totalPromptTokens = 0
  let totalOutputTokens = 0

  for (const ev of events) {
    const type = ev.type as string

    if (type === "ai-title") {
      aiTitle = ev.aiTitle as string
    }

    // Remote Control sessions start with a derived-from via "launch": only "compact" counts
    if (type === "derived-from") {
      const sources = (ev.sessions ?? []) as Array<{ via?: string }>
      if (sources.some(s => s.via === "compact")) compacted = true
    }
    if (type === "system" && ev.subtype === "compact_boundary") compacted = true

    // call-started exists only in newer transcripts and misses some calls;
    // tool_use blocks are in all of them. Read both, count each id once.
    for (const call of toolCallsOf(ev)) {
      if (seenCalls.has(call.toolUseId)) continue
      seenCalls.add(call.toolUseId)
      timestamps.push(call.timestamp)
      toolCalls.push(call)
      for (const m of JSON.stringify(call.input).matchAll(TASK_ID_RE)) taskRefs.add(m[0])
    }

    if (type === "system" && (ev.subtype as string) === "turn_duration") {
      const ts = ev.timestamp as string
      timestamps.push(ts)
      turns.push({
        durationMs: ev.durationMs as number,
        messageCount: ev.messageCount as number,
        ts,
      })
      if (ev.cwd) projectRoot = ev.cwd as string
    }

    // scan user messages for task refs
    if (type === "user") {
      const content = JSON.stringify((ev.message as any)?.content ?? "")
      for (const m of content.matchAll(TASK_ID_RE)) taskRefs.add(m[0])
    }

    // token counts from api-request
    if (type === "api-request") {
      const usage = (ev as any).params?.usage
      if (usage) {
        totalPromptTokens  += usage.input_tokens ?? 0
        totalOutputTokens  += usage.output_tokens ?? 0
      }
    }
  }

  toolCalls.sort((a, b) => a.timestamp.localeCompare(b.timestamp))

  // ── annotate tool call durations ────────────────────────────────────────────
  // The JSONL doesn't store result times directly; approximate from next call-started
  for (let i = 0; i < toolCalls.length; i++) {
    const next = toolCalls[i + 1]
    if (next) {
      const start = new Date(toolCalls[i].timestamp).getTime()
      const end   = new Date(next.timestamp).getTime()
      if (end > start && end - start < 300_000) {
        toolCalls[i] = { ...toolCalls[i], durationMs: end - start }
      }
    }
  }

  timestamps.sort()
  const startTs = timestamps[0] ?? new Date().toISOString()
  const endTs   = timestamps[timestamps.length - 1] ?? startTs
  const durationMinutes = Math.round(
    (new Date(endTs).getTime() - new Date(startTs).getTime()) / 60_000
  )

  // ── tool frequency ───────────────────────────────────────────────────────────
  const toolCount = new Map<string, number>()
  for (const tc of toolCalls) {
    toolCount.set(tc.name, (toolCount.get(tc.name) ?? 0) + 1)
  }
  const topTools = [...toolCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([tool, count]) => ({ tool, count }))

  // ── waste pattern detection ──────────────────────────────────────────────────
  const wastePatterns = detectWastePatterns(toolCalls)

  return {
    sessionId,
    projectRoot,
    aiTitle,
    startTs,
    endTs,
    durationMinutes,
    turns: turns.length,
    totalToolCalls: toolCalls.length,
    uniqueTools: [...toolCount.keys()],
    topTools,
    wastePatterns,
    taskRefs: [...taskRefs],
    compacted,
  }
}

// ── Waste pattern detection ───────────────────────────────────────────────────

function detectWastePatterns(calls: ToolCall[]): WastePattern[] {
  const patterns: WastePattern[] = []

  // re-read: same file Read without an intervening Edit/Write
  {
    const lastReadAt = new Map<string, number>()   // path → index
    const lastWriteAt = new Map<string, number>()  // path → index
    const reReads: string[] = []

    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]
      const path = (c.input.file_path ?? c.input.path ?? "") as string
      if (!path) continue

      if (c.name === "Read") {
        const lastRead  = lastReadAt.get(path)
        const lastWrite = lastWriteAt.get(path) ?? -1
        if (lastRead !== undefined && lastWrite < lastRead) {
          reReads.push(`${c.name}("${shorten(path)}") at call #${i} (last read: #${lastRead}, no write in between)`)
        }
        lastReadAt.set(path, i)
      }
      if (c.name === "Edit" || c.name === "Write") {
        lastWriteAt.set(path, i)
      }
    }

    if (reReads.length) {
      patterns.push({ kind: "re-read", count: reReads.length, examples: reReads.slice(0, 5) })
    }
  }

  // re-read-after-edit: Read immediately after Edit/Write on same file
  {
    const instances: string[] = []
    for (let i = 1; i < calls.length; i++) {
      const prev = calls[i - 1]
      const curr = calls[i]
      const prevPath = (prev.input.file_path ?? prev.input.path ?? "") as string
      const currPath = (curr.input.file_path ?? curr.input.path ?? "") as string
      if (
        (prev.name === "Edit" || prev.name === "Write") &&
        curr.name === "Read" &&
        prevPath === currPath && prevPath
      ) {
        instances.push(`Read("${shorten(currPath)}") at call #${i} immediately after ${prev.name}`)
      }
    }
    if (instances.length) {
      patterns.push({ kind: "re-read-after-edit", count: instances.length, examples: instances.slice(0, 5) })
    }
  }

  // poll-loop: same tool+key-input repeated ≥3 times within a window
  {
    const sigCounts = new Map<string, number[]>()
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i]
      const sig = callSignature(c)
      const arr = sigCounts.get(sig) ?? []
      arr.push(i)
      sigCounts.set(sig, arr)
    }
    const pollExamples: string[] = []
    for (const [sig, indices] of sigCounts) {
      if (indices.length >= 3) {
        pollExamples.push(`"${sig.slice(0, 200)}" called ${indices.length}× at calls #${indices.slice(0,3).join(", ")}…`)
      }
    }
    let total = pollExamples.reduce((n, ex) => {
      const m = ex.match(/called (\d+)×/)
      return n + (m ? parseInt(m[1]) : 0)
    }, 0)
    // a command already counted above as repeated is not counted again
    calls.forEach((c, i) => {
      if (c.name !== "Bash" || !isSleepWait(c.input.command as string ?? "")) return
      if ((sigCounts.get(callSignature(c))?.length ?? 0) >= 3) return
      total++
      pollExamples.push(`Bash sleep-wait at call #${i}: "${(c.input.description ?? c.input.command) as string}"`.slice(0, 200))
    })
    if (pollExamples.length) {
      patterns.push({ kind: "poll-loop", count: total, examples: pollExamples.slice(0, 5) })
    }
  }

  // blob-dump: encoded or bulk bytes printed into the transcript, paid for again on every later turn
  {
    const blobs: string[] = []
    calls.forEach((c, i) => {
      const command = c.input.command as string ?? ""
      if (c.name === "Bash" && isBlobDump(command)) blobs.push(`Bash at call #${i}: "${command.replace(/\s+/g, " ")}"`.slice(0, 200))
    })
    if (blobs.length) patterns.push({ kind: "blob-dump", count: blobs.length, examples: blobs.slice(0, 5) })
  }

  return patterns
}

/** The whole input, so calls that differ only past a prefix stay distinct. Bash's free-text description is ignored. */
function callSignature(c: ToolCall): string {
  if (c.name === "Bash") return `Bash:${(c.input.command as string ?? "").trim()}`
  return `${c.name}:${JSON.stringify(c.input)}`
}

function shorten(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, "~")
}

// ── Cross-session aggregation ─────────────────────────────────────────────────

export type TaskAnalysis = {
  taskId: string
  sessions: SessionSummary[]
  totalMinutes: number
  totalToolCalls: number
  totalTurns: number
  allWastePatterns: WastePattern[]  // merged across sessions
  topTools: Array<{ tool: string; count: number }>
  recommendations: string[]
}

export function aggregateSessions(taskId: string, summaries: SessionSummary[]): TaskAnalysis {
  const totalMinutes   = summaries.reduce((n, s) => n + s.durationMinutes, 0)
  const totalToolCalls = summaries.reduce((n, s) => n + s.totalToolCalls, 0)
  const totalTurns     = summaries.reduce((n, s) => n + s.turns, 0)

  // merge tool counts
  const toolCount = new Map<string, number>()
  for (const s of summaries) {
    for (const { tool, count } of s.topTools) {
      toolCount.set(tool, (toolCount.get(tool) ?? 0) + count)
    }
  }
  const topTools = [...toolCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([tool, count]) => ({ tool, count }))

  // merge waste patterns
  const wasteByKind = new Map<string, WastePattern>()
  for (const s of summaries) {
    for (const wp of s.wastePatterns) {
      const existing = wasteByKind.get(wp.kind)
      if (existing) {
        wasteByKind.set(wp.kind, {
          kind: wp.kind,
          count: existing.count + wp.count,
          examples: [...existing.examples, ...wp.examples].slice(0, 8),
        })
      } else {
        wasteByKind.set(wp.kind, { ...wp })
      }
    }
  }

  const allWastePatterns = [...wasteByKind.values()]
  const recommendations  = buildRecommendations(topTools, allWastePatterns, summaries)

  return { taskId, sessions: summaries, totalMinutes, totalToolCalls, totalTurns, allWastePatterns, topTools, recommendations }
}

function buildRecommendations(
  topTools: Array<{ tool: string; count: number }>,
  waste: WastePattern[],
  sessions: SessionSummary[],
): string[] {
  const recs: string[] = []

  const reRead = waste.find(w => w.kind === "re-read")
  if (reRead && reRead.count >= 3) {
    recs.push(`${reRead.count} redundant re-reads detected. Batch reads at session start or pass content forward rather than re-reading.`)
  }

  const reReadEdit = waste.find(w => w.kind === "re-read-after-edit")
  if (reReadEdit && reReadEdit.count >= 2) {
    recs.push(`${reReadEdit.count} re-reads immediately after edits — Edit/Write already confirms success; remove the verification reads.`)
  }

  const poll = waste.find(w => w.kind === "poll-loop")
  if (poll) {
    recs.push(`Poll loop detected (${poll.count} repeated calls). Use background tasks + notifications rather than polling.`)
  }

  const blob = waste.find(w => w.kind === "blob-dump")
  if (blob) {
    recs.push(`${blob.count} command(s) printed base64 or a large byte range into the transcript. Move files with a transfer tool (scp, gh, a staging/upload tool) or write them to disk; every later turn re-reads that output.`)
  }

  const readCount = topTools.find(t => t.tool === "Read")?.count ?? 0
  const editCount = topTools.find(t => t.tool === "Edit")?.count ?? 0
  const totalCalls = topTools.reduce((n, t) => n + t.count, 0)
  if (readCount > 0 && totalCalls > 0 && readCount / totalCalls > 0.4) {
    recs.push(`Read calls are ${Math.round(readCount/totalCalls*100)}% of all tool use. Consider wider context at session start to reduce incremental reads.`)
  }

  if (sessions.length > 1) {
    recs.push(`Task spanned ${sessions.length} sessions. Add a richer handoff prompt so the next session starts with full context and skips re-discovery reads.`)
  }

  const compacted = sessions.filter(s => s.compacted)
  if (compacted.length) {
    recs.push(`${compacted.length} session(s) were compacted. Long sessions lose context — split at natural step boundaries to avoid compaction mid-step.`)
  }

  if (!recs.length) {
    recs.push("No significant waste patterns detected. Session efficiency looks good.")
  }

  return recs
}
