// tm-core/registry.test.ts — ids are unique across folders, and old duplicates are never guessed
// Run: deno test bin/tm-plugin/tm-core/registry.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { allocateId, findTask, registryPath } from "./registry.ts"
import type { Io } from "./registry.ts"

const index = (root: string, ...tasks: Array<[string, string, string]>) => JSON.stringify({
  version: 1, project: "p", projectRoot: root,
  tasks: tasks.map(([id, title, status]) => ({ id, slug: `${id}-x`, title, status, projectRoot: root })),
})

function fake(files: Record<string, string>, dirs: Record<string, string[]> = {}): Io {
  return {
    read: async p => { if (p in files) return files[p]; throw new Error("missing") },
    dirs: async p => dirs[p] ?? [],
  }
}

const dirs = { "/h/projects": ["dot"], "/h/orca/workspaces": ["lab"], "/h/orca/workspaces/lab": ["eel", "cod"] }
const files = {
  "/h/.claude/tasks/index.json": index("/h", ["TM-001", "Borg", "active"]),
  "/h/projects/dot/.claude/tasks/index.json": index("/h/projects/dot", ["TM-001", "Old", "done"]),
  "/h/orca/workspaces/lab/eel/.claude/tasks/index.json": index("/h/orca/workspaces/lab/eel", ["TM-007", "Eel", "active"]),
}
const cod = "/h/orca/workspaces/lab/cod"

Deno.test("[registry] a new id is above every folder's, and survives a deleted worktree", async () => {
  const first = await allocateId(fake(files, dirs), "/h", cod)
  assertEquals(first.id, "TM-008")
  const later = await allocateId(fake({ [registryPath("/h")]: first.registry }), "/h", "/h")
  assertEquals(later.id, "TM-009")
})

Deno.test("[registry] finds a task in another worktree", async () => {
  const r = await findTask(fake(files, dirs), "/h", cod, "TM-007")
  assert(r.ok)
  assertEquals(r.root, "/h/orca/workspaces/lab/eel")
})

Deno.test("[registry] duplicate ids: here wins, then the unfinished one, else ask", async () => {
  const io = fake(files, dirs)
  const local = await findTask(io, "/h", "/h/projects/dot", "TM-001")
  assert(local.ok && local.entry.title === "Old")
  const open = await findTask(io, "/h", cod, "TM-001")
  assert(open.ok && open.entry.title === "Borg")
  const named = await findTask(io, "/h", cod, "dot:TM-001")
  assert(named.ok && named.entry.title === "Old")

  const both = fake({ ...files, "/h/projects/dot/.claude/tasks/index.json": index("/h/projects/dot", ["TM-001", "Other", "active"]) }, dirs)
  const r = await findTask(both, "/h", cod, "TM-001")
  assert(!r.ok)
  assertStringIncludes(r.error ?? "", "home:TM-001")
  assertStringIncludes(r.error ?? "", "dot:TM-001")
})
