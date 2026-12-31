#!/usr/bin/env bash
set -euo pipefail

e='\033'
RESET="${e}[0m"
BOLD="${e}[1m"
DIM="${e}[2m"
CYAN="${e}[0;96m"
RED="${e}[0;91m"
GREEN="${e}[0;92m"
YELLOW="${e}[0;93m"
BLUE="${e}[0;94m"
MAGENTA="${e}[0;95m"
WHITE="${e}[1;97m"

_exists() { command -v "$1" > /dev/null 2>&1; }

# --- Logging ---
ok()      { echo -e "  ${GREEN}✅${RESET} ${*}"; }
skip()    { echo -e "  ${DIM}⏭️  ${*}${RESET}"; }
warn()    { echo -e "  ${YELLOW}⚠️ ${RESET} ${*}"; }
fail()    { echo -e "  ${RED}❌${RESET} ${*}"; }
info()    { echo -e "  ${CYAN}💡${RESET} ${*}"; }
indent()  { sed 's/^/  /' ; }

# --- Progress ---
TOTAL_STEPS=9
CURRENT_STEP=0
RESULTS=()
START_TIME=$(date +%s)

step() {
  CURRENT_STEP=$((CURRENT_STEP + 1))
  echo
  echo -e "  ${BLUE}${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
  echo -e "  ${WHITE}[$CURRENT_STEP/$TOTAL_STEPS]${RESET} ${BOLD}${*}${RESET}"
  echo -e "  ${BLUE}${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
}

track() {
  local emoji="$1" label="$2"
  RESULTS+=("${emoji} ${label}")
}

if [[ "$(uname)" != "Darwin" ]]; then
  echo "These dotfiles are macOS-only." >&2
  exit 1
fi

# Under `curl ... | bash` (bootstrap.sh) stdin is the piped script, so every prompt
# would read script text instead of the keyboard. Read answers from the terminal.
if [[ ! -t 0 ]] && (: < /dev/tty) 2>/dev/null; then
  exec < /dev/tty
fi

# Resolve script directory
DOTFILES="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# --- Header ---
print_header() {
  echo
  echo -e "${MAGENTA}${BOLD}"
  cat << 'EOF'
    ██████╗  ██████╗ ████████╗███████╗██╗██╗     ███████╗███████╗
    ██╔══██╗██╔═══██╗╚══██╔══╝██╔════╝██║██║     ██╔════╝██╔════╝
    ██║  ██║██║   ██║   ██║   █████╗  ██║██║     █████╗  ███████╗
    ██║  ██║██║   ██║   ██║   ██╔══╝  ██║██║     ██╔══╝  ╚════██║
    ██████╔╝╚██████╔╝   ██║   ██║     ██║███████╗███████╗███████║
    ╚═════╝  ╚═════╝    ╚═╝   ╚═╝     ╚═╝╚══════╝╚══════╝╚══════╝
EOF
  echo -e "${RESET}"
  echo -e "    ${WHITE}${BOLD}Denis Olifer${RESET}  ${DIM}— personal development environment${RESET}"
  echo -e "    ${DIM}📂 ${DOTFILES}${RESET}"
  echo
}

# --- Link a config file into the repo: back up a real file, then symlink ---
link_file() {
  local src="$1" dest="$2"
  local name="${dest#"$HOME"/}"
  mkdir -p "$(dirname "$dest")"

  if [[ -L "$dest" && "$(readlink "$dest")" == "$src" ]]; then
    ok "${name} ${DIM}(linked)${RESET}"
    return
  fi

  if [[ -e "$dest" || -L "$dest" ]]; then
    if [[ -f "$dest" && ! -L "$dest" ]] && ! diff -q "$src" "$dest" &>/dev/null; then
      cp "$dest" "${dest}.bak"
      warn "${name} ${DIM}(linked, old version → .bak)${RESET}"
    else
      ok "${name} ${DIM}(linked)${RESET}"
    fi
    rm -f "$dest"
  else
    ok "${name} ${DIM}(new link)${RESET}"
  fi

  ln -s "$src" "$dest"
}

