// tm-core/executors/orca.ts — run tm steps as Orca workers (Orca 1.4.x orchestration CLI).
// tm still decides everything (coordinator.ts); this file only maps decisions onto Orca:
// one Orca Run per task, one Orca Task per step (attempts are workers on it), worker questions as Orca
// decision gates (they reach the Orca phone app), worker_done messages as wake-ups.
// All Orca calls live here, so a CLI change touches one file. Ids are kept in <task>/orca.json
// so an interrupted run reconnects instead of creating duplicates.

import { pickRoute } from "../routing.ts"

export type OrcaExec = (args: readonly string[]) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>

export type OrcaRoute = { readonly agent: string; readonly model?: string; readonly effort?: string }

// taskId is the step's Orca Task. Older files hold the latest attempt's task: same shape, read as is.
export type OrcaStepState = {
  readonly taskId: string
  readonly dispatchId?: string
  readonly gateId?: string
  readonly tmDispatch?: string
  readonly title?: string                    // the step title the task was made for; a re-plan that changes it drops the link
  readonly route?: OrcaRoute
  readonly status?: string                   // last status tm pushed to or read from the Orca task
}

export type OrcaState = {
  readonly repo?: boolean                    // project registered with `orca repo add`
  readonly terminal?: string                 // caller terminal handle (term_…); every orchestration call names it, unless the caller is an agent session
  readonly session?: boolean                 // not saved: the caller is an Orca agent session, so no call passes --from
  readonly runId?: string
  readonly steps: Readonly<Record<string, OrcaStepState>>
}

export const EMPTY_ORCA_STATE: OrcaState = { steps: {} }

export class OrcaError extends Error {}

// Orca refused the caller (--from named another one): retrying cannot help
export class OrcaFencedError extends OrcaError {}

// How a call names its caller: an agent session already acts as itself
export const fromArgs = (state: OrcaState): string[] => state.session ? [] : ["--from", state.terminal!]

// Worth suggesting `orca open` only when Orca could not be reached, not when it refused a request
export function looksUnreachable(message: string): boolean {
  return /not found|not running|ECONNREFUSED|connect|socket|exit 127|no such file/i.test(message)
}

export function parseOrcaState(raw: string | null): OrcaState {
  if (!raw) return EMPTY_ORCA_STATE
  try {
    const d = JSON.parse(raw)
    return { ...(d.repo ? { repo: true } : {}), ...(d.terminal ? { terminal: d.terminal } : {}), ...(d.runId ? { runId: d.runId } : {}), steps: d.steps ?? {} }
  } catch {
    return EMPTY_ORCA_STATE
  }
}

export function serialiseOrcaState(s: OrcaState): string {
  const { session: _s, ...saved } = s
  return JSON.stringify(saved, null, 2) + "\n"
}

