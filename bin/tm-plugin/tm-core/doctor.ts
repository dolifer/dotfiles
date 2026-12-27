// tm-core/doctor.ts — `tm doctor`: read-only check that tm's provider routing can run on this machine.
// Every outside effect (orca, env, files) is injected, so it is unit-tested; tm.ts only wires the real ones.

import { legacyTasksDir, storePaths } from "./store.ts"
import { DEFAULT_PROVIDERS, STEP_KINDS, claudeFallback, formatRoute, parseProviders, parseRouteSetting, pickRoute, subagentRoute, tableRoute } from "./routing.ts"
import type { RoutingConfig, StepKind } from "./routing.ts"
import { newestClaudeIds, orca, parseOrcaState } from "./executors/orca.ts"
import type { OrcaExec } from "./executors/orca.ts"
import { codexTrusted, findHook, hookFile, isHookProvider } from "./executors/governor-hook.ts"
import type { CodexHook } from "./executors/codex-trust.ts"

export type Level = "PASS" | "WARN" | "FAIL" | "INFO"
export type Check = { readonly id: string; readonly section: "tm" | "orca" | "providers"; readonly level: Level; readonly message: string; readonly fix?: string }

export type CurrentInfo = { readonly mode: "task" | "session" | "worktree" | "none"; readonly id?: string; readonly dir?: string; readonly error?: string }

export type DoctorDeps = {
  readonly exec: OrcaExec
  readonly env: (name: string) => string | undefined
  readonly home: string
  readonly root: string
  readonly readFile: (path: string) => Promise<string | null>
  readonly dirState: (path: string) => Promise<"ok" | "missing" | "unreadable">
  readonly current: () => Promise<CurrentInfo>
  readonly codexHook?: () => Promise<CodexHook | null>   // tm's hook as Codex reports it
  readonly version?: string
  readonly timeoutMs?: number                 // per Orca call, default 5000
}

export type KindRoute = { readonly kind: StepKind; readonly route: string; readonly runsOn: string; readonly fallback: boolean }

export type DoctorReport = {
  readonly version: 1
  readonly ok: boolean
  readonly counts: { readonly pass: number; readonly warn: number; readonly fail: number; readonly info: number }
  readonly checks: readonly Check[]
  readonly kinds: readonly KindRoute[]
  readonly summary: string
}

export const REQUIRED_ORCHESTRATION = ["run-create", "task-create", "task-list", "task-update", "worker-start", "check", "send", "gate-create"] as const

const DEFAULT_TIMEOUT_MS = 5000

type Outcome<T> = { ok: true; value: T } | { ok: false; timeout: boolean; error: string }

// One call never throws and never hangs past the cap: a failure is a value
async function guarded<T>(fn: () => Promise<T>, ms: number): Promise<Outcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new TimeoutError(ms)), ms) })
    return { ok: true, value: await Promise.race([fn(), timeout]) }
  } catch (e) {
    return { ok: false, timeout: e instanceof TimeoutError, error: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
  }
}

class TimeoutError extends Error {
  constructor(ms: number) { super(`timed out after ${ms / 1000}s`) }
}

const list = (xs: readonly string[]) => xs.join(", ")

// "implement, test on claude opus low; plan on claude opus high"
function fallbackText(kinds: readonly StepKind[]): string {
  const by = new Map<string, StepKind[]>()
  for (const k of kinds) by.set(formatRoute(claudeFallback(k)), [...(by.get(formatRoute(claudeFallback(k))) ?? []), k])
  return [...by].map(([r, ks]) => `${list(ks)} on ${r}`).join("; ")
}

type Model = { id: string; label?: string; resolvedModel?: string }
type Account = { accounts?: unknown[]; activeAccountId?: unknown; systemDefault?: { hasAuth?: boolean } }

