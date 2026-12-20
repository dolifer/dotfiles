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
  blobDumps: number          // shell commands that print base64 or a large byte range into the transcript
  repeatReads: number        // the same file (or the same part of it) read again with no write in between
  examples: string[]
}

const READ_ONLY = new Set(["Read", "Grep", "Glob", "ToolSearch"])

const pathOf = (c: AuditCall): string => String(c.input.file_path ?? c.input.path ?? "")
const commandOf = (c: AuditCall): string => String(c.input.command ?? "").trim()
const short = (s: string): string => {
  const line = s.replace(/^\/Users\/[^/]+/, "~").replace(/\s+/g, " ")
  return line.length > 80 ? line.slice(0, 79) + "…" : line
}

const seconds = (n: string, unit: string): number => Number(n) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1)

/**
 * The part of a shell command that runs now: heredoc bodies (a script or file being written)
 * and commit/PR message text are dropped, so a `sleep` or `base64` inside them doesn't count.
 */
export function runnablePart(command: string): string {
  const lines = command.split("\n")
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]!)
    const tags = [...lines[i]!.matchAll(/<<-?\s*(['"]?)(\w+)\1/g)].map(m => m[2]!)
    for (const tag of tags) while (i + 1 < lines.length && lines[++i]!.trim() !== tag) { /* skip body */ }
  }
  return out.join("\n").replace(/\s(?:-m|--message|--body|--title)\s+(?:"(?:[^"\\]|\\.)*"|'[^']*')/g, " ")
}

/**
 * A shell command that waits by sleeping: a while/until loop around `sleep`, a for loop that
 * sleeps on every pass and breaks out once something is ready, or one sleep of 30 s or more.
 * Not counted: sleeps in code being written (heredocs, commit messages), a for loop without a
 * break that samples something a few times, and `cmd && break || sleep N` retries with
 * backoff (sessions are told to retry pushes that way). Only real loop syntax counts (`; do`
 * or a line break before `do`).
 */
export function isSleepWait(command: string): boolean {
  const run = runnablePart(command)
  const loop = /(?:^|[;&|\n(]\s*)(for|while|until)\b[^\n]*?(?:;|\n)\s*do\b((?:(?![;\n]\s*done\b)[\s\S])*)/g
  for (const m of run.matchAll(loop)) {
    const sleeps = [...m[2]!.matchAll(/(\|\|\s*)?\bsleep\s+(?:\$|[\d.]+)/g)]
    if (!sleeps.length) continue
    if (m[1] !== "for") return true
    if (/\bbreak\b/.test(m[2]!) && sleeps.some(s => !s[1])) return true
  }
  return [...run.matchAll(/(?:^|[;&|\n(]\s*)sleep\s+(\d+)([smh]?)/g)]
    .some(m => seconds(m[1]!, m[2]!) >= 30)
}

/**
 * A shell command that prints encoded or bulk raw bytes into the transcript: `base64` encoding
 * that isn't redirected to a file or counted, or `head -c`/`tail -c` of 10 000 bytes or more.
 * Every later turn pays for that output again; copy files with a transfer tool instead.
 */
export function isBlobDump(command: string): boolean {
  return runnablePart(command).split(/;|&&|\|\||\n/).some(seg => {
    if (/(?:^|[^0-9&])>|\|\s*(?:wc|md5|sha\w*sum|shasum|cksum)\b/.test(seg)) return false  // stdout to a file, or counted
    if (/\bbase64\b/.test(seg) && !/\bbase64\b[^|]*\s(?:-d|-D|--decode)\b/.test(seg)) return true
    return [...seg.matchAll(/\b(?:head|tail)\s+-c\s*\+?(\d+)/g)].some(m => Number(m[1]) >= 10000)
  })
}

/**
 * Files a shell command prints: `cat f`, `head [-n] N f`, `tail [-n] N f`, `sed -n A,Bp f`,
 * `less f`, `bat f`. `part` is "all" for a whole file, else the range asked for.
 */
export function shellReads(command: string): { path: string, part: string }[] {
  const out: { path: string, part: string }[] = []
  const op = /(?:^|[;&|\n(]\s*)(cat|less|bat|head|tail|sed\s+-n)\s+((?:-n\s*)?-?\d+\s+|['"]?[\d,$]+p['"]?\s+)?((?:[\w.~\/-]+\s*)+)/g
  for (const m of runnablePart(command).matchAll(op)) {
    const verb = m[1]!.replace(/\s+/g, " ")
    const part = verb === "cat" || verb === "less" || verb === "bat" ? "all" : `${verb} ${(m[2] ?? "").trim()}`
    for (const path of m[3]!.trim().split(/\s+/)) if (/[./]/.test(path) && !path.startsWith("-")) out.push({ path, part })
  }
  return out
}

const GIT_REWRITES = /\bgit\s+(?:checkout|switch|reset|pull|merge|rebase|stash|cherry-pick|apply|am)\b/
const SHELL_WRITE = /(?:^|[^0-9&])>|\bsed\s+-i\b|\btee\b|\bopen\(|\bmv\b|\bcp\b|\bpatch\b|\bperl\s+-[a-z]*i/

export function auditCalls(calls: readonly AuditCall[]): AuditReport {
  const r: AuditReport = { reReads: 0, redundantCmds: 0, pollingCalls: 0, toolSearchRepeats: 0, blobDumps: 0, repeatReads: 0, examples: [] }
  const editedLast = new Set<string>()  // paths whose last touch was a successful Edit/Write
  const loaded = new Set<string>()      // tools fetched with ToolSearch select:
  let lastCommand: string | undefined   // last Bash command, while nothing has changed state since
  const readParts = new Map<string, Set<string>>()  // per file, parts read since its last write
  const noteRead = (path: string, part: string) => {
    const parts = readParts.get(path) ?? new Set<string>()
    if (parts.has("all") || parts.has(part)) {
      r.repeatReads++
      r.examples.push(`read again, unchanged: ${short(path)}`)
    }
    parts.add(part)
    readParts.set(path, parts)
  }
  let runSig = ""
  let runLength = 0

  for (const c of calls) {
    const path = pathOf(c)

    if ((c.name === "Edit" || c.name === "Write") && path && !c.isError) editedLast.add(path)
    if (c.name === "Read" && editedLast.delete(path)) {
      r.reReads++
      r.examples.push(`re-read after edit: ${short(path)}`)
    }

    if ((c.name === "Edit" || c.name === "Write") && path) readParts.delete(path)
    if (c.name === "Read" && path && !c.isError) {
      const { offset, limit } = c.input as { offset?: number, limit?: number }
      noteRead(path, offset || limit ? `lines ${offset ?? 1}+${limit ?? ""}` : "all")
    }

    if (c.name === "Bash") {
      const command = commandOf(c)
      const run = runnablePart(command)
      if (GIT_REWRITES.test(run)) readParts.clear()
      else if (SHELL_WRITE.test(run)) for (const p of [...readParts.keys()]) if (command.includes(p)) readParts.delete(p)
      for (const { path: p, part } of shellReads(command)) noteRead(p, part)
      if (command && command === lastCommand) {
        r.redundantCmds++
        r.examples.push(`same command again: ${short(command)}`)
      }
      lastCommand = command
      if (isSleepWait(command)) {
        r.pollingCalls++
        r.examples.push(`sleep-wait: ${short(command)}`)
      }
      if (isBlobDump(command)) {
        r.blobDumps++
        r.examples.push(`blob in output: ${short(command)}`)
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
  const total = r.reReads + r.redundantCmds + r.pollingCalls + r.toolSearchRepeats + r.blobDumps + r.repeatReads
  if (!total) return `No audit findings this session (${totalCalls} tool calls checked).`
  return [
    `Session audit (${totalCalls} tool calls checked):`,
    `  Re-reads after edit:  ${r.reReads}`,
    `  Redundant commands:   ${r.redundantCmds}`,
    `  Polling calls:        ${r.pollingCalls}`,
    `  ToolSearch repeats:   ${r.toolSearchRepeats}`,
    `  Blobs in output:      ${r.blobDumps}`,
    `  Repeat reads:         ${r.repeatReads}`,
    "",
    ...r.examples.slice(0, 5).map(e => `  · ${e}`),
    ...(r.examples.length > 5 ? [`  · …and ${r.examples.length - 5} more`] : []),
  ].join("\n")
}
