// tm-core/snapshot.ts — the state of the checkout when a handoff was written, saved next to it, so that
// tm resume can compare states instead of guessing from dates. Deno only; git is read, never written.

export type GitRun = (root: string, ...args: string[]) => Promise<{ ok: boolean; out: string }>

export type Refs = {
  readonly head: string        // "" before the first commit, or when it is not known
  readonly branch: string      // "" when detached
  readonly branches: Readonly<Record<string, string>>
}

// Stored at <task-dir>/handoff.snapshot.json
export type Snapshot = {
  readonly at: string          // everything after this time is news
  readonly handoff: string     // hash of the handoff.md it belongs to
  readonly checkout: string
  // files: path -> its state, or CHANGED when it changed after `at` but before the snapshot was taken
  readonly git: (Refs & { readonly files: Readonly<Record<string, string>> }) | null
}

const CHANGED = "?"

// Marking a handoff stale does not make it another one
export async function handoffHash(raw: string): Promise<string> {
  const text = raw.replace(/^(\s*---\r?\n(?:(?!---)[^\n]*\n)*?)stale:[^\n]*(?:\n|$)/, "$1")
  const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(sum)].map(b => b.toString(16).padStart(2, "0")).join("")
}

// The saved snapshot, when it belongs to this handoff.md
export async function parseSnapshot(json: string | null, handoff: string | null): Promise<Snapshot | null> {
  if (!json || !handoff) return null
  try {
    const s = JSON.parse(json) as Snapshot
    return Date.parse(s.at) <= Date.now() && s.handoff === await handoffHash(handoff) ? s : null
  } catch { return null }
}

// ── Refs ─────────────────────────────────────────────────────────────────────

type Branch = { readonly name: string; readonly sha: string; readonly date: number }

async function branchList(git: GitRun, root: string): Promise<Branch[] | null> {
  const r = await git(root, "for-each-ref", "--format=%(objectname) %(committerdate:unix) %(refname:lstrip=2)", "refs/heads")
  return r.ok ? r.out.split("\n").filter(Boolean).map(l => {
    const [sha = "", date = "", ...name] = l.split(" ")
    return { name: name.join(" "), sha, date: Number(date) }
  }) : null
}

