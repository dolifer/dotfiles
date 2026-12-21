// tm-core/session.test.ts — reading tool calls and context size from a transcript
// Run: deno test bin/tm-plugin/tm-core/session.test.ts

import { assertEquals } from "jsr:@std/assert"
import { transcriptCalls, contextTokens } from "./session.ts"

const entries = [
  { message: { content: [{ type: "tool_use", id: "a", name: "Read", input: { file_path: "/x" } }], usage: { input_tokens: 2, cache_read_input_tokens: 100, output_tokens: 8 } } },
  { message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true }] } },
  { isSidechain: true, message: { content: [{ type: "tool_use", id: "b", name: "Bash" }], usage: { input_tokens: 999 } } },
]

Deno.test("[session] tool calls carry their failure, subagent calls are left out", () => {
  assertEquals(transcriptCalls(entries), [{ name: "Read", input: { file_path: "/x" }, isError: true }])
})

Deno.test("[session] context size comes from the last main reply", () => {
  assertEquals(contextTokens(entries), 110)
  assertEquals(contextTokens([]), undefined)
})
