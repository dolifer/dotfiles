// tm-plugin/adapter.ts — file helpers using injected $.fs method references.
// Plugin rules: cannot import Node APIs; cannot pass $.fs as an object value.
// Solution: each function takes (read, write, stat) as individual callbacks.

import type { Task, Index, IndexEntry, TaskPaths, StepDetail, Spec, TmEvent } from "../tm-core/types"
import { parseSpec, serialiseSpec } from "../tm-core/spec"
import { eventLine } from "../tm-core/events"
import {
  parseTask, parseIndex, serialiseTask, serialiseIndex,
  taskPaths, indexEntryFrom, upsertIndexEntry,
  currentFilePath, globalCurrentPath, rootCandidates,
  parseStepDetail,
} from "../tm-core/store"
import { findTask } from "../tm-core/registry"
import { resolveCurrent, setCurrent } from "../tm-core/current"
import type { Io } from "../tm-core/registry"

export type { Task, Index, IndexEntry, TaskPaths, StepDetail }
export { taskPaths, indexEntryFrom, upsertIndexEntry }

type ReadFn  = (path: string) => Promise<string>
type WriteFn = (path: string, data: string) => Promise<void>
type StatFn  = (path: string) => Promise<unknown>

function join(...parts: string[]): string {
  return parts.join("/").replace(/\/+/g, "/")
}

function expandTilde(p: string, home: string): string {
  return p.startsWith("~/") ? home + p.slice(1) : p
}

function dirname(path: string): string {
  return path.replace(/\/[^/]+$/, "") || "/"
}

async function safeRead(read: ReadFn, path: string): Promise<string | null> {
  try { return await read(path) } catch { return null }
}

// ── Index ────────────────────────────────────────────────────────────────────

export async function loadIndex(read: ReadFn, root: string): Promise<Index> {
  const path = join(root, ".claude", "tasks", "index.json")
  const raw = await safeRead(read, path)
  if (!raw) {
    return { version: 1, project: root.split("/").pop() ?? "unknown", projectRoot: root, tasks: [] }
  }
  return parseIndex(raw) ?? { version: 1, project: "unknown", projectRoot: root, tasks: [] }
}

export async function saveIndex(write: WriteFn, root: string, idx: Index): Promise<void> {
  await write(join(root, ".claude", "tasks", "index.json"), serialiseIndex(idx))
}

// ── Task ──────────────────────────────────────────────────────────────────────

export async function loadTask(read: ReadFn, root: string, slug: string): Promise<Task | null> {
  const paths = taskPaths(root, slug)
  const raw = await safeRead(read, paths.taskMd)
  return raw ? parseTask(raw) : null
}

export async function saveTask(read: ReadFn, write: WriteFn, root: string, task: Task): Promise<void> {
  await write(taskPaths(root, task.slug).taskMd, serialiseTask(task))
  const idx = await loadIndex(read, root)
  await saveIndex(write, root, upsertIndexEntry(idx, indexEntryFrom(task)))
}

export async function activeTask(read: ReadFn, root: string): Promise<Task | null> {
  const idx = await loadIndex(read, root)
  const entry = idx.tasks.find(t => t.status === "active")
  if (!entry) return null
  return loadTask(read, root, entry.slug)
}

// ── .current file — resolves which task this session is attached to ───────────
// Resolution order:
//   1. <root>/.claude/tasks/.current   (worktree/project-specific)
//   2. ~/.claude/tasks/.current        (global fallback)
//   3. first active task in project index

export async function readCurrent(read: ReadFn, root: string): Promise<string | null> {
  const local = await safeRead(read, currentFilePath(root))
  if (local?.trim()) return local.trim()
  return null
}

export async function writeCurrent(write: WriteFn, root: string, taskId: string): Promise<void> {
  await write(currentFilePath(root), taskId + "\n")
}

export async function readGlobalCurrent(read: ReadFn, home: string): Promise<string | null> {
  const raw = await safeRead(read, globalCurrentPath(home))
  return raw?.trim() || null
}

export async function writeGlobalCurrent(write: WriteFn, home: string, taskId: string): Promise<void> {
  await write(globalCurrentPath(home), taskId + "\n")
}