export async function readRefs(git: GitRun, root: string): Promise<Refs | null> {
  const list = await branchList(git, root)
  if (!list) return null
  return {
    head: (await git(root, "rev-parse", "-q", "--verify", "HEAD")).out.trim(),
    branch: (await git(root, "symbolic-ref", "-q", "HEAD")).out.trim().replace(/^refs\/heads\//, ""),
    branches: Object.fromEntries(list.map(b => [b.name, b.sha])),
  }
}

// ctime also moves on chmod and rename, and nobody sets it by hand
const changeTime = (s: Deno.FileInfo) => (s.ctime ?? s.mtime)?.getTime() ?? Infinity
const statOf = (path: string) => { try { return Deno.lstatSync(path) } catch { return null } }

// HEAD and the branches as they were at a time that has passed, from the reflogs. They keep whole seconds
// and the committer's clock, so what is not clear is left out: its commits are then reported as new.
async function refsAt(git: GitRun, root: string, now: Refs, at: number): Promise<Refs> {
  const second = Math.floor(at / 1000)
  const logs = (await git(root, "rev-parse", "--git-path", "logs/HEAD", "--git-path", "logs/refs/heads")).out.split("\n")
    .map(p => p.startsWith("/") ? p : `${root}/${p}`)
  const entries = new Map<string, { sha: string; time: number; what: string }[]>()  // newest first
  for (const l of (await git(root, "log", "-g", "--no-show-signature", "--date=unix", "--format=%gD%x00%H%x00%gs", "HEAD", "--branches")).out.split("\n")) {
    const [ref = "", sha = "", what = ""] = l.split("\0")
    const m = /^(?:refs\/heads\/)?(.+)@\{(\d+)\}$/.exec(ref)
    if (!m) continue
    const key = ref.startsWith("refs/heads/") ? `b:${m[1]}` : "HEAD"
    entries.set(key, [...entries.get(key) ?? [], { sha, time: Number(m[2]), what }])
  }
  const before = (key: string, path: string, sha: string, date: number): { sha: string; later: number } => {
    const stat = statOf(path)
    if (stat && (stat.mtime?.getTime() ?? Infinity) <= at) return { sha, later: 0 }
    const list = entries.get(key) ?? []
    if (!stat && !list.length) return { sha: date < second ? sha : "", later: 0 }
    // the log was written to since: not its last entry, nor one dated before the entry it follows
    const i = list.findIndex((e, i) => i > 0 && e.time < second && !(list[i + 1] && list[i + 1]!.time >= e.time))
    return i === -1 ? { sha: "", later: list.length } : { sha: list[i]!.sha, later: i }
  }
  const headDate = Number((await git(root, "log", "-1", "--no-show-signature", "--format=%ct")).out.trim() || Infinity)
  const head = before("HEAD", logs[0]!, now.head, headDate)
  const switched = (entries.get("HEAD") ?? []).slice(0, head.later).reverse()
    .flatMap(e => /^checkout: moving from (\S+) to /.exec(e.what)?.[1] ?? [])[0]
  const branches = (await branchList(git, root) ?? [])
    .map(b => [b.name, before(`b:${b.name}`, `${logs[1]}/${b.name}`, b.sha, b.date).sha] as const).filter(([, sha]) => sha)
  return {
    head: head.sha, branches: Object.fromEntries(branches),
    branch: switched === undefined ? now.branch : /^[0-9a-f]{40,64}$/.test(switched) ? "" : switched,
  }
}

// ── Changed files ────────────────────────────────────────────────────────────

export type FileState = { readonly state: string; readonly touched: number }

// When a path last changed; a deleted file has no time of its own: its folder's says when it went
function touchedAt(root: string, path: string): number {
  const stat = statOf(`${root}/${path}`)
  if (stat) return changeTime(stat)
  return path ? touchedAt(root, path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "") : Infinity
}

// Staged, unstaged and untracked files under root, with enough to notice any later change. Null when git fails.
export async function fileStates(git: GitRun, root: string): Promise<Map<string, FileState> | null> {
  const prefix = (await git(root, "rev-parse", "--show-prefix")).out.replace(/\n$/, "")
  const r = await git(root, "--no-optional-locks", "status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none", "--", ".")
  if (!r.ok) return null
  const out = new Map<string, FileState>()
  for (const entry of r.out.split("\0")) {
    const fields = { "1": 8, "u": 10, "?": 1 }[entry[0] ?? ""]   // before the path; they hold its modes and staged blob
    if (!fields) continue
    const parts = entry.split(" ")
    const path = parts.slice(fields).join(" ").slice(prefix.length)
    const stat = statOf(`${root}/${path}`)
    let touched = touchedAt(root, path)
    let state = `${parts.slice(0, fields).join(" ").replace(/([0-9a-f]{12})[0-9a-f]{28,}/g, "$1")} ${stat ? `${touched} ${stat.size}` : "gone"}`
    if (stat?.isDirectory) {   // a repo inside this one
      const inner = await fileStates(git, `${root}/${path}`.replace(/\/$/, ""))
      state += ` ${(await git(`${root}/${path}`, "rev-parse", "HEAD")).out.trim()} ${await handoffHash(JSON.stringify([...inner ?? []]))}`
      touched = Math.max(touched, ...[...inner?.values() ?? []].map(f => f.touched))
    }
    // git rm --cached lists a file twice: as deleted and as untracked
    const twin = out.get(path)
    out.set(path, twin ? { state: `${twin.state} ${state}`, touched: Math.max(twin.touched, touched) } : { state, touched })
  }
  return out
}

// ── Taking and comparing ─────────────────────────────────────────────────────

// asOf: when the handoff began to be written, if that was earlier; what changed since then is left as news.
export async function takeSnapshot(git: GitRun, root: string, checkout: string, asOf?: Date): Promise<Omit<Snapshot, "handoff">> {
  // refs first, then the time, then the files: a change in between shows up as new
  const refs = await readRefs(git, root).catch(() => null)
  const at = asOf ?? new Date()
  const base = { at: at.toISOString(), checkout }
  try {
    const states = refs && await fileStates(git, root)
    if (!states) return { ...base, git: null }
    const index = (await git(root, "rev-parse", "--git-path", "index")).out.trim()
    const staged = statOf(index.startsWith("/") ? index : `${root}/${index}`)?.mtime?.getTime() ?? 0
    const files: Record<string, string> = {}
    for (const [path, f] of states) files[path] = Math.max(f.touched, staged) > at.getTime() ? CHANGED : f.state
    if (asOf) {
      // changed back since then: clean now, but not what the handoff saw
      for (const path of (await git(root, "ls-files", "-z")).out.split("\0")) {
        const stat = path && !(path in files) ? statOf(`${root}/${path}`) : null
        if (stat && changeTime(stat) > at.getTime()) files[path] = CHANGED
      }
    }
    return { ...base, git: { ...(asOf ? await refsAt(git, root, refs, at.getTime()) : refs), files } }
  } catch { return { ...base, git: null } }
}

// One line when HEAD or its branch is not where it was. isNews: not just forward over commits that are known.
export async function headMove(git: GitRun, root: string, was: Refs, now: Refs, isKnown: (sha: string) => boolean): Promise<{ line: string; isNews: boolean } | null> {
  const left = was.branch && was.branch !== now.branch && now.branches[was.branch] !== was.head
  if (was.head === now.head && was.branch === now.branch) return null
  const name = (branch: string, sha: string) => `${branch || "detached"} ${sha.slice(0, 12) || "(no known commit)"}`
  const forward = !!was.head && !!now.head && (await git(root, "merge-base", "--is-ancestor", was.head, now.head)).ok
  const passed = forward ? await git(root, "rev-list", `${was.head}..${now.head}`) : null
  const gone = !was.head || forward ? ""
    : (await git(root, "cat-file", "-e", `${was.head}^{commit}`)).ok ? `; ${was.head.slice(0, 12)} is not in its history` : `; ${was.head.slice(0, 12)} no longer exists`
  return {
    line: `HEAD moved: ${name(was.branch, was.head)} -> ${name(now.branch, now.head)}${gone}${
      left ? `; ${was.branch} is now ${now.branches[was.branch]?.slice(0, 12) ?? "deleted"}` : ""}`,
    isNews: was.branch !== now.branch || !passed?.ok || !passed.out.split("\n").filter(Boolean).every(isKnown),
  }
}
