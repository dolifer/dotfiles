// tm-core/import.ts — tm import: copy the tasks of an old per-folder task folder into the store.
// The originals are only read. A second run finds what it copied by the entry's importedFrom.

import { expandHome, indexEntryFrom, legacyTasksDir, nextTaskId, parseIndex, parseTask, serialiseIndex, storePaths, taskPaths, upsertIndexEntry } from "./store.ts"
import { storedIndex } from "./registry.ts"
import { atomicWrite, markDirty, withLock } from "./disk.ts"
import type { Index } from "./types.ts"

async function read(path: string): Promise<string | null> {
  try { return await Deno.readTextFile(path) } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null
    throw e
  }
}

const exists = (path: string) => Deno.stat(path).then(() => true, () => false)

async function copyTree(from: string, to: string, rewrite: (name: string, text: string) => string): Promise<void> {
  await Deno.mkdir(to, { recursive: true })
  for await (const e of Deno.readDir(from)) {
    const source = `${from}/${e.name}`, target = `${to}/${e.name}`
    if (e.isDirectory) await copyTree(source, target, rewrite)
    else if (e.isSymlink) await Deno.symlink(await Deno.readLink(source), target)
    else if (/\.(md|jsonl?)$/.test(e.name)) await Deno.writeTextFile(target, rewrite(e.name, await Deno.readTextFile(source)))
    else await Deno.copyFile(source, target)
  }
}

// Returns the report, one line per thing done or left behind
export async function importTasks(home: string, folder: string, dryRun: boolean): Promise<string[]> {
  const old = legacyTasksDir(folder)
  if (!await exists(old)) throw new Error(`no old task folder: ${old}`)
  const run = async () => {
    const store = storePaths(home)
    const report: string[] = []
    const oldEntries = parseIndex(await read(`${old}/index.json`) ?? "")?.tasks ?? []
    let idx: Index = storedIndex(await read(store.indexJson))
    const slugs: string[] = []
    const known = ["index.json", "registry.json", ".current", ".sessions", ".tm-config.json"]
    for await (const e of Deno.readDir(old)) {
      if (await exists(`${old}/${e.name}/task.md`)) slugs.push(e.name)
      else if (!known.includes(e.name)) report.push(`not copied: ${old}/${e.name} is not a task folder (no task.md)`)
    }
    let copied = 0

    for (const slug of slugs.sort()) {
      const source = await Deno.realPath(`${old}/${slug}`)
      const task = parseTask(await Deno.readTextFile(`${source}/task.md`))
      if (!task) { report.push(`skipped ${slug}: task.md has no id`); continue }
      const done = idx.tasks.find(t => t.importedFrom === source)
      if (done) { report.push(`${task.id}: already imported as ${done.id}`); continue }

      const oldEntry = oldEntries.find(e => e.slug === slug)
      const recorded = expandHome(task.projectRoot || oldEntry?.projectRoot || folder, home)
      const projectRoot = await exists(recorded) ? recorded : folder
      let id = task.id, newSlug = slug
      // a taken id, or a task folder with no index entry, gets the next free id
      while (idx.tasks.some(t => t.id === id) || await exists(taskPaths(home, newSlug).dir)) {
        id = nextTaskId(idx)
        idx = { ...idx, last: Number(id.slice(3)) }
        newSlug = slug.startsWith(task.id) ? id + slug.slice(task.id.length) : `${id}-${slug}`
      }
      report.push(`${task.id} -> ${id}  ${task.title}${id === task.id ? "" : "  (id was taken: new id)"}`)
      if (projectRoot !== recorded) report.push(`  ${id}: ${recorded} is gone, its project is now ${projectRoot}`)

      if (!dryRun) {
        // paths into the old folder, inside handoffs and notes, now point into the store
        const oldPath = new RegExp(`[^\\s"'\`()]*\\.claude/tasks/${slug.replace(/[.]/g, "\\.")}(?![\\w-])`, "g")
        const rewrite = (name: string, text: string) => {
          let out = text.replace(oldPath, taskPaths("~", newSlug).dir)
          if (id !== task.id) out = out.replace(new RegExp(`\\b${task.id}\\b`, "g"), id)
          if (name === "task.md") {
            out = out.replace(/^(projectRoot|project_root):.*$/m, () => `projectRoot: ${projectRoot}`)
              .replace(/^slug:.*$/m, () => `slug: ${newSlug}`)
          }
          return out
        }
        const tmp = `${store.tasks}/.import-${crypto.randomUUID().slice(0, 8)}.tmp`
        await copyTree(source, tmp, rewrite)
        await Deno.rename(tmp, taskPaths(home, newSlug).dir)
        markDirty()
      }
      const entry = indexEntryFrom({ ...task, id, slug: newSlug, projectRoot }, oldEntry?.worktreePath)
      idx = upsertIndexEntry({ ...idx, last: Math.max(idx.last ?? 0, Number(id.slice(3)) || 0) }, { ...entry, importedFrom: source })
      if (!dryRun) await atomicWrite(store.indexJson, serialiseIndex(idx))
      copied++
    }

    for (const e of oldEntries) {
      if (!slugs.includes(e.slug)) report.push(`not here: ${e.id} is listed but has no folder; if it lives in ${e.projectRoot}, import that folder`)
    }
    const oldConfig = folder === home ? await read(`${old}/.tm-config.json`) : null
    if (oldConfig !== null && !await exists(store.configJson)) {
      report.push("settings: .tm-config.json -> config.json")
      if (!dryRun) await atomicWrite(store.configJson, oldConfig)
    }
    report.push(`${dryRun ? "Would import" : "Imported"} ${copied} task(s) from ${old}; originals untouched. Current-task pointers are not carried over: tm attach <id>.`)
    return report
  }
  return dryRun ? run() : withLock(home, run)
}
