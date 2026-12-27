// tm-core/executors/orca-sync.ts — keeps a tm task and its Orca Run in step (hybrid mapping).
// tm's files stay the truth: this creates what Orca lacks and reads status back, nothing more.
// Quiet and harmless when Orca is absent.

import { OrcaFencedError, createStepTask, ensureRepo, ensureRun, ensureTerminal, fromArgs, orca } from "./orca.ts"
import type { OrcaExec, OrcaRoute, OrcaState } from "./orca.ts"
import type { StepStatus } from "../types.ts"

// `orca status` answers fast when the app is up; any failure means "not there", never an error
export async function orcaReachable(exec: OrcaExec): Promise<boolean> {
  try {
    const r = await orca<{ app?: { running?: boolean }; runtime?: { reachable?: boolean } }>(exec, ["status"])
    return r.app?.running !== false && r.runtime?.reachable !== false
  } catch {
    return false
  }
}

export type SyncStep = {
  readonly n: number
  readonly title: string
  readonly status: StepStatus
  readonly deps: readonly number[]
  readonly route: OrcaRoute & { readonly kind?: string }
  readonly attemptStarted: boolean          // the step's current tm attempt has an Orca worker
  readonly handedOff?: boolean              // that worker saved a handoff: once Orca says it has ended, its replacement may start
}

export type SyncInput = {
  readonly taskId: string
  readonly title: string
  readonly root: string
  readonly steps: readonly SyncStep[]
  readonly briefPath: (n: number) => Promise<string>     // writes the step's brief and returns where
  readonly callerEnv?: string                            // ORCA_TERMINAL_HANDLE
  readonly sessionId?: string                            // ORCA_AGENT_SESSION_ID: the caller is that agent session; no terminal, no --from
  readonly allowTerminal: boolean                        // may create a caller terminal (explicit tm sync / tm run), not an automatic call
  readonly registerRepo: boolean
  readonly onState?: (s: OrcaState) => Promise<void> | void   // called after every Orca object is made, so a crash loses at most one
}

export type Mirror = { readonly n: number; readonly to: "failed" | "review" | "pending"; readonly note: string }

export type SyncResult = {
  readonly state: OrcaState
  readonly skipped?: string
  readonly fenced?: boolean                              // Orca refused the caller; nothing was retried
  readonly runCreated: boolean
  readonly created: readonly number[]
  readonly adopted: readonly number[]
  readonly mirrored: readonly Mirror[]
  readonly pushed: readonly number[]
  readonly warnings: readonly string[]
}

type OrcaTask = { readonly id: string; readonly status?: string; readonly title?: string }

async function listTasks(exec: OrcaExec, state: OrcaState): Promise<OrcaTask[]> {
  const r = await orca<OrcaTask[] | { tasks?: OrcaTask[] }>(exec, ["orchestration", "task-list", "--run", state.runId!, ...fromArgs(state)])
  return Array.isArray(r) ? r : r.tasks ?? []
}

const titleOf = (s: { n: number; title: string }) => `${s.n}. ${s.title}`

// Orca task status a tm step status corresponds to, when there is one
function orcaStatusFor(s: StepStatus): string | undefined {
  return s === "done" || s === "skipped" ? "completed" : s === "failed" ? "failed" : undefined
}

export async function syncSteps(exec: OrcaExec, start: OrcaState, input: SyncInput): Promise<SyncResult> {
  let last = start
  try {
    return await syncOnce(exec, start, input, (s) => { last = s })
  } catch (e) {
    // a fenced caller is a quiet no-op for this call; whatever was made before the refusal stays saved
    if (e instanceof OrcaFencedError) return { state: last, skipped: e.message, fenced: true, runCreated: false, created: [], adopted: [], mirrored: [], pushed: [], warnings: [] }
    throw e
  }
}