# --- Remove a link to a config the repo no longer ships (leaves real files alone) ---
unlink_file() {
  local dest="$1"
  local name="${dest#"$HOME"/}"
  if [[ -L "$dest" && "$(readlink "$dest")" == "$DOTFILES/"* ]]; then
    rm -f "$dest"
    ok "${name} ${DIM}(old link removed)${RESET}"
  fi
}

# --- Homebrew ---
install_homebrew() {
  step "🍺 Homebrew"

  if _exists brew; then
    ok "Already installed"
    track "🍺" "Homebrew — already installed"
    return
  fi

  read -p "  Install Homebrew? [y/N] " -n 1 answer
  echo
  if [[ "$answer" != "y" ]]; then
    skip "Skipped"
    track "⏭️" "Homebrew — skipped"
    return
  fi

  bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

  if [[ -f /opt/homebrew/bin/brew ]]; then
    eval "$(/opt/homebrew/bin/brew shellenv)"
  elif [[ -f /usr/local/bin/brew ]]; then
    eval "$(/usr/local/bin/brew shellenv)"
  fi
  ok "Installed"
  track "🍺" "Homebrew — installed"
}

# --- Machine profile: home or work (asked once, kept in ~/.config/dotfiles/profile) ---
PROFILE_FILE="$HOME/.config/dotfiles/profile"
PROFILE=""

load_profile() {
  [[ -f "$PROFILE_FILE" ]] && PROFILE="$(tr -d '[:space:]' < "$PROFILE_FILE")"
  if [[ "$PROFILE" != "home" && "$PROFILE" != "work" ]]; then
    read -p "  Is this a work machine? [y/N] " -n 1 answer || answer=""
    echo
    [[ "$answer" == "y" ]] && PROFILE="work" || PROFILE="home"
    mkdir -p "$(dirname "$PROFILE_FILE")"
    echo "$PROFILE" > "$PROFILE_FILE"
  fi
  ok "Profile: ${PROFILE} ${DIM}(~/.config/dotfiles/profile)${RESET}"
}

# --- Brew bundle ---
# Fails when brew bundle does, so a package that didn't install is reported
bundle() {
  # Upgrading Orca replaces the app under its open terminals and agent chats, which then crash or disconnect.
  # While it runs it is left alone: it updates itself, and the next run with it closed upgrades it.
  local skip="${HOMEBREW_BUNDLE_CASK_SKIP:-}"
  if pgrep -x Orca >/dev/null 2>&1; then skip="$skip orca stablyai/orca/orca"; fi
  HOMEBREW_BUNDLE_CASK_SKIP="$skip" brew bundle --file="$1" 2>&1 | { grep -E '^(Installing|Upgrading|Using)|[Ff]ailed|Error' || true; } | indent
}

install_software() {
  step "📦 Packages (Brewfile)"

  load_profile
  if _exists brew; then
    local bundled=true
    bundle "$DOTFILES/Brewfile" || bundled=false
    bundle "$DOTFILES/Brewfile.${PROFILE}" || bundled=false
    if [[ "$bundled" == true ]]; then
      ok "Brew bundle complete"
      track "📦" "Packages — synced (${PROFILE})"
    else
      warn "Some packages failed to install (see above; re-run: dot install)"
      track "⚠️" "Packages — some failed (${PROFILE})"
    fi
  else
    fail "Homebrew not available"
    track "❌" "Packages — Homebrew missing"
  fi
}

