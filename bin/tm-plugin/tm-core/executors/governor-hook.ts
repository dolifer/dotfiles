// tm-core/executors/governor-hook.ts — `tm hook <provider>`: run after each tool call.
// Over the hard limit it tells an Orca worker, once, to hand off. It never aborts a worker or refuses a call.
// A Codex or Copilot main session with a task is told at both limits; Claude's is restarted by the mod.
// Pure: tm.ts reads the files and records the events.

import { claudeUsage, codexUsage, copilotUsage } from "../usage.ts"
import type { Usage } from "../usage.ts"

export const HOOK_PROVIDERS = ["claude", "codex", "copilot"] as const
export type HookProvider = typeof HOOK_PROVIDERS[number]
export const isHookProvider = (v: unknown): v is HookProvider => HOOK_PROVIDERS.includes(v as HookProvider)

type Json = Record<string, any>

// A Claude transcript records no window size. Assume the smallest, so a 200k worker is never left with almost no room.
export const CLAUDE_ASSUMED_WINDOW = 200_000

const SAFE_ID = /^[A-Za-z0-9_-]+$/

// The session and its log, from the hook's stdin; null when there is nothing to do
export function hookSession(provider: HookProvider, stdin: string, home: string): { sessionId: string; log: string } | null {
  let p: Json
  try { p = JSON.parse(stdin) } catch { return null }
  const sessionId = p?.session_id ?? p?.sessionId
  if (typeof sessionId !== "string" || !SAFE_ID.test(sessionId)) return null
  if (p.agent_id) return null               // a Claude subagent: the mod governs it, not this hook
  const log = provider === "copilot" ? `${home}/.copilot/session-state/${sessionId}/events.jsonl` : p.transcript_path
  return typeof log === "string" && log ? { sessionId, log } : null
}

export function hookUsage(provider: HookProvider, log: string): Usage {
  return provider === "claude" ? claudeUsage(log, CLAUDE_ASSUMED_WINDOW) : provider === "codex" ? codexUsage(log) : copilotUsage(log)
}

const texts = (content: unknown): string =>
  typeof content === "string" ? content
    : Array.isArray(content) ? content.map(c => typeof c?.text === "string" ? c.text : "").join("\n") : ""

// What the person or Orca said to the session; never tool output, which may quote another worker's task
function userText(provider: HookProvider, e: Json): string {
  if (provider === "claude") return e.type === "user" && !e.isSidechain ? texts(e.message?.content) : ""
  if (provider === "copilot") return e.type === "user.message" ? texts(e.data?.content) : ""
  return e.payload?.type === "message" && e.payload.role === "user" ? texts(e.payload.content) : ""
}

export type Worker = { readonly taskId: string; readonly step: number; readonly dispatch?: string }

// The tm step this session works on, from Orca's preamble: the newest one wins
export function workerStep(provider: HookProvider, log: string): Worker | null {
  const lines = log.split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes("dispatched worker")) continue
    let text = ""
    try { text = userText(provider, JSON.parse(lines[i])) } catch { continue }
    if (!text.includes("You are a dispatched worker")) continue
    const step = text.match(/^tm ([A-Za-z]+-\d+) step (\d+):/m)
    if (!step) return null
    const dispatch = text.match(/--dispatch-id (ctx_[A-Za-z0-9]+)/)?.[1]
    return { taskId: step[1], step: Number(step[2]), ...(dispatch ? { dispatch } : {}) }
  }
  return null
}

export function wrapUpText(w: Worker): string {
  return [
    `tm context governor: this worker is over its context limit. Reach a clean point (no half-edited file), start no new work, then:`,
    `1. Save a handoff note for the worker that continues step ${w.step} (done, left, traps, files): pipe it to \`TM_ROLE=worker tm handoff ${w.step} --from-stdin --task ${w.taskId}\`.`,
    `2. Report with \`orca orchestration send --type worker_done --outcome failed --subject "step ${w.step} handoff" --body "HANDOFF: <done; left>"\`, using the ids from your preamble.`,
    `3. Stop.`,
  ].join("\n")
}

