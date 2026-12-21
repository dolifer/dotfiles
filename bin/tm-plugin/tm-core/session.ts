// tm-core/session.ts — what `tm audit` and `tm cost` read from a session transcript

import type { AuditCall } from "./audit.ts"

type Block = { type?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; is_error?: boolean }
type Entry = Record<string, unknown>

const blocks = (e: Entry): Block[] => {
  const content = (e.message as { content?: unknown } | undefined)?.content
  return Array.isArray(content) ? content as Block[] : []
}

export function transcriptCalls(entries: readonly Entry[]): AuditCall[] {
  const all = entries.filter(e => !e.isSidechain).flatMap(blocks)
  const failed = new Set(all.filter(b => b.type === "tool_result" && b.is_error).map(b => b.tool_use_id))
  return all.filter(b => b.type === "tool_use").map(b => ({ name: b.name ?? "", input: b.input ?? {}, isError: failed.has(b.id) }))
}

// Tokens in context after the last reply; undefined before the first one
export function contextTokens(entries: readonly Entry[]): number | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const u = (entries[i].message as { usage?: Record<string, number> } | undefined)?.usage
    if (entries[i].isSidechain || !u) continue
    return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0)
  }
  return undefined
}
