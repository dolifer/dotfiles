// tm-core/build.ts — which version a tm binary is (from git, see scripts/tm-plugin.sh), and how it updates itself

export type BuildInfo = { readonly version: string; readonly date: string; readonly clone: string }

export function buildInfo(read: () => string | null): BuildInfo | null {
  try {
    const b = JSON.parse(read() ?? "null")
    return typeof b?.version === "string" && typeof b.date === "string" && typeof b.clone === "string" ? b : null
  } catch { return null }
}

export function versionLine(build: BuildInfo | null): string {
  return `tm ${build ? `${build.version} ${build.date}` : "from source"} (deno ${Deno.version.deno}, ${Deno.build.target})`
}

// $1: the dotfiles clone. The sync script comes from origin/main, as in `dot update`: a fix there reaches an old clone.
export const UPDATE_SCRIPT = `
[ -e "$1/.git" ] || { echo "No dotfiles clone at $1" >&2; exit 1; }
git -C "$1" fetch --quiet origin "+refs/heads/main:refs/remotes/origin/main" || exit 1
sync=$(git -C "$1" show origin/main:scripts/sync.sh) || exit 1
printf '%s\\n' "$sync" | bash -s -- "$1" || exit 1
exec bash "$1/scripts/tm-plugin.sh"
`
