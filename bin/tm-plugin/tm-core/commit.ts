// tm-core/commit.ts — step commits: when a step closes with its checks passing, its owned files become one commit.
// Pure helpers; the CLI runs git.

import type { StopLine } from "./types.ts"
import { stopLinePermits } from "./coordinator.ts"

// git pathspecs for a step's owns globs ("bin/**" -> ":(glob)bin/**"); empty owns -> none
export function ownsPathspecs(owns: readonly string[] | undefined): string[] {
  return (owns ?? [])
    .map(o => o.trim().replace(/^\.\//, ""))
    .filter(o => o && !o.startsWith(".."))
    .map(o => /[*?[]/.test(o) ? `:(glob)${o}` : o)
}

export type CommitPlan =
  | { readonly commit: true; readonly pathspecs: string[]; readonly message: string }
  | { readonly commit: false; readonly reason: string }

// Whether closing this step should commit, and what
export function planStepCommit(input: {
  readonly enabled: boolean
  readonly stopLine: StopLine
  readonly taskId: string
  readonly step: number
  readonly title: string
  readonly owns?: readonly string[]
}): CommitPlan {
  if (!input.enabled) return { commit: false, reason: "commitSteps is off" }
  if (!stopLinePermits(input.stopLine).commit) return { commit: false, reason: `stop line ${input.stopLine} allows no commit` }
  const pathspecs = ownsPathspecs(input.owns)
  if (!pathspecs.length) return { commit: false, reason: "the step owns no paths; commit its changes yourself" }
  return { commit: true, pathspecs, message: stepCommitMessage(input.taskId, input.step, input.title) }
}

export function stepCommitMessage(taskId: string, step: number, title: string): string {
  const t = title.replace(/\s+/g, " ").trim()
  return `${taskId} step ${step}: ${t}`.slice(0, 72).trimEnd()
}
