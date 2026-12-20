// tm-core/audit.ts — waste detection over a session's tool calls.
// Pure, no engine or Deno APIs: shared by the plugin (/tm-audit) and the CLI (tm analyse).

export type AuditCall = {
  name: string
  input: Record<string, unknown>
  isError?: boolean
}

export type AuditReport = {
  reReads: number            // Read of a file whose last touch was our own Edit/Write
  redundantCmds: number      // same Bash command again with nothing but reads in between
  pollingCalls: number       // identical non-Bash calls 3+ in a row, and sleep-wait shell commands
  toolSearchRepeats: number  // ToolSearch select: of a tool already loaded
  examples: string[]
}

const READ_ONLY = new Set(["Read", "Grep", "Glob", "ToolSearch"])

const pathOf = (c: AuditCall): string => String(c.input.file_path ?? c.input.path ?? "")
const commandOf = (c: AuditCall): string => String(c.input.command ?? "").trim()
const short = (s: string): string => {
  const line = s.replace(/^\/Users\/[^/]+/, "~").replace(/\s+/g, " ")
  return line.length > 80 ? line.slice(0, 79) + "…" : line
}

/** A shell command that waits by sleeping: a loop around `sleep`, or one sleep of 30 s or more. */
export function isSleepWait(command: string): boolean {
  if (/\b(?:for|while|until)\b[\s\S]*?\bdo\b(?:(?!\bdone\b)[\s\S])*?\bsleep\s+[\d.$]/.test(command)) return true
  return [...command.matchAll(/(?:^|[;&|\n(]\s*)sleep\s+(\d+)([smh]?)/g)]
    .some(m => Number(m[1]) * (m[2] === "h" ? 3600 : m[2] === "m" ? 60 : 1) >= 30)
}

export function auditCalls(calls: readonly AuditCall[]): AuditReport {
  const r: AuditReport = { reReads: 0, redundantCmds: 0, pollingCalls: 0, toolSearchRepeats: 0, examples: [] }
  const editedLast = new Set<string>()  // paths whose last touch was a successful Edit/Write
  const loaded = new Set<string>()      // tools fetched with ToolSearch select:
  let lastCommand: string | undefined   // last Bash command, while nothing has changed state since
  let runSig = ""
  let runLength = 0

  for (const c of calls) {
    const path = pathOf(c)

    if ((c.name === "Edit" || c.name === "Write") && path && !c.isError) editedLast.add(path)
    if (c.name === "Read" && editedLast.delete(path)) {
      r.reReads++
      r.examples.push(`re-read after edit: ${short(path)}`)
    }

    if (c.name === "Bash") {
      const command = commandOf(c)
      if (command && command === lastCommand) {
        r.redundantCmds++
        r.examples.push(`same command again: ${short(command)}`)
      }
      lastCommand = command
      if (isSleepWait(command)) {
        r.pollingCalls++
        r.examples.push(`sleep-wait: ${short(command)}`)
      }
    } else if (!READ_ONLY.has(c.name)) {
      lastCommand = undefined
    }

    const sig = `${c.name}:${JSON.stringify(c.input)}`
    runLength = sig === runSig ? runLength + 1 : 1
    runSig = sig
    if (runLength === 3 && c.name !== "Bash") {
      r.pollingCalls += 3
      r.examples.push(`polling: ${c.name} called 3+ times in a row with the same input`)
    } else if (runLength > 3 && c.name !== "Bash") {
      r.pollingCalls++
    }

    const select = c.name === "ToolSearch" && /^select:(.*)$/s.exec(String(c.input.query ?? ""))
    if (select) {
      for (const tool of select[1]!.split(",").map(s => s.trim()).filter(Boolean)) {
        if (loaded.has(tool)) {
          r.toolSearchRepeats++
          r.examples.push(`ToolSearch loaded again: ${tool}`)
        }
        loaded.add(tool)
      }
    }
  }
  return r
}

export function formatAudit(r: AuditReport, totalCalls: number): string {
  const total = r.reReads + r.redundantCmds + r.pollingCalls + r.toolSearchRepeats
  if (!total) return `No audit findings this session (${totalCalls} tool calls checked).`
  return [
    `Session audit (${totalCalls} tool calls checked):`,
    `  Re-reads after edit:  ${r.reReads}`,
    `  Redundant commands:   ${r.redundantCmds}`,
    `  Polling calls:        ${r.pollingCalls}`,
    `  ToolSearch repeats:   ${r.toolSearchRepeats}`,
    "",
    ...r.examples.slice(0, 5).map(e => `  · ${e}`),
    ...(r.examples.length > 5 ? [`  · …and ${r.examples.length - 5} more`] : []),
  ].join("\n")
}
