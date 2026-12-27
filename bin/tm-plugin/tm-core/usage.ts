// tm-core/usage.ts — current context use of a session, one reader per provider
// Each reads the last usage in the log. null means unknown, never zero.

export type Usage = { tokens: number | null; window: number | null }

export const UNKNOWN_USAGE: Usage = { tokens: null, window: null }

type Json = Record<string, any>

const count = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null

// The newest line pick accepts. Lines that do not parse (a half-written last one) are skipped.
function last(log: string, pick: (entry: Json) => Usage | null): Usage {
  const lines = log.split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry: unknown
    try {
      entry = JSON.parse(lines[i])
    } catch {
      continue
    }
    const usage = entry && typeof entry === "object" ? pick(entry as Json) : null
    if (usage) return usage
  }
  return UNKNOWN_USAGE
}

// Claude mod: $.session.usage().context
export function claudeModUsage(context: { tokens?: number | null; window?: number | null } | undefined): Usage {
  return { tokens: count(context?.tokens), window: count(context?.window) }
}

// Claude transcript. It records no window size, so pass it when known.
export function claudeUsage(transcript: string, window: number | null = null): Usage {
  return last(transcript, e => {
    const u = e.type === "assistant" && !e.isSidechain ? e.message?.usage : null
    if (!u) return null
    const tokens = count(
      (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0),
    )
    return tokens === null ? null : { tokens, window }
  })
}

// Codex rollout: token_count events. The format is documented as unstable.
export function codexUsage(rollout: string): Usage {
  return last(rollout, e => {
    const info = e.payload?.type === "token_count" ? e.payload.info : null
    const tokens = count(info?.last_token_usage?.total_tokens)
    return tokens === null ? null : { tokens, window: count(info.model_context_window) }
  })
}

// Copilot events.jsonl: usage_record. inputTokens already holds the cached ones.
export function copilotUsage(events: string): Usage {
  return last(events, e => {
    const u = e.type === "session.usage_record" ? e.data?.usage : null
    const input = count(u?.inputTokens)
    if (input === null || u.initiator === "sub-agent") return null
    return { tokens: input + (u.outputTokens ?? 0), window: count(u.maxPromptTokens) }
  })
}
