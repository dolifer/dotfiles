// tm-core/handoff.ts — the handoff written by /tm-handoff, /tm-done, /tm-switch and their `tm` forms

import { serialiseHandoff } from "./store.ts"

export function stubHandoff(id: string, slug: string, stepN: number): string {
  return serialiseHandoff({
    task: id, step: stepN, updated: new Date().toISOString().slice(0, 10),
    decisions: [], traps: [], filesTouched: [],
    nextStepPrompt: `Resume ${id} step ${stepN + 1}.\nRead: .claude/tasks/${slug}/task.md\nRead: .claude/tasks/${slug}/handoff.md`,
  })
}
