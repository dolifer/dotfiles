#!/bin/zsh
_exists() {
    command -v $1 > /dev/null 2>&1
}

# Folders Shortcuts
[ -d ~/Downloads ]            && alias dl='cd ~/Downloads'
[ -d ~/Desktop ]              && alias dt='cd ~/Desktop'

# Better ls with icons, tree view and more
# https://github.com/eza-community/eza
if _exists eza; then
  unalias ls 2>/dev/null
  alias ls='eza --icons --header --git'
  alias lt='eza --icons --tree'
  unalias l 2>/dev/null
  alias l='ls -l'
  alias la='ls -lAh'
fi


# --- Projects Index ---
# Index file: ~/.cache/pj-index.tsv (tab-separated: short_name, full_path, remote_url)
# Plain folders are indexed too, with an empty remote_url, so `pj github` reaches ~/projects/github.
# Settings below can be overridden before this file is sourced
# (install writes PJ_ROOTS and PJ_DEPTH to ~/.config/dotfiles/pj.zsh).
PJ_INDEX_FILE="${HOME}/.cache/pj-index.tsv"
(( ${+PJ_ROOTS} )) || typeset -ga PJ_ROOTS=("${HOME}/projects")  # dirs scanned for repos and folders
: ${PJ_DEPTH:=1}               # how many levels below each root to look for repos and folders
: ${PJ_INDEX_TTL:=24}          # hours before the index is rebuilt automatically
: ${PJ_EDITOR:=zed}            # pj <name> -e
: ${PJ_GIT_GUI:=open -a Fork}  # pj <name> -f
: ${PJ_SANDBOX:=${PJ_ROOTS[1]}/sandbox}  # pj new / sb / keep / drop / prune

# The pj-* commands became pj subcommands; drop leftovers on `dot reload`
unfunction pj-index pj-add pj-link pj-unlink pj-list pj-clean 2>/dev/null
zmodload zsh/datetime              # EPOCHSECONDS
zmodload -F zsh/stat b:zstat

# Print "name<TAB>path<TAB>remote" for every git repo with an origin under $1,
# and "name<TAB>path<TAB>" for every plain folder, descending at most $2 levels.
# Does not descend into repos or the sandbox; repos without an origin are skipped.
_pj_scan() {
  local dir remote_url
  for dir in "$1"/*(N/); do
    [[ "$dir" == "$PJ_SANDBOX" ]] && continue
    if [[ -e "${dir}/.git" ]]; then
      remote_url=$(git -C "$dir" remote get-url origin 2>/dev/null)
      [[ -n "$remote_url" ]] && printf '%s\t%s\t%s\n' "${dir##*/}" "$dir" "$remote_url"
    else
      printf '%s\t%s\t\n' "${dir##*/}" "$dir"
      (( $2 > 1 )) && _pj_scan "$dir" $(( $2 - 1 ))
    fi
  done
}

