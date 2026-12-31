// tm-core/build.test.ts — the version comes from git, and tm update syncs, then installs
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert"
import { buildInfo, UPDATE_SCRIPT, versionLine } from "./build.ts"

Deno.test("[build] version line: the git version when built, 'from source' otherwise", () => {
  const b = buildInfo(() => '{"version":"0.3.1-7+abc123","date":"2026-01-31","clone":"/c"}')
  assertStringIncludes(versionLine(b), "tm 0.3.1-7+abc123 2026-01-31 (deno ")
  for (const bad of [null, "", "{}", "nope"]) assertStringIncludes(versionLine(buildInfo(() => bad)), "tm from source")
})

Deno.test("[build] plugin.json has no version, so Claude Code uses the commit", async () => {
  const manifest = JSON.parse(await Deno.readTextFile(new URL("../.claude-plugin/plugin.json", import.meta.url)))
  assert(!("version" in manifest))
})

Deno.test("[build] tm update: syncs the clone, then runs the new installer; a failed step stops it", async () => {
  const dir = await Deno.makeTempDir()
  const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
  const sh = async (script: string, ...args: string[]) => {
    const r = await new Deno.Command("sh", { args: ["-c", script, "x", ...args], cwd: dir, env }).output()
    return { code: r.code, out: new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr) }
  }
  try {
    const sync = new URL("../../../scripts/sync.sh", import.meta.url).pathname
    const made = await sh(`set -e; git init -q -b main up; mkdir up/scripts; cp "$1" up/scripts/sync.sh
      echo 'echo installer one' > up/scripts/tm-plugin.sh; git -C up add .; git -C up commit -qm one
      git clone -q up "my clone"; echo 'echo installer two; exit 3' > up/scripts/tm-plugin.sh; git -C up commit -qam two`, sync)
    assertEquals(made.code, 0, made.out)
    const r = await sh(UPDATE_SCRIPT, `${dir}/my clone`)
    assertStringIncludes(r.out, "installer two")
    assertEquals(r.code, 3)
    await Deno.rename(`${dir}/up`, `${dir}/gone`)
    const offline = await sh(UPDATE_SCRIPT, `${dir}/my clone`)
    assert(offline.code !== 0 && !offline.out.includes("installer"), offline.out)
    assertStringIncludes((await sh(UPDATE_SCRIPT, `${dir}/none`)).out, "No dotfiles clone")
  } finally { await Deno.remove(dir, { recursive: true }) }
})

// The installer against stand-ins for deno and claude: the stand-in keeps the plugin's state in files
const CLAUDE = `#!/bin/bash
s="$HOME/state"; echo "$*" >> "$s/calls"
commit() { git -C "$(cat "$s/market")" rev-parse --short=12 HEAD; }
case "$*" in
  "plugin marketplace list --json") [ -f "$s/market" ] && printf '[\\n {\\n "name": "dolifer-dotfiles",\\n "path": "%s"\\n }\\n]\\n' "$(cat "$s/market")" ;;
  "plugin marketplace add "*) echo "$4" > "$s/market" ;;
  "plugin marketplace remove "*) rm -f "$s/market" "$s/plugin" "$s/off" ;;
  "plugin list") [ -f "$s/plugin" ] && printf 'tm@dolifer-dotfiles\\n Version: %s\\n Scope: user\\n Status: %s\\n' "$(cat "$s/plugin")" "$([ -f "$s/off" ] && echo disabled || echo enabled)" ;;
  "plugin install "*) commit > "$s/plugin" ;;
  "plugin uninstall "*) rm -f "$s/plugin" "$s/stuck" ;;
  "plugin update "*) [ -f "$s/stuck" ] || commit > "$s/plugin" ;;
  "plugin enable "*) rm -f "$s/off" ;;
esac
exit 0
`
const DENO = `#!/bin/bash
while [ $# -gt 0 ]; do [ "$1" = --output ] && out="$2"; shift; done
printf '#!/bin/sh\\nexit 0\\n' > "$out"; chmod +x "$out"
`

Deno.test("[build] the installer repairs a wrong marketplace, a disabled or stuck plugin and dead skill links", async () => {
  const home = await Deno.realPath(await Deno.makeTempDir())
  const clone = `${home}/clone`
  try {
    for (const d of ["clone/scripts", "clone/bin/tm-plugin/codex/tm", "clone/bin/tm-plugin/skills/tm-run", "clone/bin/tm-plugin/skills/tm-learn", "stubs", "state", "other", ".agents/skills"]) {
      await Deno.mkdir(`${home}/${d}`, { recursive: true })
    }
    await Deno.copyFile(new URL("../../../scripts/tm-plugin.sh", import.meta.url), `${clone}/scripts/tm-plugin.sh`)
    await Deno.writeTextFile(`${home}/stubs/claude`, CLAUDE, { mode: 0o755 })
    await Deno.writeTextFile(`${home}/stubs/deno`, DENO, { mode: 0o755 })
    const env = { HOME: home, PATH: `${home}/stubs:/usr/bin:/bin`, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
    const run = async (cmd: string, ...args: string[]) => {
      const r = await new Deno.Command(cmd, { args, cwd: clone, env, clearEnv: true }).output()
      assertEquals(r.code, 0, new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr))
    }
    await run("git", "init", "-q")
    await run("git", "commit", "-q", "--allow-empty", "-m", "one")

    // left behind: another folder's marketplace, a disabled plugin that will not update, links to nowhere and elsewhere
    const state = (name: string, text = "") => Deno.writeTextFile(`${home}/state/${name}`, text)
    await state("market", `${home}/other\n`)
    await state("plugin", "000000000000\n")
    await state("off")
    await state("stuck")
    await Deno.symlink(`${home}/gone`, `${home}/.agents/skills/tm`)
    await Deno.mkdir(`${home}/other/bin/tm-plugin/skills/tm-run`, { recursive: true })
    await Deno.symlink(`${home}/other/bin/tm-plugin/skills/tm-run`, `${home}/.agents/skills/tm-run`)
    await run("bash", "scripts/tm-plugin.sh", "--codex-only")
    assertEquals(await Deno.realPath(`${home}/.agents/skills/tm`), `${clone}/bin/tm-plugin/codex/tm`)
    assertEquals(await Deno.realPath(`${home}/.agents/skills/tm-run`), `${clone}/bin/tm-plugin/skills/tm-run`)
    assertEquals(await Deno.realPath(`${home}/.agents/skills/tm-learn`), `${clone}/bin/tm-plugin/skills/tm-learn`)

    await run("bash", "scripts/tm-plugin.sh")
    assertEquals((await Deno.readTextFile(`${home}/state/market`)).trim(), clone)
    // same marketplace, plugin switched off: enabled
    await state("off")
    await run("bash", "scripts/tm-plugin.sh")
    await assertRejects(() => Deno.stat(`${home}/state/off`))

    // same marketplace, plugin stuck on an old commit: installed again
    await state("plugin", "000000000000\n")
    await state("stuck")
    await Deno.remove(`${home}/state/calls`)
    await run("bash", "scripts/tm-plugin.sh")
    assertStringIncludes(await Deno.readTextFile(`${home}/state/calls`), "plugin uninstall tm@dolifer-dotfiles --keep-data")
  } finally { await Deno.remove(home, { recursive: true }) }
})
