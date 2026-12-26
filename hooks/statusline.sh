#!/usr/bin/env bash

# With stdin closed, the pipe of $(...) takes its place, and cat would wait for its own output forever.
input=""
{ : 3<&0; } 2>/dev/null && input=$(cat)
dir=$(printf '%s' "$input" | jq -r '.workspace.current_dir // .cwd // ""' 2>/dev/null)
task=""
ledger="$HOME/.claude/bin/ledger"
[ -n "$dir" ] && [ -x "$ledger" ] && task=$("$ledger" statusline "$dir" 2>/dev/null)
# Bash 5.2 expands a ~ in a ${var/pattern/~} replacement back to $HOME.
case "$dir" in "$HOME"*) dir="~${dir#"$HOME"}" ;; esac
model=$(printf '%s' "$input" | jq -r '.model.display_name // ""' 2>/dev/null)
sess=$(printf '%s' "$input" | jq -r '.rate_limits.five_hour.used_percentage // empty' 2>/dev/null)
week=$(printf '%s' "$input" | jq -r '.rate_limits.seven_day.used_percentage // empty' 2>/dev/null)
sess_seg=""
[ -n "$sess" ] && sess_seg=" | session:$(printf '%.0f' "$sess")%"
week_seg=""
[ -n "$week" ] && week_seg=" week:$(printf '%.0f' "$week")%"
branch=""
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  branch=$(git branch --show-current 2>/dev/null)
fi
branch_seg=""
[ -n "$branch" ] && branch_seg=" \033[0;32m${branch}\033[0m"
printf '%b' "\033[0;34m${dir}\033[0m${branch_seg}"
# %s, not %b: the task text is printed as it is.
[ -n "$task" ] && printf ' \033[0;35m%s\033[0m' "$task"
printf '%b' " [\033[0;36m${model}\033[0m${sess_seg}${week_seg}]"

if printf '%s' "$input" | jq -e '(.rate_limits.five_hour? != null) or (.rate_limits.seven_day? != null)' >/dev/null 2>&1; then
  state_dir="$HOME/.claude/state"
  if mkdir -p "$state_dir" 2>/dev/null; then
    tmp=$(mktemp "$state_dir/.usage-snapshot.XXXXXX" 2>/dev/null) || tmp=""
    if [ -n "$tmp" ]; then
      if printf '%s' "$input" | jq --argjson captured_at "$(date +%s)" '{captured_at: $captured_at, five_hour: (.rate_limits.five_hour // null), seven_day: (.rate_limits.seven_day // null)}' >"$tmp" 2>/dev/null; then
        mv -f "$tmp" "$state_dir/usage-snapshot.json" 2>/dev/null || rm -f "$tmp" 2>/dev/null
      else
        rm -f "$tmp" 2>/dev/null
      fi
    fi
  fi

  # Fallback writer of the account usage file (LLP 0007, "The usage file"): the readings go under each instance id
  # whose dispatch.accounts.configDirs entry is this session's config dir. A malformed dispatch.accounts, configDirs
  # or usageFile writes nothing. Only the top-level block counts, as dispatch.hosts.<host>.accounts may set a pool alone.
  settings="$HOME/.claude/ledger-settings.json"
  if [ -f "$settings" ]; then
    target=$(jq -r --arg home "$HOME" --arg dir "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" '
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
    if [ -n "$target" ] && [ "$usage_file" != "$target" ] && [ ! -L "$usage_file" ] && [ ! -d "$usage_file" ]; then
      usage_dir=${usage_file%/*}
      if mkdir -p "${usage_dir:-/}" 2>/dev/null; then
        old=(--arg raw "")
        [ -f "$usage_file" ] && old=(--rawfile raw "$usage_file")
        tmp=$(mktemp "${usage_dir:-}/.${usage_file##*/}.XXXXXX" 2>/dev/null) || tmp=""
        if [ -n "$tmp" ]; then
          if printf '%s' "$input" | jq --argjson ids "$ids" "${old[@]}" '
            first(($raw | try fromjson catch null), null) as $old
            | (if ($old | type) == "object" and ($old.accounts | type) == "object" then $old else {accounts: {}} end) as $base
            | ({writtenAt: (now | todate)}
               + (.rate_limits | with_entries(select((.key == "five_hour" or .key == "seven_day") and .value != null)))) as $entry
            | reduce $ids[] as $id ($base; .accounts[$id] = $entry)' >"$tmp" 2>/dev/null &&
            chmod "$(printf '%o' $((0666 & ~$(umask))))" "$tmp" 2>/dev/null; then
            # No lock: another session or the tracker writing at the same moment can drop its entry until its next write.
            mv -f "$tmp" "$usage_file" 2>/dev/null || rm -f "$tmp" 2>/dev/null
          else
            rm -f "$tmp" 2>/dev/null
          fi
        fi
      fi
    fi
  fi
fi

exit 0