# Rebuild the projects index by scanning PJ_ROOTS
# Indexes repos with a remote and plain folders; skips repos without a remote.
# Handles duplicate names by appending parent dir segments.
# Usage: pj index [-q]
_pj_cmd_index() {
  local quiet
  [[ "$1" == "-q" ]] && quiet=1

  local -a roots
  roots=(${^PJ_ROOTS}(N/))
  if (( ! ${#roots} )); then
    echo "Error: no project root exists (PJ_ROOTS: ${PJ_ROOTS[*]})" >&2
    return 1
  fi

  mkdir -p "${PJ_INDEX_FILE:h}"
  local tmpfile="${PJ_INDEX_FILE}.tmp.$$"
  local rawfile="${PJ_INDEX_FILE}.raw.$$"

  # First pass: collect raw entries to detect duplicate base names
  : > "$rawfile"
  local root
  for root in "${roots[@]}"; do
    _pj_scan "$root" "$PJ_DEPTH" >> "$rawfile"
  done

  # Find duplicate base names
  local -a dupes
  dupes=(${(f)"$(awk -F'\t' '{print $1}' "$rawfile" | sort | uniq -d)"})

  # Second pass: disambiguate duplicates with parent--name
  : > "$tmpfile"
  local name dir remote_url parent
  while IFS=$'\t' read -r name dir remote_url; do
    if (( ${dupes[(Ie)$name]} )); then
      parent="${dir%/*}"
      parent="${parent##*/}"
      name="${parent}--${name}"
    fi
    printf '%s\t%s\t%s\n' "$name" "$dir" "$remote_url" >> "$tmpfile"
  done < "$rawfile"

  rm -f "$rawfile"
  mv -f "$tmpfile" "$PJ_INDEX_FILE"
  [[ -z "$quiet" ]] && awk -F'\t' '{ if ($3 == "") f++; else r++ } END { printf "Index rebuilt: %d projects, %d folders\n", r, f }' "$PJ_INDEX_FILE"
  return 0
}

# Index name of the project at path $1 (empty if not indexed)
_pj_name_of() {
  awk -F'\t' -v p="$1" '$2 == p { print $1; exit }' "$PJ_INDEX_FILE" 2>/dev/null
}

# Rebuild the index quietly when it is missing or older than PJ_INDEX_TTL hours
_pj_ensure_index() {
  local -a fresh
  fresh=($PJ_INDEX_FILE(N.mh-${PJ_INDEX_TTL}))
  (( ${#fresh} )) || _pj_cmd_index -q
}

# Print "name<TAB>path" for stdin entries (name<TAB>path[<TAB>...]) matching $1,
# case-insensitive. Only the best tier is printed: exact, else prefix, else substring,
# else fuzzy (the letters in order, gaps allowed: dtf -> dotfiles).
# Repos and folders are equal here, so a tie between them opens the picker.
_pj_candidates() {
  awk -F'\t' -v q="$1" '
    function fuzzy(n,   i, j) {
      j = 1
      for (i = 1; i <= length(n) && j <= length(q); i++)
        if (substr(n, i, 1) == substr(q, j, 1)) j++
      return j > length(q)
    }
    BEGIN { q = tolower(q) }
    {
      n = tolower($1); line = $1 "\t" $2
      if (n == q)                exact[++e] = line
      else if (index(n, q) == 1) prefix[++p] = line
      else if (index(n, q))      mid[++m] = line
      else if (fuzzy(n))         fz[++f] = line
    }
    END {
      if (e)      for (i = 1; i <= e; i++) print exact[i]
      else if (p) for (i = 1; i <= p; i++) print prefix[i]
      else if (m) for (i = 1; i <= m; i++) print mid[i]
      else        for (i = 1; i <= f; i++) print fz[i]
    }'
}

# fzf picker over "name<TAB>path" lines on stdin, previewing the repo state
_pj_pick() {
  fzf --height=40% --reverse --delimiter=$'\t' --with-nth=1 --query="$1" \
      --prompt='pj> ' --preview-window=right,60% \
      --preview='if [ -e {2}/.git ]; then git -C {2} log -1 --format="%C(yellow)%h%Creset %s%n%C(dim)%an, %ar%Creset" 2>/dev/null; echo; git -C {2} status -sb 2>/dev/null | head -20; else ls -A {2}; fi'
}

# Choose one "name<TAB>path" from stdin entries matching $1.
# One match is printed directly; several open the fzf picker.
# Returns 2 when nothing matches.
_pj_select() {
  local -a lines
  lines=(${(f)"$(_pj_candidates "$1")"})
  if (( ${#lines} == 0 )); then
    return 2
  elif (( ${#lines} == 1 )); then
    print -r -- "${lines[1]}"
  elif _exists fzf; then
    print -rl -- "${lines[@]}" | _pj_pick "$1"
  else
    echo "pj: '$1' matches several projects:" >&2
    printf '  %s\n' "${lines[@]%%$'\t'*}" >&2
    return 1
  fi
}

# Resolve a (partial) project name to "name<TAB>path" via the index.
# On a miss the index is rebuilt once, in case the repo is new.
_pj_find() {
  _pj_ensure_index || return 1

  local hit rc
  hit=$(_pj_select "$1" < "$PJ_INDEX_FILE"); rc=$?
  if (( rc == 2 )); then
    local -a recent
    recent=($PJ_INDEX_FILE(N.mm-1))
    if (( ! ${#recent} )) && _pj_cmd_index -q; then
      hit=$(_pj_select "$1" < "$PJ_INDEX_FILE"); rc=$?
    fi
  fi

  (( rc == 2 )) && echo "pj: no project matches '$1'" >&2
  (( rc == 0 )) && print -r -- "$hit"
  return $rc
}

# Parse pj flags into the caller's query, no_cd and actions locals
_pj_parse() {
  local arg
  for arg in "$@"; do
    case "$arg" in
      -e|--edit)  actions+=(edit) ;;
      -f|--fork)  actions+=(git) ;;
      -w|--web)   actions+=(web) ;;
      -n|--no-cd) no_cd=1 ;;
      -*)         echo "pj: unknown flag '$arg' (see pj help)" >&2; return 1 ;;
      *)          query="$arg" ;;
    esac
  done
}

# cd into $1 (unless the caller's no_cd is set), then run the caller's actions
_pj_go() {
  local dir="$1" action remote_url
  [[ -z "$no_cd" ]] && { builtin cd "$dir" || return 1 }

  for action in "${actions[@]}"; do
    case "$action" in
      edit) ${=PJ_EDITOR} "$dir" ;;
      git)  ${=PJ_GIT_GUI} "$dir" ;;
      web)
        remote_url=$(git -C "$dir" remote get-url origin 2>/dev/null)
        if [[ -z "$remote_url" ]]; then
          echo "pj: no origin remote in $dir" >&2
        else
          _pj_open_url "$(_pj_web_url "$remote_url")"
        fi
        ;;
    esac
  done
  return 0
}

# Open a URL with the OS handler
_pj_open_url() {
  if [[ "$OSTYPE" == darwin* ]]; then
    open "$1"
  else
    xdg-open "$1" >/dev/null 2>&1
  fi
}

# Turn a git remote (ssh or https) into its web URL
_pj_web_url() {
  print -r -- "$1" | sed -E \
    -e 's#\.git$##' \
    -e 's#^ssh://([^@/]+@)?([^/:]+)(:[0-9]+)?/#https://\2/#' \
    -e 's#^[^@/:]+@([^:/]+):#https://\1/#' \
    -e 's#^(https?)://[^@/]+@#\1://#'
}

# Colors for help and hints, only when printing to a terminal
_pj_colors() {
  if [[ -t 1 ]]; then
    B=$'\e[1m' C=$'\e[36m' Y=$'\e[33m' D=$'\e[2m' R=$'\e[0m'
  else
    B= C= Y= D= R=
  fi
}

# Print a "next step" hint: _pj_hint <command> <what it does>
_pj_hint() {
  local B C Y D R
  _pj_colors
  printf "  ${D}→${R} ${C}%s${R}  ${D}%s${R}\n" "$1" "$2"
}

_pj_help() {
  local B C Y D R
  _pj_colors
  local root="${PJ_ROOTS[1]/#$HOME/~}" sandbox="${PJ_SANDBOX/#$HOME/~}"
  _pj_help_row() { printf "  ${C}%-28s${R} %s\n" "$1" "$2" }

  print -r -- "${B}Projects${R} ${D}${root}${R}"
  _pj_help_row "pj <name> [flags]"       "jump to a project or folder (exact, prefix, substring, fuzzy)"
  _pj_help_row "pj pick"                 "choose a project with fzf"
  _pj_help_row "pj ls [query]"           "list indexed projects and folders (fuzzy filter)"
  _pj_help_row "pj add <git-url> [-g]"   "clone into ${root} (-g: cd into it, --in <folder>)"
  _pj_help_row "pj index"                "rebuild the index (runs by itself daily)"
  _pj_help_row "pj clean"                "delete local branches whose remote is gone"
  print
  print -r -- "${B}Worktrees${R} ${D}in the current folder${R}"
  _pj_help_row "pj link <name> [branch]" "check out a project here as a worktree"
  _pj_help_row "pj unlink <folder>"      "remove that worktree"
  print
  print -r -- "${B}Sandbox${R} ${D}${sandbox}${R}"
  _pj_help_row "pj new [name|git-url]"   "start a scratch project and cd into it"
  _pj_help_row "pj sb [name]"            "go to the sandbox or one of its projects"
  _pj_help_row "pj sb ls"                "list sandbox projects with age and state"
  _pj_help_row "pj keep [name] [new]"    "move a sandbox project into ${root} (--in <folder>)"
  _pj_help_row "pj drop [name]"          "delete a sandbox project (asks first)"
  _pj_help_row "pj prune [days]"         "delete sandbox projects idle for N days (30)"
  print
  print -r -- "${B}Flags${R} ${D}for pj <name>, pj new and pj sb${R}"
  printf "  ${Y}%-4s${R} %-22s ${Y}%-4s${R} %s\n" "-e" "open in ${PJ_EDITOR%% *}" "-f" "open in ${PJ_GIT_GUI##* }"
  printf "  ${Y}%-4s${R} %-22s ${Y}%-4s${R} %s\n" "-w" "open remote in browser" "-n" "stay in this folder"
  unfunction _pj_help_row
}

# Jump to a project, optionally opening it in the editor, git GUI or browser.
# See _pj_help for usage.
pj() {
  case "$1" in
    add)          shift; _pj_cmd_add "$@"; return ;;
    link)         shift; _pj_cmd_link "$@"; return ;;
    unlink)       shift; _pj_cmd_unlink "$@"; return ;;
    ls|list)      shift; _pj_cmd_list "$@"; return ;;
    clean)        shift; _pj_cmd_clean "$@"; return ;;
    index)        shift; _pj_cmd_index "$@"; return ;;
    new)          shift; _pj_cmd_new "$@"; return ;;
    sb)           shift; _pj_cmd_sb "$@"; return ;;
    keep)         shift; _pj_cmd_keep "$@"; return ;;
    drop)         shift; _pj_cmd_drop "$@"; return ;;
    prune)        shift; _pj_cmd_prune "$@"; return ;;
    pick)         shift; _pj_cmd_pick "$@"; return ;;
    help|-h|--help) _pj_help; return ;;
    '')           builtin cd "${PJ_ROOTS[1]}" && _pj_help; return ;;
    cd)           shift ;;
  esac

  local query no_cd hit
  local -a actions
  _pj_parse "$@" || return 1

  if [[ -z "$query" ]]; then
    _pj_cmd_pick "$@"
    return
  fi

  hit=$(_pj_find "$query") || return 1
  _pj_go "${${hit#*$'\t'}%%$'\t'*}"
}