// Orca answers `--json` calls with {"ok":true,"result":{…}} or {"ok":false,"error":{…}}
export async function orca<T>(exec: OrcaExec, args: readonly string[]): Promise<T> {
  const r = await exec([...args, "--json"])
  let data: { ok?: boolean; result?: T; error?: { code?: string; message?: string } | string }
  try {
    data = JSON.parse(r.stdout)
  } catch {
    const text = (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`
    throw new (/consumer_fenced/.test(text) ? OrcaFencedError : OrcaError)(`orca ${args.slice(0, 2).join(" ")}: ${text}`)
  }
  if (!data.ok) {
    const e = data.error
    const msg = typeof e === "string" ? e : [e?.code, e?.message].filter(Boolean).join(": ")
    const fenced = typeof e === "object" && e?.code === "consumer_fenced"
    throw new (fenced ? OrcaFencedError : OrcaError)(`orca ${args.slice(0, 2).join(" ")}: ${msg || "failed"}`)
  }
  return data.result as T
}

const orch = (sub: string, ...rest: string[]) => ["orchestration", sub, ...rest]

// Never let Orca default to the focused tab or reuse a previous coordinator from orca.json.
export function callerTitleArgs(env: (key: string) => string | undefined, id: string, title: string, step = 0): string[] | null {
  if (env("CLAUDE_CODE_REMOTE") === "true") return null
  const session = env("ORCA_AGENT_SESSION_ID")?.trim()
  const terminal = env("ORCA_TERMINAL_HANDLE")?.trim()
  const name = (step ? `${id}: ${step}. ${title}` : `${id} · ${title}`).replace(/\s+/g, " ").trim()
  if (session) return ["chat", "rename", "--session", session, "--name", name, "--json"]
  if (terminal) return ["terminal", "rename", "--terminal", terminal, "--title", name, "--json"]
  return null
}

// Orca only works in repos it knows; adding one it already has is harmless to try
export async function ensureRepo(exec: OrcaExec, state: OrcaState, root: string): Promise<OrcaState> {
  if (state.repo) return state
  try { await orca(exec, ["repo", "add", "--path", root]) } catch { /* already registered */ }
  return { ...state, repo: true }
}

// The caller: this agent session; else the terminal we run in; else the one we made before; else a new one for the
// project. A new handle is saved through persist before anything else uses it, so a later failure never leaks another.
export async function ensureTerminal(
  exec: OrcaExec, state: OrcaState, root: string, envHandle?: string, sessionId?: string, persist?: (s: OrcaState) => Promise<void> | void,
): Promise<OrcaState> {
  if (sessionId) return { ...state, session: true }
  if (envHandle) return { ...state, terminal: envHandle }
  if (state.terminal) return state
  const r = await orca<{ handle?: string; terminal?: string | { handle?: string } }>(exec, ["terminal", "create", "--worktree", `path:${root}`])
  const handle = r.handle ?? (typeof r.terminal === "string" ? r.terminal : r.terminal?.handle)
  if (!handle) throw new OrcaError("orca terminal create: no handle in the answer")
  const next = { ...state, terminal: handle }
  await persist?.(next)
  return next
}

export async function ensureRun(exec: OrcaExec, state: OrcaState, objective: string): Promise<OrcaState> {
  if (state.runId) return state
  const r = await orca<{ runId: string }>(exec, orch("run-create", "--objective", objective, ...fromArgs(state)))
  return { ...state, runId: r.runId }
}

// The brief tells the worker how to finish in tm; this tells Orca. Both are needed:
// tm keeps the step's state, Orca's worker_done wakes the coordinator.
export function orcaFinishNote(step: number): string {
  return [
    "",
    "## Orca",
    `After your tm command succeeds, report to the coordinator through Orca:`,
    `- done: \`orca orchestration send --type worker_done --outcome succeeded --subject "step ${step} done" --body "<one line>"\``,
    `- tm ask or tm fail: \`orca orchestration send --type worker_done --outcome failed --subject "step ${step} stopped" --body "<question or reason>"\``,
  ].join("\n")
}

// Agent ids `orca agent installed` lists, asked once per process per exec. When Orca cannot say,
// the two agents every Orca 1.4 has.
const installedCache = new WeakMap<OrcaExec, Promise<readonly string[]>>()
export function installedAgents(exec: OrcaExec): Promise<readonly string[]> {
  let p = installedCache.get(exec)
  if (!p) {
    p = orca<{ agents?: { id: string }[] }>(exec, ["agent", "installed"])
      .then(r => (r.agents ?? []).map(a => a.id))
      .catch(() => ["claude", "codex"])
    installedCache.set(exec, p)
  }
  return p
}

// Orca's --model takes ids (claude-opus-5-6), not the aliases tm uses. Newest id per family, by the
// version in its label (list order is not trusted); undefined when Orca cannot list the models.
const claudeModelCache = new WeakMap<OrcaExec, Promise<ReadonlyMap<string, string> | undefined>>()
export function claudeModelIds(exec: OrcaExec): Promise<ReadonlyMap<string, string> | undefined> {
  let p = claudeModelCache.get(exec)
  if (!p) {
    p = orca<{ models?: { id: string; label?: string }[] }>(exec, ["agent", "models", "--agent", "claude"])
      .then(r => newestClaudeIds(r.models ?? [])).catch(() => undefined)
    claudeModelCache.set(exec, p)
  }
  return p
}

// Family (opus|sonnet|haiku) -> newest model id, by the version in the label; undefined when none parse
export function newestClaudeIds(models: readonly { id: string; label?: string }[]): ReadonlyMap<string, string> | undefined {
  const best = new Map<string, { id: string; v: number[] }>()
  for (const m of models) {
    const hit = /^(opus|sonnet|haiku)\s+(\d+(?:\.\d+)*)/i.exec(m.label ?? "")
    if (!hit) continue
    const fam = hit[1].toLowerCase(), v = hit[2].split(".").map(Number)
    if (!best.has(fam) || newer(v, best.get(fam)!.v)) best.set(fam, { id: m.id, v })
  }
  return best.size ? new Map([...best].map(([k, x]) => [k, x.id])) : undefined
}

// 5.10 is newer than 5.9: compare numbers part by part, a missing part counting as 0
export function newer(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d) return d > 0
  }
  return false
}

