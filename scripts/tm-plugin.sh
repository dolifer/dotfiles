#!/usr/bin/env bash
#
# Install or update the tm Claude Code plugin (bin/tm-plugin) for every session of this user.
# Run via install.sh or standalone: bash scripts/tm-plugin.sh
#
# Claude Code runs a copy of the plugin and refreshes it only when the version in
# bin/tm-plugin/.claude-plugin/plugin.json changes, so bump that with every change.
set -euo pipefail

DOTFILES="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MARKETPLACE="just011f-dotfiles"
PLUGIN="tm@${MARKETPLACE}"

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