# --- Claude Code (npm, not the Homebrew cask) ---
install_claude() {
  step "🧠 Claude Code"

  if ! _exists npm; then
    fail "npm not available"
    track "❌" "Claude Code — npm missing"
    return
  fi

  # The cask owns the same `claude` link, so npm can't install over it
  local cask
  for cask in claude-code claude-code@latest; do
    if _exists brew && brew list --cask "$cask" &>/dev/null; then
      brew uninstall --cask "$cask" 2>&1 | indent || warn "Could not remove cask ${cask}"
    fi
  done

  if npm ls -g @anthropic-ai/claude-code &>/dev/null; then
    ok "Already installed"
    track "🧠" "Claude Code — ready"
  elif npm install -g @anthropic-ai/claude-code 2>&1 | indent; then
    ok "Installed"
    track "🧠" "Claude Code — installed"
  else
    warn "Not installed ${DIM}(re-run: dot install)${RESET}"
    track "⚠️" "Claude Code — failed"
  fi
}

# --- Zinit ---
install_zinit() {
  step "⚡ Zinit"
  bash "$DOTFILES/scripts/zinit.sh" 2>&1 | indent
  ok "Ready"
  track "⚡" "Zinit — ready"
}

# --- SSH config (merge, don't overwrite) ---
sync_ssh_config() {
  local src="$DOTFILES/.ssh/config"
  local dest="$HOME/.ssh/config"
  mkdir -p "$HOME/.ssh/sockets"
  chmod 700 "$HOME/.ssh" "$HOME/.ssh/sockets"

  if [[ ! -f "$dest" ]]; then
    cp "$src" "$dest"
    chmod 600 "$dest"
    ok "ssh/config ${DIM}(new)${RESET}"
    return
  fi

  # Detect key type on this machine
  local key_file="id_ed25519"
  if [[ ! -f "$HOME/.ssh/id_ed25519" ]] && [[ -f "$HOME/.ssh/id_rsa" ]]; then
    key_file="id_rsa"
  fi

  local changed=false

  # Ensure Host * block has our settings (skip any key already set, whatever its value)
  local directive
  for directive in "AddKeysToAgent yes" "UseKeychain yes" "IdentitiesOnly yes" \
                   "ServerAliveInterval 60" "ServerAliveCountMax 3" \
                   "ControlMaster auto" "ControlPath ~/.ssh/sockets/%C" "ControlPersist 10m"; do
    if ! grep -qiE "^[[:space:]]*${directive%% *}[[:space:]]" "$dest"; then
      # Append to Host * block or create one
      if grep -q "^Host \*" "$dest"; then
        sed -i '' "/^Host \*/a\\
  ${directive}
" "$dest"
      else
        printf '\nHost *\n  %s\n' "$directive" >> "$dest"
      fi
      changed=true
    fi
  done

  # Ensure Host github.com block exists
  if ! grep -q "^Host github.com" "$dest"; then
    cat >> "$dest" <<EOF

Host github.com
  HostName github.com
  IdentityFile ~/.ssh/${key_file}
EOF
    changed=true
  fi

  chmod 600 "$dest"
  if [[ "$changed" == true ]]; then
    warn "ssh/config ${DIM}(updated — merged missing directives)${RESET}"
  else
    ok "ssh/config ${DIM}(unchanged)${RESET}"
  fi
}