export async function runDoctor(deps: DoctorDeps, opts: { provider?: string } = {}): Promise<DoctorReport> {
  const ms = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const checks: Check[] = []
  const add = (section: Check["section"], id: string, level: Level, message: string, fix?: string) =>
    checks.push({ id, section, level, message, ...(fix ? { fix } : {}) })

  // ── A. tm itself ──────────────────────────────────────────────────────────
  add("tm", "tm:version", "PASS", deps.version ?? "tm (version not available in this build)")

  const tasksDir = storePaths(deps.home).tasks
  const dir = await guarded(() => deps.dirState(tasksDir), ms)
  const state = dir.ok ? dir.value : "unreadable"
  if (state === "ok") add("tm", "tm:tasks", "PASS", `task folder readable: ${tasksDir}`)
  else if (state === "missing") add("tm", "tm:tasks", "PASS", `no task store yet (${tasksDir}); /tm-new creates it`)
  else add("tm", "tm:tasks", "FAIL", `task folder not readable: ${tasksDir}`, `fix its permissions: chmod -R u+rwX ${tasksDir}`)

  const old = `${legacyTasksDir(deps.root)}/index.json`
  const oldIndex = await guarded(() => deps.readFile(old), ms)
  if (oldIndex.ok && oldIndex.value !== null) add("tm", "tm:legacy", "INFO", `old per-folder tasks in ${legacyTasksDir(deps.root)}: tm no longer reads them`, "copy them into the store with tm import --dry-run, then tm import")

  const cfgPath = storePaths(deps.home).configJson
  const rawCfg = await guarded(() => deps.readFile(cfgPath), ms)
  const cfgProblems: string[] = []
  let saved: Record<string, unknown> = {}
  if (!rawCfg.ok) cfgProblems.push(`cannot read ${cfgPath}: ${rawCfg.error}`)
  else if (rawCfg.value !== null) {
    try {
      const d = JSON.parse(rawCfg.value)
      if (d && typeof d === "object" && !Array.isArray(d)) saved = d
      else cfgProblems.push(`${cfgPath} is not a JSON object`)
    } catch { cfgProblems.push(`${cfgPath} is not valid JSON`) }
  }
  let rcfg: RoutingConfig = {}
  if (saved.providers !== undefined) {
    const p = Array.isArray(saved.providers) ? parseProviders(saved.providers.join(",")) : { ok: false as const, error: "providers must be a list of agent ids" }
    if (p.ok) rcfg = { ...rcfg, providers: p.value }
    else cfgProblems.push(p.error)
  }
  if (saved.routing !== undefined) {
    if (!saved.routing || typeof saved.routing !== "object" || Array.isArray(saved.routing)) cfgProblems.push("routing must be an object of kind -> {agent, model}")
    else {
      const routing = saved.routing as Record<string, { agent?: unknown; model?: unknown; effort?: unknown } | undefined>
      rcfg = { ...rcfg, routing: routing as RoutingConfig["routing"] }
      for (const [kind, r] of Object.entries(routing)) {
        const parsed = parseRouteSetting(`${kind} ${r?.agent ?? ""} ${r?.model ?? ""} ${r?.effort ?? ""}`)
        if (!parsed.ok) cfgProblems.push(parsed.error + " (ignored, default used)")
      }
    }
  }
  if (cfgProblems.length) add("tm", "tm:config", "WARN", `config problems: ${cfgProblems.join("; ")}`, "fix with /tm-config providers <list> and /tm-config routing <kind> default")
  else add("tm", "tm:config", "PASS", rawCfg.ok && rawCfg.value === null ? "no saved config: defaults in use" : "config loads: providers and routing valid")

  const cur = await guarded(() => deps.current(), ms)
  const current: CurrentInfo = cur.ok ? cur.value : { mode: "none", error: cur.error }
  if (current.error) add("tm", "tm:current", "WARN", `current task did not resolve: ${current.error}`, "run tm list, then /tm-attach <id>")
  else if (current.mode === "none") add("tm", "tm:current", "INFO", "no active task here: nothing to resolve", "start one with /tm-new <title> or /tm-attach <id>, or name it with --task <id>")
  else add("tm", "tm:current", "PASS", `current task ${current.id} via ${current.mode === "session" ? "this session's pointer" : current.mode === "worktree" ? "this worktree (no session here)" : "--task or the hook"}`)

  // ── B. Orca ───────────────────────────────────────────────────────────────
  const [status, help] = await Promise.all([
    guarded(() => orca<{ app?: { running?: boolean }; runtime?: { reachable?: boolean; appVersion?: string } }>(deps.exec, ["status"]), ms),
    guarded(() => deps.exec(["orchestration", "--help"]), ms),
  ])
  const absent = !status.ok && !status.timeout && /orca not found|exit 127/.test(status.error)
  let installed: readonly string[] | null = null
  let orcaUp = false

  if (absent) {
    add("orca", "orca:installed", "WARN", "Orca not installed: tm runs without it, non-Claude routes fall back to Claude", "optional: brew install --cask stablyai/orca/orca")
  } else {
    if (!status.ok) {
      add("orca", "orca:running", status.timeout ? "FAIL" : "WARN",
        status.timeout ? `orca status ${status.error}` : `Orca app not running or not reachable: ${status.error.slice(0, 120)}`,
        "start it with: orca open")
    } else if (status.value.app?.running === false || status.value.runtime?.reachable === false) {
      add("orca", "orca:running", "WARN", "Orca app not running: tm sync and tm run --via orca do nothing, non-Claude routes fall back to Claude", "start it with: orca open")
    } else {
      orcaUp = true
      add("orca", "orca:running", "PASS", `Orca app running${status.value.runtime?.appVersion ? ` (${status.value.runtime.appVersion})` : ""}`)
    }

    const session = deps.env("ORCA_AGENT_SESSION_ID"), handle = deps.env("ORCA_TERMINAL_HANDLE")
    const saved = current.dir ? await guarded(() => deps.readFile(`${current.dir}/orca.json`), ms) : null
    const savedTerminal = saved?.ok && saved.value ? parseOrcaState(saved.value).terminal : undefined
    if (session) add("orca", "orca:caller", "PASS", "caller is this Orca agent session (ORCA_AGENT_SESSION_ID): calls pass no --from")
    else if (handle) add("orca", "orca:caller", "PASS", `caller is this Orca terminal (ORCA_TERMINAL_HANDLE=${handle})`)
    else if (savedTerminal) add("orca", "orca:caller", "INFO", `not in an Orca terminal; tm will reuse the saved caller ${savedTerminal} from orca.json`)
    else add("orca", "orca:caller", "INFO", "no Orca caller (not in an Orca terminal or agent session): tm sync / tm run --via orca create a caller terminal for the project, and the automatic sync at plan save stays off")

    if (!help.ok) add("orca", "orca:commands", help.timeout ? "FAIL" : "WARN", `could not list orchestration commands: ${help.error.slice(0, 120)}`, "run: orca orchestration --help")
    else {
      const text = help.value.stdout + help.value.stderr
      const missing = REQUIRED_ORCHESTRATION.filter(c => !new RegExp(`(^|\\s)${c}(\\s|$)`, "m").test(text))
      if (help.value.code !== 0 && !text.trim()) add("orca", "orca:commands", "WARN", `orca orchestration --help exited ${help.value.code} with no output`, "update Orca: brew upgrade --cask orca")
      else if (missing.length) add("orca", "orca:commands", "FAIL", `Orca lacks orchestration commands tm uses: ${list(missing)}`, "update Orca: brew upgrade --cask orca")
      else add("orca", "orca:commands", "PASS", `all ${REQUIRED_ORCHESTRATION.length} orchestration commands tm uses are present`)
    }

    if (current.dir) {
      const f = saved && saved.ok ? saved.value : null
      if (saved && !saved.ok) add("orca", "orca:json", "WARN", `orca.json of ${current.id} unreadable: ${saved.error}`, `check ${current.dir}/orca.json`)
      else if (f === null) add("orca", "orca:json", "INFO", `${current.id} has no orca.json yet: tm sync creates it`)
      else {
        try {
          JSON.parse(f)
          const s = parseOrcaState(f)
          add("orca", "orca:json", "PASS", `orca.json of ${current.id} readable${s.runId ? `, run ${s.runId}, ${Object.keys(s.steps).length} step(s) linked` : ", no run yet"}`)
        } catch {
          add("orca", "orca:json", "WARN", `orca.json of ${current.id} is not valid JSON: tm would start a fresh run`, `repair or delete ${current.dir}/orca.json, then tm sync (it adopts tasks by title)`)
        }
      }
    }
  }

  // ── C. providers ──────────────────────────────────────────────────────────
  const enabled = [...new Set(["claude", ...(rcfg.providers ?? DEFAULT_PROVIDERS)])]
  const table = Object.fromEntries(STEP_KINDS.map(k => [k, tableRoute(k, rcfg)])) as Record<StepKind, ReturnType<typeof tableRoute>>
  const kindsOf = (agent: string) => STEP_KINDS.filter(k => table[k].agent === agent)
  const only = opts.provider
  const wanted = (agent: string) => !only || only === agent

  // Workers are told to hand off by `tm hook`: without it they run into auto-compaction
  if (!absent && saved.governor !== "off") {
    for (const agent of enabled.filter(isHookProvider).filter(wanted)) {
      const path = hookFile(agent, deps.home)
      const file = await guarded(() => deps.readFile(path), ms)
      const at = file.ok ? findHook(agent, file.value) : null
      const id = `provider:${agent}:hook`
      if (!at) add("providers", id, "WARN", `${agent}: tm hook is not in ${path}: its workers never hand off`, `tm hook install ${agent}`)
      else if (agent === "codex") {
        const fix = "tm hook install codex  (or start codex and trust it with /hooks)"
        const asked = deps.codexHook ? await guarded(deps.codexHook, ms) : null
        const hook = asked?.ok ? asked.value : null
        const trusted = hook ? hook.trustStatus === "trusted" || hook.trustStatus === "managed" : false
        if (hook && trusted && !hook.enabled) add("providers", id, "WARN", "codex: tm hook is turned off in Codex", "start codex and turn it on with /hooks")
        else if (hook && trusted) add("providers", id, "PASS", "codex: tm hook installed and trusted")
        else if (hook) add("providers", id, "WARN", `codex: tm hook is not trusted (${hook.trustStatus}), Codex skips it silently`, fix)
        else if (asked?.ok) add("providers", id, "WARN", `codex: Codex does not list the tm hook of ${path}`, fix)
        else {                                       // Codex cannot be asked: a recorded hash is all there is to see
          const toml = await guarded(() => deps.readFile(`${deps.home}/.codex/config.toml`), ms)
          if (toml.ok && codexTrusted(toml.value, path, at)) add("providers", id, "PASS", "codex: tm hook installed, trust recorded (Codex could not be asked if it is current)")
          else add("providers", id, "WARN", "codex: tm hook is not trusted, Codex skips it silently", fix)
        }
      } else add("providers", id, "PASS", `${agent}: tm hook installed`)
    }
  }

  if (!absent) {
    // Routed agents that are not enabled: config-only, true with or without Orca running
    const stray = new Map<string, StepKind[]>()
    for (const k of STEP_KINDS) if (!enabled.includes(table[k].agent) && wanted(table[k].agent)) stray.set(table[k].agent, [...(stray.get(table[k].agent) ?? []), k])
    for (const [agent, ks] of stray) {
      add("providers", `provider:${agent}:enabled`, "WARN", `${list(ks)} route to ${agent}, which is not in providers: they run on claude (${fallbackText(ks)})`,
        `/tm-config providers ${[...enabled, agent].join(",")}  (or: /tm-config routing ${ks[0]} claude sonnet)`)
    }
    if (only && !enabled.includes(only) && !stray.has(only)) add("providers", `provider:${only}:enabled`, "WARN", `${only} is not in providers: tm will not route steps to it`, `/tm-config providers ${[...enabled, only].join(",")}`)

    const targets = only ? [only] : enabled
    if (!orcaUp) {
      add("providers", "providers:skipped", "INFO", "installed, model and account checks need the Orca app running")
    } else {
      const [inst, accts, ...modelCalls] = await Promise.all([
        guarded(() => orca<{ agents?: { id: string }[] }>(deps.exec, ["agent", "installed"]), ms),
        guarded(() => orca<Record<string, Account | unknown>>(deps.exec, ["account", "list"]), ms),
        ...targets.map(a => guarded(() => orca<{ models?: Model[] }>(deps.exec, ["agent", "models", "--agent", a]), ms)),
      ])
      if (inst.ok) installed = (inst.value.agents ?? []).map(a => a.id)
      else add("providers", "providers:installed", inst.timeout ? "FAIL" : "WARN", `orca agent installed failed: ${inst.error.slice(0, 120)}`, "run: orca agent installed")

      for (const [i, agent] of targets.entries()) {
        const ks = kindsOf(agent)
        const id = (s: string) => `provider:${agent}:${s}`
        if (installed) {
          if (!installed.includes(agent)) {
            if (agent === "claude") add("providers", id("installed"), "FAIL", "claude is not installed in Orca: it is the fallback for every kind", "install Claude Code, then check: orca agent installed")
            else add("providers", id("installed"), "WARN", `${agent} is in providers but not installed in Orca: ${ks.length ? fallbackText(ks) : "no kind routes to it"}`, `install the ${agent} CLI, or /tm-config providers ${enabled.filter(a => a !== agent).join(",")}`)
            continue
          }
          add("providers", id("installed"), "PASS", `${agent} installed${ks.length && agent !== "claude" ? `; if missing: ${fallbackText(ks)}` : ks.length ? "" : "; no kind routes to it"}`)
        }

        const m = modelCalls[i]
        if (!m.ok) add("providers", id("models"), m.timeout ? "FAIL" : "WARN", `models of ${agent} not listed: ${m.error.slice(0, 120)}`, `run: orca agent models --agent ${agent}`)
        else {
          const models = m.value.models ?? []
          const ids = new Set(models.flatMap(x => [x.id, x.resolvedModel].filter((v): v is string => !!v)))
          const claudeIds = agent === "claude" ? newestClaudeIds(models) : undefined
          const byModel = new Map<string, StepKind[]>()
          for (const k of ks) byModel.set(table[k].model, [...(byModel.get(table[k].model) ?? []), k])
          for (const [model, kinds] of byModel) {
            const alias = agent === "claude" && /^(opus|sonnet|haiku)$/i.test(model)
            const where = `${list(kinds)} -> ${agent} ${model}`
            const fix = `/tm-config routing ${kinds[0]} ${agent} <model>; Orca lists: ${[...ids].slice(0, 8).join(", ") || "nothing"}`
            if (!models.length) add("providers", id(`model:${model}`), "WARN", `${where}: Orca lists no models for ${agent}, not verified`, `run: orca agent models --agent ${agent}`)
            else if (alias && !claudeIds) add("providers", id(`model:${model}`), "WARN", `${where}: no Claude version labels to resolve the alias, Orca's default model would run`, `/tm-config routing ${kinds[0]} claude <listed model id>`)
            else if (alias) {
              const resolved = claudeIds!.get(model.toLowerCase())
              if (resolved) add("providers", id(`model:${model}`), "PASS", `${where}: alias resolves to ${resolved}`)
              else add("providers", id(`model:${model}`), "FAIL", `${where}: Orca lists no ${model} model`, fix)
            } else if (ids.has(model)) add("providers", id(`model:${model}`), "PASS", `${where}: listed by Orca`)
            else add("providers", id(`model:${model}`), "FAIL", `${where}: Orca does not list this model`, fix)
          }
        }

        if (!accts.ok) add("providers", id("account"), accts.timeout ? "FAIL" : "WARN", `orca account list failed: ${accts.error.slice(0, 120)}`, "run: orca account list --json")
        else {
          const a = accts.value[agent] as Account | undefined
          if (!a || typeof a !== "object" || !Array.isArray(a.accounts)) add("providers", id("account"), "INFO", `${agent}: login not checkable here (Orca keeps no account record for it)`)
          else if (a.accounts.length || a.activeAccountId) add("providers", id("account"), "PASS", `${agent}: an Orca account is active`)
          else if (a.systemDefault?.hasAuth) add("providers", id("account"), "PASS", `${agent}: signed in with the system default login`)
          else if (a.systemDefault && a.systemDefault.hasAuth === false) add("providers", id("account"), "WARN", `${agent}: no account and no system login`, `sign in: ${agent} login, or add an account in Orca > Settings > Accounts`)
          else add("providers", id("account"), "INFO", `${agent}: no Orca-managed account; login not checkable here`)
        }
      }
    }
  }

  // ── D. summary ────────────────────────────────────────────────────────────
  const kinds: KindRoute[] = STEP_KINDS.map(k => {
    const r = installed ? pickRoute(k, rcfg, installed) : subagentRoute(k, rcfg)
    return { kind: k, route: formatRoute(table[k]), runsOn: formatRoute(r), fallback: !!r.fallbackFrom || (!installed && table[k].agent !== "claude") }
  })
  const n = (l: Level) => checks.filter(c => c.level === l).length
  const counts = { pass: n("PASS"), warn: n("WARN"), fail: n("FAIL"), info: n("INFO") }
  const groups = new Map<string, StepKind[]>()
  for (const k of kinds) groups.set(k.runsOn + (k.fallback ? " (fallback)" : ""), [...(groups.get(k.runsOn + (k.fallback ? " (fallback)" : "")) ?? []), k.kind])
  const summary = `${counts.pass} pass, ${counts.warn} warn, ${counts.fail} fail, ${counts.info} info. Kinds run on: ${[...groups].map(([r, ks]) => `${list(ks)} -> ${r}`).join("; ")}`
  return { version: 1, ok: counts.fail === 0, counts, checks, kinds, summary }
}

const SECTIONS: readonly [Check["section"], string][] = [["tm", "A. tm"], ["orca", "B. Orca"], ["providers", "C. Providers"]]

export function formatDoctor(r: DoctorReport): string {
  const out = ["tm doctor"]
  for (const [section, title] of SECTIONS) {
    const rows = r.checks.filter(c => c.section === section)
    if (!rows.length) continue
    out.push("", title)
    for (const c of rows) {
      out.push(`  ${c.level.padEnd(4)}  ${c.message}`)
      if (c.fix && c.level !== "PASS") out.push(`        fix: ${c.fix}`)
    }
  }
  out.push("", `D. Summary: ${r.summary}`, r.ok ? "Result: OK" : "Result: FAIL")
  return out.join("\n")
}
