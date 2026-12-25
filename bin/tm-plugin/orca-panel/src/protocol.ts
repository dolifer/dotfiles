// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

declare module 'orca' {
  interface PluginRequests {
    /** Every open tm task with its numbers, or why tm could not give them. */
    'tasks.get': { output: { tasks: TmTask[]; error?: string } }
  }
}

/** What `tm stats <id> --json` prints (tm-core/stats.ts). */
export type TmTask = {
  task: string
  title: string
  total: number
  done: number
  blocked: number
  failed: number
  retries: number
  ms: number | null
  steps: { n: number; title: string; status: string; ms: number | null; retries: number; route?: string }[]
}
