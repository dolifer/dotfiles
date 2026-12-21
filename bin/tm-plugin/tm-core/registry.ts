// tm-core/registry.ts — task ids across folders. Every folder (repo, worktree, home) keeps its
// own index; this finds a task in any of them and hands out ids no other folder has used.
// IO comes in as callbacks so the CLI and the plugin share it.

import { parseIndex, nextTaskId } from "./store.ts"
import type { IndexEntry } from "./types.ts"

export type Io = {
  readonly read: (path: string) => Promise<string>
  readonly dirs: (path: string) => Promise<string[]>   // names of the folders inside path
}
type Registry = { last: number; roots: string[] }
export type Found = { entry: IndexEntry; root: string }

export const registryPath = (home: string) => `${home}/.claude/tasks/registry.json`

async function safe<T>(p: Promise<T>, fallback: T): Promise<T> {
  try { return await p } catch { return fallback }
}

async function loadRegistry(io: Io, home: string): Promise<Registry> {
  try {
    const r = JSON.parse(await io.read(registryPath(home))) as Partial<Registry>
    return { last: Number(r.last) || 0, roots: Array.isArray(r.roots) ? r.roots : [] }
  } catch { return { last: 0, roots: [] } }
}

// here, home, folders that created tasks before, ~/projects/* and Orca's ~/orca/workspaces/*/*
async function knownRoots(io: Io, home: string, here: string, reg: Registry): Promise<string[]> {
  const inside = async (dir: string) => (await safe(io.dirs(dir), [])).map(n => `${dir}/${n}`)
  const workspaces = await Promise.all((await inside(`${home}/orca/workspaces`)).map(inside))
  return [...new Set([here, home, ...reg.roots, ...await inside(`${home}/projects`), ...workspaces.flat()])]
}

async function entries(io: Io, root: string): Promise<readonly IndexEntry[]> {
  const raw = await safe(io.read(`${root}/.claude/tasks/index.json`), "")
  return (raw ? parseIndex(raw)?.tasks : undefined) ?? []
}

// The id for a new task in root, and the registry to write to registryPath(home)
export async function allocateId(io: Io, home: string, root: string): Promise<{ id: string; registry: string }> {
  const reg = await loadRegistry(io, home)
  const all = (await Promise.all((await knownRoots(io, home, root, reg)).map(r => entries(io, r)))).flat()
  const floor = { id: `TM-${reg.last}` } as IndexEntry
  const id = nextTaskId({ version: 1, project: "", projectRoot: root, tasks: [...all, floor] })
  const roots = [...new Set([...reg.roots, root])]
  return { id, registry: JSON.stringify({ last: Number(id.slice(3)), roots }, null, 2) + "\n" }
}

const folder = (root: string) => root.slice(root.lastIndexOf("/") + 1)

// ref is an id or slug, optionally "<folder>:" first (folder name, full path, or "home").
// Without it: the task here, else the only match, else the only unfinished one, else an error.
export async function findTask(io: Io, home: string, here: string, ref: string): Promise<({ ok: true } & Found) | { ok: false; error?: string }> {
  const colon = ref.lastIndexOf(":")
  const where = colon === -1 ? "" : ref.slice(0, colon)
  const key = ref.slice(colon + 1)
  const found: Found[] = []
  for (const root of await knownRoots(io, home, here, await loadRegistry(io, home))) {
    if (where && !(root === where || folder(root) === where || (where === "home" && root === home))) continue
    for (const entry of await entries(io, root)) {
      if (entry.id !== key && entry.slug !== key) continue
      const own = entry.projectRoot?.startsWith("~/") ? home + entry.projectRoot.slice(1) : entry.projectRoot
      found.push({ entry, root: own || root })
    }
  }
  const unfinished = found.filter(f => f.entry.status !== "done")
  const pick = found.find(f => f.root === here) ?? (found.length === 1 ? found[0] : unfinished.length === 1 ? unfinished[0] : undefined)
  if (pick) return { ok: true, ...pick }
  if (!found.length) return { ok: false }
  const list = found.map(f => `  ${f.root === home ? "home" : folder(f.root)}:${f.entry.id}  ${f.entry.title} [${f.entry.status}]`)
  return { ok: false, error: `${key} exists in several folders, say which:\n${list.join("\n")}` }
}

// What .current in `here` holds to point at a task that may live elsewhere
export function currentRef(here: string, home: string, root: string, id: string): string {
  return root === here ? id : `${root === home ? "home" : folder(root)}:${id}`
}