// Spec of a step's Orca Task: where the worker finds its brief, which is rewritten at every dispatch
export function stepTaskSpec(taskId: string, step: number, title: string, route: OrcaRoute & { readonly kind?: string }, briefPath: string): string {
  return [
    `tm ${taskId} step ${step}: ${title}`,
    `Route: ${[route.kind, "->", route.agent, route.model, route.effort].filter(Boolean).join(" ")}`,
    `Brief: ${briefPath}`,
    "Read that file and follow it exactly; it is your complete instructions and says how to report back.",
  ].join("\n")
}

export type StepTaskArgs = {
  readonly step: number
  readonly title: string
  readonly taskId: string                    // tm task id
  readonly route: OrcaRoute & { readonly kind?: string }
  readonly briefPath: string
  readonly deps?: readonly string[]          // Orca task ids
}

// The step's one Orca Task: its title, its deps as Orca deps, and the routed agent in the spec
export async function createStepTask(exec: OrcaExec, state: OrcaState, a: StepTaskArgs): Promise<string> {
  const r = await orca<{ taskId: string }>(exec, orch(
    "task-create", "--spec", stepTaskSpec(a.taskId, a.step, a.title, a.route, a.briefPath), "--task-title", `${a.step}. ${a.title}`,
    ...(a.deps?.length ? ["--deps", JSON.stringify(a.deps)] : []), "--run", state.runId!, ...fromArgs(state),
  ))
  return r.taskId
}

export type DispatchArgs = {
  readonly step: number
  readonly title: string
  readonly brief: string
  readonly tmDispatch: string                // tm's dispatch id (TM-001-s2-a1)
  readonly taskId?: string                   // tm task id (TM-001), for the Orca task's spec
  readonly kind?: string
  readonly agent?: string
  readonly model?: string
  readonly effort?: string
  readonly fallbackFrom?: string             // set when the route was already downgraded to claude
  readonly worktree?: string                 // default "current": steps own disjoint paths, and tm's task folder is in this checkout
  readonly onFallback?: (note: string) => Promise<void> | void   // tm records it as a task event
}

// One Orca Task per step, however many attempts: a retry puts a new worker on the same task.
// tm already decided the step is ready, so Orca deps are not used here.
export async function dispatchStep(exec: OrcaExec, state: OrcaState, d: DispatchArgs, writeSpec: (text: string) => Promise<string>): Promise<OrcaState> {
  const prev = state.steps[String(d.step)]
  if (prev?.tmDispatch === d.tmDispatch && prev.dispatchId) return state      // already started for this attempt
  const briefFile = await writeSpec(d.brief + "\n" + orcaFinishNote(d.step))

  let agent = d.agent ?? "claude", model = d.model, effort = d.effort
  if (d.fallbackFrom || !(await installedAgents(exec)).includes(agent)) {
    const wanted = d.fallbackFrom ?? agent
    const fb = pickRoute(d.kind, {}, ["claude"])
    agent = fb.agent; model = fb.model; effort = fb.effort
    await d.onFallback?.(`step ${d.step}: ${wanted} is not available in Orca, running on claude ${model ?? ""}`.trim())
  }
  if (agent === "claude" && model && /^(opus|sonnet|haiku)$/i.test(model)) {
    const id = (await claudeModelIds(exec))?.get(model.toLowerCase())
    if (!id) await d.onFallback?.(`step ${d.step}: Orca lists no claude models, started claude on Orca's default model`)
    model = id
  }
  const route: OrcaRoute = { agent, ...(model ? { model } : {}), ...(effort && model ? { effort } : {}) }

  const taskId = prev?.taskId ?? await createStepTask(exec, state, {
    step: d.step, title: d.title, taskId: d.taskId ?? "", route: { ...route, ...(d.kind ? { kind: d.kind } : {}) }, briefPath: briefFile,
  })
  const worktree = d.worktree ?? "current"
  const start = (retryOf?: string) => orca<{ dispatchId: string }>(exec, orch(
    "worker-start", "--task", taskId, "--agent", agent,
    "--worktree", worktree,
    // Orca takes a name only when it creates the worktree
    ...(worktree === "new-child" || worktree === "new-top-level" ? ["--name", d.tmDispatch.toLowerCase()] : []),
    ...(model ? ["--model", model, ...(route.effort ? ["--effort", route.effort] : [])] : []),
    ...(retryOf ? ["--retry-of", retryOf] : []), ...fromArgs(state),
  ))
  // a retry continues the earlier dispatch; when Orca will not retry that one, start a plain worker
  const worker = prev?.dispatchId ? await start(prev.dispatchId).catch(() => start()) : await start()
  return {
    ...state,
    steps: { ...state.steps, [String(d.step)]: { ...prev, taskId, title: d.title, route, dispatchId: worker.dispatchId, tmDispatch: d.tmDispatch } },
  }
}

