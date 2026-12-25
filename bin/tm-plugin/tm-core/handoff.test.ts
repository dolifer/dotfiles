import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { composeHandoff, handoffPrompt, hasContent, stubHandoff } from "./handoff.ts"
import { parseHandoff } from "./store.ts"

const STEP = { id: "TM-007", slug: "TM-007-demo", step: 2 }
const BODY = "## Decisions made\n- Use a lock file\n\n## Traps to avoid\n- Do not poll\n\n## Files touched\n- src/a.ts — lock\n\n## Next step — paste to resume\n```\nResume TM-007 step 3.\n```"
const DAY = "2030-01-02"
const filled = composeHandoff({ ...STEP, isClosing: true }, null, BODY, DAY).text

Deno.test("[handoff] a written body becomes a parseable handoff", () => {
  const h = parseHandoff(filled)!
  assertEquals([h.task, h.step, h.updated], ["TM-007", 2, DAY])
  assertEquals([h.decisions, h.traps], [["Use a lock file"], ["Do not poll"]])
  assertStringIncludes(filled, "entering Step 3")
})

Deno.test("[handoff] a fence around the reply and its own frontmatter are dropped", () => {
  const { text } = composeHandoff(STEP, null, "```markdown\n---\ntask: WRONG\n---\n" + BODY + "\n```", DAY)
  assertEquals(parseHandoff(text)!.task, "TM-007")
  assertEquals(parseHandoff(text)!.decisions, ["Use a lock file"])
  assertEquals(text.includes("WRONG"), false)
})

Deno.test("[handoff] without new content a filled handoff stays, marked stale once", () => {
  for (const nothing of [null, "", "  \n"]) {
    const once = composeHandoff(STEP, filled, nothing, "2030-01-03")
    assertEquals(once.kind, "kept")
    const twice = composeHandoff(STEP, once.text, nothing, "2030-01-04").text
    assertEquals(twice.match(/^stale: /gm)?.length, 1)
    assertStringIncludes(twice, "stale: 2030-01-04")
    assertEquals(twice.replace(/^stale: .*\n/m, ""), filled)
  }
})

Deno.test("[handoff] a refusal, bare headings or the template itself never replace a filled handoff", () => {
  const headings = "## Decisions made\n\n## Traps to avoid\n\n## Files touched\n\n## Next step — paste to resume\n"
  for (const reply of ["I can't write that.", headings, stubHandoff("TM-007", "TM-007-demo", 2)]) {
    assertEquals(composeHandoff(STEP, filled, reply).kind, "kept", reply)
  }
})

Deno.test("[handoff] the empty template names the step to continue", () => {
  assertStringIncludes(composeHandoff(STEP, null, null).text, "Resume TM-007 step 2.")
  assertStringIncludes(composeHandoff({ ...STEP, isClosing: true }, null, null).text, "Resume TM-007 step 3.")
})

Deno.test("[handoff] a hand-written file in another format is kept too", () => {
  const { text, kind } = composeHandoff(STEP, "Remember: rerun the import.", null, DAY)
  assertEquals(kind, "kept")
  assertStringIncludes(text, "Remember: rerun the import.")
})

Deno.test("[handoff] a hand-edited next step counts as content", () => {
  const stub = stubHandoff("TM-007", "TM-007-demo", 2)
  assertEquals(hasContent(stub), false)
  assert(hasContent(stub.replace("Resume TM-007 step 3.", "Resume TM-007 step 3.\nStart with the parser.")))
})

Deno.test("[handoff] the empty template is only written over nothing", () => {
  const stub = stubHandoff("TM-007", "TM-007-demo", 2)
  assertEquals(composeHandoff(STEP, null, null).kind, "empty")
  assertEquals(composeHandoff(STEP, stub, null).kind, "empty")
  assertEquals(composeHandoff(STEP, stub, BODY).kind, "written")
})

Deno.test("[handoff] the prompt says whether the step is finished", () => {
  assertStringIncludes(handoffPrompt({ ...STEP, isClosing: true }), "starts step 3")
  assertStringIncludes(handoffPrompt(STEP), "Step 2 is still in progress")
})