# Choose a project with fzf and jump to it
# Usage: pj pick [flags]
_pj_cmd_pick() {
  local query no_cd hit
  local -a actions
  _pj_parse "$@" || return 1

  if ! _exists fzf; then
    echo "pj: pick needs fzf" >&2
    return 1
  fi
  _pj_ensure_index || return 1
  hit=$(cut -f1,2 "$PJ_INDEX_FILE" | _pj_pick "$query") || return 1
  _pj_go "${${hit#*$'\t'}%%$'\t'*}"
}

# --- Sandbox: scratch projects in PJ_SANDBOX ---

# "name<TAB>path" for each sandbox project, most recently modified first
_pj_sandbox_list() {
  local dir
  for dir in "$PJ_SANDBOX"/*(N/om); do
    printf '%s\t%s\n' "${dir##*/}" "$dir"
  done
}

# Resolve $1 to a sandbox project path; without $1, the one containing $PWD
_pj_sandbox_resolve() {
  if [[ -z "$1" ]]; then
    if [[ "$PWD" == "$PJ_SANDBOX"/* ]]; then
      local rel="${PWD#$PJ_SANDBOX/}"
      print -r -- "$PJ_SANDBOX/${rel%%/*}"
      return
    fi
    echo "pj: not inside a sandbox project, name one (pj sb ls)" >&2
    return 1
  fi

  local hit rc
  hit=$(_pj_sandbox_list | _pj_select "${1%/}"); rc=$?
  (( rc == 2 )) && echo "pj: no sandbox project matches '$1'" >&2
  (( rc == 0 )) || return 1
  print -r -- "${hit#*$'\t'}"
}

# Newest modification time (epoch) in a project, ignoring .git and node_modules
_pj_mtime() {
  setopt localoptions extendedglob
  local -a newest
  newest=("$1"/**/*~*/(.git|node_modules)/*(.DNom[1]))
  zstat +mtime "${newest[1]:-$1}"
}

# Short "3d"/"5h"/"12m" age for an epoch time
_pj_age() {
  local secs=$(( EPOCHSECONDS - $1 ))
  if   (( secs >= 86400 )); then print -r -- "$(( secs / 86400 ))d"
  elif (( secs >= 3600 ));  then print -r -- "$(( secs / 3600 ))h"
  else                           print -r -- "$(( secs / 60 ))m"
  fi
}

# Git state of a project: "clean", "N changed" or "no git"
_pj_git_state() {
  if [[ ! -e "$1/.git" ]]; then
    print -r -- "no git"
    return
  fi
  local changed=$(git -C "$1" status --porcelain 2>/dev/null | wc -l | tr -d ' ')
  if (( changed )); then print -r -- "$changed changed"; else print -r -- "clean"; fi
}

# Start a scratch project in the sandbox
# Usage: pj new [name|git-url] [flags]
# Without a name: scratch-YYYYMMDD-HHMM. A git URL or path is cloned instead of git init.
_pj_cmd_new() {
  local query no_cd
  local -a actions
  _pj_parse "$@" || return 1

  local name="$query" url
  case "$name" in
    */*|*:*)
      url="$name"
      name="${${${${url%/}%.git}%/}##*/}"
      ;;
    '')          name="scratch-$(date +%Y%m%d-%H%M)" ;;
  esac

  local dest="${PJ_SANDBOX}/${name}"
  if [[ -e "$dest" ]]; then
    echo "pj: sandbox already has '$name' (pj sb $name)" >&2
    return 1
  fi

  mkdir -p "$PJ_SANDBOX"
  if [[ -n "$url" ]]; then
    git clone "$url" "$dest" || return 1
  else
    mkdir -p "$dest" && git -C "$dest" init -q || return 1
  fi
  echo "New sandbox project: ${dest/#$HOME/~}"
  _pj_go "$dest" || return 1
  local target
  [[ -n "$no_cd" ]] && target=" $name"
  _pj_hint "pj keep${target}" "move it into ${PJ_ROOTS[1]/#$HOME/~} when it's worth keeping"
  _pj_hint "pj drop${target}" "delete it when you're done"
}