export type OrcaMessage = {
  readonly id: string
  readonly type: string
  readonly subject?: string
  readonly body?: string
  readonly payload?: { readonly taskId?: string; readonly dispatchId?: string; readonly outcome?: string }
}

// The route a replacement keeps: exactly what the worker it replaces was started with
export function keptRoute(state: OrcaState, step: number): OrcaRoute | undefined {
  return state.steps[String(step)]?.route
}

// Block until a worker reports (or the timeout passes); returns what arrived
export async function waitForWorkers(exec: OrcaExec, state: OrcaState, timeoutMs: number): Promise<OrcaMessage[]> {
  const r = await orca<{ messages?: OrcaMessage[] }>(exec, orch(
    "check", ...(state.session ? [] : ["--terminal", state.terminal!]), "--run", state.runId!, "--wait",
    "--types", "worker_done,escalation,question", "--timeout-ms", String(timeoutMs),
  ))
  return r.messages ?? []
}

// Which tm step an Orca message is about
export function stepOfMessage(state: OrcaState, m: OrcaMessage): number | undefined {
  for (const [n, s] of Object.entries(state.steps)) {
    if ((m.payload?.dispatchId && s.dispatchId === m.payload.dispatchId) || (m.payload?.taskId && s.taskId === m.payload.taskId)) return Number(n)
  }
  return undefined
}

// A tm question becomes an Orca decision gate, so it shows up in the Orca phone app.
// Orca refuses a gate while the asking worker is still active (task_not_startable): the state comes
// back unchanged and the caller tries again on its next pass, once the worker has settled.
export async function openGate(exec: OrcaExec, state: OrcaState, step: number, question: string): Promise<OrcaState> {
  const s = state.steps[String(step)]
  if (!s || s.gateId) return state
  try {
    const g = await orca<{ gateId: string }>(exec, orch("gate-create", "--task", s.taskId, "--question", question, ...fromArgs(state)))
    return { ...state, steps: { ...state.steps, [String(step)]: { ...s, gateId: g.gateId } } }
  } catch (e) {
    if (e instanceof OrcaError && /task_not_startable/.test(e.message)) return state
    throw e
  }
}

export type Gate = { readonly id: string; readonly taskId: string; readonly status: string; readonly resolution?: string }

// Gates the user resolved (in Orca on the Mac or the phone): step -> answer
export async function resolvedGates(exec: OrcaExec, state: OrcaState): Promise<Map<number, string>> {
  const open = Object.entries(state.steps).filter(([, s]) => s.gateId)
  if (!open.length) return new Map()
  // --full: the plain answer leaves out the resolution text
  const r = await orca<{ gates?: Gate[] }>(exec, orch("gate-list", "--run", state.runId!, "--full", ...fromArgs(state)))
  const out = new Map<number, string>()
  for (const [n, s] of open) {
    const g = (r.gates ?? []).find(x => x.id === s.gateId)
    if (g && g.status === "resolved") out.set(Number(n), g.resolution?.trim() || "resolved in Orca (no text)")
  }
  return out
}

export function clearGate(state: OrcaState, step: number): OrcaState {
  const s = state.steps[String(step)]
  if (!s) return state
  const { gateId: _g, ...rest } = s
  return { ...state, steps: { ...state.steps, [String(step)]: rest } }
}
