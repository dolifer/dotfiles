import type { Register, EngineInterface } from "claude-code"
import { atom, read, update } from "claude-code"
import {
  loadIndex, loadTask, saveTask, activeTask, findProjectRoot,
  writeHandoff, resolveActiveTask, writeCurrent, writeGlobalCurrent,
  loadStepDetail, loadStepDetails, appendStepNote, loadSpec, saveSpec, appendEvents,
} from "../tm-plugin/adapter"
import {
  emptySpec, approveSpec, answerQuestion, addQuestion, setStopLine, isStopLine,
  formatSpecStatus, effectiveDeps, effectiveAutonomy, isAutonomy, setGoal, setAutonomy, specState,
} from "../tm-core/spec"
import { helpText } from "../tm-core/help"
import { nextSteps, formatNext } from "../tm-core/graph"
import { AUTONOMY_LEVELS } from "../tm-core/types"
import { statusEvents } from "../tm-core/events"
import { markStepDone, serialiseHandoff, nextTaskId, makeSlug } from "../tm-core/store"
import { auditCalls, formatAudit } from "../tm-core/audit"
import type { AuditCall } from "../tm-core/audit"
import type { Task, StepDetail, Spec, StopLine, Autonomy } from "../tm-core/types"

// ── State atoms ───────────────────────────────────────────────────────────────

const activeTaskId    = atom({ plugin: "tm", key: "activeTaskId" } as const,    "")
const activeTaskSlug  = atom({ plugin: "tm", key: "activeTaskSlug" } as const,  "")
const activeTaskTitle = atom({ plugin: "tm", key: "activeTaskTitle" } as const, "")
const activeStepN     = atom({ plugin: "tm", key: "activeStep" } as const,      0)
const totalStepsN     = atom({ plugin: "tm", key: "totalSteps" } as const,      0)
const stepTitle       = atom({ plugin: "tm", key: "stepTitle" } as const,       "")
const projectRootAtom = atom({ plugin: "tm", key: "projectRoot" } as const,     "")
const contextPct      = atom({ plugin: "tm", key: "contextPct" } as const,      0)
const healthBlocked   = atom({ plugin: "tm", key: "healthBlocked" } as const,   false)
const healthDeferred  = atom({ plugin: "tm", key: "healthDeferredOnce" } as const, false)
const paneOpen        = atom({ plugin: "tm", key: "paneOpen" } as const,        false)

// ── ADHD rules ────────────────────────────────────────────────────────────────

const ADHD_RULES = `## Response style (ADHD mode)
The reader has ADHD: small working memory, starting is the hardest step, vague estimates fail, buried wins don't register.
1. Lead with the next action. First line is a command, a path, or the answer. Not context.
2. Number multi-step work, fewest steps that still work. Restate where you are every turn: "Step 3/5 done: X. Next: Y." With a task/plan tool, let the checklist do the restating.
3. If anything is left open, end with ONE concrete next action doable in under two minutes.
4. Finish one thing before raising the next. Offer a second issue as a separate question at the end.
5. Cap visible lists at five per group, most relevant first. This shapes presentation only, never analysis or completeness.
6. Estimates in concrete units: "~15 min if tests cover this, an afternoon if not."
7. Show what now works, concretely. Errors: cause then fix, matter-of-fact.
8. No preamble, no recap, no closers. No idioms; say the literal action. Keep a hedge only when it carries real uncertainty.
Break these when: asked to explain (go long, use headers); a destructive action is ahead (confirm first); three "still broken" turns (name the shaky assumption, ask one question); the request is ambiguous (one short question); a rule would delete the answer itself or fights the harness's own rules (the constraint wins, the shape stays).
Pre-send: if the reader reads only the first and last line, do they know what to do next and what just happened?
If the reader says "stop adhd mode" or "normal mode", confirm in one line and drop these rules for the rest of the session.`

// ── Work rules ────────────────────────────────────────────────────────────────
// Habits /tm-audit kept finding in real sessions. Every turn re-reads the whole context,
// so anything that grows it (a file read twice, a dump of bytes, a review done inline) is paid for again and again.

const WORK_RULES = `## Work rules (token budget)
1. Reviews and audits that span many files: run them as an agent with subagents. Split the files between subagents, have each return findings only, and keep just the conclusions in this session.
2. Read each file once. Read the whole file, or the parts you need, a single time and work from that. Read again only after the file changed (your own Edit already confirms the change; don't re-read to check it).
3. Never move a file by printing it: no base64, \`cat\` of a binary, or \`head -c\` chunks to copy bytes between machines. Use a copy tool (scp, gh, git push/fetch, a staging or upload tool) or write it to disk.
4. Keep command output small: filter with grep/head/--jq before it reaches the transcript.`

// ── Task context for prompt injection ────────────────────────────────────────

