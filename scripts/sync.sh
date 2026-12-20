#!/usr/bin/env bash
#
# Bring the dotfiles clone up to date with origin/main, whatever state it is in:
#   - fast-forwards when it can
#   - survives a rewritten remote history (force-pushed main), keeping the
#     clone's own commits on top of the new history
#   - keeps uncommitted changes (stashed, then re-applied)
#   - switches back to main if another branch or a detached HEAD is checked out
# Before anything that could drop a commit, the old HEAD is saved as a
# backup/main-<timestamp> branch, so nothing is ever lost.
#
# bootstrap.sh and `dot update` run the copy of this script from origin/main
# (git show origin/main:scripts/sync.sh | bash -s), so a fix here reaches even
# a clone that is too old or too broken to pull.
#
# Usage: bash scripts/sync.sh [repo dir]   (default: $DOTFILES or ~/.dotfiles)
# Written for macOS's bash 3.2.
set -uo pipefail

DIR="${1:-${DOTFILES:-$HOME/.dotfiles}}"
BRANCH=main
UP="refs/remotes/origin/$BRANCH"
STAMP=$(date +%Y%m%d-%H%M%S)

e='\033'
info() { echo -e "${e}[0;96m${*}${e}[0m"; }
warn() { echo -e "${e}[0;93m${*}${e}[0m" >&2; }
die()  { echo -e "${e}[0;91m${*}${e}[0m" >&2; exit 1; }
g()    { git -C "$DIR" "$@"; }

g rev-parse --git-dir >/dev/null 2>&1 || die "$DIR is not a git repo."

# Finish or drop anything half-done (a merge, rebase or cherry-pick left behind).
gd=$(g rev-parse --absolute-git-dir)
[[ -f "$gd/MERGE_HEAD" ]] && g merge --abort 2>/dev/null
[[ -f "$gd/CHERRY_PICK_HEAD" ]] && g cherry-pick --abort 2>/dev/null
[[ -d "$gd/rebase-merge" || -d "$gd/rebase-apply" ]] && g rebase --abort 2>/dev/null

g fetch --quiet origin "+refs/heads/$BRANCH:$UP" || die "Could not fetch origin/$BRANCH (offline?)."

new=$(g rev-parse "$UP")
cur_branch=$(g symbolic-ref --short -q HEAD || true)
old=$(g rev-parse -q --verify HEAD || true)

# Nothing to do: on main, already at origin/main (local edits stay as they are).
if [[ "$cur_branch" == "$BRANCH" && "$old" == "$new" ]]; then
  info "Dotfiles already up to date."
  exit 0
fi

backup() {  # save a ref under backup/ once, before it could be lost
  local ref="$1" name="backup/$BRANCH-$STAMP"
  g rev-parse -q --verify "refs/heads/$name" >/dev/null && return
  g branch "$name" "$ref" && warn "Old history saved as branch $name (delete it with: git -C $DIR branch -D $name)"
}

# 1. Put uncommitted work aside (untracked files too, so a reset can't clobber them).
stashed=
if [[ -n "$(g status --porcelain)" ]]; then
  g stash push --include-untracked --quiet -m "dotfiles sync $STAMP" || die "Could not stash local changes in $DIR."
  stashed=1
  info "Stashed local changes."
fi

# 2. Get onto main.
if [[ "$cur_branch" != "$BRANCH" ]]; then
  [[ -n "$cur_branch" ]] && info "Switching from $cur_branch to $BRANCH." || info "Leaving detached HEAD for $BRANCH."
  if g rev-parse -q --verify "refs/heads/$BRANCH" >/dev/null; then
    g checkout --quiet "$BRANCH" || die "Could not check out $BRANCH."
  else
    g checkout --quiet -b "$BRANCH" "$UP" || die "Could not create $BRANCH."
  fi
  old=$(g rev-parse HEAD)
fi
g branch --quiet --set-upstream-to="origin/$BRANCH" "$BRANCH" >/dev/null 2>&1

# 3. Move main to origin/main, replaying the clone's own commits if history diverged.
if g merge-base --is-ancestor "$old" "$new"; then
  g reset --quiet --hard "$new"   # plain fast-forward (the tree is clean here)
else
  # Commits only this clone has. After a rewrite every old commit looks new, so
  # match by author date + subject (a history rewrite keeps both) and only keep
  # the ones origin really doesn't have.
  upstream_keys=$(g log --format='%at %s' "$new")
  keep=()
  while read -r c; do
    [[ -z "$c" ]] && continue
    key=$(g log -1 --format='%at %s' "$c")
    grep -qxF -- "$key" <<<"$upstream_keys" || keep+=("$c")
  done < <(g rev-list --reverse --no-merges "$new..$old")

  backup "$old"
  if (( ${#keep[@]} == 0 )); then
    info "Origin history was rewritten; resetting to it (no local commits to keep)."
  else
    info "Origin history differs; re-applying ${#keep[@]} local commit(s) on top."
  fi
  g reset --quiet --hard "$new"

  for c in ${keep[@]+"${keep[@]}"}; do
    subj=$(g log -1 --format='%h %s' "$c")
    if g cherry-pick --allow-empty-message "$c" >/dev/null 2>&1; then
      info "  kept $subj"
    elif [[ -z "$(g diff --name-only --diff-filter=U)" ]] && g diff --cached --quiet; then
      g cherry-pick --skip >/dev/null 2>&1 || g cherry-pick --abort 2>/dev/null
      info "  dropped $subj (already in origin)"
    else
      g cherry-pick --abort 2>/dev/null
      warn "  skipped $subj: it conflicts with origin. It is still on the backup branch."
    fi
  done
fi

# 4. Bring the uncommitted work back.
if [[ -n "$stashed" ]]; then
  if g stash pop --quiet >/dev/null 2>&1; then
    info "Restored local changes."
  else
    g reset --quiet --hard HEAD
    g clean -fdq   # drop the half-applied untracked files; they are still in the stash
    warn "Local changes conflict with the update; they are kept in 'git stash list' (dotfiles sync $STAMP)."
    warn "Apply them by hand with: git -C $DIR stash pop"
  fi
fi

info "Dotfiles at $(g log -1 --format='%h %s')."