// Resolve active task: session pointer → .current (only if the session has no pointer) → global .current → index active
export async function resolveActiveTask(
  read: ReadFn, root: string, home: string, dirs: Io["dirs"], sessionId?: string | null,
): Promise<Task | null> {
  const resolveRoot = (r: string | undefined) =>
    r ? expandTilde(r, home) || root : root

  const byRef = async (id: string): Promise<Task | null> => {
    const idx = await loadIndex(read, root)
    const entry = idx.tasks.find(t => t.id === id || t.slug === id)
    if (entry) return loadTask(read, resolveRoot(entry.projectRoot), entry.slug)
    const r = await findTask({ read, dirs }, home, root, id)
    return r.ok ? loadTask(read, r.root, r.entry.slug) : null
  }

  return resolveCurrent<Task>({
    io: { read, write: async () => {} }, home, sessionId,
    byId: async (id) => { const t = await byRef(id); return t && t.status !== "done" ? t : null },
    legacy: async () => {
      const localId = await readCurrent(read, root)
      const local = localId ? await byRef(localId) : null
      if (local) return local
      const globalId = await readGlobalCurrent(read, home)
      if (globalId) {
        const globalIdx = await loadIndex(read, home)
        const entry = globalIdx.tasks.find(t => t.id === globalId || t.slug === globalId)
        if (entry) return loadTask(read, resolveRoot(entry.projectRoot), entry.slug)
      }
      return null
    },
    fallback: () => activeTask(read, root),
  })
}

// Write this session's pointer when it has an id, else the shared .current files
export const setActive = (
  write: WriteFn, home: string, sessionId: string | null | undefined, taskId: string, legacy: () => Promise<void>,
) => setCurrent({ io: { read: async () => "", write }, home, sessionId, taskId, legacy })

// ── Step detail ──────────────────────────────────────────────────────────────

export async function loadStepDetail(
  read: ReadFn, root: string, slug: string, stepN: number,
): Promise<StepDetail | null> {
  const raw = await safeRead(read, taskPaths(root, slug).stepDetailMd(stepN))
  return raw ? parseStepDetail(raw) : null
}

export async function appendStepNote(
  read: ReadFn, write: WriteFn, root: string, slug: string, stepN: number,
  note: string, ts: string,
): Promise<void> {
  const path = taskPaths(root, slug).stepDetailMd(stepN)
  const existing = await safeRead(read, path) ?? ""
  const separator = existing.includes("## Notes") ? "" : "\n\n## Notes"
  await write(path, existing.trimEnd() + `${separator}\n- ${ts}: ${note}\n`)
}

// All step details of a task, keyed by step number (missing files are left out).
export async function loadStepDetails(
  read: ReadFn, root: string, task: Task,
): Promise<Map<number, StepDetail>> {
  const out = new Map<number, StepDetail>()
  for (const s of task.steps) {
    const d = await loadStepDetail(read, root, task.slug, s.n)
    if (d) out.set(s.n, d)
  }
  return out
}

// ── Events ────────────────────────────────────────────────────────────────────

// $.fs has no append, so read and rewrite; events.jsonl stays small (one line per change).
export async function appendEvents(
  read: ReadFn, write: WriteFn, root: string, slug: string, events: readonly TmEvent[],
): Promise<void> {
  if (!events.length) return
  const path = taskPaths(root, slug).eventsJsonl
  const existing = await safeRead(read, path) ?? ""
  await write(path, existing + events.map(eventLine).join(""))
}

// ── Spec ──────────────────────────────────────────────────────────────────────

export async function loadSpec(read: ReadFn, root: string, slug: string): Promise<Spec | null> {
  const raw = await safeRead(read, taskPaths(root, slug).specMd)
  return raw ? parseSpec(raw) : null
}

export async function saveSpec(write: WriteFn, root: string, slug: string, spec: Spec): Promise<void> {
  await write(taskPaths(root, slug).specMd, serialiseSpec(spec))
}

// ── Handoff ───────────────────────────────────────────────────────────────────

export async function readHandoff(read: ReadFn, root: string, slug: string): Promise<string | null> {
  return safeRead(read, taskPaths(root, slug).handoffMd)
}

export async function writeHandoff(write: WriteFn, root: string, slug: string, content: string): Promise<void> {
  await write(taskPaths(root, slug).handoffMd, content)
}

// ── Project root detection ────────────────────────────────────────────────────

// The nearest folder with .claude/tasks or .git, else cwd
export async function findProjectRoot(stat: StatFn, cwd: string, home: string): Promise<string> {
  for (const dir of rootCandidates(cwd, home)) {
    for (const marker of [join(dir, ".claude", "tasks"), join(dir, ".git")]) {
      try { await stat(marker); return dir } catch { /* not at this level */ }
    }
  }
  return cwd
}
