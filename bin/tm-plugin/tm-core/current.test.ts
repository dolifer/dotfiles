// tm-core/current.test.ts — per-session current-task pointers
// Run: deno test bin/tm-plugin/tm-core/current.test.ts

import { assertEquals, assertRejects } from "jsr:@std/assert"
import { PRUNE_AFTER_MS, pruneSessionPointers, readSessionPointer, resolveCurrent, sessionsDir, setCurrent, writeSessionPointer } from "./current.ts"
import type { PointerIo } from "./current.ts"

const DAY = 24 * 3600 * 1000
const H = "/h"

function mem(files: Record<string, string> = {}, mtimes: Record<string, number> = {}) {
  const io: PointerIo & { files: Record<string, string> } = {
    files,
    read: async p => { if (p in files) return files[p]; throw new Error("missing") },
    write: async (p, d) => { files[p] = d; mtimes[p] = Date.now() },
    rename: async (a, b) => { files[b] = files[a]; mtimes[b] = mtimes[a]; delete files[a]; delete mtimes[a] },
    list: async dir => Object.keys(files).filter(p => p.startsWith(dir + "/")).map(p => ({ name: p.slice(dir.length + 1), mtimeMs: mtimes[p] ?? Date.now() })),
    remove: async p => { delete files[p]; delete mtimes[p] },
  }
  return io
}

// a world of tasks: byId finds those that exist and are not done
const known = new Set(["TM-001", "TM-002"])
const base = (io: PointerIo, sid: string | undefined, legacy: string | null = null, indexActive: string | null = "IDX") => ({
  io, home: H, sessionId: sid,
  byId: async (id: string) => known.has(id) ? id : null,
  legacy: async () => legacy,
  fallback: async () => indexActive,
})

Deno.test("[current] two sessions attach different tasks and each resolves its own", async () => {
  const io = mem()
  await setCurrent({ io, home: H, sessionId: "A", taskId: "TM-002", legacy: async () => {} })
  await setCurrent({ io, home: H, sessionId: "B", taskId: "TM-001", legacy: async () => {} })
  assertEquals(await resolveCurrent(base(io, "A", "TM-001")), "TM-002")
  assertEquals(await resolveCurrent(base(io, "B", "TM-001")), "TM-001")
})

Deno.test("[current] a session with no pointer falls back to the legacy files", async () => {
  const io = mem()
  assertEquals(await resolveCurrent(base(io, "C", "TM-001")), "TM-001")
  assertEquals(await resolveCurrent(base(io, "C", null)), "IDX")
})

Deno.test("[current] no session id behaves as before: legacy, then index; never touches pointers", async () => {
  const io = mem({ [`${sessionsDir(H)}/A`]: "TM-002\n" })
  assertEquals(await resolveCurrent(base(io, undefined, "TM-001")), "TM-001")
  assertEquals(await resolveCurrent(base(io, "", null)), "IDX")
  let legacyRan = 0
  await setCurrent({ io, home: H, sessionId: undefined, taskId: "TM-001", legacy: async () => { legacyRan++ } })
  assertEquals(legacyRan, 1)
  assertEquals(Object.keys(io.files), [`${sessionsDir(H)}/A`])
})

Deno.test("[current] a pointer to a missing or done task falls through to the index, not the legacy file", async () => {
  const io = mem()
  await writeSessionPointer(io, H, "A", "TM-099")
  assertEquals(await resolveCurrent(base(io, "A", "TM-001")), "IDX")
  assertEquals(await resolveCurrent(base(io, "A", "TM-001", null)), null)
})

Deno.test("[current] prune removes only pointers older than 30 days", async () => {
  const now = 100 * DAY
  const d = sessionsDir(H)
  const io = mem({ [`${d}/old`]: "TM-001\n", [`${d}/new`]: "TM-002\n" }, { [`${d}/old`]: now - PRUNE_AFTER_MS - 1, [`${d}/new`]: now - DAY })
  assertEquals(await pruneSessionPointers(io, H, now), ["old"])
  assertEquals(Object.keys(io.files), [`${d}/new`])
})

Deno.test("[current] writing with a session id leaves legacy files untouched and uses no temp leftovers", async () => {
  const legacy = { "/r/.claude/tasks/.current": "TM-001\n", "/h/.claude/tasks/.current": "TM-001\n" }
  const io = mem({ ...legacy })
  let legacyRan = false
  await setCurrent({ io, home: H, sessionId: "A", taskId: "TM-002", legacy: async () => { legacyRan = true } })
  assertEquals(legacyRan, false)
  assertEquals(io.files["/r/.claude/tasks/.current"], "TM-001\n")
  assertEquals(io.files["/h/.claude/tasks/.current"], "TM-001\n")
  assertEquals(Object.keys(io.files).sort(), [...Object.keys(legacy), `${sessionsDir(H)}/A`].sort())
  assertEquals(await readSessionPointer(io, H, "A"), "TM-002")
})

Deno.test("[current] a session id that could leave the folder is ignored or refused", async () => {
  const io = mem({ "/h/.claude/tasks/x": "TM-002\n" })
  assertEquals(await readSessionPointer(io, H, "../x"), null)
  assertEquals(await resolveCurrent(base(io, "../x", "TM-001")), "TM-001")
  await assertRejects(() => writeSessionPointer(io, H, "../x", "TM-002"))
})