function taskContext(task: Task, detail?: StepDetail | null, spec?: Spec | null, autonomy: Autonomy = "guided"): string {
  const stepList = task.steps.map(s => {
    const mark = s.status === "done" ? "✓" : s.status === "active" ? "▶" : "○"
    return `  ${mark} ${s.n}. ${s.title}`
  }).join("\n")
  const activeStep = task.steps.find(s => s.n === task.activeStep)

  const lines: string[] = [
    `## Active task: ${task.id} — ${task.title}`,
    "",
    `Steps:\n${stepList}`,
    "",
    `Current step (${task.activeStep}/${task.steps.length}): ${activeStep?.title ?? "?"}`,
  ]

  if (detail) {
    if (detail.body)             lines.push("", detail.body)
    if (detail.acceptance.length) {
      lines.push("", "Acceptance criteria:")
      detail.acceptance.forEach(a => lines.push(`  - [ ] ${a}`))
    }
    if (detail.refs.length) {
      lines.push("", "References:")
      detail.refs.forEach(r => lines.push(`  - ${r}`))
    }
    if (detail.owns?.length)   lines.push("", `Edit only: ${detail.owns.join(", ")}`)
    if (detail.checks?.length) lines.push("", `Checks that must pass: ${detail.checks.map(c => "`" + c + "`").join(", ")}`)
    if (detail.gate && detail.gate !== "none") lines.push("", `Gate: ${detail.gate} review before dependents start`)
  }
  const deps = effectiveDeps(task.activeStep, detail)
  if (detail?.deps) lines.push("", `Depends on step(s): ${deps.length ? deps.join(", ") : "none"}`)

  if (spec) {
    lines.push("", `Spec: ${formatSpecStatus(spec)}. Never go past the stop line (${spec.stopLine}).`)
    if (spec.goal) lines.push(`Goal: ${spec.goal.split("\n")[0]}`)
    if (spec.openQuestions.length) {
      lines.push("Open questions (ask the user; record answers with /tm-spec answer <n> <text>):")
      spec.openQuestions.forEach((q, i) => lines.push(`  ${i + 1}. ${q}`))
    }
  }

  if (task.notes) lines.push("", `Task description: ${task.notes}`)

  if (autonomy === "guided") {
    lines.push("", "When this step is complete, tell the user to run `/tm-done`.")
  } else {
    lines.push(
      "",
      `Autonomy: ${autonomy}. When this step is complete, close it yourself with evidence:`,
      "pipe JSON to `tm done --evidence -`, shaped {\"acceptance\":[{\"item\":\"<criterion>\",\"proof\":\"<command output, file:line or test name>\"}],\"unverified\":[\"<what you could not check>\"],\"notes\":\"...\"}.",
      "Every acceptance criterion needs a proof. tm re-runs the checks; if one fails, fix it and try again.",
      detail?.gate && detail.gate !== "none"
        ? "This step is gated: after tm done it waits in review until the user runs `tm accept`. Stop there and tell them."
        : autonomy === "auto-task"
          ? "Then run `tm next`; in auto-task, /tm-run coordinates the remaining steps as parallel workers until a gate or the stop line."
          : "Then stop and tell the user the step is done; they start the next one.",
    )
  }
  return lines.join("\n")
}

// ── Register ──────────────────────────────────────────────────────────────────

// ── Shared helpers (call these instead of $.command.run from inside hooks) ────

async function doWriteHandoff(
  $: EngineInterface,
  root: string, slug: string, id: string, stepN: number,
): Promise<void> {
  const handoff = {
    task: id, step: stepN, updated: new Date().toISOString().slice(0, 10),
    decisions: [], traps: [], filesTouched: [],
    nextStepPrompt: `Resume ${id} step ${stepN + 1}.\nRead: .claude/tasks/${slug}/task.md\nRead: .claude/tasks/${slug}/handoff.md`,
  }
  await writeHandoff((p, d) => $.fs.write(p, d), root, slug, serialiseHandoff(handoff))
}

const CONFIG_DEFAULTS = {
  adhdMode:           "on"     as "on" | "off",
  workRules:          "on"     as "on" | "off",
  warnAt:             70,
  proposeAt:          85,
  blockAt:            95,
  autoAdvance:        false,
  stopOnStepComplete: true,
  stepModel:          "sonnet" as "haiku" | "sonnet" | "opus",
  auditMode:          "badge"  as "silent" | "badge" | "full",
  ghIssues:           false,
  autonomy:           "guided" as Autonomy,
  maxParallel:        3,
  reviewAgent:        "claude" as "claude" | "codex",
  prNoToolNames:      true,
  commitSteps:        true,
}
type TmConfig = typeof CONFIG_DEFAULTS

const configAtom = atom({ plugin: "tm", key: "config" } as const, CONFIG_DEFAULTS)

// Only the keys saved by /tm-config, so they can override the plugin options.
async function loadConfig(read: (p: string) => Promise<string>, home: string): Promise<Partial<TmConfig>> {
  try {
    const raw = await read(`${home}/.claude/tasks/.tm-config.json`)
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return {}
    return Object.fromEntries(
      Object.entries(parsed).filter(([k]) => k in CONFIG_DEFAULTS),
    ) as Partial<TmConfig>
  } catch { return {} }
}

async function saveConfig($: EngineInterface, home: string, cfg: TmConfig): Promise<void> {
  await $.fs.write(`${home}/.claude/tasks/.tm-config.json`, JSON.stringify(cfg, null, 2))
}