// These sessions cannot clear themselves, so the user starts the next one
export function mainWrapUpText(provider: HookProvider, taskId: string, isHard: boolean): string {
  return [
    `tm context governor: this session is over its ${isHard ? "hard" : "soft"} context limit. ` +
      (isHard ? "Reach a clean point (no half-edited file) and start no new work, then:" : `Finish the active step of ${taskId} and close it, start no other step, then:`),
    `1. Save the handoff (## Decisions made, ## Traps to avoid, ## Files touched, ## Next step): pipe it to \`tm checkpoint ${taskId} --handoff-stdin "<one line>"\`.`,
    `2. Tell the user that the context is full and that a new ${provider === "copilot" ? "Copilot" : "Codex"} session in this folder continues with: tm resume ${taskId}`,
    `3. Stop.`,
  ].join("\n")
}

export function hookOutput(provider: HookProvider, note: string | null): string {
  if (provider === "copilot") return JSON.stringify(note ? { additionalContext: note } : {})
  return note ? JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: note } }) : ""
}

// ── hook files ───────────────────────────────────────────────────────────────

export const hookFile = (provider: HookProvider, home: string): string =>
  provider === "claude" ? `${home}/.claude/settings.json`
    : provider === "codex" ? `${home}/.codex/hooks.json`
    : `${home}/.copilot/hooks/tm.json`           // tm's own file: Orca keeps orca.json beside it

// What Claude and Codex show while the hook runs, and Codex lists in /hooks. Copilot's hook format has no such field.
export const HOOK_NAME = "tm context governor"

export const hookCommand = (provider: HookProvider, home: string) => `"${home}/.local/bin/tm" hook ${provider}`
const isOurs = (provider: HookProvider, command: unknown) =>
  typeof command === "string" && new RegExp(`\\btm"? hook ${provider}\\b`).test(command)

function parse(raw: string | null): Json | null {
  if (raw === null || !raw.trim()) return {}
  try {
    const d = JSON.parse(raw)
    return d && typeof d === "object" && !Array.isArray(d) ? d : null
  } catch { return null }
}

// Where tm's hook sits in the file: [group, hook] under PostToolUse; null when it is not there
export function findHook(provider: HookProvider, raw: string | null): { group: number; hook: number } | null {
  const d = parse(raw)
  if (!d) return null
  if (provider === "copilot") {
    const at = (d.hooks?.postToolUse ?? []).findIndex((h: Json) => isOurs(provider, h?.bash))
    return at < 0 ? null : { group: at, hook: 0 }
  }
  for (const [group, g] of (d.hooks?.PostToolUse ?? []).entries()) {
    const hook = (g?.hooks ?? []).findIndex((h: Json) => isOurs(provider, h?.command))
    if (hook >= 0) return { group, hook }
  }
  return null
}

// The file with tm's hook added after whatever is there, or an older tm entry brought up to date where it is
// (its other fields, such as a changed timeout, stay). Null when nothing changes. Throws on a file it cannot read.
export function withHook(provider: HookProvider, raw: string | null, home: string): string | null {
  const d = parse(raw)
  if (!d) throw new Error(`${hookFile(provider, home)} is not a JSON object: fix it first`)
  const command = hookCommand(provider, home)
  const event = provider === "copilot" ? "postToolUse" : "PostToolUse"
  const at = findHook(provider, raw)
  if (at) {
    const group = d.hooks[event][at.group]
    const old = provider === "copilot" ? group : group.hooks[at.hook]
    const wanted = provider === "copilot" ? { bash: command } : { command, statusMessage: HOOK_NAME }
    if (Object.entries(wanted).every(([k, v]) => old[k] === v)) return null
    Object.assign(old, wanted)
    return JSON.stringify(d, null, 2) + "\n"
  }
  const entry = provider === "copilot"
    ? { type: "command", bash: command, timeoutSec: 10 }
    : { hooks: [{ type: "command", command, timeout: 10, statusMessage: HOOK_NAME }] }
  const hooks = { ...d.hooks, [event]: [...(d.hooks?.[event] ?? []), entry] }
  return JSON.stringify({ ...(provider === "copilot" ? { version: 1 } : {}), ...d, hooks }, null, 2) + "\n"
}

// Codex skips a hook it has not been told to trust, silently. It records trust per file, event and position.
// This sees only that a hash is recorded, not that it is the current one: ask Codex (codex-trust.ts) when possible.
export function codexTrusted(configToml: string | null, path: string, at: { group: number; hook: number }): boolean {
  const table = `[hooks.state."${path}:post_tool_use:${at.group}:${at.hook}"]`
  const after = (configToml ?? "").split(table)[1]
  return !!after && /^\s*trusted_hash\s*=/m.test(after.split(/^\[/m)[0])
}
