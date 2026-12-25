// tm-core/checkout.ts — tasks that share a checkout: where a task's work happens, and which steps of the
// tasks there hold their owned paths right now. Pure; the CLI reads the store and runs git.

import { expandHome } from "./store.ts"
import { ownsOverlap } from "./graph.ts"

// The task's worktree while that folder exists, else its project: checks, commits, git and gh run here
export function checkoutPath(
  t: { readonly projectRoot: string; readonly worktreePath?: string },
  home: string,
  isDir: (path: string) => boolean,
): string {
  const worktree = t.worktreePath ? expandHome(t.worktreePath, home) : ""
  return worktree && isDir(worktree) ? worktree : expandHome(t.projectRoot, home)
}

export type Claim = {
  readonly task: string
  readonly n: number
  readonly owns: readonly string[]
  readonly running: boolean   // else the active step of a task a session holds
}

const num = (id: string) => Number(id.replace(/\D/g, ""))

// Which candidates are in progress. A running step always is. An active step is only while it overlaps no
// running step and no active step of an older task: that one waits, so it holds nothing itself. Waits thus
// only point to running or older tasks, and two tasks can never wait for each other.
export function inProgress(candidates: readonly Claim[]): Claim[] {
  const out: Claim[] = []
  for (const c of [...candidates].sort((a, b) => Number(b.running) - Number(a.running) || num(a.task) - num(b.task))) {
    const waits = !c.running && c.owns.length > 0 &&
      out.some(o => o.task !== c.task && o.owns.length > 0 && ownsOverlap(c.owns, o.owns))
    if (!waits) out.push(c)
  }
  return out
}
