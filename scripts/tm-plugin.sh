#!/usr/bin/env bash
#
# Build the shared tm CLI and install the Codex/Copilot skills, the Claude Code plugin and,
# for each agent on PATH, tm's own hook (tm hook install; it is also trusted in Codex).
# Run via install.sh or standalone: bash scripts/tm-plugin.sh [--codex-only|--copilot-only]
#
# `dot update` (through install.sh) and `tm update` both end here.
#
# plugin.json has no version on purpose: Claude Code then uses the clone's commit as the
# version, so every new commit is an update. A fixed number would leave the old copy in place.
set -euo pipefail

DOTFILES="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MARKETPLACE="dolifer-dotfiles"
PLUGIN="tm@${MARKETPLACE}"

if [[ $# -gt 1 || ( $# -eq 1 && $1 != --codex-only && $1 != --copilot-only ) ]]; then
  echo "Usage: bash scripts/tm-plugin.sh [--codex-only|--copilot-only]" >&2
  exit 2
fi

if ! command -v deno > /dev/null 2>&1; then
  echo "deno not found, tm CLI not built (brew install deno)"
  exit 1
fi

mkdir -p "$HOME/.local/bin"
# tm ships as sources, so its version is worked out here: GitVersion reads the tags and commit messages (GitVersion.yml)
COMMIT="$(git -C "$DOTFILES" rev-parse --short=12 HEAD)"
SEMVER="not installed (brew install gitversion)"
if command -v gitversion > /dev/null 2>&1; then
  # Without DOTNET_ROOT, Homebrew's gitversion uses the .NET it was built for, not one set in the shell
  SEMVER="$(env -u DOTNET_ROOT -u DOTNET_ROOT_ARM64 -u DOTNET_ROOT_X64 DO_NOT_TRACK=1 \
    gitversion "$DOTFILES" --no-fetch --no-cache --output json --show-variable SemVer 2>&1)" || SEMVER="failed: $SEMVER"
fi
if [[ ! $SEMVER =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Version taken from git describe, because GitVersion ${SEMVER:0:300}" >&2
  SEMVER="$(git -C "$DOTFILES" describe --tags --match 'v[0-9]*' HEAD 2>/dev/null || echo v0.0.0)"
  SEMVER="${SEMVER#v}"
fi
VERSION="$SEMVER+$COMMIT"
EDITED=""
if [[ -n "$(git -C "$DOTFILES" status --porcelain -- bin)" ]]; then EDITED=".edits"; fi
json_escape() { local s="${1//\\/\\\\}"; printf '%s' "${s//\"/\\\"}"; }
printf '{"version":"%s","date":"%s","clone":"%s"}\n' "$VERSION$EDITED" \
  "$(git -C "$DOTFILES" log -1 --format=%cs)" "$(json_escape "$DOTFILES")" > "$DOTFILES/bin/tm-build.json"

# Built beside the old binary and moved over it, so a failed build or a running tm breaks nothing.
# --quiet also silences the binary's own notice about optional tools that are not installed.
NEW_TM="$HOME/.local/bin/.tm-new-$$"
trap 'rm -f "$NEW_TM"' EXIT
deno compile --quiet --include "$DOTFILES/bin/tm-build.json" --allow-read --allow-write --allow-env --allow-run=gh,git,fzf,mmdc,npx,security,sh,orca,codex \
  --allow-net=localhost --output "$NEW_TM" "$DOTFILES/bin/tm.ts"
"$NEW_TM" --version
mv -f "$NEW_TM" "$HOME/.local/bin/tm"

link_skills() {
  local dest_root="$1"
  shift
  local status=0 skill src dst
  mkdir -p "$dest_root" || return 1
  for skill in "$@"; do
    src="$DOTFILES/bin/tm-plugin/$skill"
    dst="$dest_root/${skill##*/}"
    if [[ "$dst" -ef "$src" ]]; then continue; fi
    # a dead link, or one into another clone's tm, is ours to replace
    if [[ -L "$dst" ]] && { [[ ! -e "$dst" ]] || [[ "$(readlink "$dst")" == */bin/tm-plugin/"$skill" ]]; }; then rm "$dst"; fi
    if [[ -e "$dst" || -L "$dst" ]]; then
      echo "Keeping existing $dst (expected a link to $src)" >&2
      status=1
      continue
    fi
    ln -s "$src" "$dst" || status=1
  done
  return "$status"
}

install_hook() {
  command -v "$1" >/dev/null 2>&1 || return 0
  "$HOME/.local/bin/tm" hook install "$1"
}

skill_status=0
if [[ ${1:-} == --codex-only ]] || { [[ -z ${1:-} ]] && command -v codex >/dev/null 2>&1; }; then
  link_skills "$HOME/.agents/skills" codex/tm skills/tm-run skills/tm-learn || skill_status=1
  install_hook codex || skill_status=1
  if [[ ${1:-} == --codex-only ]]; then exit "$skill_status"; fi
fi

if [[ ${1:-} == --copilot-only ]] || { [[ -z ${1:-} ]] && command -v copilot >/dev/null 2>&1; }; then
  link_skills "$HOME/.copilot/skills" copilot/tm skills/tm-run skills/tm-learn || skill_status=1
  install_hook copilot || skill_status=1
  if [[ ${1:-} == --copilot-only ]]; then exit "$skill_status"; fi
fi

if ! command -v claude > /dev/null 2>&1; then
  echo "claude CLI not found, tm plugin skipped"
  exit "$skill_status"
fi

install_hook claude || skill_status=1

# The install repairs what an earlier one left behind: a marketplace registered from another folder, a plugin
# that is disabled, or a copy that would not update. Output is captured first: with pipefail,
# `claude ... | grep -q` can fail although it matched.
add_market() { claude plugin marketplace add "$DOTFILES"; }
install_plugin() { claude plugin install "$PLUGIN" --scope user; }
reinstall_plugin() {
  claude plugin uninstall "$PLUGIN" --keep-data || true
  install_plugin
}
# Trust what Claude Code recorded, not its messages
took_commit() {
  local list
  list="$(claude plugin list 2>/dev/null || true)"
  grep -A3 "$PLUGIN" <<<"$list" | grep "$COMMIT" >/dev/null
}

markets="$(claude plugin marketplace list --json 2>/dev/null || true)"
if ! grep -q "\"$MARKETPLACE\"" <<<"$markets"; then
  add_market
else
  source_dir="$(awk -F'"' -v m="$MARKETPLACE" '$2=="name"{hit=($4==m)} hit && $2=="path"{print $4; exit}' <<<"$markets")"
  if [[ ! "$source_dir" -ef "$DOTFILES" ]] || ! claude plugin marketplace update "$MARKETPLACE"; then
    echo "Registering the $MARKETPLACE marketplace again, from $DOTFILES"
    claude plugin marketplace remove "$MARKETPLACE" || true
    add_market
  fi
fi

plugins="$(claude plugin list 2>/dev/null || true)"
if ! grep -q "$PLUGIN" <<<"$plugins"; then
  install_plugin
else
  claude plugin update "$PLUGIN" || reinstall_plugin
  if grep -A5 "$PLUGIN" <<<"$plugins" | grep 'disabled' >/dev/null; then claude plugin enable "$PLUGIN"; fi
fi

if ! took_commit; then
  echo "Claude Code kept an old tm, installing it again"
  reinstall_plugin
fi
if ! took_commit; then
  echo "Claude Code did not take tm $COMMIT (see: claude plugin list)" >&2
  exit 1
fi
echo "tm $VERSION is in place; in open Claude sessions run /reload-plugins or restart"

exit "$skill_status"
