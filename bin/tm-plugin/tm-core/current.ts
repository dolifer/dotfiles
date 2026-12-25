// tm-core/current.ts — the active task belongs to a session, never to a repo or folder: each session has its own
// pointer, and without one there is no task. Nothing here guesses.

import { expandHome, rootCandidates, storePaths } from "./store.ts"
import type { IndexEntry } from "./types.ts"

export interface PointerIo {
  read(path: string): Promise<string>  // throws when missing
  write(path: string, data: string): Promise<void>
  rename?(from: string, to: string): Promise<void>  // absent: write in place
  list?(dir: string): Promise<{ name: string; mtimeMs: number }[]>  // absent: no pruning
  remove?(path: string): Promise<void>
}

export const PRUNE_AFTER_MS = 30 * 24 * 3600 * 1000

export const sessionsDir = (home: string) => storePaths(home).sessions

// A session id becomes a file name: refuse anything that could leave the folder
export const validSessionId = (sid: string | undefined | null): sid is string =>
  !!sid && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sid)

export const sessionPointerPath = (home: string, sid: string) => `${sessionsDir(home)}/${sid}`

export async function readSessionPointer(io: PointerIo, home: string, sid: string | undefined | null): Promise<string | null> {
  if (!validSessionId(sid)) return null
  try { return (await io.read(sessionPointerPath(home, sid))).trim() || null } catch { return null }
}

export async function pruneSessionPointers(io: PointerIo, home: string, now: number, maxAgeMs = PRUNE_AFTER_MS): Promise<string[]> {
  if (!io.list || !io.remove) return []
  const gone: string[] = []
  try {
    for (const f of await io.list(sessionsDir(home))) {
      if (now - f.mtimeMs <= maxAgeMs) continue
      await io.remove(`${sessionsDir(home)}/${f.name}`)
      gone.push(f.name)
    }
  } catch { /* folder missing or unreadable: nothing to prune */ }
  return gone
}

export async function writeSessionPointer(io: PointerIo, home: string, sid: string, taskId: string, now = Date.now()): Promise<void> {
  if (!validSessionId(sid)) throw new Error(`bad session id: ${sid}`)
  const path = sessionPointerPath(home, sid)
  if (io.rename) {
    const tmp = `${path}.${now}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await io.write(tmp, taskId + "\n")
    await io.rename(tmp, path)
  } else {
    await io.write(path, taskId + "\n")
  }
  await pruneSessionPointers(io, home, now)
}

// A host app (Orca) runs one chat as several sessions: its /clear ends Claude Code and starts a new one, with no
// word about the old. The chat's file names its latest session. A fresh session without a task takes over what that
// one held; returns the task id to check and attach, or null. Call it under the store lock.
export async function followChat(io: PointerIo, home: string, chat: string, sid: string, fresh: boolean): Promise<string | null> {
  const name = `chat-${chat}`
  if (!validSessionId(name)) throw new Error(`bad chat id: ${chat}`)
  const before = await readSessionPointer(io, home, name)
  if (before !== sid) await writeSessionPointer(io, home, name, sid)
  if (!fresh || !before || before === sid || await readSessionPointer(io, home, sid)) return null
  return readSessionPointer(io, home, before)
}

// A pointer a session has not used for this long no longer shows that anyone works on its task
export const HELD_MS = 24 * 3600 * 1000

// Tasks that some session holds now
export async function heldTasks(io: PointerIo, home: string, now = Date.now()): Promise<Set<string>> {
  const out = new Set<string>()
  if (!io.list) return out
  let files: { name: string; mtimeMs: number }[]
  try { files = await io.list(sessionsDir(home)) } catch { return out }
  for (const f of files) {
    const id = now - f.mtimeMs <= HELD_MS ? await readSessionPointer(io, home, f.name) : null
    if (id) out.add(id)
  }
  return out
}

// A finished task is nobody's current task. Call it under the store lock.
export async function clearTaskPointers(io: PointerIo, home: string, taskId: string): Promise<void> {
  if (!io.list || !io.remove) return
  let files: { name: string }[]
  try { files = await io.list(sessionsDir(home)) } catch { return }  // no pointer was ever written
  for (const f of files) {
    if (await readSessionPointer(io, home, f.name) === taskId) await io.remove(`${sessionsDir(home)}/${f.name}`)
  }
}

export const unfinished = (tasks: readonly IndexEntry[]) => tasks.filter(t => t.status !== "done")

// The task of the tm worktree cwd is in: only when exactly one unfinished task records that folder
export function worktreeTask(tasks: readonly IndexEntry[], cwd: string, home: string): IndexEntry | null {
  for (const dir of rootCandidates(cwd, home)) {
    const held = unfinished(tasks).filter(t => t.worktreePath && expandHome(t.worktreePath, home) === dir)
    if (held.length) return held.length === 1 ? held[0]! : null
  }
  return null
}

// What a person can choose from: unfinished tasks, those of this project or folder first, then the latest saved
export function taskChoices(tasks: readonly IndexEntry[], here: string, home: string): IndexEntry[] {
  const local = (t: IndexEntry) => expandHome(t.projectRoot, home) === here || t.worktreePath === here
  const all = unfinished(tasks).reverse()
  return [...all.filter(local), ...all.filter(t => !local(t))]
}
