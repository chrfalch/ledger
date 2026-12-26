#!/bin/bash
# PreToolUse gate on Bash: one build folder per worktree and configuration.
# Denies any -derivedDataPath that points outside that one folder.
# Exits 0 and stays silent for every other command.

# With stdin closed, the pipe of $(...) takes its place, and cat would wait for its own output forever.
{ : 3<&0; } 2>/dev/null || exit 0
input=$(cat)
# Most calls end here, before jq starts. In JSON a letter can be written otherwise only by a \u escape.
case "$input" in
  *derivedDataPath* | *'\u'*) ;;
  *) exit 0 ;;
esac

self="$0"
if [ -L "$self" ]; then self=$(readlink "$self"); fi
repo=$(cd "$(dirname "$self")/.." 2>/dev/null; pwd)

command=$(printf '%s' "$input" | jq -r '.tool_input.command // ""')

case "$command" in
  *-derivedDataPath*) ;;
  *) exit 0 ;;
esac

# Strips quotes, expands ~, and makes $1 absolute against directory $2.
absolute() {
  local p
  p=$(printf '%s' "$1" | tr -d '"'"'"'')
  case "$p" in
    "~" | "~/"*) p="$HOME${p#\~}" ;;
  esac
  case "$p" in
    /*) printf '%s' "$p" ;;
    *) printf '%s' "$2/$p" ;;
  esac
}

value='("[^"]*"|'"'"'[^'"'"']*'"'"'|[^ ;|&]+)'

repository_root() {
  git -C "$1" rev-parse --show-toplevel 2>/dev/null
}

# The app being built decides the build folder, not the session cwd. Use the
# first of these folders that is inside a git repository: the folder of
# -workspace/-project, a leading `cd <dir> &&`, the cwd. A path the hook cannot
# resolve, such as one in a shell variable, then falls back to the cwd.
cwd=$(printf '%s' "$input" | jq -r '.cwd // ""')
base="$cwd"
cd_dir=$(printf '%s' "$command" | head -1 \
  | sed -nE "s/^[[:space:]]*cd[[:space:]]+$value[[:space:]]*&&.*/\\1/p")
if [ -n "$cd_dir" ]; then
  base=$(absolute "$cd_dir" "$cwd")
fi
app=$(printf '%s' "$command" \
  | grep -oE -- "(^|[[:space:]])-(workspace|project)[= ]+$value" \
  | head -1 \
  | sed -E 's/^[[:space:]]*-(workspace|project)[= ]+//')

root=""
if [ -n "$app" ]; then
  root=$(repository_root "$(dirname "$(absolute "$app" "$base")")")
fi
if [ -z "$root" ] && [ -n "$cd_dir" ]; then
  root=$(repository_root "$base")
fi
if [ -z "$root" ]; then
  root=$(repository_root "$cwd")
fi
if [ -z "$root" ]; then
  exit 0
fi

# The folder bin/cc-dd-path names for the checkout at $root; keep the two in step.
common=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)
main=$(cd "$(dirname "$common")" && pwd -P)
if [ "$(git -C "$root" rev-parse --path-format=absolute --git-dir)" = "$common" ]; then
  name=.main
else
  name=$(basename "$root")
fi
folder="$main/.claude/worktrees/.build/$name"

# Each -derivedDataPath is followed by = or blanks and one single-quoted, double-quoted or bare word that
# ends where the shell word ends. A flag in any other spelling is not read, so it is denied.
word='("[^"]*"|'"'"'[^'"'"']*'"'"'|[^[:space:];|&()<>"'"'"'`]+)'
end='[[:space:];|&)]'
flags=$(( $(printf '%s\n' "$command" | grep -o -- '-derivedDataPath' | wc -l) ))
paths=$(printf '%s\n' "$command" \
  | grep -oE -- "-derivedDataPath(=|[[:space:]]+)$word($end|\$)" \
  | sed -E "s/^-derivedDataPath(=|[[:space:]]+)//; s/$end\$//" \
  | sed -E "s#^~(/|\$)#$HOME\\1#; s/^\"(.*)\"\$/\\1/; s/^'(.*)'\$/\\1/")

# A configuration is one folder name right after "$folder/", as bin/cc-dd-path accepts it. That also
# rules out $, backticks, //, a trailing slash and .. anywhere in the path. An empty value is not read.
bad=""
read_paths=0
while IFS= read -r p; do
  [ -n "$p" ] || continue
  read_paths=$((read_paths + 1))
  config=${p#"$folder/"}
  if [ "$config" = "$p" ] || ! [[ "$config" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*$ ]]; then
    bad="$bad$p "
  fi
done <<< "$paths"
if [ "$read_paths" -ne "$flags" ]; then
  bad="${bad}(a -derivedDataPath this hook cannot read) "
fi
if [ -z "$bad" ]; then
  exit 0
fi

reason=$(printf '%s\n' \
  "Build folder is not reusable: $bad" \
  "" \
  "Use one folder per worktree and configuration:" \
  "  $folder/<configuration>" \
  "for example $folder/Debug-sim." \
  "" \
  "Write the path in full in the command, not as a shell variable such as \$D." \
  "This hook reads the command text and cannot see what a variable holds." \
  "" \
  "Get the exact path: run $repo/bin/cc-dd-path <configuration>" \
  "in the folder of the app you build." \
  "Never put a build folder in the session scratchpad or in /tmp." \
  "~/.claude/notes/ios-builds.md has the full rules.")

# While the operator's `ledger root on` lasts, allow the call and log it, as tools/ledger/root.ts does for its gates and
# by its rule: one JSON document whose whole-number sinceEpoch and untilEpoch hold the current second, at most 240 minutes
# apart. jq -s reads every document in the file; `. + 0` compares the numbers as doubles, as JSON.parse reads them. When
# the log cannot be written, the deny stands, so root lets through only what the operator will see.
if jq -se --argjson now "$(date +%s)" '
  def epoch: numbers | . + 0 | select((isinfinite | not) and . == floor);
  length == 1 and (.[0] | objects | (.sinceEpoch | epoch) as $since | (.untilEpoch | epoch) as $until
    | $since <= $now and $now < $until and $until - $since <= 14400)' \
  "$HOME/.claude/ledger-root.json" >/dev/null 2>&1; then
  if { jq -nc --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg cwd "$cwd" --arg reason "$reason" --arg command "$command" \
    '{at: $at, tool: "Bash", cwd: $cwd, reason: $reason, command: $command}' >>"$HOME/.claude/ledger-root.log"; } 2>/dev/null; then
    exit 0
  fi
  reason=$(printf '%s\n' "Ledger root is on, but the root log could not be written, so this call is denied." "$reason")
fi

printf '%s' "$reason" | jq -Rs '{
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: .
  }
}'
