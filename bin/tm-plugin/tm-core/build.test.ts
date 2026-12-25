// tm-core/build.test.ts — the version comes from git, and tm update syncs, then installs
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert"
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
