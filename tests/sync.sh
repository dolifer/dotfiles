#!/usr/bin/env bash
# Tests for scripts/sync.sh (what bootstrap.sh and `dot update` run).
# Builds throwaway origin/clone repos in a temp dir, never touches ~/.dotfiles.
# Usage: bash tests/sync.sh
set -uo pipefail

SYNC="$(cd "$(dirname "$0")/.." && pwd)/scripts/sync.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export FILTER_BRANCH_SQUELCH_WARNING=1

fails=0 passes=0
ok()   { passes=$((passes+1)); echo "ok   $1"; }
fail() { fails=$((fails+1));   echo "FAIL $1"; [[ -n "${2-}" ]] && echo "     $2"; }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else fail "$name" "$*"; fi; }

n=0
commit() {  # commit <repo> <file> <content> <msg>: distinct, increasing dates
  n=$((n+1))
  echo "$3" > "$1/$2"
  git -C "$1" add "$2"
  GIT_AUTHOR_DATE="@$((1700000000 + n*60)) +0000" GIT_COMMITTER_DATE="@$((1700000000 + n*60)) +0000" \
    git -C "$1" commit -qm "$4"
}

# setup: origin (bare), up (where "Denis" pushes from), clone (the Mac)
setup() {
  rm -rf "$TMP"/*
  git init -q --bare -b main "$TMP/origin.git"
  git clone -q "$TMP/origin.git" "$TMP/up" 2>/dev/null
  git -C "$TMP/up" checkout -qb main
  commit "$TMP/up" a.txt "host=secret.corp" "add a"
  commit "$TMP/up" b.txt "b1" "add b"
  git -C "$TMP/up" push -q origin main
  git clone -q "$TMP/origin.git" "$TMP/clone"
}

upstream_commit() { commit "$TMP/up" "$@"; git -C "$TMP/up" push -q origin main; }

# Rewrite all of origin's history like git filter-repo would: same subjects and
# dates, different content and SHAs.
rewrite_upstream() {
  git -C "$TMP/up" filter-branch -f --tree-filter \
    'for f in *.txt; do sed -i.bak "s/secret.corp/example.com/" "$f"; rm -f "$f.bak"; done' main >/dev/null 2>&1
  git -C "$TMP/up" push -qf origin main
}

sync() { bash "$SYNC" "$TMP/clone" >"$TMP/out" 2>&1; }
at_origin() { [[ "$(git -C "$TMP/clone" rev-parse HEAD)" == "$(git -C "$TMP/up" rev-parse HEAD)" ]]; }
content() { [[ "$(cat "$TMP/clone/$1" 2>/dev/null)" == "$2" ]]; }
has_backup() { [[ -n "$(git -C "$TMP/clone" branch --list 'backup/main-*')" ]]; }
no_backup() { ! has_backup; }
on_main() { [[ "$(git -C "$TMP/clone" symbolic-ref --short HEAD)" == main ]]; }
clean() { [[ -z "$(git -C "$TMP/clone" status --porcelain)" ]]; }
stashes() { [[ "$(git -C "$TMP/clone" stash list | wc -l | tr -d ' ')" == "$1" ]]; }

echo "# fast-forward"
setup; upstream_commit c.txt c "add c"
check "sync succeeds" sync
check "at origin" at_origin
check "no backup branch for a plain fast-forward" no_backup

echo "# fast-forward with local edits"
setup; upstream_commit c.txt c "add c"
echo "b-local" > "$TMP/clone/b.txt"; echo new > "$TMP/clone/untracked.txt"
check "sync succeeds" sync
check "at origin" at_origin
check "tracked edit kept" content b.txt b-local
check "untracked file kept" content untracked.txt new
check "stash emptied" stashes 0

echo "# already up to date, local edits"
setup; echo "b-local" > "$TMP/clone/b.txt"
check "sync succeeds" sync
check "edit untouched" content b.txt b-local
check "nothing stashed" stashes 0

echo "# rewritten history, nothing local"
setup; rewrite_upstream; upstream_commit c.txt c "add c"
check "sync succeeds" sync
check "at origin" at_origin
check "rewritten content" content a.txt "host=example.com"
check "old history backed up" has_backup
check "clean" clean

echo "# rewritten history, local commit and local edits"
setup
commit "$TMP/clone" local.txt mine "local tweak"
echo "b-local" > "$TMP/clone/b.txt"
rewrite_upstream; upstream_commit c.txt c "add c"
check "sync succeeds" sync
check "on top of origin" bash -c "[[ \$(git -C '$TMP/clone' rev-parse HEAD~1) == \$(git -C '$TMP/up' rev-parse HEAD) ]]"
check "local commit kept" content local.txt mine
check "only the local commit replayed" bash -c "[[ \$(git -C '$TMP/clone' rev-list --count origin/main..HEAD) == 1 ]]"
check "rewritten content" content a.txt "host=example.com"
check "local edit kept" content b.txt b-local
check "old history backed up" has_backup

echo "# rewritten history, local commit conflicts with origin"
setup
commit "$TMP/clone" a.txt "host=secret.corp:8080" "local port"
rewrite_upstream
check "sync succeeds" sync
check "at origin" at_origin
check "conflicting commit left out" content a.txt "host=example.com"
check "it is on the backup branch" bash -c "git -C '$TMP/clone' log --format=%s --branches='backup/*' | grep -qx 'local port'"
check "warned about it" grep -q "conflicts with origin" "$TMP/out"

echo "# local edits conflict with the update"
setup; upstream_commit b.txt b2 "change b"
echo "b-local" > "$TMP/clone/b.txt"
check "sync succeeds" sync
check "at origin" at_origin
check "tree is origin's" content b.txt b2
check "edit kept in the stash" stashes 1
check "clean" clean

echo "# on another branch / detached HEAD"
setup; git -C "$TMP/clone" checkout -qb experiment; upstream_commit c.txt c "add c"
check "sync succeeds from a branch" sync
check "back on main" on_main
check "at origin" at_origin
setup; git -C "$TMP/clone" checkout -q --detach HEAD~1; upstream_commit c.txt c "add c"
check "sync succeeds from detached HEAD" sync
check "back on main" on_main
check "at origin" at_origin

echo "# leftover cherry-pick in progress"
setup
commit "$TMP/clone" b.txt "b-mine" "mine"
git -C "$TMP/clone" checkout -q -b other HEAD~1
commit "$TMP/clone" b.txt "b-other" "other"
git -C "$TMP/clone" cherry-pick main >/dev/null 2>&1
git -C "$TMP/clone" checkout -q main >/dev/null 2>&1; true
check "sync succeeds" sync
check "on main" on_main

echo
echo "$passes passed, $fails failed"
(( fails == 0 ))
