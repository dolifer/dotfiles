// tm-core/current.test.ts — per-session current-task pointers, and the choices when there is none
// Run: deno test bin/tm-plugin/tm-core/current.test.ts

import { assertEquals, assertRejects } from "jsr:@std/assert"
import {
  clearTaskPointers, PRUNE_AFTER_MS, pruneSessionPointers, readSessionPointer, sessionsDir, taskChoices, worktreeTask, writeSessionPointer,
} from "./current.ts"
import type { PointerIo } from "./current.ts"
import type { IndexEntry } from "./types.ts"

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

const entry = (id: string, over: Partial<IndexEntry> = {}): IndexEntry =>
  ({ id, slug: id.toLowerCase(), title: id, status: "active", activeStep: 1, totalSteps: 1, created: "2026-01-01", projectRoot: "/h/app", ...over })

Deno.test("[current] each session reads only its own pointer", async () => {
  const io = mem()
  await writeSessionPointer(io, H, "A", "TM-002")
  await writeSessionPointer(io, H, "B", "TM-001")
  assertEquals(await readSessionPointer(io, H, "A"), "TM-002")
  assertEquals(await readSessionPointer(io, H, "B"), "TM-001")
  assertEquals(await readSessionPointer(io, H, "C"), null)
  assertEquals(await readSessionPointer(io, H, ""), null)
  assertEquals(Object.keys(io.files).sort(), [`${sessionsDir(H)}/A`, `${sessionsDir(H)}/B`])
})

Deno.test("[current] finishing a task clears it from every session, and only it", async () => {
  const io = mem()
  for (const [sid, id] of [["A", "TM-001"], ["B", "TM-002"], ["C", "TM-001"]]) await writeSessionPointer(io, H, sid, id)
  await clearTaskPointers(io, H, "TM-001")
  assertEquals(Object.keys(io.files), [`${sessionsDir(H)}/B`])
})

Deno.test("[current] a worktree folder names a task only when exactly one unfinished task records it", () => {
  const one = [entry("TM-001", { worktreePath: "/h/wt" }), entry("TM-002"), entry("TM-003", { worktreePath: "/h/wt", status: "done" })]
  assertEquals(worktreeTask(one, "/h/wt", H)?.id, "TM-001")
  assertEquals(worktreeTask(one, "/h/wt/src/deep", H)?.id, "TM-001")
  assertEquals(worktreeTask(one, "/h/app", H), null)
  assertEquals(worktreeTask([...one, entry("TM-004", { worktreePath: "/h/wt", status: "paused" })], "/h/wt", H), null)
  assertEquals(worktreeTask([entry("TM-003", { worktreePath: "/h/wt", status: "done" })], "/h/wt", H), null)
})

Deno.test("[current] choices are unfinished tasks, this project's first, latest saved first", () => {
  const tasks = [entry("TM-001"), entry("TM-002", { projectRoot: "~/lib" }), entry("TM-003", { status: "done" }), entry("TM-004", { projectRoot: "/h/x" })]
  assertEquals(taskChoices(tasks, "/h/lib", H).map(t => t.id), ["TM-002", "TM-004", "TM-001"])
})

Deno.test("[current] prune removes only pointers older than 30 days", async () => {
  const now = 100 * DAY
  const d = sessionsDir(H)
  const io = mem({ [`${d}/old`]: "TM-001\n", [`${d}/new`]: "TM-002\n" }, { [`${d}/old`]: now - PRUNE_AFTER_MS - 1, [`${d}/new`]: now - DAY })
  assertEquals(await pruneSessionPointers(io, H, now), ["old"])
  assertEquals(Object.keys(io.files), [`${d}/new`])
})

Deno.test("[current] a session id that could leave the folder is ignored or refused", async () => {
  const io = mem({ "/h/.tm/x": "TM-002\n" })
  assertEquals(await readSessionPointer(io, H, "../x"), null)
  await assertRejects(() => writeSessionPointer(io, H, "../x", "TM-002"))
})
