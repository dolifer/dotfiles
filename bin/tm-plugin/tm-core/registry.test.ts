// tm-core/registry.test.ts — the one index: ids, lookup, and never overwriting a broken file
// Run: deno test bin/tm-plugin/tm-core/registry.test.ts

import { assert, assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert"
import { findTask, storedIndex } from "./registry.ts"
import { nextTaskId } from "./store.ts"

const index = (...tasks: Array<[string, string]>) => storedIndex(JSON.stringify({
  version: 1, tasks: tasks.map(([id, slug]) => ({ id, slug, title: slug, status: "active", projectRoot: "/p" })),
}))

Deno.test("[registry] a missing index is empty, a broken one throws", () => {
  assertEquals(storedIndex(null).tasks, [])
  assertThrows(() => storedIndex("{oops"))
})

Deno.test("[registry] a new id is above every entry and the high-water mark", () => {
  assertEquals(nextTaskId(index(["TM-007", "TM-007-a"])), "TM-008")
  assertEquals(nextTaskId({ ...index(["TM-002", "TM-002-a"]), last: 9 }), "TM-010")
})

Deno.test("[registry] finds by id or slug, says when there is none or more than one", () => {
  const idx = index(["TM-001", "TM-001-a"], ["TM-002", "TM-002-b"], ["TM-002", "TM-002-c"])
  const bySlug = findTask(idx, "TM-002-c")
  assert(bySlug.ok && bySlug.entry.slug === "TM-002-c")
  assert(findTask(idx, "TM-001").ok)
  assertEquals(findTask(idx, "TM-009"), { ok: false })
  const two = findTask(idx, "TM-002")
  assert(!two.ok)
  assertStringIncludes(two.error ?? "", "TM-002-b")
  assertStringIncludes(two.error ?? "", "TM-002-c")
})