async function syncOnce(exec: OrcaExec, start: OrcaState, input: SyncInput, track: (s: OrcaState) => void): Promise<SyncResult> {
  let state = start
  const out = { runCreated: false, created: [] as number[], adopted: [] as number[], mirrored: [] as Mirror[], pushed: [] as number[], warnings: [] as string[] }
  const skip = (why: string): SyncResult => ({ state, skipped: why, ...out })
  const save = async () => { track(state); await input.onState?.(state) }

  if (input.sessionId) state = await ensureTerminal(exec, state, input.root, undefined, input.sessionId)
  else if (input.callerEnv) state = { ...state, terminal: input.callerEnv }
  else if (!state.terminal) {
    if (!input.allowTerminal) return skip("no Orca caller terminal yet: run tm sync once")
    state = await ensureTerminal(exec, state, input.root, undefined, undefined, input.onState)
  }
  track(state)
  if (input.registerRepo) state = await ensureRepo(exec, state, input.root)
  if (!state.runId) {
    state = await ensureRun(exec, state, `${input.taskId}: ${input.title}`)
    out.runCreated = true
    await save()
  }

  // a re-plan that renamed a step drops its link; the old Orca task is left alone
  const steps: Record<string, OrcaState["steps"][string]> = { ...state.steps }
  for (const s of input.steps) {
    const link = steps[String(s.n)]
    if (link?.title !== undefined && link.title !== s.title) delete steps[String(s.n)]
  }
  for (const k of Object.keys(steps)) if (!input.steps.some(s => String(s.n) === k)) delete steps[k]
  state = { ...state, steps }

  const tasks = await listTasks(exec, state)
  const byId = new Map(tasks.map(t => [t.id, t]))
  // a task deleted in Orca is made again; an empty list proves nothing, so it drops no link
  if (tasks.length) {
    const kept = Object.fromEntries(Object.entries(state.steps).filter(([, l]) => byId.has(l.taskId)))
    state = { ...state, steps: kept }
  }

  // an Orca task made by an earlier run that crashed before saving: adopt it by its title
  for (const s of input.steps) {
    if (state.steps[String(s.n)]) continue
    const found = tasks.find(t => t.title === titleOf(s) && !Object.values(state.steps).some(l => l.taskId === t.id))
    if (found) {
      state = { ...state, steps: { ...state.steps, [String(s.n)]: { taskId: found.id, title: s.title, route: s.route } } }
      out.adopted.push(s.n)
    }
  }

  // create the rest, dependencies first; a cycle is created without the cyclic deps
  let pending = input.steps.filter(s => !state.steps[String(s.n)])
  while (pending.length) {
    const ready = pending.filter(s => s.deps.every(d => state.steps[String(d)] || !pending.some(p => p.n === d)))
    const batch = [ready[0] ?? pending[0]]
    for (const s of batch) {
      const deps = s.deps.map(d => state.steps[String(d)]?.taskId).filter((x): x is string => !!x)
      const taskId = await createStepTask(exec, state, { step: s.n, title: s.title, taskId: input.taskId, route: s.route, briefPath: await input.briefPath(s.n), deps })
      state = { ...state, steps: { ...state.steps, [String(s.n)]: { taskId, title: s.title, route: s.route } } }
      out.created.push(s.n)
      await save()
    }
    pending = pending.filter(s => !state.steps[String(s.n)])
  }

  // status: Orca -> tm only for a step tm shows running, and never on a step tm closed
  for (const s of input.steps) {
    const link = state.steps[String(s.n)]
    const remote = byId.get(link.taskId)
    if (!remote?.status) continue
    if (s.status === "running" && s.attemptStarted) {
      if (s.handedOff) {
        if (remote.status === "failed" || remote.status === "completed") out.mirrored.push({ n: s.n, to: "pending", note: "handoff" })
      } else if (remote.status === "failed") out.mirrored.push({ n: s.n, to: "failed", note: "Orca task failed" })
      else if (remote.status === "completed") out.mirrored.push({ n: s.n, to: "review", note: "Orca task completed without tm evidence: check it, then tm accept" })
    }
    // tm -> Orca: a closed step completes its task, a failed one fails it
    const want = orcaStatusFor(s.status)
    if (want && remote.status !== want && link.status !== want) {
      try {
        await orca(exec, ["orchestration", "task-update", "--id", link.taskId, "--status", want, "--result", `tm: step ${s.n} ${s.status}`, "--run", state.runId!, ...fromArgs(state)])
        state = { ...state, steps: { ...state.steps, [String(s.n)]: { ...link, status: want } } }
        out.pushed.push(s.n)
      } catch (e) {
        out.warnings.push(`step ${s.n}: ${(e as Error).message}`)
      }
    }
  }
  await save()
  return { state, ...out }
}
