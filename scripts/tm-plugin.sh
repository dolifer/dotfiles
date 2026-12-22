#!/usr/bin/env bash
#
# Build the shared tm CLI and install the Codex/Copilot skills and Claude Code plugin.
# Run via install.sh or standalone: bash scripts/tm-plugin.sh [--codex-only|--copilot-only]
#
# The marketplace is this clone, and Claude Code reads the plugin straight from it,
# so changes land in new sessions without bumping the version in plugin.json.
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
deno compile --allow-read --allow-write --allow-env --allow-run=gh,git,fzf,mmdc,npx,security,sh,orca \
  --allow-net=localhost --output "$HOME/.local/bin/tm" "$DOTFILES/bin/tm.ts"

link_skills() {
  local dest_root="$1"
  shift
  local status=0 skill src dst
  mkdir -p "$dest_root" || return 1
  for skill in "$@"; do
    src="$DOTFILES/bin/tm-plugin/$skill"
    dst="$dest_root/${skill##*/}"
    if [[ "$dst" -ef "$src" ]]; then continue; fi
    if [[ -e "$dst" || -L "$dst" ]]; then
      echo "Keeping existing $dst (expected a link to $src)" >&2
      status=1
      continue
    fi
    ln -s "$src" "$dst" || status=1
  done
  return "$status"
}

skill_status=0
if [[ ${1:-} == --codex-only ]] || { [[ -z ${1:-} ]] && command -v codex >/dev/null 2>&1; }; then
  link_skills "$HOME/.agents/skills" codex/tm skills/tm-run || skill_status=1
  if [[ ${1:-} == --codex-only ]]; then exit "$skill_status"; fi
fi

if [[ ${1:-} == --copilot-only ]] || { [[ -z ${1:-} ]] && command -v copilot >/dev/null 2>&1; }; then
  link_skills "$HOME/.copilot/skills" copilot/tm skills/tm-run || skill_status=1
  if [[ ${1:-} == --copilot-only ]]; then exit "$skill_status"; fi
fi

if ! command -v claude > /dev/null 2>&1; then
  echo "claude CLI not found, tm plugin skipped"
  exit "$skill_status"
fi

if claude plugin marketplace list 2>/dev/null | grep -q "$MARKETPLACE"; then
  claude plugin marketplace update "$MARKETPLACE"
else
  claude plugin marketplace add "$DOTFILES"
fi

if claude plugin list 2>/dev/null | grep -q "$PLUGIN"; then
  claude plugin update "$PLUGIN"
else
  claude plugin install "$PLUGIN" --scope user
fi

exit "$skill_status"
