// tm-plugin/adapter.ts — file helpers using injected $.fs method references.
// Plugin rules: cannot import Node APIs; cannot pass $.fs as an object value.
// Solution: each function takes (read, stat, run) as individual callbacks.
// $.fs has no lock and no rename, so hooks only read the store: changes go through the tm CLI (runTm).

import type { Task, Index, StepDetail, Spec } from "../tm-core/types"
import { parseSpec } from "../tm-core/spec"
import {
  parseTask, taskPaths, storePaths, expandHome,
  currentFilePath, globalCurrentPath, rootCandidates,
  parseStepDetail,
} from "../tm-core/store"
import { findTask, storedIndex } from "../tm-core/registry"
import { resolveCurrent } from "../tm-core/current"

export type { Task, Index, StepDetail }

type ReadFn  = (path: string) => Promise<string>
type StatFn  = (path: string) => Promise<unknown>
type RunFn   = (argv: readonly string[], init: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number }) => Promise<{ exitCode: number; stdout: string; stderr: string }>

async function safeRead(read: ReadFn, path: string): Promise<string | null> {
  try { return await read(path) } catch { return null }
}

// ── The CLI ──────────────────────────────────────────────────────────────────

// taskId: the task this session holds, so the CLI does not resolve another one
export async function runTm(
  run: RunFn, args: readonly string[], o: { cwd: string; sessionId: string; taskId?: string; stdin?: string },
): Promise<{ ok: boolean; out: string }> {
  try {
    const r = await run(["tm", ...args], {
      cwd: o.cwd, stdin: o.stdin ?? "", timeoutMs: 120_000,
      env: { CLAUDE_CODE_SESSION_ID: o.sessionId, TM_HOOK_TASK: o.taskId ?? "", TM_ROLE: "" },
    })
    return { ok: r.exitCode === 0, out: (r.exitCode === 0 ? r.stdout : r.stderr || r.stdout).trim() }
  } catch (e) {
    return { ok: false, out: `could not run tm (is ~/.local/bin on PATH? bash scripts/tm-plugin.sh builds it): ${e}` }
  }
}

// ── Index and task ───────────────────────────────────────────────────────────

export async function loadIndex(read: ReadFn, home: string): Promise<Index> {
  return storedIndex(await safeRead(read, storePaths(home).indexJson))
}

export async function loadTask(read: ReadFn, home: string, slug: string): Promise<Task | null> {
  const raw = await safeRead(read, taskPaths(home, slug).taskMd)
  return raw ? parseTask(raw) : null
}

export async function activeTask(read: ReadFn, root: string, home: string): Promise<Task | null> {
  const idx = await loadIndex(read, home)
  const entry = idx.tasks.find(t => t.status === "active" && expandHome(t.projectRoot, home) === root)
  return entry ? loadTask(read, home, entry.slug) : null
}

// ── .current file — resolves which task this session is attached to ───────────
// Resolution order:
//   1. the project's shared .current in the store
//   2. the home folder's .current (home tasks only)
//   3. first active task of the project

async function readCurrent(read: ReadFn, path: string): Promise<string | null> {
  return (await safeRead(read, path))?.trim() || null
}

// Resolve active task: session pointer → .current (only if the session has no pointer) → global .current → index active
export async function resolveActiveTask(
  read: ReadFn, root: string, home: string, sessionId?: string | null,
): Promise<Task | null> {
  const byRef = async (ref: string | null): Promise<Task | null> => {
    const r = ref ? findTask(await loadIndex(read, home), ref) : null
    return r?.ok ? loadTask(read, home, r.entry.slug) : null
  }

  return resolveCurrent<Task>({
    io: { read, write: async () => {} }, home, sessionId,
    byId: async (id) => { const t = await byRef(id); return t && t.status !== "done" ? t : null },
    legacy: async () => {
      const local = await byRef(await readCurrent(read, currentFilePath(home, root)))
      if (local) return local
      const global = await byRef(await readCurrent(read, globalCurrentPath(home)))
      return global && expandHome(global.projectRoot, home) === home ? global : null
    },
    fallback: () => activeTask(read, root, home),
  })
}

// ── Step detail ──────────────────────────────────────────────────────────────

export async function loadStepDetail(
  read: ReadFn, home: string, slug: string, stepN: number,
): Promise<StepDetail | null> {
  const raw = await safeRead(read, taskPaths(home, slug).stepDetailMd(stepN))
  return raw ? parseStepDetail(raw) : null
}

// All step details of a task, keyed by step number (missing files are left out).
export async function loadStepDetails(
  read: ReadFn, home: string, task: Task,
): Promise<Map<number, StepDetail>> {
  const out = new Map<number, StepDetail>()
  for (const s of task.steps) {
    const d = await loadStepDetail(read, home, task.slug, s.n)
    if (d) out.set(s.n, d)
  }
  return out
}

// ── Spec ──────────────────────────────────────────────────────────────────────

export async function loadSpec(read: ReadFn, home: string, slug: string): Promise<Spec | null> {
  const raw = await safeRead(read, taskPaths(home, slug).specMd)
  return raw ? parseSpec(raw) : null
}

// ── Project root detection ────────────────────────────────────────────────────

// The nearest folder that is a task's project or has .git, else cwd
export async function findProjectRoot(stat: StatFn, read: ReadFn, cwd: string, home: string): Promise<string> {
  const known = new Set((await loadIndex(read, home).catch(() => ({ tasks: [] }))).tasks.map(t => expandHome(t.projectRoot, home)))
  for (const dir of rootCandidates(cwd, home)) {
    if (known.has(dir)) return dir
    try { await stat(`${dir}/.git`); return dir } catch { /* not at this level */ }
  }
  return cwd
}
