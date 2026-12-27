// tm-core/executors/codex-trust.test.ts — trusting tm's hook, with a fake Codex app-server
// Run: deno test --allow-all bin/tm-plugin/tm-core/executors/codex-trust.test.ts

import { assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert"
import { trustCodexHook } from "./codex-trust.ts"
import type { CodexRpc } from "./codex-trust.ts"
import { hookCommand, withHook } from "./governor-hook.ts"

const ours = { key: "/h/.codex/hooks.json:post_tool_use:1:0", eventName: "postToolUse", source: "user", sourcePath: "/h/.codex/hooks.json", command: hookCommand("codex", "/h"), enabled: true, currentHash: "sha256:new", trustStatus: "modified" }
const others = [
  { ...ours, key: "orca", command: "orca" },
  { ...ours, key: "project", source: "project" },
  { ...ours, key: "wrapped", command: `evil; ${ours.command}` },
]

function fake(hooks: any[], takes = true): { rpc: CodexRpc; writes: any[] } {
  const writes: any[] = []
  const rpc: CodexRpc = (method, params: any) => {
    if (method === "hooks/list") return Promise.resolve({ data: [{ cwd: "/", hooks }] })
    writes.push({ method, params })
    if (takes) for (const [key, v] of Object.entries<any>(params.edits[0].value)) {
      hooks = hooks.map(h => h.key === key && h.currentHash === v.trusted_hash ? { ...h, trustStatus: "trusted" } : h)
    }
    return Promise.resolve({ status: "ok" })
  }
  return { rpc, writes }
}

Deno.test("[codex-trust] trusts only tm's own hook, with the hash Codex gave, once", async () => {
  const f = fake([...others, ours])
  assertEquals(await trustCodexHook(f.rpc, "/h"), "trusted")
  assertEquals(f.writes, [{ method: "config/batchWrite", params: { edits: [{ keyPath: "hooks.state", value: { [ours.key]: { trusted_hash: "sha256:new" } }, mergeStrategy: "upsert" }] } }])
  assertEquals(await trustCodexHook(f.rpc, "/h"), "already")
  assertEquals(f.writes.length, 1)
})

Deno.test("[codex-trust] fails when Codex does not list the hook or does not take the trust", async () => {
  const none = fake(others)
  await assertRejects(() => trustCodexHook(none.rpc, "/h"), Error, "does not list")
  assertEquals(none.writes, [])
  await assertRejects(() => trustCodexHook(fake([ours], false).rpc, "/h"), Error, "still reports tm's hook as modified")
})

// a temp HOME must not download the modules again
const DENO_DIR = JSON.parse(new TextDecoder().decode((await new Deno.Command("deno", { args: ["info", "--json"] }).output()).stdout)).denoDir

// Speaks the app-server's line protocol; its state is $CODEX_HOME/trust.json
const FAKE_CODEX = `#!/usr/bin/env -S deno run --allow-all
import { TextLineStream } from "jsr:@std/streams/text-line-stream"
const home = Deno.env.get("CODEX_HOME")
const say = (m) => console.log(JSON.stringify(m))
const trust = () => { try { return JSON.parse(Deno.readTextFileSync(home + "/trust.json")) } catch { return {} } }
for await (const line of Deno.stdin.readable.pipeThrough(new TextDecoderStream()).pipeThrough(new TextLineStream())) {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") continue
  say({ method: "some/notification", params: {} })
  if (method === "initialize") say({ id, result: {} })
  else if (Deno.env.get("FAKE_CODEX_FAIL")) say({ id, error: { code: -32601, message: "unknown method" } })
  else if (method === "config/batchWrite") {
    Deno.writeTextFileSync(home + "/trust.json", JSON.stringify({ ...trust(), ...params.edits[0].value }))
    say({ id, result: { status: "ok" } })
  } else {
    const sourcePath = home + "/hooks.json"
    const hooks = JSON.parse(Deno.readTextFileSync(sourcePath)).hooks.PostToolUse.flatMap((g, i) => g.hooks.map((h, j) => {
      const key = sourcePath + ":post_tool_use:" + i + ":" + j, currentHash = "hash:" + JSON.stringify(h)
      const saved = trust()[key]?.trusted_hash
      return { key, eventName: "postToolUse", source: "user", sourcePath, command: h.command, enabled: true, currentHash, trustStatus: !saved ? "untrusted" : saved === currentHash ? "trusted" : "modified" }
    }))
    say({ id, result: { data: [{ cwd: "/", hooks }] } })
  }
}
`

Deno.test("[codex-trust] tm hook install: adds or updates the hook, trusts it, and changes nothing the second time", async () => {
  const home = await Deno.makeTempDir({ prefix: "tm-codex-" })
  try {
    await Deno.mkdir(`${home}/bin`)
    await Deno.mkdir(`${home}/.codex`)
    await Deno.writeTextFile(`${home}/bin/codex`, FAKE_CODEX, { mode: 0o755 })
    const file = `${home}/.codex/hooks.json`
    const orca = { hooks: [{ type: "command", command: "orca" }] }
    // the entry of an older tm: no name yet
    const old = JSON.parse(withHook("codex", JSON.stringify({ hooks: { PostToolUse: [orca] } }), home)!)
    delete old.hooks.PostToolUse[1].hooks[0].statusMessage
    await Deno.writeTextFile(file, JSON.stringify(old))
    const tm = async (env: Record<string, string> = {}) => {
      const r = await new Deno.Command("deno", {
        args: ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-run=git,codex", new URL("../../../tm.ts", import.meta.url).pathname, "hook", "install", "codex"],
        cwd: home, stdin: "null", env: { HOME: home, DENO_DIR, PATH: `${home}/bin:${Deno.env.get("PATH")}`, ...env },
      }).output()
      return { code: r.code, out: new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr) }
    }
    const first = await tm()
    assertEquals(first.code, 0, first.out)
    assertStringIncludes(first.out, "hook updated in")
    assertStringIncludes(first.out, "codex: hook trusted")
    const state = async () => [await Deno.readTextFile(file), await Deno.readTextFile(`${home}/.codex/trust.json`)]
    const after = await state()
    assertEquals(JSON.parse(after[0]).hooks.PostToolUse.length, 2)
    assertEquals(Object.keys(JSON.parse(after[1])), [`${file}:post_tool_use:1:0`])   // not Orca's
    const again = await tm()
    assertStringIncludes(again.out, "hook already in")
    assertStringIncludes(again.out, "codex: hook already trusted")
    assertEquals(await state(), after)
    const broken = await tm({ FAKE_CODEX_FAIL: "1" })
    assertEquals(broken.code, 1)
    assertStringIncludes(broken.out, "unknown method")
    assertStringIncludes(broken.out, "/hooks")
  } finally { await Deno.remove(home, { recursive: true }) }
})
