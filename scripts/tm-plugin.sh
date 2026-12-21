#!/usr/bin/env bash
#
# Build the tm CLI (bin/tm.ts) into ~/.local/bin/tm, then install or update the tm Claude Code
# plugin (bin/tm-plugin) for every session of this user. Both, so their commands never drift apart.
# Run via install.sh or standalone: bash scripts/tm-plugin.sh
#
# The marketplace is this clone, and Claude Code reads the plugin straight from it,
# so changes land in new sessions without bumping the version in plugin.json.
set -euo pipefail

DOTFILES="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MARKETPLACE="dolifer-dotfiles"
PLUGIN="tm@${MARKETPLACE}"

if ! command -v deno > /dev/null 2>&1; then
  echo "deno not found, tm CLI not built (brew install deno)"
  exit 1
fi

mkdir -p "$HOME/.local/bin"
deno compile --allow-read --allow-write --allow-env --allow-run=gh,git,fzf,mmdc,npx,security,sh,orca \
  --allow-net=localhost --output "$HOME/.local/bin/tm" "$DOTFILES/bin/tm.ts"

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
