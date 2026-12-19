#!/usr/bin/env bash
# plugins.sh — check and optionally install Claude Code plugins.
# Called by `make install` / `make plugins`.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

MARKETPLACE_NAME="just011f-dotfiles"

# ── tm plugin ─────────────────────────────────────────────────────────────────

if claude plugin list 2>/dev/null | grep -q "tm@"; then
  skip "tm Claude plugin already installed"
  exit 0
fi

# Non-interactive (CI / pipe): skip silently
if [[ ! -t 0 ]]; then
  skip "tm Claude plugin not installed (non-interactive run)"
  exit 0
fi

echo ""
echo -e "  ${CYAN}${BOLD}Claude Code plugin: tm${RESET}"
echo -e "  ${DIM}Task manager with pane UI, session health monitor, and ADHD mode.${RESET}"
echo ""
read -r -p "  Install the tm Claude plugin? [y/N] " reply
echo ""

if [[ ! "${reply}" =~ ^[Yy]$ ]]; then
  skip "tm plugin skipped — run 'make plugins' later to install"
  echo -e "  ${DIM}Or: claude plugin marketplace add ${DOTFILES} && claude plugin install tm${RESET}"
  exit 0
fi

if ! _exists claude; then
  warn "claude CLI not found — install Claude Code first (code.claude.com)"
  exit 0
fi

# Register dotfiles as a local marketplace if not already added
if ! claude plugin marketplace list 2>/dev/null | grep -q "${MARKETPLACE_NAME}"; then
  claude plugin marketplace add "${DOTFILES}"
fi

claude plugin install tm
ok "tm plugin installed — start a new Claude Code session to activate it"
