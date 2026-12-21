#!/usr/bin/env bash
#
# macOS system defaults
# Run via install.sh or standalone: bash scripts/macos.sh
#
set -euo pipefail

if [[ "$(uname)" != "Darwin" ]]; then
  echo "Not macOS — skipping."
  exit 0
fi

echo "Applying macOS defaults..."

# ==============================================================================
# General UI/UX
# ==============================================================================

# Disable the sound effects on boot (requires sudo to write)
current_vol="$(nvram SystemAudioVolume 2>/dev/null | cut -f2)"
if [[ "$current_vol" == " " ]]; then
  echo "  ✅ Boot sound already muted"
elif sudo -n true 2>/dev/null; then
  sudo nvram SystemAudioVolume=" "
  echo "  ✅ Boot sound muted"
else
  echo "  ⏭️  Skipping boot sound (needs sudo)"
fi

# Always show scrollbars
defaults write NSGlobalDomain AppleShowScrollBars -string "Always"

# Expand save panel by default
defaults write NSGlobalDomain NSNavPanelExpandedStateForSaveMode -bool true
defaults write NSGlobalDomain NSNavPanelExpandedStateForSaveMode2 -bool true

# Expand print panel by default
defaults write NSGlobalDomain PMPrintingExpandedStateForPrint -bool true
defaults write NSGlobalDomain PMPrintingExpandedStateForPrint2 -bool true

# Save to disk (not to iCloud) by default
defaults write NSGlobalDomain NSDocumentSaveNewDocumentsToCloud -bool false

# Automatically quit printer app once the print jobs complete
defaults write com.apple.print.PrintingPrefs "Quit When Finished" -bool true

# Disable the "Are you sure you want to open this application?" dialog
defaults write com.apple.LaunchServices LSQuarantine -bool false

# Disable Resume system-wide (the global domain: com.apple.systempreferences is
# sandboxed on current macOS, so writing there fails and aborts the script)
defaults write NSGlobalDomain NSQuitAlwaysKeepsWindows -bool false

# Disable automatic termination of inactive apps
defaults write NSGlobalDomain NSDisableAutomaticTermination -bool true

# ==============================================================================
# Screen
# ==============================================================================

# Save screenshots to own folder (create if missing)
mkdir -p "${HOME}/Documents/Screenshots"
defaults write com.apple.screencapture location -string "${HOME}/Documents/Screenshots"

# ==============================================================================
# Finder
# ==============================================================================

# Set Desktop as the default location for new Finder windows
defaults write com.apple.finder NewWindowTarget -string "PfDe"
defaults write com.apple.finder NewWindowTargetPath -string "file://${HOME}/Desktop/"

# Show hidden files
defaults write com.apple.finder AppleShowAllFiles -bool true

# Show all filename extensions
defaults write NSGlobalDomain AppleShowAllExtensions -bool true

# Always show the path bar at the bottom of Finder windows, and the status bar
defaults write com.apple.finder ShowPathbar -bool true
defaults write com.apple.finder ShowStatusBar -bool true

# Show the full POSIX path in the window title
defaults write com.apple.finder _FXShowPosixPathInTitle -bool true

# List view by default, and for search results
# Other modes: icnv (icon), clmv (column), glyv (gallery)
defaults write com.apple.finder FXPreferredViewStyle -string "Nlsv"
defaults write com.apple.finder FXPreferredSearchViewStyle -string "Nlsv"

# Never write .DS_Store on network or USB volumes: they always open in the list view above
defaults write com.apple.desktopservices DSDontWriteNetworkStores -bool true
defaults write com.apple.desktopservices DSDontWriteUSBStores -bool true

# Keep folders on top when sorting by name
defaults write com.apple.finder _FXSortFoldersFirst -bool true

# Disable the warning when changing a file extension
defaults write com.apple.finder FXEnableExtensionChangeWarning -bool false

# Disable the warning before emptying the Trash
defaults write com.apple.finder WarnOnEmptyTrash -bool false

# Enable spring loading for directories
defaults write NSGlobalDomain com.apple.springing.enabled -bool true

# Remove the spring loading delay for directories
defaults write NSGlobalDomain com.apple.springing.delay -float 0

# FXPreferredViewStyle only applies to folders without saved view settings: those live in .DS_Store.
# find exits non-zero on permission-denied dirs under ~/Library, so never let it abort the script.
find "$HOME" \( -name .git -o -name node_modules -o -name .Trash -o -path "$HOME/Library/CloudStorage" \) -prune \
  -o -name .DS_Store -type f -print0 2>/dev/null | xargs -0 rm -f 2>/dev/null || true

# ==============================================================================
# Apply changes
# ==============================================================================

killall Finder 2>/dev/null || true
killall SystemUIServer 2>/dev/null || true

echo "macOS defaults applied. Some changes require a logout/restart."
