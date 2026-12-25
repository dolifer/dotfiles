// Read-only: asks the tm CLI for the open tasks and their numbers. Orca starts it on the
// panel's first plugin.request.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'

// The app's PATH often lacks ~/.local/bin, where tm installs itself
function tmBin(): string {
  const local = join(homedir(), '.local/bin/tm')
  return process.env.TM_BIN ?? (existsSync(local) ? local : 'tm')
}

function tm(args: string[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(tmBin(), args, { cwd: homedir(), timeout: 10_000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(stderr.trim().split('\n')[0] || error.message))
      try {
        resolve(JSON.parse(stdout))
      } catch {
        reject(new Error(`tm ${args[0]} printed no JSON; run \`tm update\``))
      }
    })
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('tasks.get', async () => {
    try {
      const all = (await tm(['list', '--json'])) as { id: string; status: string }[]
      // tm keeps the most recently saved task last
      const open = all.filter((t) => t.status === 'active').slice(-10).reverse()
      const read = await Promise.allSettled(open.map((t) => tm(['stats', t.id, '--json'])))
      // one unreadable task must not hide the others
      const tasks = read.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      const failed = read.find((r) => r.status === 'rejected')
      return { tasks: tasks as never, ...(failed ? { error: (failed.reason as Error).message } : {}) }
    } catch (error) {
      return { tasks: [], error: (error as Error).message }
    }
  })
}