# --- Config files ---
sync_configs() {
  step "🔗 Config files"

  sync_ssh_config
  link_file "$DOTFILES/.zshrc"                    "$HOME/.zshrc"
  link_file "$DOTFILES/.zsh/aliases.zsh"          "$HOME/.zsh/aliases.zsh"
  link_file "$DOTFILES/.zsh/dot.zsh"              "$HOME/.zsh/dot.zsh"
  link_file "$DOTFILES/.zsh/home.zsh"             "$HOME/.zsh/home.zsh"
  link_file "$DOTFILES/.zsh/work.zsh"             "$HOME/.zsh/work.zsh"
  link_file "$DOTFILES/.gitconfig"                "$HOME/.gitconfig"
  link_file "$DOTFILES/.config/starship.toml"     "$HOME/.config/starship.toml"
  link_file "$DOTFILES/.config/zed/settings.json" "$HOME/.config/zed/settings.json"
  link_file "$DOTFILES/.config/atuin/config.toml" "$HOME/.config/atuin/config.toml"
  link_file "$DOTFILES/.config/ghostty/config"    "$HOME/Library/Application Support/com.mitchellh.ghostty/config"

  # No longer managed: its curl defaults broke scripts that expect stock curl
  unlink_file "$HOME/.curlrc"

  # GPG agent (pinentry-mac)
  link_file "$DOTFILES/.gnupg/gpg-agent.conf"     "$HOME/.gnupg/gpg-agent.conf"
  chmod 700 "$HOME/.gnupg" 2>/dev/null
  gpgconf --kill gpg-agent 2>/dev/null || true

  # k8s prompt helper
  mkdir -p "$HOME/.local/bin"
  chmod +x "$DOTFILES/scripts/k8s-prompt.sh"
  link_file "$DOTFILES/scripts/k8s-prompt.sh"     "$HOME/.local/bin/k8s-prompt"

  # flush caches
  rm -rf "$HOME/.cache/zsh-init" "$HOME/.zcompdump"*
  ok "Caches flushed"

  track "🔗" "Configs — synced"
}

# --- Project jumper (pj): asked once, kept in ~/.config/dotfiles/pj.zsh ---
PJ_FILE="$HOME/.config/dotfiles/pj.zsh"

# Prompt with a default; reads the terminal so it also works under curl | bash
ask() {
  local prompt="$1" default="$2" answer=""
  if [[ -r /dev/tty ]]; then
    read -r -p "  ${prompt} [${default}]: " answer < /dev/tty || answer=""
  fi
  echo "${answer:-$default}"
}

# Deepest level below $1 that holds a git repo (1-3, skipping the sandbox and
# folders inside repos); 1 if there are none yet
detect_pj_depth() {
  local root="$1" depth=1 repo rel levels
  [[ -d "$root" ]] || { echo 1; return; }
  while IFS= read -r repo; do
    rel="${repo#"$root"/}"
    levels=$(( $(tr -cd '/' <<< "$rel" | wc -c) + 1 ))
    (( levels > depth )) && depth=$levels
  done < <(find "$root" -mindepth 1 -maxdepth 3 -path "$root/sandbox" -prune -o \
             -type d -exec test -e {}/.git \; -print -prune 2>/dev/null)
  echo "$depth"
}