export const register: Register = (on, options) => {

  // plugin.json userConfig seeds defaults; ~/.claude/tasks/.tm-config.json (written by /tm-config) overrides them
  const seed: TmConfig = {
    adhdMode:           (options.adhdMode as TmConfig["adhdMode"]) ?? CONFIG_DEFAULTS.adhdMode,
    workRules:          (options.workRules as TmConfig["workRules"]) ?? CONFIG_DEFAULTS.workRules,
    warnAt:             Number(options.warnAt    ?? CONFIG_DEFAULTS.warnAt),
    proposeAt:          Number(options.proposeAt ?? CONFIG_DEFAULTS.proposeAt),
    blockAt:            Number(options.blockAt   ?? CONFIG_DEFAULTS.blockAt),
    autoAdvance:        Boolean(options.autoAdvance        ?? CONFIG_DEFAULTS.autoAdvance),
    stopOnStepComplete: Boolean(options.stopOnStepComplete ?? CONFIG_DEFAULTS.stopOnStepComplete),
    stepModel:          (options.stepModel as TmConfig["stepModel"]) ?? CONFIG_DEFAULTS.stepModel,
    auditMode:          (options.auditMode as TmConfig["auditMode"]) ?? CONFIG_DEFAULTS.auditMode,
    ghIssues:           Boolean(options.ghIssues ?? CONFIG_DEFAULTS.ghIssues),
    autonomy:           (options.autonomy as Autonomy) ?? CONFIG_DEFAULTS.autonomy,
    maxParallel:        Number(options.maxParallel ?? CONFIG_DEFAULTS.maxParallel),
    reviewAgent:        (options.reviewAgent as TmConfig["reviewAgent"]) ?? CONFIG_DEFAULTS.reviewAgent,
    prNoToolNames:      Boolean(options.prNoToolNames ?? CONFIG_DEFAULTS.prNoToolNames),
    commitSteps:        Boolean(options.commitSteps ?? CONFIG_DEFAULTS.commitSteps),
  }

  // ── session.start ─────────────────────────────────────────────────────────

  on("session.start", async ($, e, next) => {
    const cwd  = await $.session.cwd()
    const home = (await $.env.get("HOME")) ?? ""
    const root = await findProjectRoot((p) => $.fs.stat(p), cwd, home)
    update($, projectRootAtom, () => root)

    // /tm-config choices survive restarts: the saved file wins over the plugin options
    const fileCfg = await loadConfig((p) => $.fs.read(p), home)
    update($, configAtom, () => ({ ...seed, ...fileCfg }))

    const task = await resolveActiveTask((p) => $.fs.read(p), root, home)
    if (task) {
      update($, activeTaskId,    () => task.id)
      update($, activeTaskSlug,  () => task.slug)
      update($, activeTaskTitle, () => task.title)
      update($, activeStepN,     () => task.activeStep)
      update($, totalStepsN,     () => task.steps.length)
      const sTitle = task.steps.find(s => s.n === task.activeStep)?.title ?? ""
      update($, stepTitle, () => sTitle)
      await $.ui.open({ id: "tm-pane", title: `tm: ${task.id}` })
      update($, paneOpen, () => true)
      await $.ui.toast(`${task.id} · ${task.activeStep}/${task.steps.length} · ${sTitle}`, { place: "bar", key: "tm-active" })
    }

    await $.command.register({ name: "tm",          description: "Task manager help: how to start a task, all commands" })
    await $.command.register({ name: "tm-list",    description: "List open tasks" })
    await $.command.register({ name: "tm-new",     description: "Create a new task — /tm-new <title>" })
    await $.command.register({ name: "tm-done",    description: "Mark active step done and write handoff" })
    await $.command.register({ name: "tm-status",  description: "Show active task status" })
    await $.command.register({ name: "tm-next",    description: "Show which steps can start now and why others wait" })
    await $.command.register({ name: "tm-handoff", description: "Write handoff doc for current step" })
    await $.command.register({ name: "tm-attach",  description: "Attach this session to a task — /tm-attach <id>" })
    await $.command.register({ name: "tm-switch",  description: "Switch active task (writes handoff, compacts session)" })
    await $.command.register({ name: "tm-plan",    description: "Propose steps and open questions for the active task (Sonnet)" })
    await $.command.register({ name: "tm-audit",   description: "Show session audit findings" })
    await $.command.register({ name: "tm-cost",    description: "Show token/cost breakdown" })
    await $.command.register({ name: "tm-config",  description: "Show or set tm config — /tm-config [key] [value]" })
    await $.command.register({ name: "tm-note",    description: "Append a note to the active step — /tm-note <text>" })
    await $.command.register({ name: "tm-spec",    description: "Spec: show, approve, goal <text>, answer <n> <text>, ask <text>, stop <line>, autonomy <level>" })

    const result = await next(e)
    // auto-title session from active task
    return task
      ? { ...result, sessionTitle: `${task.id}: ${task.title}` }
      : result
  })

  // ── prompt.compose: inject task context, ADHD and work rules ─────────────

  on("prompt.compose", async ($, e, next) => {
    const result = await next(e)
    const sections = [...result.sections]

    const taskId = await read($, activeTaskId)
    const root   = await read($, projectRootAtom)
    if (taskId && root) {
      const slug   = await read($, activeTaskSlug)
      const stepN  = await read($, activeStepN)
      if (slug) {
        const read_ = (p: string) => $.fs.read(p)
        const task   = await loadTask(read_, root, slug)
        const detail = task ? await loadStepDetail(read_, root, slug, stepN) : null
        const spec   = task ? await loadSpec(read_, root, slug) : null
        const auto   = effectiveAutonomy(spec, (await read($, configAtom)).autonomy)
        if (task) sections.push({ id: "tm:task-context", text: taskContext(task, detail, spec, auto), scope: "session" })
      }
    }

    const { adhdMode, workRules } = await read($, configAtom)
    if (adhdMode !== "off") sections.push({ id: "tm:adhd-rules", text: ADHD_RULES, scope: "session" })
    if (workRules !== "off") sections.push({ id: "tm:work-rules", text: WORK_RULES, scope: "session" })

    return { ...result, sections }
  })

  // ── prompt.submit: block at blockAt% ─────────────────────────────────────

  on("prompt.submit", async ($, e, next) => {
    const blocked  = await read($, healthBlocked)
    const deferred = await read($, healthDeferred)

    if (blocked && !deferred) {
      const pct = await read($, contextPct)
      const { blockAt } = await read($, configAtom)
      if (pct >= blockAt) {
        const answer = await $.ui.ask(
          `Context at ${pct}% — write handoff and compact before continuing?`,
          ["Write handoff now", "Later (one turn only)"]
        )
        if (answer === "Write handoff now") {
          update($, healthBlocked,  () => false)
          update($, healthDeferred, () => false)
          const _root  = await read($, projectRootAtom)
          const _slug  = await read($, activeTaskSlug)
          const _id    = await read($, activeTaskId)
          const _stepN = await read($, activeStepN)
          if (_slug && _id) await doWriteHandoff($, _root, _slug, _id, _stepN)
          await $.session.compact({ instructions: "task handoff written — resume active task" })
          return { drop: "Handoff written. Session compacted. Start fresh with /tm-status." }
        }
        update($, healthDeferred, () => true)
        return next(e)
      }
    }

    if (deferred) update($, healthDeferred, () => false)
    return next(e)
  }).catch(($, _err, next) => next.called ? next(_err) : { drop: "tm: health guard failed; prompt let through" })

  // ── turn.complete: check context usage ───────────────────────────────────

  on("turn.complete", async ($, e, next) => {
    const result = await next(e)
    const usage = await $.session.usage()
    const pct   = Math.round(usage.context.percent ?? 0)
    update($, contextPct, () => pct)

    const isBlocked = await read($, healthBlocked)
    const { blockAt, proposeAt, warnAt } = await read($, configAtom)

    if (pct >= blockAt) {
      update($, healthBlocked, () => true)
      $.ui.toast(`Context at ${pct}% — next prompt blocked. Run /tm-handoff first.`, { key: "tm-health", place: "bar" })
    } else if (pct >= proposeAt && !isBlocked) {
      const answer = await $.ui.ask(`Context at ${pct}% — write handoff now?`, ["Write handoff", "Later"])
      if (answer === "Write handoff") {
        const _root  = await read($, projectRootAtom)
        const _slug  = await read($, activeTaskSlug)
        const _id    = await read($, activeTaskId)
        const _stepN = await read($, activeStepN)
        if (_slug && _id) await doWriteHandoff($, _root, _slug, _id, _stepN)
      }
    } else if (pct >= warnAt) {
      $.ui.toast(`Context at ${pct}%`, { key: "tm-health", place: "bar" })
    }

    return result
  })

  // ── /tm dispatcher ────────────────────────────────────────────────────────

  on("command.run", { command: "tm" }, async ($, _e) => {
    const taskId = await read($, activeTaskId)
    if (!taskId) return { text: helpText() }
    const root = await read($, projectRootAtom)
    const slug = await read($, activeTaskSlug)
    const spec = slug ? await loadSpec((p) => $.fs.read(p), root, slug) : null
    return { text: helpText({
      taskId,
      taskTitle: await read($, activeTaskTitle),
      steps: await read($, totalStepsN),
      specStatus: spec ? specState(spec) : undefined,
    }) }
  })

  // ── /tm list ──────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-list" }, async ($, _e) => {
    const root = await read($, projectRootAtom)
    const idx  = await loadIndex((p) => $.fs.read(p), root)
    if (!idx.tasks.length) return { text: "No tasks. Use /tm-new <title> to create one." }
    const lines = idx.tasks.map(t => {
      const marker = t.status === "active" ? "▶" : t.status === "done" ? "✓" : "○"
      const bar = "█".repeat(Math.round((t.activeStep / t.totalSteps) * 5)) +
                  "░".repeat(5 - Math.round((t.activeStep / t.totalSteps) * 5))
      return `${marker} ${t.id}  ${bar} ${t.activeStep}/${t.totalSteps}  ${t.title}`
    })
    return { text: lines.join("\n") }
  })

  // ── /tm new ───────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-new" }, async ($, e) => {
    const title = e.args?.trim()
    if (!title) return { text: "Usage: /tm-new <task title>" }

    const root = await read($, projectRootAtom)
    const idx  = await loadIndex((p) => $.fs.read(p), root)
    const id   = nextTaskId(idx)
    const slug = makeSlug(id, title)

    const task: Task = {
      id, slug, title,
      status: "active",
      project: idx.project,
      projectRoot: root,
      created: new Date().toISOString().slice(0, 10),
      activeStep: 0,
      steps: [],
      notes: "",
    }
    await saveTask((p) => $.fs.read(p), (p, d) => $.fs.write(p, d), root, task)
    await saveSpec((p, d) => $.fs.write(p, d), root, slug, emptySpec(id, title))

    update($, activeTaskId,    () => id)
    update($, activeTaskSlug,  () => slug)
    update($, activeTaskTitle, () => title)
    update($, activeStepN,     () => 0)
    update($, totalStepsN,     () => 0)
    update($, stepTitle,       () => "")
    // .current makes it the active task for the tm CLI too (tm plan, tm run)
    await writeCurrent((p, d) => $.fs.write(p, d), root, id)

    return { text: `Created ${id}: ${title} (draft spec, stop line pr)\n\nNext: /tm-plan to propose the steps and open questions (add notes after it to steer the plan).` }
  })

  // ── /tm status ────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-status" }, async ($, _e) => {
    const id     = await read($, activeTaskId)
    const title  = await read($, activeTaskTitle)
    const step   = await read($, activeStepN)
    const total  = await read($, totalStepsN)
    const stitle = await read($, stepTitle)
    const pct    = await read($, contextPct)
    if (!id) return { text: "No active task. Use /tm-new <title>." }
    const root = await read($, projectRootAtom)
    const slug = await read($, activeTaskSlug)
    const spec = slug ? await loadSpec((p) => $.fs.read(p), root, slug) : null
    const auto = effectiveAutonomy(spec, (await read($, configAtom)).autonomy)
    const specLine = spec ? `\n${formatSpecStatus(spec)}` : ""
    const autoLine = `\nAutonomy: ${auto}`
    return { text: `${id}: ${title}\nStep ${step}/${total}: ${stitle}${specLine}\nContext: ${pct}%${autoLine}` }
  })

  // ── /tm next ──────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-next" }, async ($, _e) => {
    const root = await read($, projectRootAtom)
    const slug = await read($, activeTaskSlug)
    if (!slug) return { text: "No active task." }
    const read_ = (p: string) => $.fs.read(p)
    const task = await loadTask(read_, root, slug)
    if (!task) return { text: "Task file not found." }
    const spec = await loadSpec(read_, root, slug)
    const auto = effectiveAutonomy(spec, (await read($, configAtom)).autonomy)
    return { text: formatNext(task, nextSteps(task, await loadStepDetails(read_, root, task), spec), auto) }
  })

  // ── /tm done ──────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-done" }, async ($, _e) => {
    const root = await read($, projectRootAtom)
    const slug = await read($, activeTaskSlug)
    if (!slug) return { text: "No active task." }

    const task = await loadTask((p) => $.fs.read(p), root, slug)
    if (!task) return { text: "Task file not found." }

    const cfg0 = await read($, configAtom)
    const auto = effectiveAutonomy(await loadSpec((p) => $.fs.read(p), root, slug), cfg0.autonomy)
    if (auto !== "guided") {
      return { text: `Autonomy is ${auto}: close steps with \`tm done --evidence <file|->\` so checks re-run and every acceptance item has proof.` }
    }

    const id    = await read($, activeTaskId)
    const stepN = await read($, activeStepN)
    if (id) await doWriteHandoff($, root, slug, id, stepN)

    const now     = new Date().toISOString().slice(0, 10)
    const updated = markStepDone(task, task.activeStep, now)
    await saveTask((p) => $.fs.read(p), (p, d) => $.fs.write(p, d), root, updated)
    await appendEvents((p) => $.fs.read(p), (p, d) => $.fs.write(p, d), root, slug,
      statusEvents(task, updated, new Date().toISOString(), "/tm-done"))

    const nextStep = updated.steps.find(s => s.status === "active")
    update($, activeStepN, () => updated.activeStep)
    update($, stepTitle,   () => nextStep?.title ?? "")

    if (updated.status === "done") {
      let extra = ""
      const cfg = await read($, configAtom)
      if (task.ghIssue && cfg.ghIssues === true) {
        try {
          const { exitCode } = await $.process.run(["gh", "issue", "close", String(task.ghIssue)], { cwd: root })
          extra = exitCode === 0 ? `\nGH issue #${task.ghIssue} closed.` : ""
        } catch { /* gh not available */ }
      }
      return { text: `✓ ${task.id} complete — all ${task.steps.length} steps done.${extra}` }
    }
    return { text: `✓ Step ${task.activeStep} done.\nNext: step ${updated.activeStep}/${updated.steps.length} — ${nextStep?.title}` }
  })

  // ── /tm handoff ───────────────────────────────────────────────────────────

  on("command.run", { command: "tm-handoff" }, async ($, _e) => {
    const root  = await read($, projectRootAtom)
    const slug  = await read($, activeTaskSlug)
    const id    = await read($, activeTaskId)
    const stepN = await read($, activeStepN)
    if (!slug || !id) return { text: "No active task." }
    await doWriteHandoff($, root, slug, id, stepN)
    return { text: `Handoff written to .claude/tasks/${slug}/handoff.md` }
  })

  // ── /tm switch ───────────────────────────────────────────────────────────

  on("command.run", { command: "tm-switch" }, async ($, e) => {
    const targetId = e.args?.trim()
    if (!targetId) return { text: "Usage: /tm-switch <task-id>" }

    const root = await read($, projectRootAtom)
    const idx  = await loadIndex((p) => $.fs.read(p), root)
    const entry = idx.tasks.find(t => t.id === targetId || t.slug === targetId)
    if (!entry) return { text: `Task not found: ${targetId}. Run /tm-list to see tasks.` }

    const currentId = await read($, activeTaskId)
    if (currentId === entry.id) return { text: `${entry.id} is already active.` }

    // Write handoff for current task
    if (currentId) {
      const curSlug  = await read($, activeTaskSlug)
      const curStepN = await read($, activeStepN)
      if (curSlug) await doWriteHandoff($, root, curSlug, currentId, curStepN)
    }

    // Compact session with task context as instruction
    await $.session.compact({
      instructions: `Switching to task ${entry.id}: ${entry.title}. Step ${entry.activeStep}/${entry.totalSteps} is active. Read .claude/tasks/${entry.slug}/task.md and handoff.md to resume.`,
    })

    // Update state to new task (session.start will re-load on next session,
    // but we update state now so the pane reflects the switch immediately)
    const newTask = await loadTask((p) => $.fs.read(p), root, entry.slug)
    if (newTask) {
      update($, activeTaskId,    () => newTask.id)
      update($, activeTaskSlug,  () => newTask.slug)
      update($, activeTaskTitle, () => newTask.title)
      update($, activeStepN,     () => newTask.activeStep)
      update($, totalStepsN,     () => newTask.steps.length)
      update($, stepTitle,       () => newTask.steps.find(s => s.n === newTask.activeStep)?.title ?? "")
    }

    return { text: `Switched to ${entry.id}: ${entry.title}\nHandoff written. Session compacted.\nStep ${entry.activeStep}/${entry.totalSteps} active.` }
  })

  // ── /tm attach ───────────────────────────────────────────────────────────

  on("command.run", { command: "tm-attach" }, async ($, e) => {
    const targetId = e.args?.trim()
    if (!targetId) return { text: "Usage: /tm-attach <task-id>" }

    const home = (await $.env.get("HOME")) ?? ""
    const root = (await read($, projectRootAtom)) || ""

    // Search all known index locations — $.fs.read works across the filesystem
    const indexPaths: string[] = []
    if (root) indexPaths.push(`${root}/.claude/tasks/index.json`)
    indexPaths.push(`${home}/.claude/tasks/index.json`)

    // scan ~/projects/* for task indexes via $.fs.list
    const projectsDir = `${home}/projects`
    try {
      const entries = await $.fs.list(projectsDir)
      for (const entry of entries) {
        if (entry.kind === "dir") {
          indexPaths.push(`${projectsDir}/${entry.name}/.claude/tasks/index.json`)
        }
      }
    } catch { /* ~/projects doesn't exist or isn't listable */ }

    let entry: import("../tm-core/types").IndexEntry | undefined
    let entryRoot = root || home

    for (const idxPath of indexPaths) {
      try {
        const raw = await $.fs.read(idxPath)
        const idx = JSON.parse(raw)
        const found = idx.tasks?.find((t: {id:string,slug:string}) =>
          t.id === targetId || t.slug === targetId)
        if (found) {
          entry = found
          // derive root from index path
          entryRoot = idxPath.replace("/.claude/tasks/index.json", "")
          break
        }
      } catch { /* index doesn't exist at this path */ }
    }

    if (!entry) return { text: `Task not found: ${targetId}\nSearched: ${indexPaths.join(", ")}` }

    // write .current in the task's project root + global
    await writeCurrent((p, d) => $.fs.write(p, d), entryRoot, entry.id)
    await writeGlobalCurrent((p, d) => $.fs.write(p, d), home, entry.id)
    // also update projectRootAtom so subsequent commands work
    update($, projectRootAtom, () => entryRoot)

    const task = await loadTask((p) => $.fs.read(p), entryRoot, entry.slug)
    if (task) {
      update($, activeTaskId,    () => task.id)
      update($, activeTaskSlug,  () => task.slug)
      update($, activeTaskTitle, () => task.title)
      update($, activeStepN,     () => task.activeStep)
      update($, totalStepsN,     () => task.steps.length)
      update($, stepTitle,       () => task.steps.find(s => s.n === task.activeStep)?.title ?? "")
      if (!(await read($, paneOpen))) {
        await $.ui.open({ id: "tm-pane", title: `tm: ${task.id}` })
        update($, paneOpen, () => true)
      }
      const step = task.steps.find(s => s.n === task.activeStep)
      // persistent bar toast — visible on mobile where AbovePrompt band isn't shown
      await $.ui.toast(`${task.id} · ${task.activeStep}/${task.steps.length} · ${step?.title ?? ""}`, { place: "bar", key: "tm-active" })
      return { text: `Attached to ${task.id}: ${task.title}\nStep ${task.activeStep}/${task.steps.length}: ${step?.title ?? "?"}` }
    }

    return { text: `Attached to ${entry.id} (task.md not found at ${entryRoot})` }
  })

  // ── /tm plan ──────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-plan" }, async ($, e) => {
    const root  = await read($, projectRootAtom)
    const id    = await read($, activeTaskId)
    const title = await read($, activeTaskTitle)
    const slug  = await read($, activeTaskSlug)

    // allow overriding the target task via arg
    const targetId = e.args?.trim() || id
    if (!targetId) return { text: "No active task. Use /tm-new <title> first." }

    const task = slug ? await loadTask((p) => $.fs.read(p), root, slug) : null

    const existingSteps = task?.steps.length
      ? task.steps.map(s => `${s.n}. [${s.status}] ${s.title}`).join("\n")
      : "(none yet)"

    const SYSTEM = `You plan or refine the steps for a task. Output a numbered step list in this exact format:

Steps for: <task title>

1. <step title> — <1-line description of what done looks like>
   deps: <step numbers this needs first, or "none">
   owns: <paths or globs this step edits>
   checks: <commands that prove it works, in backticks>
   gate: <none | review | human>
2. ...

Open questions:
1. <decision only the user can make, or "none">

Then:
Estimated complexity: <X steps, ~Y hours>
Highest-risk step: <N> — <reason>

Rules: 3–10 steps. Imperative titles (3–8 words). "Done looks like" is concrete and testable. Order by dependency. Steps whose owns overlap must depend on each other. Use gate human only for irreversible or taste decisions. Open questions list only what the user must decide (secrets, spending, irreversible steps, product choices); never questions you can answer from the repo. Choose the smallest plan that meets the goal. Flag the highest-risk step.`

    const USER = `Task: ${targetId}${title ? ` — ${title}` : ""}
Existing steps:
${existingSteps}
${e.args ? `\nExtra context: ${e.args}` : ""}

Propose the full step list (replace or refine existing steps as needed).`

    $.ui.toast("step-planner running…", { key: "tm-plan", place: "bar" })

    const r = await $.model.complete({ model: "sonnet", system: SYSTEM, prompt: USER })

    if (!r.isAnswered) return { text: `step-planner failed: ${r.reason}` }

    return { text: `${r.text}\n\n---\nReply "approve" (or say what to change). Claude then saves it with \`tm plan ${targetId} --from-stdin\`: JSON {"steps": [{title, body, deps, owns, checks, gate}], "goal": "...", "openQuestions": ["..."]}. Then /tm-spec to review and approve.` }
  })

  // ── /tm audit ─────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-audit" }, async ($, _e) => {
    const messages = await $.session.messages()
    const calls = messages.flatMap(m => m.toolUses).map((t): AuditCall => ({
      name: t.tool,
      input: (t.input ?? {}) as Record<string, unknown>,
      isError: t.isError,
    }))
    return { text: formatAudit(auditCalls(calls), calls.length) }
  })

  // ── /tm cost ──────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-cost" }, async ($, _e) => {
    const usage = await $.session.usage()
    const ctx   = usage.context
    return { text: `Context: ${ctx.tokens?.toLocaleString() ?? "?"} / ${ctx.window.toLocaleString()} tokens (${Math.round(ctx.percent ?? 0)}%)` }
  })

  // ── /tm-config ────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-config" }, async ($, e) => {
    const home = (await $.env.get("HOME")) ?? ""
    const args = (e.args ?? "").trim().split(/\s+/).filter(Boolean)
    const cfg  = await read($, configAtom)

    // /tm-config — show all
    if (args.length === 0) {
      const lines = [
        "tm config  (edit: /tm-config <key> <value>)",
        "",
        `  adhdMode           ${cfg.adhdMode}`,
        `  workRules          ${cfg.workRules}`,
        `  warnAt             ${cfg.warnAt}%`,
        `  proposeAt          ${cfg.proposeAt}%`,
        `  blockAt            ${cfg.blockAt}%`,
        `  autoAdvance        ${cfg.autoAdvance}`,
        `  stopOnStepComplete ${cfg.stopOnStepComplete}`,
        `  stepModel          ${cfg.stepModel}`,
        `  auditMode          ${cfg.auditMode}`,
        `  ghIssues           ${cfg.ghIssues}`,
        `  autonomy           ${cfg.autonomy}  (guided | auto-step | auto-task; a task's spec can override)`,
        `  maxParallel        ${cfg.maxParallel}  (steps tm run starts at once)`,
        `  reviewAgent        ${cfg.reviewAgent}  (claude | codex: reviews before the first push)`,
        `  prNoToolNames      ${cfg.prNoToolNames}  (tm pr open refuses tool names and attribution lines)`,
        `  commitSteps        ${cfg.commitSteps}  (a step that closes with passing checks commits the files it owns)`,
        "",
        `  stored at ~/.claude/tasks/.tm-config.json`,
      ]
      return { text: lines.join("\n") }
    }

    // /tm-config <key> <value>
    const [key, ...rest] = args
    const raw = rest.join(" ")
    if (!raw) return { text: `Usage: /tm-config <key> <value>\nKeys: ${Object.keys(CONFIG_DEFAULTS).join(", ")}` }

    const validKeys = Object.keys(CONFIG_DEFAULTS)
    if (!validKeys.includes(key)) return { text: `Unknown key: ${key}\nValid: ${validKeys.join(", ")}` }

    // coerce value to the right type
    const defVal = CONFIG_DEFAULTS[key as keyof TmConfig]
    let newVal: string | number | boolean = raw
    if (typeof defVal === "number")  newVal = Number(raw)
    if (typeof defVal === "boolean") newVal = raw === "true" || raw === "1" || raw === "on"
    if (key === "autonomy" && !isAutonomy(raw)) return { text: `autonomy must be one of: ${AUTONOMY_LEVELS.join(", ")}` }

    const updated = { ...cfg, [key as keyof TmConfig]: newVal } as TmConfig
    update($, configAtom, () => updated)
    await saveConfig($, home, updated)
    return { text: `✓ ${key} = ${newVal}  (saved to ~/.claude/tasks/.tm-config.json)` }
  })

  // ── /tm-spec ──────────────────────────────────────────────────────────────
  // Open questions hold only unanswered items: an answer moves into Decisions and the rest renumber.

  on("command.run", { command: "tm-spec" }, async ($, e) => {
    const id    = await read($, activeTaskId)
    const title = await read($, activeTaskTitle)
    const root  = await read($, projectRootAtom)
    const slug  = await read($, activeTaskSlug)
    if (!id || !slug) return { text: "No active task — use /tm-attach <id> first" }

    const spec  = await loadSpec((p) => $.fs.read(p), root, slug) ?? emptySpec(id, title)
    const today = new Date().toISOString().slice(0, 10)
    const [sub, ...rest] = (e.args ?? "").trim().split(/\s+/).filter(Boolean)
    const save  = async (next: Spec, msg: string) => {
      await saveSpec((p, d) => $.fs.write(p, d), root, slug, next)
      return { text: `✓ ${msg}\n${formatSpecStatus(next)}` }
    }

    if (!sub) {
      const qs = spec.openQuestions.map((q, i) => `  ${i + 1}. ${q}`).join("\n")
      return { text: `${id}: ${formatSpecStatus(spec)}\nGoal: ${spec.goal || "(not written yet)"}${qs ? `\nOpen questions:\n${qs}` : ""}` }
    }
    if (sub === "approve") {
      const r = approveSpec(spec, today)
      return r.ok ? save(r.spec, `${id} spec approved`) : { text: `Not approved: ${r.error}` }
    }
    if (sub === "answer") {
      const n = parseInt(rest[0] ?? "")
      const r = answerQuestion(spec, n, rest.slice(1).join(" "), today)
      return r.ok ? save(r.spec, `Question ${n} answered and moved to Decisions`) : { text: `Not answered: ${r.error}` }
    }
    if (sub === "ask") {
      const q = rest.join(" ")
      return q ? save(addQuestion(spec, q), `Question ${spec.openQuestions.length + 1} added`) : { text: "Usage: /tm-spec ask <question>" }
    }
    if (sub === "goal") {
      const g = rest.join(" ")
      return g ? save(setGoal(spec, g), "Goal set") : { text: "Usage: /tm-spec goal <text>" }
    }
    if (sub === "autonomy") {
      const level = rest[0] ?? ""
      if (level === "default") return save(setAutonomy(spec, undefined), "Autonomy follows /tm-config again")
      return isAutonomy(level) ? save(setAutonomy(spec, level), `Autonomy for ${id} set to ${level}`) : { text: "Usage: /tm-spec autonomy guided|auto-step|auto-task|default" }
    }
    if (sub === "stop") {
      const line = rest[0] ?? ""
      return isStopLine(line) ? save(setStopLine(spec, line as StopLine), `Stop line set to ${line}`) : { text: "Usage: /tm-spec stop plan|local|pr|merged" }
    }
    return { text: "Usage: /tm-spec [approve | goal <text> | answer <n> <text> | ask <text> | stop <line> | autonomy <level>]" }
  })

  // ── /tm-note ──────────────────────────────────────────────────────────────

  on("command.run", { command: "tm-note" }, async ($, e) => {
    const note = (e.args ?? "").trim()
    if (!note) return { text: "Usage: /tm-note <text>" }

    const id   = await read($, activeTaskId)
    const root = await read($, projectRootAtom)
    const slug = await read($, activeTaskSlug)
    const step = await read($, activeStepN)
    if (!id || !slug) return { text: "No active task — use /tm-attach <id> first" }

    const ts = new Date().toISOString().replace("T", " ").slice(0, 16)
    await appendStepNote(
      (p) => $.fs.read(p),
      (p, d) => $.fs.write(p, d),
      root, slug, step, note, ts,
    )
    return { text: `✓ Note added to step ${step}` }
  })

  // ── Pane ──────────────────────────────────────────────────────────────────

  on("ui.render", { component: "Pane", requestId: "tm-pane" }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const id     = await read($, activeTaskId)
    const title  = await read($, activeTaskTitle)
    const step   = await read($, activeStepN)
    const total  = await read($, totalStepsN)
    const stitle = await read($, stepTitle)
    const pct    = await read($, contextPct)
    const { blockAt, proposeAt, warnAt } = await read($, configAtom)

    const ctxColor = pct >= blockAt ? "red" : pct >= proposeAt ? "yellow" : pct >= warnAt ? "yellow" : "green"
    const filled = total ? Math.round((step / total) * 10) : 0
    const bar = "█".repeat(filled) + "░".repeat(10 - filled)

    return (
      <Box flexDirection="column" padding={1} gap={1}>
        {id ? (
          <Box flexDirection="column" gap={1}>
            <Box gap={1}><Text bold>{id}</Text><Text dimColor>{title}</Text></Box>
            <Box gap={1}><Text color="cyan">{bar}</Text><Text dimColor>{step}/{total}</Text></Box>
            <Text dimColor>{stitle}</Text>
            <Box gap={1}>
              <Text dimColor>ctx</Text>
              <Text color={ctxColor}>{pct}%</Text>
              <Text dimColor>warn@{warnAt}% block@{blockAt}%</Text>
            </Box>
          </Box>
        ) : (
          <Box flexDirection="column">
            <Text dimColor>No active task</Text>
            <Text dimColor>/tm-new "name" to start</Text>
          </Box>
        )}
      </Box>
    )
  })

  // ── AbovePrompt band ──────────────────────────────────────────────────────

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const id = await read($, activeTaskId)
    if (!id) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const step  = await read($, activeStepN)
    const total = await read($, totalStepsN)
    const pct   = await read($, contextPct)

    const { blockAt: ba, proposeAt: pa } = await read($, configAtom)
    const ctxColor = pct >= ba ? "red" : pct >= pa ? "yellow" : undefined
    const bar = "█".repeat(Math.round((step / (total || 1)) * 5)) +
                "░".repeat(5 - Math.round((step / (total || 1)) * 5))

    return (
      <Box gap={2}>
        <Text dimColor>{id}</Text>
        <Text>{bar} {step}/{total}</Text>
        {pct > 0 && <Text color={ctxColor}>ctx {pct}%</Text>}
      </Box>
    )
  })

  // ── Smart clear: auto-handoff before /clear ───────────────────────────────

  on("session.load", ($, e, next) => {
    // `{ messages: [] }` is a /clear; skip non-clear loads
    if (!Array.isArray(e.messages) || e.messages.length > 0) return next(e)

    const doHandoff = async () => {
      const id = await read($, activeTaskId)
      if (!id) return

      const home   = (await $.env.get("HOME")) ?? ""
      const step   = await read($, activeStepN)
      const total  = await read($, totalStepsN)
      const sTitle = await read($, stepTitle)
      const cfg    = await read($, configAtom)

      const handoffDir  = `${home}/.claude/tasks/handoffs`
      const handoffFile = `${handoffDir}/${id}-step-${step}.md`
      const now = new Date().toISOString().replace("T", " ").slice(0, 16)
      const handoffText = [
        `# ${id} · step ${step}/${total}: ${sTitle}`,
        `*auto-handoff on /clear — ${now}*`,
        "",
        "## Status",
        `Resume with /tm-attach ${id} in a new session.`,
        "",
        `stepModel: ${cfg.stepModel}  adhdMode: ${cfg.adhdMode}`,
      ].join("\n")

      await $.fs.write(handoffFile, handoffText).catch(() => {})
      await $.ui.toast(`Handoff saved → ${id} step ${step}`, { place: "bar", key: "tm-handoff" }).catch(() => {})
    }

    return doHandoff().catch(() => {}).then(() => next(e)).catch(() => next(e))
  })
}
