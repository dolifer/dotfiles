// tm-core/routing.ts — which provider and model runs a step, by the step's kind. Pure.

export const STEP_KINDS = ["plan", "review", "security", "infra", "implement", "test", "docs", "search", "other"] as const
export type StepKind = typeof STEP_KINDS[number]

export function isStepKind(s: unknown): s is StepKind {
  return typeof s === "string" && (STEP_KINDS as readonly string[]).includes(s)
}

// model ids change often, so they are plain strings
export type Route = { readonly agent: string; readonly model: string; readonly effort?: string }

export const DEFAULT_PROVIDERS: readonly string[] = ["claude", "codex", "copilot"]

export const DEFAULT_ROUTING: Readonly<Record<StepKind, Route>> = {
  plan:      { agent: "claude",  model: "opus", effort: "high" },
  review:    { agent: "claude",  model: "opus", effort: "high" },
  security:  { agent: "claude",  model: "opus", effort: "high" },
  infra:     { agent: "claude",  model: "opus", effort: "low" },
  implement: { agent: "codex",   model: "gpt-6.3-astra" },
  test:      { agent: "codex",   model: "gpt-6.3-astra" },
  docs:      { agent: "codex",   model: "gpt-6.3-astra" },
  search:    { agent: "copilot", model: "auto" },
  other:     { agent: "claude",  model: "opus", effort: "low" },
}

export type RoutingConfig = {
  readonly providers?: readonly string[]
  readonly routing?: Readonly<Record<string, Partial<Route> | undefined>>
}

export type Explicit = { readonly agent?: string; readonly model?: string; readonly effort?: string }

export type PickedRoute = {
  readonly kind: StepKind
  readonly agent: string
  readonly model?: string      // absent: the agent's own default
  readonly effort?: string
  readonly fallbackFrom?: string
}

const str = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v.trim() : undefined

// The table entry for a kind: the user's, else the default. A malformed saved entry is ignored.
export function tableRoute(kind: StepKind, cfg: RoutingConfig): Route {
  const own = cfg.routing?.[kind]
  const agent = str(own?.agent), model = str(own?.model)
  if (!agent || !model) return DEFAULT_ROUTING[kind]
  const effort = str(own?.effort)
  return { agent, model, ...(effort ? { effort } : {}) }
}

// What claude falls back to for a kind: its default when that is claude, else opus low
export function claudeFallback(kind: StepKind): Route {
  const d = DEFAULT_ROUTING[kind]
  return d.agent === "claude" ? d : { agent: "claude", model: "opus", effort: "low" }
}

// Claude names map to the three tiers subagents and `--model` take
export function claudeAlias(model?: string): "haiku" | "sonnet" | "opus" {
  const m = (model ?? "").toLowerCase()
  return m.includes("haiku") ? "haiku" : m.includes("opus") ? "opus" : "sonnet"
}

// claude is the fallback, so it counts as enabled and installed. A step's own agent/model/effort
// wins over the table; an agent named by a step skips the enabled list but still must be installed.
export function pickRoute(kindIn: string | undefined, cfg: RoutingConfig, installed: readonly string[], explicit: Explicit = {}): PickedRoute {
  const kind: StepKind = isStepKind(kindIn) ? kindIn : "other"
  const base = tableRoute(kind, cfg)
  const agent = str(explicit.agent) ?? base.agent
  const enabled = cfg.providers ?? DEFAULT_PROVIDERS
  const usable = agent === "claude" || (installed.includes(agent) && (!!str(explicit.agent) || enabled.includes(agent)))
  if (!usable) {
    const fb = claudeFallback(kind)
    return { kind, ...fb, fallbackFrom: agent }        // the step's model and effort were meant for that agent
  }
  const other = agent !== base.agent                       // base.model belongs to another agent
  const model = str(explicit.model) ?? (other ? undefined : base.model)
  const effort = str(explicit.effort) ?? (other || !model ? undefined : base.effort)
  return { kind, agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

// No Orca: only claude subagents exist, so a non-claude route runs as claude, named once by the caller
export function subagentRoute(kind: string | undefined, cfg: RoutingConfig, explicit: Explicit = {}): PickedRoute {
  const r = pickRoute(kind, cfg, ["claude"], explicit)
  return { ...r, model: claudeAlias(r.model) }
}

// ── validation for the config setter ─────────────────────────────────────────

const AGENT_ID = /^[a-z][a-z0-9_-]*$/
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/
const EFFORT = /^[a-z]+$/

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

export function parseProviders(raw: string): Parsed<string[]> {
  const list = [...new Set(raw.split(/[\s,]+/).filter(Boolean))]
  if (!list.length) return { ok: false, error: "providers needs at least one agent id, e.g. claude,codex,copilot" }
  const bad = list.find(a => !AGENT_ID.test(a))
  if (bad) return { ok: false, error: `providers: "${bad}" is not an agent id (lowercase letters, digits, - and _)` }
  return { ok: true, value: list }
}

// "<kind> <agent> <model> [effort]" or "<kind> default"
export function parseRouteSetting(raw: string): Parsed<{ kind: StepKind; route: Route | null }> {
  const [kind, agent, model, effort, ...extra] = raw.trim().split(/\s+/)
  const usage = `usage: routing <kind> <agent> <model> [effort]   (or: routing <kind> default)`
  if (!kind) return { ok: false, error: usage }
  if (!isStepKind(kind)) return { ok: false, error: `routing: unknown kind "${kind}". Kinds: ${STEP_KINDS.join(", ")}` }
  if (agent === "default" && !model) return { ok: true, value: { kind, route: null } }
  if (!agent || !model) return { ok: false, error: `routing ${kind}: needs an agent and a model; ${usage}` }
  if (extra.length) return { ok: false, error: `routing ${kind}: too many values; ${usage}` }
  if (!AGENT_ID.test(agent)) return { ok: false, error: `routing ${kind}: "${agent}" is not an agent id (lowercase letters, digits, - and _)` }
  if (!MODEL_ID.test(model)) return { ok: false, error: `routing ${kind}: "${model}" is not a model id` }
  if (effort !== undefined && !EFFORT.test(effort)) return { ok: false, error: `routing ${kind}: effort "${effort}" must be a word such as low, medium, high, xhigh` }
  return { ok: true, value: { kind, route: { agent, model, ...(effort ? { effort } : {}) } } }
}

export function formatRoute(r: { agent: string; model?: string; effort?: string }): string {
  return [r.agent, r.model, r.effort].filter(Boolean).join(" ")
}
