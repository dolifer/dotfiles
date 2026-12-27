// tm-core/executors/codex-trust.ts — trust tm's own hook in Codex through `codex app-server`, as its /hooks screen does.
// Codex computes the hash and writes config.toml; tm only passes the hash back. Pure: the caller gives the connection.

import { hookCommand } from "./governor-hook.ts"

export type CodexRpc = (method: string, params: unknown) => Promise<any>
export type CodexHook = {
  readonly key: string; readonly eventName: string; readonly source: string; readonly sourcePath: string
  readonly command?: string; readonly enabled: boolean; readonly currentHash: string
  readonly trustStatus: "managed" | "untrusted" | "trusted" | "modified"
}

// tm's hook as Codex sees it: exactly tm's command, in the user's own hook file. Null when Codex does not list it.
export async function codexHook(rpc: CodexRpc, home: string): Promise<CodexHook | null> {
  const r = await rpc("hooks/list", { cwds: ["/"] })       // "/": no project's hooks
  const hooks: CodexHook[] = (r?.data ?? []).flatMap((e: { hooks?: CodexHook[] }) => e.hooks ?? [])
  return hooks.find(h => h.source === "user" && h.eventName === "postToolUse" && h.sourcePath.endsWith("/hooks.json") &&
    h.command === hookCommand("codex", home)) ?? null
}

// Trusts that one hook and asks Codex again. Throws when Codex does not take it.
export async function trustCodexHook(rpc: CodexRpc, home: string): Promise<"already" | "trusted"> {
  const hook = await codexHook(rpc, home)
  if (!hook) throw new Error("Codex does not list tm's hook")
  if (hook.trustStatus === "trusted" || hook.trustStatus === "managed") return "already"
  await rpc("config/batchWrite", {
    edits: [{ keyPath: "hooks.state", value: { [hook.key]: { trusted_hash: hook.currentHash } }, mergeStrategy: "upsert" }],
  })
  const now = (await codexHook(rpc, home))?.trustStatus
  if (now !== "trusted") throw new Error(`Codex still reports tm's hook as ${now ?? "missing"}`)
  return "trusted"
}

// `codex app-server` speaks JSON-RPC, one message per line. ~/.codex is the home tm installs into.
export async function withCodex<T>(home: string, fn: (rpc: CodexRpc) => Promise<T>, timeoutMs = 15_000): Promise<T> {
  const child = new Deno.Command("codex", {
    args: ["app-server"], env: { CODEX_HOME: `${home}/.codex` }, stdin: "piped", stdout: "piped", stderr: "null",
  }).spawn()
  const writer = child.stdin.getWriter()
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
  const send = (m: unknown) => writer.write(new TextEncoder().encode(JSON.stringify(m) + "\n"))
  let buffer = "", id = 0, timedOut = false
  const stop = () => { try { child.kill("SIGTERM") } catch { /* already gone */ } }
  const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
  const rpc: CodexRpc = async (method, params) => {
    const mine = ++id
    await send({ id: mine, method, params })
    while (true) {
      const end = buffer.indexOf("\n")
      if (end < 0) {
        const { value, done } = await reader.read()
        if (done) throw new Error(`codex app-server ${timedOut ? "timed out" : "stopped"} on ${method}`)
        buffer += value
        continue
      }
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let m: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: string } }
      try { m = JSON.parse(line) } catch { continue }
      if (m.id !== mine || m.method) continue               // a notification or a request of Codex
      if (m.error) throw new Error(`codex ${method}: ${m.error.message ?? "failed"}`)
      return m.result
    }
  }
  try {
    await rpc("initialize", { clientInfo: { name: "tm", title: null, version: "1" }, capabilities: null })
    await send({ method: "initialized" })
    return await fn(rpc)
  } finally {
    clearTimeout(timer)
    stop()
    await writer.abort().catch(() => {})
    await reader.cancel().catch(() => {})
    await child.status
  }
}