# Jump to the sandbox or one of its projects
# Usage: pj sb [name] [flags] | pj sb ls
_pj_cmd_sb() {
  [[ "$1" == "ls" ]] && { _pj_sandbox_ls; return }

  local query no_cd
  local -a actions
  _pj_parse "$@" || return 1

  if [[ -z "$query" ]]; then
    mkdir -p "$PJ_SANDBOX"
    _pj_go "$PJ_SANDBOX"
    return
  fi

  local dir
  dir=$(_pj_sandbox_resolve "$query") || return 1
  _pj_go "$dir"
}

# List sandbox projects with age of the last change and git state
_pj_sandbox_ls() {
  local -a entries
  entries=(${(f)"$(_pj_sandbox_list)"})
  if (( ! ${#entries} )); then
    echo "Sandbox is empty (${PJ_SANDBOX/#$HOME/~})"
    return
  fi

  printf '%-35s %-6s %s\n' "PROJECT" "AGE" "STATE"
  printf '%-35s %-6s %s\n' "-------" "---" "-----"
  local entry dir
  for entry in "${entries[@]}"; do
    dir="${entry#*$'\t'}"
    printf '%-35s %-6s %s\n' "${entry%%$'\t'*}" "$(_pj_age "$(_pj_mtime "$dir")")" "$(_pj_git_state "$dir")"
  done
  echo
  _pj_hint "pj sb <name>" "go to one"
  _pj_hint "pj keep <name> / pj drop <name>" "keep or delete one"
  _pj_hint "pj prune [days]" "delete everything idle for 30 days or N"
}

# --- Where new repos go (pj add, pj keep) ---

# Host of a git remote: git@github.com:o/r, ssh://git@host:22/o/r, https://host/o/r -> host
_pj_remote_host() {
  local u="$1"
  u="${u#*://}"   # drop the scheme
  u="${u#*@}"     # drop the user
  print -r -- "${${u%%/*}%%:*}"
}

# Group folders under the first root that can hold repos: plain folders up to
# PJ_DEPTH-1 levels down, not repos, not inside repos, not the sandbox, not hidden
_pj_group_dirs() {
  local root="${PJ_ROOTS[1]}"
  (( PJ_DEPTH > 1 )) || return 0
  find "$root" -mindepth 1 -maxdepth $(( PJ_DEPTH - 1 )) \
    \( -name '.*' -o -path "$PJ_SANDBOX" -o -exec test -e {}/.git \; \) -prune \
    -o -type d -print 2>/dev/null | sort
}

# The current folder when it is a plain folder below the first root (not the root itself,
# not inside a repo or the sandbox); fails otherwise
_pj_cwd_group() {
  local root="${PJ_ROOTS[1]}" dir="$PWD"
  [[ "$dir" == "$root"/?* ]] || return 1
  [[ "$dir" == "$PJ_SANDBOX" || "$dir" == "$PJ_SANDBOX"/* ]] && return 1
  while [[ "$dir" != "$root" ]]; do
    [[ -e "$dir/.git" ]] && return 1
    dir="${dir:h}"
  done
  print -r -- "$PWD"
}

# Warn when a repo in folder $1 would sit deeper than PJ_DEPTH, where the index can't see it
_pj_depth_warn() {
  local rel="${1#${PJ_ROOTS[1]}}" levels
  levels=$(( ${#${rel//[^\/]/}} + 1 ))
  (( levels > PJ_DEPTH )) || return 0
  echo "pj: repos in ${1/#$HOME/~} are $levels levels deep but PJ_DEPTH is $PJ_DEPTH, so pj won't find them by name" >&2
  _pj_hint "PJ_DEPTH=$levels in ~/.config/dotfiles/pj.zsh" "then: pj index" >&2
}

# Folder a new repo goes into, for remote $1 (may be empty); $2 is an explicit --in folder.
#   --in <folder>                    that folder under the first root (created if new)
#   run from a folder under the root the current folder (any depth), e.g. ~/projects/crm
#   PJ_DEPTH=1, no group folders     the first root itself
#   otherwise                        ask: fzf over the group folders (or a typed new path),
#                                    the one named after the remote's host first
#                                    (github.com -> github); without a terminal, that
#                                    host folder if it exists, else the top level
_pj_target_dir() {
  local root="${PJ_ROOTS[1]}" url="$1" in="$2" dir
  if [[ -n "$in" ]]; then
    dir=$(_pj_resolve_folder "$in")
    _pj_depth_warn "$dir"
    print -r -- "$dir"
    return
  fi
  if dir=$(_pj_cwd_group); then
    _pj_depth_warn "$dir"
    print -r -- "$dir"
    return
  fi

  local -a labels groups
  groups=(${(f)"$(_pj_group_dirs)"})
  (( PJ_DEPTH > 1 || ${#groups} )) || { print -r -- "$root"; return }

  # Suggestion: the host-named group folder when there is one
  local suggest="$root"
  labels=(${(s:.:)$(_pj_remote_host "$url")})
  labels=(${labels:#(www|ssh|git)})
  [[ -n "${labels[1]}" ]] && (( ${groups[(Ie)$root/${labels[1]}]} )) && suggest="$root/${labels[1]}"

  if [[ ! -t 2 ]] || ! (: < /dev/tty) 2>/dev/null; then
    print -r -- "$suggest"   # nobody to ask
    return
  fi

  local top="." shown="${root/#$HOME/~}" repo="${${url:t}%.git}" answer
  local -a choices
  [[ "$suggest" != "$root" ]] && choices=("${suggest#$root/}")
  choices+=("$top" ${${groups[@]#$root/}:#${suggest#$root/}})

  if _exists fzf; then
    local res rc
    res=$(print -rl -- "${choices[@]}" |
      fzf --height=40% --reverse --no-multi --print-query \
          --prompt="put ${repo:-it} in ${shown}/" \
          --header="Enter picks a folder (. = ${shown}); type a new path and Enter to create it")
    rc=$?
    (( rc <= 1 )) || return 1                            # Esc / Ctrl-C (1 = typed path, no match)
    local -a out=("${(@f)res}")
    answer="${out[2]:-${out[1]}}"                        # the pick, else the typed path
    [[ -n "$answer" ]] || return 1
  else
    read -r "answer?  put ${repo:-it} in ${shown}/ [${choices[1]}]: " < /dev/tty || return 1
    answer="${answer:-${choices[1]}}"
  fi

  dir=$(_pj_resolve_folder "$answer")
  _pj_depth_warn "$dir"
  print -r -- "$dir"
}

# A folder answer as a full path: "." is the first root, ~/x and /x are taken as given,
# anything else is relative to the first root
_pj_resolve_folder() {
  local f="${1%/}" root="${PJ_ROOTS[1]}"
  case "$f" in
    .|'') print -r -- "$root" ;;
    \~|\~/*) print -r -- "$HOME${f#\~}" ;;
    /*)   print -r -- "$f" ;;
    *)    print -r -- "$root/${f#./}" ;;
  esac
}

# Move a sandbox project into the first project root and index it
# Usage: pj keep [name] [new-name] [--in <folder>]
# With PJ_DEPTH > 1 it goes into a group folder (see _pj_target_dir).
_pj_cmd_keep() {
  local in
  local -a pos
  while (( $# )); do
    case "$1" in
      -i|--in) in="$2"; shift ;;
      -*)      echo "pj: unknown flag '$1' for keep" >&2; return 1 ;;
      *)       pos+=("$1") ;;
    esac
    shift
  done

  local src parent
  src=$(_pj_sandbox_resolve "${pos[1]}") || return 1
  parent=$(_pj_target_dir "$(git -C "$src" remote get-url origin 2>/dev/null)" "$in") || return 1
  local dest="${parent}/${pos[2]:-${src##*/}}"

  if [[ -e "$dest" ]]; then
    echo "pj: ${dest/#$HOME/~} already exists, pass a new name: pj keep ${src##*/} <new-name>" >&2
    return 1
  fi
  mkdir -p "$parent" || return 1

  local inside
  [[ "$PWD" == "$src" || "$PWD" == "$src"/* ]] && inside="${PWD#$src}"

  mv "$src" "$dest" || return 1
  echo "Kept: ${src##*/} → ${dest/#$HOME/~}"
  [[ -n "$inside" || "$PWD" == "$src" ]] && builtin cd "${dest}${inside}"

  local name="${dest##*/}"
  if git -C "$dest" remote get-url origin &>/dev/null; then
    _pj_cmd_index -q
    name="$(_pj_name_of "$dest")"
    _pj_hint "pj ${name:-${dest##*/}}" "get back to it later"
  else
    echo "No origin remote yet, so pj can't find it by name."
    _pj_hint "git -C ${dest/#$HOME/~} remote add origin <url>" "then: pj ${name}"
  fi
}

# Read a y/N answer; succeeds only on y or yes
_pj_confirm() {
  local answer
  read -r answer
  [[ "${answer:l}" == (y|yes) ]]
}

# Delete a sandbox project after confirmation
# Usage: pj drop [name]
_pj_cmd_drop() {
  local src
  src=$(_pj_sandbox_resolve "$1") || return 1
  if [[ "$src" != "$PJ_SANDBOX"/?* ]]; then
    echo "pj: refusing to delete '$src' outside the sandbox" >&2
    return 1
  fi

  printf 'Delete %s (%s, %s)? [y/N] ' "${src/#$HOME/~}" "$(du -sh "$src" 2>/dev/null | cut -f1 | tr -d ' ')" "$(_pj_git_state "$src")"
  _pj_confirm || return 1

  [[ "$PWD" == "$src" || "$PWD" == "$src"/* ]] && builtin cd "$PJ_SANDBOX"
  rm -rf -- "$src" && echo "Dropped ${src##*/}"
}

# Delete sandbox projects with no changes in the last N days, after confirmation
# Usage: pj prune [days]
_pj_cmd_prune() {
  local days="${1:-30}"
  if [[ "$days" != <-> ]]; then
    echo "Usage: pj prune [days]" >&2
    return 1
  fi

  local cutoff=$(( EPOCHSECONDS - days * 86400 )) entry dir mtime
  local -a stale
  for entry in ${(f)"$(_pj_sandbox_list)"}; do
    dir="${entry#*$'\t'}"
    mtime=$(_pj_mtime "$dir")
    if (( mtime < cutoff )); then
      stale+=("$dir")
      printf '  %-35s %-6s %s\n' "${dir##*/}" "$(_pj_age "$mtime")" "$(_pj_git_state "$dir")"
    fi
  done

  if (( ! ${#stale} )); then
    echo "Nothing in the sandbox is older than ${days}d"
    return
  fi

  printf 'Delete these %d sandbox project(s)? [y/N] ' ${#stale}
  _pj_confirm || return 1

  for dir in "${stale[@]}"; do
    [[ "$PWD" == "$dir" || "$PWD" == "$dir"/* ]] && builtin cd "$PJ_SANDBOX"
    rm -rf -- "$dir" && echo "Dropped ${dir##*/}"
  done
}

# Create a git worktree in current dir from a project repo
# Usage: pj link <project-name> [branch]
# Without branch: uses the repo's default branch
# With branch: creates worktree on that branch (fetches if needed)
_pj_cmd_link() {
  if [[ -z "$1" ]]; then
    echo "Usage: pj link <project-name> [branch]" >&2
    return 1
  fi

  local branch="$2" hit
  hit=$(_pj_find "${1%/}") || return 1
  local project="${hit%%$'\t'*}"
  local repo_path="${hit#*$'\t'}"

  if [[ ! -d "$repo_path/.git" ]]; then
    echo "Error: '$repo_path' is not a git repository" >&2
    return 1
  fi

  # Detect default branch if not specified
  if [[ -z "$branch" ]]; then
    branch=$(git -C "$repo_path" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|refs/remotes/origin/||')
    if [[ -z "$branch" ]]; then
      # Fallback: try common names
      for candidate in main master develop; do
        if git -C "$repo_path" rev-parse --verify "origin/$candidate" &>/dev/null; then
          branch="$candidate"
          break
        fi
      done
    fi
    if [[ -z "$branch" ]]; then
      echo "Error: cannot detect default branch for '$project'. Specify one: pj link $project <branch>" >&2
      return 1
    fi
  fi

  local dest="${PWD}/${project}"

  if [[ -d "$dest" ]]; then
    echo "Error: '$dest' already exists" >&2
    return 1
  fi

  # Fetch the branch if not available locally
  git -C "$repo_path" fetch origin "$branch" 2>/dev/null

  # If branch is already checked out in another worktree, create a new branch
  # named after the current directory, based on the target branch
  local worktree_branch="$branch"
  if git -C "$repo_path" worktree list 2>/dev/null | grep -q "\[$branch\]"; then
    worktree_branch="$(basename "$PWD")"
    echo "Branch '$branch' in use — creating '$worktree_branch' from 'origin/$branch'"
    git -C "$repo_path" worktree add -b "$worktree_branch" "$dest" "origin/$branch" 2>&1 || return 1
    echo "Worktree: $project → $dest (branch: $worktree_branch ← origin/$branch)"
  else
    git -C "$repo_path" worktree add "$dest" "$branch" 2>&1 || return 1
    echo "Worktree: $project → $dest (branch: $branch)"
  fi

  _pj_hint "cd $project" "work in it"
  _pj_hint "pj unlink $project" "remove it when you're done (the branch stays)"
}

# Clone a repo into the first PJ_ROOTS dir, detect default branch, pull it, rebuild index
# Usage: pj add <git-url> [-g] [--in <folder>]   (-g: cd into it afterwards)
# With PJ_DEPTH > 1 it goes into a group folder (see _pj_target_dir).
_pj_cmd_add() {
  local src go in
  while (( $# )); do
    case "$1" in
      -g|--go) go=1 ;;
      -i|--in) in="$2"; shift ;;
      -*)      echo "pj: unknown flag '$1' for add" >&2; return 1 ;;
      *)       src="$1" ;;
    esac
    shift
  done
  if [[ -z "$src" ]]; then
    echo "Usage: pj add <git-url> [-g] [--in <folder>]" >&2
    return 1
  fi

  local url="${${src%/}%.git}"
  local name="${url##*/}"

  if [[ -z "$name" ]]; then
    echo "Error: could not extract repo name from '$src'" >&2
    return 1
  fi

  local parent
  parent=$(_pj_target_dir "$src" "$in") || return 1
  local dest="${parent}/${name}"

  if [[ -d "$dest" ]]; then
    echo "Already exists: $dest"
    # Still pull the default branch
  else
    mkdir -p "$parent"
    git clone "$src" "$dest" || return 1
  fi

  # Detect default branch and pull
  local branch=$(git -C "$dest" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|refs/remotes/origin/||')
  if [[ -z "$branch" ]]; then
    # HEAD ref not set — set it from remote
    git -C "$dest" remote set-head origin --auto 2>/dev/null
    branch=$(git -C "$dest" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|refs/remotes/origin/||')
  fi

  if [[ -n "$branch" ]]; then
    git -C "$dest" checkout "$branch" 2>/dev/null
    git -C "$dest" pull --ff-only origin "$branch" 2>/dev/null
    echo "Default branch: $branch (pulled)"
  fi

  _pj_cmd_index
  local short="$(_pj_name_of "$dest")"
  : ${short:=$name}
  if [[ -n "$go" ]]; then
    builtin cd "$dest" || return 1
  else
    _pj_hint "pj $short" "go there"
  fi
  _pj_hint "pj link $short [branch]" "check it out as a worktree in the current folder"
}

# Remove a git worktree by directory name in current dir
# Usage: pj unlink folder-name
_pj_cmd_unlink() {
  if [[ -z "$1" ]]; then
    echo "Usage: pj unlink name" >&2
    return 1
  fi

  local name="${1%/}"
  local target="${PWD}/${name}"

  if [[ ! -d "$target" ]]; then
    echo "Error: '$name' does not exist" >&2
    return 1
  fi

  # Check if it's a git worktree
  if [[ -f "$target/.git" ]]; then
    # .git is a file in worktrees (points to main repo)
    local main_repo=$(git -C "$target" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
    if [[ -n "$main_repo" ]]; then
      local branch=$(git -C "$target" branch --show-current 2>/dev/null)
      local project=$(_pj_name_of "${main_repo%/.git}")
      git -C "$target" worktree remove "$target" --force 2>&1 || return 1
      echo "Removed worktree: $name"
      _pj_hint "pj link ${project:-$name}${branch:+ $branch}" "link it back"
      return
    fi
  fi

  echo "Error: '$name' is not a git worktree" >&2
  return 1
}

# Pretty-print indexed projects; with a query, only the best matches
# (same tiers as pj <name>: exact, prefix, substring, fuzzy)
# Usage: pj ls [query]
_pj_cmd_list() {
  _pj_ensure_index || return 1

  local rows
  if [[ -n "$1" ]]; then
    local paths
    paths=$(_pj_candidates "$1" < "$PJ_INDEX_FILE" | cut -f2)
    if [[ -z "$paths" ]]; then
      echo "pj: no project matches '$1'" >&2
      return 1
    fi
    rows=$(awk -F'\t' 'NR == FNR { want[$0] = 1; next } $2 in want' <(print -r -- "$paths") "$PJ_INDEX_FILE")
  else
    rows=$(<"$PJ_INDEX_FILE")
  fi

  printf '%-35s %-50s %s\n' "PROJECT" "PATH" "REMOTE"
  printf '%-35s %-50s %s\n' "-------" "----" "------"
  print -r -- "$rows" | awk -F'\t' -v home="$HOME" '{ if (index($2, home) == 1) $2 = "~" substr($2, length(home) + 1); gsub(/^git@[^:]+:/, "", $3); printf "%-35s %-50s %s\n", $1, $2, ($3 ? $3 : "(folder)") }'
}

# --- Cleanup stale branches across all projects ---
# Removes local branches whose tracked remote branch no longer exists.
# Keeps local-only branches (no upstream set).
_pj_cmd_clean() {
  _pj_ensure_index || return 1
  local total=0 dir
  local -a dirs
  dirs=(${(f)"$(cut -f2 "$PJ_INDEX_FILE")"})
  for dir in "${dirs[@]}"; do
    [[ ! -d "${dir}/.git" ]] && continue
    local name="${dir##*/}"

    # Prune remote tracking refs
    git -C "$dir" fetch --prune --quiet 2>/dev/null || continue

    # Find branches with a gone upstream
    local -a gone
    gone=(${(f)"$(git -C "$dir" for-each-ref --format='%(refname:short) %(upstream:track)' refs/heads/ 2>/dev/null | awk '/\[gone\]/{print $1}')"})

    [[ ${#gone[@]} -eq 0 ]] && continue

    echo "📂 $name"
    for b in "${gone[@]}"; do
      git -C "$dir" branch -D "$b" 2>/dev/null && echo "  🗑️  $b" && ((total++))
    done
  done

  if [[ $total -eq 0 ]]; then
    echo "✅ All clean — no stale branches found"
  else
    echo "🧹 Removed $total stale branch(es)"
  fi
}

# --- Completions ---
# Complete names from "name<TAB>..." lines on stdin, matching the way pj does
# (exact, prefix, substring, then fuzzy: dtf<Tab> -> dotfiles): _pj_complete_names <tag> <description>
_pj_complete_names() {
  local -a names
  names=(${(f)"$(_pj_candidates "$PREFIX" | cut -f1)"})
  (( ${#names} )) || return 1
  # -U: the candidates are already matched, so zsh mustn't re-filter them by prefix
  _wanted "$1" expl "$2" compadd -U -a names
}

_pj_projects_complete() {
  [[ -f "$PJ_INDEX_FILE" ]] && _pj_complete_names projects 'project' < "$PJ_INDEX_FILE"
}

_pj_flags_complete() {
  local -a flags
  flags=(
    '-e:open in editor'
    '-f:open in git GUI (Fork)'
    '-w:open remote in browser'
    '-n:do not cd'
  )
  _describe -t flags 'flag' flags
}

_pj_link_complete() {
  if (( CURRENT == 2 )); then
    _pj_projects_complete
  elif (( CURRENT == 3 )); then
    # Branches of the chosen project, local and remote
    local repo_path=$(awk -F'\t' -v q="${words[2]%/}" '$1 == q { print $2; exit }' "$PJ_INDEX_FILE" 2>/dev/null)
    [[ -z "$repo_path" ]] && return
    local -a branches
    branches=(${(f)"$(git -C "$repo_path" for-each-ref --format='%(refname:short)' refs/heads refs/remotes/origin 2>/dev/null | sed -e 's#^origin/##' -e '/^HEAD$/d' -e '/^origin$/d' | sort -u)"})
    _wanted branches expl 'branch' compadd -a branches
  fi
}

_pj_group_complete() {
  local -a groups
  groups=(${(f)"$(_pj_group_dirs)"})
  groups=(${groups#${PJ_ROOTS[1]}/})
  _wanted groups expl 'group folder' compadd -a groups
}

_pj_sandbox_complete() {
  _pj_sandbox_list | _pj_complete_names sandbox 'sandbox project'
}

_pj_unlink_complete() {
  local -a worktrees
  worktrees=(${(f)"$(find . -maxdepth 2 -name '.git' -type f -exec dirname {} \; 2>/dev/null | sed 's|^\./||')"})
  compadd -a worktrees
}

_pj() {
  if (( CURRENT == 2 )); then
    if [[ "$PREFIX" == -* ]]; then
      _pj_flags_complete
      return
    fi
    local -a subcmds
    subcmds=(
      'add:clone a repo and index it'
      'link:create a worktree here'
      'unlink:remove a worktree here'
      'ls:list indexed projects'
      'clean:delete branches whose remote is gone'
      'index:rebuild the project index'
      'new:start a scratch project in the sandbox'
      'sb:go to the sandbox or one of its projects'
      'keep:move a sandbox project into ~/projects'
      'drop:delete a sandbox project'
      'prune:delete sandbox projects untouched for N days'
      'pick:choose a project with fzf'
      'cd:jump to a project named like a subcommand'
      'help:show usage'
    )
    _describe -t commands 'subcommand' subcmds
    _pj_projects_complete
    return
  fi

  case "${words[2]}" in
    ls|list) (( CURRENT == 3 )) && _pj_projects_complete ;;
    clean|help|prune) ;;
    add)
      if [[ "${words[CURRENT-1]}" == (-i|--in) ]]; then _pj_group_complete
      else compadd -- -g --in; fi ;;
    pick)   _pj_flags_complete ;;
    new)    [[ "$PREFIX" == -* ]] && _pj_flags_complete ;;
    sb)
      if [[ "$PREFIX" == -* ]]; then _pj_flags_complete
      elif (( CURRENT == 3 )); then compadd ls; _pj_sandbox_complete
      fi ;;
    keep)
      if [[ "${words[CURRENT-1]}" == (-i|--in) ]]; then _pj_group_complete
      elif [[ "$PREFIX" == -* ]]; then compadd -- --in
      elif (( CURRENT == 3 )); then _pj_sandbox_complete
      fi ;;
    drop) (( CURRENT == 3 )) && _pj_sandbox_complete ;;
    index)  compadd -- -q ;;
    link)   (( CURRENT-- )); shift words; _pj_link_complete ;;
    unlink) _pj_unlink_complete ;;
    cd)
      if [[ "$PREFIX" == -* ]]; then _pj_flags_complete; else _pj_projects_complete; fi ;;
    *)      _pj_flags_complete ;;
  esac
}

compdef _pj pj 2>/dev/null
