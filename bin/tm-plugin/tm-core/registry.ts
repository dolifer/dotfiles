// tm-core/registry.ts — reading the one task index and finding a task in it. Pure: the caller does the IO.

import { parseIndex } from "./store.ts"
import type { Index, IndexEntry } from "./types.ts"

// raw is the index file, null when there is none yet. A broken file throws: saving over it would drop every task.
export function storedIndex(raw: string | null): Index {
  if (!raw?.trim()) return { version: 1, tasks: [] }
  const idx = parseIndex(raw)
  if (!Array.isArray(idx?.tasks)) throw new Error("the task index (tasks/index.json in the store) is not valid; fix it or restore it with git")
  return idx
}

// ref is an id or a slug
export function findTask(idx: Index, ref: string): { ok: true; entry: IndexEntry } | { ok: false; error?: string } {
  const found = idx.tasks.filter(e => e.id === ref || e.slug === ref)
  if (found.length === 1) return { ok: true, entry: found[0]! }
  if (!found.length) return { ok: false }
  const list = found.map(e => `  ${e.slug}  ${e.title} [${e.status}]`)
  return { ok: false, error: `${ref} matches several tasks, say which by slug:\n${list.join("\n")}` }
}
