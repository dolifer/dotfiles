// tm-core/cli-help.test.ts — every help spelling works, and the help lists every CLI command
// Run: deno test --allow-read --allow-run bin/tm-plugin/tm-core/cli-help.test.ts

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
import { cliHelp, COMMANDS } from "./cli-help.ts"

// Run inside Orca, a test must never rename the real chat or terminal
for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_CHAT_SCRATCH_DIR"]) Deno.env.delete(k)

const cli = new URL("../../tm.ts", import.meta.url).pathname

Deno.test("[cli-help] lists exactly the commands tm.ts handles", () => {
  const main = Deno.readTextFileSync(cli).split("// ── Main")[1]
  const handled = [...main.matchAll(/case "(\w+)":/g)].map(m => m[1]).filter(n => n !== "analyze")
  assertEquals([...handled, "help"].sort(), Object.keys(COMMANDS).sort())
})

Deno.test("[cli-help] every common spelling prints the overview", () => {
  for (const flag of ["help", "--help", "-h", "-help", "-?", "/?", "/help"]) {
    assertStringIncludes(cliHelp([flag]) ?? "", "Usage: tm <command>")
  }
})

Deno.test("[cli-help] a command's help, in either order", () => {
  for (const argv of [["done", "--help"], ["done", "2", "-h"], ["help", "done"], ["--help", "done"]]) {
    assertStringIncludes(cliHelp(argv) ?? "", "Usage: tm done")
  }
  assertStringIncludes(cliHelp(["analyze", "-h"]) ?? "", "Usage: tm analyse")
})

Deno.test("[cli-help] ordinary arguments and unknown commands are not help", () => {
  for (const argv of [[], ["status"], ["note", "help"], ["search", "help"], ["bogus", "--help"]]) {
    assertEquals(cliHelp(argv), null)
  }
})

Deno.test("[cli-help] tm exits 0 on help and 1 on an unknown command", async () => {
  const run = (...args: string[]) =>
    new Deno.Command(Deno.execPath(), { args: ["run", "--allow-env", "--allow-read", cli, ...args] }).output()
  for (const args of [["--help"], ["/?"], ["done", "--help"]]) assert((await run(...args)).success, args.join(" "))
  assertEquals((await run("bogus")).code, 1)
})

Deno.test("[cli-help] every slash command and plugin skill has a CLI form", () => {
  const pluginDir = new URL("..", import.meta.url).pathname
  const hooks = Deno.readTextFileSync(`${pluginDir}hooks/register.tsx`)
  const slash = [...hooks.matchAll(/command\.register\(\{\s*name:\s*"tm-([^"]+)"/g)].map(m => m[1])
  const skills = [...Deno.readDirSync(`${pluginDir}skills`)].map(e => e.name.replace(/^tm-/, ""))
  assert(slash.length > 10, "found the registered commands")
  assertEquals([...slash, ...skills].filter(n => !(n in COMMANDS)), [])
})

Deno.test("[cli-help] tm sync is documented and mentions Orca", () => {
  assertStringIncludes(cliHelp(["sync", "--help"]) ?? "", "Usage: tm sync")
  assertStringIncludes(cliHelp(["help", "sync"]) ?? "", "Orca")
  assertStringIncludes(cliHelp(["config", "-h"]) ?? "", "routing")
})

Deno.test("[cli-help] tm doctor is documented with its flags", () => {
  const h = cliHelp(["doctor", "--help"]) ?? ""
  assertStringIncludes(h, "Usage: tm doctor [--json] [--provider <agent>]")
  assertStringIncludes(h, "exit 1")
})
