// tm-core/executors/orca.ts — run tm steps as Orca workers (Orca 1.4.x orchestration CLI).
// tm still decides everything (coordinator.ts); this file only maps decisions onto Orca:
// one Orca Run per task, one Orca Task + worker per dispatched step, worker questions as Orca
// decision gates (they reach the Orca phone app), worker_done messages as wake-ups.
// All Orca calls live here, so a CLI change touches one file. Ids are kept in <task>/orca.json
// so an interrupted run reconnects instead of creating duplicates.

export type OrcaExec = (args: readonly string[]) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>

export type OrcaStepState = { readonly taskId: string; readonly dispatchId?: string; readonly gateId?: string; readonly tmDispatch?: string }

export type OrcaState = {
  readonly repo?: boolean                    // project registered with `orca repo add`
  readonly terminal?: string                 // caller terminal handle (term_…); every orchestration call names it
  readonly runId?: string
  readonly steps: Readonly<Record<string, OrcaStepState>>
}

export const EMPTY_ORCA_STATE: OrcaState = { steps: {} }

export class OrcaError extends Error {}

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
  return JSON.stringify(s, null, 2) + "\n"
}

// Orca answers `--json` calls with {"ok":true,"result":{…}} or {"ok":false,"error":{…}}
export async function orca<T>(exec: OrcaExec, args: readonly string[]): Promise<T> {
  const r = await exec([...args, "--json"])
  let data: { ok?: boolean; result?: T; error?: { code?: string; message?: string } | string }
  try {
    data = JSON.parse(r.stdout)
  } catch {
    throw new OrcaError(`orca ${args.slice(0, 2).join(" ")}: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`}`)
  }
  if (!data.ok) {
    const e = data.error
    const msg = typeof e === "string" ? e : [e?.code, e?.message].filter(Boolean).join(": ")
    throw new OrcaError(`orca ${args.slice(0, 2).join(" ")}: ${msg || "failed"}`)
  }
  return data.result as T
}

const orch = (sub: string, ...rest: string[]) => ["orchestration", sub, ...rest]

// Orca only works in repos it knows; adding one it already has is harmless to try
export async function ensureRepo(exec: OrcaExec, state: OrcaState, root: string): Promise<OrcaState> {
  if (state.repo) return state
  try { await orca(exec, ["repo", "add", "--path", root]) } catch { /* already registered */ }
  return { ...state, repo: true }
}

// A caller terminal: the one we run in, the one we made before, or a new one for the project
export async function ensureTerminal(exec: OrcaExec, state: OrcaState, root: string, envHandle?: string): Promise<OrcaState> {
  if (envHandle) return { ...state, terminal: envHandle }
  if (state.terminal) return state
  const r = await orca<{ handle?: string; terminal?: string | { handle?: string } }>(exec, ["terminal", "create", "--worktree", `path:${root}`])
  const handle = r.handle ?? (typeof r.terminal === "string" ? r.terminal : r.terminal?.handle)
  if (!handle) throw new OrcaError("orca terminal create: no handle in the answer")
  return { ...state, terminal: handle }
}

export async function ensureRun(exec: OrcaExec, state: OrcaState, objective: string): Promise<OrcaState> {
  if (state.runId) return state
  const r = await orca<{ runId: string }>(exec, orch("run-create", "--objective", objective, "--from", state.terminal!))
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

export type DispatchArgs = {
  readonly step: number
  readonly title: string
  readonly brief: string
  readonly tmDispatch: string                // tm's dispatch id (TM-001-s2-a1)
  readonly agent?: string
  readonly model?: string
  readonly worktree?: string                 // default "current": steps own disjoint paths, and tm's task folder is in this checkout
}

// One Orca Task per step attempt, then a worker on it. tm already decided the step is ready, so Orca deps are not used.
export async function dispatchStep(exec: OrcaExec, state: OrcaState, d: DispatchArgs, writeSpec: (text: string) => Promise<string>): Promise<OrcaState> {
  const prev = state.steps[String(d.step)]
  if (prev?.tmDispatch === d.tmDispatch && prev.dispatchId) return state      // already started for this attempt
  const specFile = await writeSpec(d.brief + "\n" + orcaFinishNote(d.step))
  const task = prev?.tmDispatch === d.tmDispatch && prev.taskId
    ? { taskId: prev.taskId }
    : await orca<{ taskId: string }>(exec, orch("task-create", "--spec-file", specFile, "--task-title", `${d.step}. ${d.title}`, "--run", state.runId!, "--from", state.terminal!))
  const worktree = d.worktree ?? "current"
  const worker = await orca<{ dispatchId: string }>(exec, orch(
    "worker-start", "--task", task.taskId, "--agent", d.agent && /^(claude|codex)$/.test(d.agent) ? d.agent : "claude",
    "--worktree", worktree,
    // Orca takes a name only when it creates the worktree
    ...(worktree === "new-child" || worktree === "new-top-level" ? ["--name", d.tmDispatch.toLowerCase()] : []),
    ...(d.model ? ["--model", d.model] : []), "--from", state.terminal!,
  ))
  return { ...state, steps: { ...state.steps, [String(d.step)]: { taskId: task.taskId, dispatchId: worker.dispatchId, tmDispatch: d.tmDispatch } } }
}

export type OrcaMessage = {
  readonly id: string
  readonly type: string
  readonly subject?: string
  readonly body?: string
  readonly payload?: { readonly taskId?: string; readonly dispatchId?: string; readonly outcome?: string }
}

// Block until a worker reports (or the timeout passes); returns what arrived
export async function waitForWorkers(exec: OrcaExec, state: OrcaState, timeoutMs: number): Promise<OrcaMessage[]> {
  const r = await orca<{ messages?: OrcaMessage[] }>(exec, orch(
    "check", "--terminal", state.terminal!, "--run", state.runId!, "--wait",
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
    const g = await orca<{ gateId: string }>(exec, orch("gate-create", "--task", s.taskId, "--question", question, "--from", state.terminal!))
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
  const r = await orca<{ gates?: Gate[] }>(exec, orch("gate-list", "--run", state.runId!, "--full", "--from", state.terminal!))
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
