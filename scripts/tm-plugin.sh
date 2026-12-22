#!/usr/bin/env bash
#
# Build the shared tm CLI and install the Codex skills and Claude Code plugin.
# Run via install.sh or standalone: bash scripts/tm-plugin.sh [--codex-only]
#
# The marketplace is this clone, and Claude Code reads the plugin straight from it,
# so changes land in new sessions without bumping the version in plugin.json.
set -euo pipefail

DOTFILES="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MARKETPLACE="dolifer-dotfiles"
PLUGIN="tm@${MARKETPLACE}"

if [[ $# -gt 1 || ( $# -eq 1 && $1 != --codex-only ) ]]; then
  echo "Usage: bash scripts/tm-plugin.sh [--codex-only]" >&2
  exit 2
fi

if ! command -v deno > /dev/null 2>&1; then
  echo "deno not found, tm CLI not built (brew install deno)"
  exit 1
fi

mkdir -p "$HOME/.local/bin"
deno compile --allow-read --allow-write --allow-env --allow-run=gh,git,fzf,mmdc,npx,security,sh,orca \
  --allow-net=localhost --output "$HOME/.local/bin/tm" "$DOTFILES/bin/tm.ts"

if [[ ${1:-} == --codex-only ]] || command -v codex >/dev/null 2>&1; then
  mkdir -p "$HOME/.agents/skills"
  skill_status=0
  for skill in codex/tm skills/tm-run; do
    src="$DOTFILES/bin/tm-plugin/$skill"
    dst="$HOME/.agents/skills/${skill##*/}"
    if [[ "$dst" -ef "$src" ]]; then continue; fi
    if [[ -e "$dst" || -L "$dst" ]]; then
      echo "Keeping existing $dst (expected a link to $src)" >&2
      skill_status=1
      continue
    fi
    ln -s "$src" "$dst"
  done
  if [[ ${1:-} == --codex-only ]]; then exit "$skill_status"; fi
fi

if ! command -v claude > /dev/null 2>&1; then
  echo "claude CLI not found, tm plugin skipped"
  exit 0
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