setup_pj() {
  step "📁 Projects (pj)"

  if [[ -f "$PJ_FILE" ]]; then
    ok "Settings kept ${DIM}(~/.config/dotfiles/pj.zsh; delete it to be asked again)${RESET}"
    track "📁" "pj — settings kept"
    return
  fi

  local root depth
  root=$(ask "Projects folder" "~/projects")
  [[ "$root" == "~" || "$root" == "~/"* ]] && root="$HOME${root#\~}"
  root="${root%/}"
  depth=$(ask "How many folder levels hold repos (2 for ~/projects/github/<repo>)" "$(detect_pj_depth "$root")")
  if [[ ! "$depth" =~ ^[1-9]$ ]]; then
    warn "'${depth}' is not a level from 1 to 9, using 1"
    depth=1
  fi

  local shown="$root" written="$root"
  if [[ "$root" == "$HOME"/* ]]; then
    shown="~${root#"$HOME"}"
    written="\$HOME${root#"$HOME"}"
  fi

  mkdir -p "$root" "$(dirname "$PJ_FILE")"
  cat > "$PJ_FILE" <<EOF
# pj settings written by install.sh. Delete this file and re-run install to be asked again;
# ~/.zshrc.local is sourced after it and can still override anything here.
PJ_ROOTS=("${written}")
PJ_DEPTH=${depth}
EOF
  ok "Projects in ${shown}, ${depth} level(s) deep ${DIM}(~/.config/dotfiles/pj.zsh)${RESET}"
  track "📁" "pj — ${shown}, depth ${depth}"
}

# --- macOS defaults: applied when scripts/macos.sh is new or changed, not on every update ---
MACOS_STAMP="$HOME/.config/dotfiles/macos.sha"

setup_macos() {
  step "🍎 macOS defaults"

  local sum
  sum=$(shasum -a 256 "$DOTFILES/scripts/macos.sh" | cut -d' ' -f1)
  if [[ -f "$MACOS_STAMP" && "$(< "$MACOS_STAMP")" == "$sum" ]]; then
    skip "Unchanged since last applied ${DIM}(re-apply: bash ~/.dotfiles/scripts/macos.sh)${RESET}"
    track "🍎" "macOS defaults — unchanged"
    return
  fi

  if bash "$DOTFILES/scripts/macos.sh" 2>/dev/null | indent; then
    mkdir -p "$(dirname "$MACOS_STAMP")"
    echo "$sum" > "$MACOS_STAMP"
    ok "Applied"
    track "🍎" "macOS defaults — applied"
  else
    warn "Some defaults failed ${DIM}(see: bash ~/.dotfiles/scripts/macos.sh)${RESET}"
    track "⚠️" "macOS defaults — failed"
  fi
}

# --- Git commit signing ---
# Signs commits only when a valid GPG key with a secret part is in the keyring
setup_signing() {
  local status
  if status=$(bash "$DOTFILES/scripts/git-signing.sh"); then
    ok "Commit ${status}"
  else
    info "Commit ${status}"
  fi
}

# --- Git local identity ---
setup_gitlocal() {
  step "🔑 Git identity"

  if [[ -f "$HOME/.gitlocal" ]]; then
    local name=$(git config --file "$HOME/.gitlocal" user.name 2>/dev/null || echo "")
    local email=$(git config --file "$HOME/.gitlocal" user.email 2>/dev/null || echo "")
    ok "${name} <${email}>"

    setup_signing

    track "🔑" "Git identity — ${name}"
    return
  fi

  echo -e "  ${YELLOW}No ~/.gitlocal found — let's set up your git identity${RESET}"
  read -p "  Name (e.g. Denis Olifer): " git_name
  read -p "  Email: " git_email

  cat > "$HOME/.gitlocal" <<EOF
[user]
	name = $git_name
	email = $git_email
EOF

  ok "Created ~/.gitlocal"
  setup_signing
  track "🔑" "Git identity — created"
}

# --- tm CLI, Codex/Copilot skills and Claude Code plugin ---
install_tm_plugin() {
  step "🤖 tm (CLI, Codex, Copilot and Claude Code)"

  if bash "$DOTFILES/scripts/tm-plugin.sh" 2>&1 | indent; then
    ok "Ready ${DIM}(new sessions)${RESET}"
    track "🤖" "tm — ready"
  else
    warn "Not fully installed ${DIM}(see: bash ~/.dotfiles/scripts/tm-plugin.sh)${RESET}"
    track "⚠️" "tm — failed"
  fi
}

# --- Summary ---
print_summary() {
  local end_time=$(date +%s)
  local elapsed=$((end_time - START_TIME))

  echo
  echo -e "  ${GREEN}${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
  echo -e "  ${GREEN}${BOLD}🎉 All done!${RESET}  ${DIM}(${elapsed}s)${RESET}"
  echo -e "  ${GREEN}${BOLD}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
  echo
  for r in "${RESULTS[@]}"; do
    echo -e "    ${r}"
  done
  echo
  echo -e "  ${CYAN}${BOLD}→ Open a new terminal to apply changes, then run: dot doctor${RESET}"
  echo
}

# --- Main ---
main() {
  print_header

  install_homebrew
  install_software
  install_claude
  install_zinit
  sync_configs
  setup_pj
  setup_macos
  setup_gitlocal
  install_tm_plugin

  print_summary
}

main
