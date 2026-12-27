#!/usr/bin/env bash

# Claude Code runs this again after each message of each session, so it starts few processes: one jq reads all of the
# input, and Node starts only where neither git nor the answer `ledger statusline` kept last settles the task.

# The jq of macOS, as the shim of a version manager in PATH takes five times its CPU time.
jq=jq
case "$OSTYPE" in darwin*) [ -x /usr/bin/jq ] && jq=/usr/bin/jq ;; esac

root_file="$HOME/.claude/ledger-root.json"
root_there=""
{ [ -e "$root_file" ] || [ -L "$root_file" ]; } && root_there=1
root_marker=""
[ -f "$root_file" ] && root_marker=$(cat "$root_file" 2>/dev/null)

# With stdin closed, the pipe of $(...) takes its place, and jq would wait for its own output forever: read no input.
{ : 3<&0; } 2>/dev/null || exec </dev/null

# First the usage snapshot as jq prints it, or nothing without limits. Then a control character, which JSON never holds
# unescaped, and the fields as quoted shell assignments, each without the newlines at its end, as $(...) gives a value.
# Only the first JSON value is read, so nothing but these assignments can follow the control character.
fields=$("$jq" -nr --arg marker "$root_marker" '
  def shown: (if type == "string" then . else tojson end) | until(endswith("\n") | not; .[:-1]) | @sh;
  input as $in
  # A field that is not where it should be costs that field alone.
  | def field(value): (try ($in | value) catch "") | shown;
    (now | floor) as $now
  | first((try ($in | (.rate_limits.five_hour? != null) or (.rate_limits.seven_day? != null)) catch false), false) as $limits
  | (if $limits then {captured_at: $now, five_hour: ($in.rate_limits.five_hour // null), seven_day: ($in.rate_limits.seven_day // null)} else empty end),
    "\u001e",
    "dir=" + field(.workspace.current_dir // .cwd // ""),
    "model=" + field(.model.display_name // ""),
    "sess=" + field(.rate_limits.five_hour.used_percentage // ""),
    "week=" + field(.rate_limits.seven_day.used_percentage // ""),
    "limits=" + (if $limits then $in.rate_limits else "" end | shown),
    "now=\($now)",
    # A marker whose end has passed is off for good (rootState in tools/ledger/root.ts). Any other is for ledger to read.
    "root_over=" + (try ($marker | fromjson | if type == "object" and (.untilEpoch | type) == "number" and .untilEpoch <= $now then "1" else "" end) catch "")
' 2>/dev/null)
dir="" model="" sess="" week="" limits="" now="" root_over=""
snapshot=${fields%%$'\x1e'*}
[ "$snapshot" != "$fields" ] && eval "${fields#*$'\x1e'}"

# The git folder of a checkout and the one its worktrees share, a line each; more lines when a path holds a newline.
git_dirs=$(git rev-parse --path-format=absolute --git-dir --git-common-dir 2>/dev/null)
git_status=$?
branch=""
if [ "$git_status" -eq 0 ]; then
  head=""
  git_dir=${git_dirs%%$'\n'*}
  [ -L "$git_dir/HEAD" ] || IFS= read -r head 2>/dev/null <"$git_dir/HEAD"
  case "$head" in
    # A detached HEAD, one of reftable storage, whose name is .invalid, and any other form are for git to read.
    *[[:space:]] | "ref: refs/heads/."*) branch=$(git branch --show-current 2>/dev/null) ;;
    "ref: refs/heads/"?*) branch=${head#ref: refs/heads/} ;;
    *) branch=$(git branch --show-current 2>/dev/null) ;;
  esac
fi

# Sets `task` without Node where that is certain; fails where only ledger can tell. `ledger statusline` names a task in
# a linked worktree alone, and adds ROOT while the root marker is on.
settle_task() {
  local dirs=$git_dirs status=$git_status
  [ -z "$root_there" ] || [ -n "$root_over" ] || return 1
  [ -d "$dir" ] || return 1
  if ! [ "$dir" -ef . ]; then
    dirs=$(git -C "$dir" rev-parse --path-format=absolute --git-dir --git-common-dir 2>/dev/null)
    status=$?
  fi
  # git exits 128 outside a repository.
  [ "$status" -eq 128 ] && return 0
  [ "$status" -eq 0 ] || return 1
  local own=${dirs%%$'\n'*} common=${dirs#*$'\n'}
  case "$own" in /*) ;; *) return 1 ;; esac
  [ "$own" = "$common" ] && return 0
  case "$common" in *$'\n'*) return 1 ;; esac

  # What decides the answer besides the files it names: the folders, and the environment of git and of ledger.
  local name key="$dir|$own|$HOSTNAME|${XDG_CONFIG_HOME-}"
  for name in ${!GIT_@} ${!LEDGER_@}; do key="$key|$name=${!name}"; done
  case "$key" in *$'\n'*) return 1 ;; esac
  name=${own//\//%}
  # A file name has at most 255 bytes. Two folders with one name only replace each other's answer, as the key differs.
  [ "${#name}" -le 200 ] || name=${name:${#name}-200}
  export LEDGER_STATUSLINE_KEPT="$HOME/.claude/state/ledger-statusline/$name" LEDGER_STATUSLINE_KEY="$key"
  kept_task
}

# Sets `task` to the answer kept in LEDGER_STATUSLINE_KEPT (tools/ledger/kept-statusline.ts says what is in it) while
# every file it was made from is as it was; fails otherwise.
kept_task() {
  local format from until key text line inputs=()
  [ -f "$LEDGER_STATUSLINE_KEPT" ] || return 1
  {
    IFS= read -r format && IFS= read -r from && IFS= read -r until && IFS= read -r key && IFS= read -r text || return 1
    [ "$format" = "ledger statusline 1" ] && [ "$key" = "$LEDGER_STATUSLINE_KEY" ] || return 1
    [ "$from" -le "$now" ] && [ "$now" -lt "$until" ] || return 1
    while IFS= read -r line; do
      case "$line" in
        +/*) inputs+=("${line#+}") ;;
        -/*) { [ -e "${line#-}" ] || [ -L "${line#-}" ]; } && return 1 ;;
        *) return 1 ;;
      esac
    done
  } 2>/dev/null <"$LEDGER_STATUSLINE_KEPT"
  [ "${#inputs[@]}" -gt 0 ] || return 1
  # The kept file has the time just before ledger read anything. A change time, unlike a modification time, cannot be
  # set back. A file that is gone gives an error, which counts as a change.
  line=$(find "${inputs[@]}" -newercm "$LEDGER_STATUSLINE_KEPT" -print 2>&1) && [ -z "$line" ] || return 1
  task=$text
}

task=""
unset LEDGER_STATUSLINE_KEPT LEDGER_STATUSLINE_KEY
ledger="$HOME/.claude/bin/ledger"
if [ -n "$dir" ] && [ -x "$ledger" ] && ! settle_task; then
  task=$("$ledger" statusline "$dir" 2>/dev/null)
fi

# Bash 5.2 expands a ~ in a ${var/pattern/~} replacement back to $HOME.
case "$dir" in "$HOME"*) dir="~${dir#"$HOME"}" ;; esac
sess_seg=""
[ -n "$sess" ] && printf -v sess_seg ' | session:%.0f%%' "$sess" 2>/dev/null
week_seg=""
[ -n "$week" ] && printf -v week_seg ' week:%.0f%%' "$week" 2>/dev/null
branch_seg=""
[ -n "$branch" ] && branch_seg=" \033[0;32m${branch}\033[0m"
printf '%b' "\033[0;34m${dir}\033[0m${branch_seg}"
# %s, not %b: the task text is printed as it is.
[ -n "$task" ] && printf ' \033[0;35m%s\033[0m' "$task"
printf '%b' " [\033[0;36m${model}\033[0m${sess_seg}${week_seg}]"

[ -n "$limits" ] || exit 0

# Writes text $2 and a newline to file $1 through a new file beside it, whose mode the umask gives, or umask $3.
replace_file() {
  local tmp="${1%/*}/.${1##*/}.$$$RANDOM"
  # noclobber: an entry that is there already, a symlink too, is never written through.
  (
    [ -z "$3" ] || umask "$3"
    set -C
    : >"$tmp" || exit 1
    set +C
    printf '%s\n' "$2" >"$tmp" && mv -f "$tmp" "$1" || rm -f "$tmp"
  ) 2>/dev/null
}

state_dir="$HOME/.claude/state"
if [ -d "$state_dir" ] || mkdir -p "$state_dir" 2>/dev/null; then
  replace_file "$state_dir/usage-snapshot.json" "${snapshot%$'\n'}" 077
fi

# Fallback writer of the account usage file (LLP 0007, "The usage file"): the readings go under each instance id
# whose dispatch.accounts.configDirs entry is this session's config dir. A malformed dispatch.accounts, configDirs
# or usageFile writes nothing. Only the top-level block counts, as dispatch.hosts.<host>.accounts may set a pool alone.
settings="$HOME/.claude/ledger-settings.json"
[ -f "$settings" ] || exit 0
# Without configDirs there is nothing to write. A backslash may spell the key in another way, so jq reads that file.
case "$(cat "$settings" 2>/dev/null)" in *configDirs* | *\\*) ;; *) exit 0 ;; esac
target=$("$jq" -r --arg home "$HOME" --arg dir "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" '
  def expand: (if . == "~" or startswith("~/") then $home + .[1:] else . end) | sub("/+$"; "");
  .dispatch.accounts
  | select(type == "object")
  | (.usageFile // "~/.claude/state/account-usage.json") as $file
  | (.configDirs // {}) as $dirs
  | select($file | type == "string" and (startswith("/") or startswith("~/")) and (endswith("/") | not) and (contains("\n") | not))
  | select($dirs | type == "object" and all(to_entries[]; (.key | test("^[a-zA-Z][a-zA-Z0-9_-]*$")) and (.value | type == "string" and test("\\S"))))
  | [$dirs | to_entries[] | select((.value | expand) == ($dir | expand)) | .key]
  | select(length > 0)
  | ($file | expand), tojson' "$settings" 2>/dev/null)
usage_file=${target%%$'\n'*}
ids=${target#*$'\n'}
# mv would replace a symlink, which is the tracker's, with a file, and would move the file into a folder.
[ -n "$target" ] && [ "$usage_file" != "$target" ] && [ ! -L "$usage_file" ] && [ ! -d "$usage_file" ] || exit 0
usage_dir=${usage_file%/*}
[ -d "${usage_dir:-/}" ] || mkdir -p "${usage_dir:-/}" 2>/dev/null || exit 0
old=(--arg raw "")
[ -f "$usage_file" ] && old=(--rawfile raw "$usage_file")
# No lock: another session or the tracker writing at the same moment can drop its entry until its next write.
usage=$(printf '%s' "$limits" | "$jq" --argjson ids "$ids" "${old[@]}" '
  first(($raw | try fromjson catch null), null) as $old
  | (if ($old | type) == "object" and ($old.accounts | type) == "object" then $old else {accounts: {}} end) as $base
  | ({writtenAt: (now | todate)} + with_entries(select((.key == "five_hour" or .key == "seven_day") and .value != null))) as $entry
  | reduce $ids[] as $id ($base; .accounts[$id] = $entry)' 2>/dev/null) && replace_file "$usage_file" "$usage"

exit 0
