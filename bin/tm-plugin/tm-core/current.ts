// tm-core/current.ts — each session has its own current-task pointer, so two sessions in one repo never overwrite each other

import { storePaths } from "./store.ts"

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

// With a session id, write only its pointer; without one, run the legacy writers
export async function setCurrent(
  o: { io: PointerIo; home: string; sessionId?: string | null; taskId: string; legacy: () => Promise<void>; now?: number },
): Promise<void> {
  if (validSessionId(o.sessionId)) await writeSessionPointer(o.io, o.home, o.sessionId, o.taskId, o.now)
  else await o.legacy()
}

// Session pointer, then (only if it has none) the legacy files, then the index
export async function resolveCurrent<T>(
  o: {
    io: PointerIo; home: string; sessionId?: string | null
    byId: (id: string) => Promise<T | null>  // null: missing or done
    legacy: () => Promise<T | null>
    fallback: () => Promise<T | null>
  },
): Promise<T | null> {
  if (validSessionId(o.sessionId)) {
    const id = await readSessionPointer(o.io, o.home, o.sessionId)
    if (id) return (await o.byId(id)) ?? o.fallback()
  }
  return (await o.legacy()) ?? o.fallback()
}
