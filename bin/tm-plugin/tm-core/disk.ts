// tm-core/disk.ts — how the CLI writes the store: a lock around every read-modify-write, atomic
// files, and a local git commit per command. Deno only; hooks change the store through the CLI.

import { AsyncLocalStorage } from "node:async_hooks"
import { storePaths } from "./store.ts"

export const LOCK_WAIT_MS = 60_000
const held = new AsyncLocalStorage<ReadonlySet<string>>()
const queues = new Map<string, Promise<unknown>>()
let storeHeld = false
let dirty = false

export const markDirty = () => { dirty = true }

// An OS file lock: the kernel drops it when its holder dies, so a crash leaves nothing to clean up.
// Calls inside fn that ask for the same lock run straight away.
export function withLock<T>(home: string, fn: () => Promise<T>, name = "store", waitMs = LOCK_WAIT_MS): Promise<T> {
  const mine = held.getStore()
  if (mine?.has(name)) return fn()
  const run = async () => {
    const dir = storePaths(home).root
    await Deno.mkdir(dir, { recursive: true })
    const file = await Deno.open(`${dir}/${name}.lock`, { create: true, write: true })
    const locked = file.lock(true)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([locked, new Promise((_, fail) => {
        timer = setTimeout(() => fail(new Error(`another tm process has held ${dir}/${name}.lock for too long`)), waitMs)
      })])
      if (name === "store") storeHeld = true
      return await held.run(new Set([...mine ?? [], name]), fn)
    } finally {
      clearTimeout(timer)
      if (name === "store") storeHeld = false
      file.close()
    }
  }
  const result = (queues.get(name) ?? Promise.resolve()).then(run)
  queues.set(name, result.catch(() => {}))
  return result
}

export async function atomicWrite(path: string, content: string): Promise<void> {
  await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true })
  const tmp = `${path}.${Deno.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
  await Deno.writeTextFile(tmp, content)
  await Deno.rename(tmp, path)
  markDirty()
}

// Commits what this process wrote. Synchronous, so it also runs while the process exits.
// A failure only warns: the files are already written.
export function commitStore(home: string, message: string): void {
  if (!dirty) return
  dirty = false
  const dir = storePaths(home).root
  let lock: Deno.FsFile | undefined
  try {
    if (!storeHeld) {
      lock = Deno.openSync(`${dir}/store.lock`, { create: true, write: true })
      lock.lockSync(true)
    }
    // A fixed identity and no user or system git config, hooks or signing. The environment is cleared
    // so that a GIT_DIR left by a calling hook cannot point the commit at a project.
    const git = (...args: string[]) => new Deno.Command("git", {
      args: ["-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "core.excludesFile=/dev/null", "-c", "commit.gpgsign=false", ...args],
      clearEnv: true,
      env: {
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "tm", GIT_AUTHOR_EMAIL: "tm@localhost", GIT_COMMITTER_NAME: "tm", GIT_COMMITTER_EMAIL: "tm@localhost",
      },
      stdout: "null", stderr: "piped",
    }).outputSync()
    const must = (...args: string[]) => {
      const r = git(...args)
      if (!r.success) throw new Error(new TextDecoder().decode(r.stderr).trim())
    }
    try { Deno.statSync(`${dir}/.git`) } catch { must("init", "-q", "--template=") }
    try { Deno.statSync(`${dir}/.gitignore`) } catch { Deno.writeTextFileSync(`${dir}/.gitignore`, "*.tmp\n*.lock\nsessions/\ncurrent/\n") }
    // only tm commits here, under the lock: an index.lock this old was left by a killed git
    try {
      if (Date.now() - Deno.statSync(`${dir}/.git/index.lock`).mtime!.getTime() > 60_000) Deno.removeSync(`${dir}/.git/index.lock`)
    } catch { /* none */ }
    must("add", "-A")
    if (!git("diff", "--cached", "--quiet").success) must("commit", "-q", "--no-verify", "-m", message)
  } catch (e) {
    console.error(`warning: the change is saved, but not committed in ${dir}: ${e instanceof Error ? e.message : e}`)
  } finally {
    lock?.close()
  }
}
