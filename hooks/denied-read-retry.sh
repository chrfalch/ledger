#!/bin/bash
# PermissionDenied: lets the model retry when the denial landed on a read-only
# call. A denial of anything that can write stands. The Bash check fails
# closed: a command it cannot prove read-only is not retried.

input=$(cat)
tool=$(printf '%s' "$input" | jq -r '.tool_name // ""')

retry() {
  printf '%s' '{"hookSpecificOutput":{"hookEventName":"PermissionDenied","retry":true}}'
  exit 0
}

case "$tool" in
  Read|Grep|Glob|NotebookRead) retry ;;
  Bash) ;;
  *) exit 0 ;;
esac

# Each quoted span becomes its text with every character that is not plainly
# literal turned into _, glued to its neighbours as the shell glues it: '-o'
# reads as -o, and a quoted pipe or semicolon is no longer syntax. A double
# quoted span with $, ` or \ in it, and $'...' or $"...", become `, which the
# check below refuses. The scan goes left to right, so a quote inside the other
# kind of quote is text.
bare=$(printf '%s' "$input" | jq -r '
  def literal: gsub("[^A-Za-z0-9_.,/:=+@%^~-]"; "_");
  (.tool_input.command // "")
  | gsub("(?<s>\\$?'"'"'[^'"'"']*'"'"')|(?<d>\\$?\"[^\"]*\")";
      if .s != null then
        (if (.s | startswith("$")) then "`" else (.s[1:-1] | literal) end)
      elif (.d | startswith("$")) or (.d | test("[$`\\\\]")) then "`"
      else (.d[1:-1] | literal) end)')
if [ -z "$bare" ]; then
  exit 0
fi

# Outside quotes: no expansion or substitution of any kind, no escapes, no
# unmatched quote, no redirect out or read-write open, no subshell or group,
# and no & other than &&.
case "$bare" in
  *'$'*|*'`'*|*'\'*|*"'"*|*'"'*|*'>'*|*'<>'*|*'('*|*')'*) exit 0 ;;
esac
case "${bare//&&/}" in
  *'&'*) exit 0 ;;
esac

segments=$(printf '%s' "$bare" | sed -E 's/(\|\||&&|;|\|)/\n/g')

# A glob or a brace can expand to a file name that reads as an option, or to a
# second operand.
unexpanded() {
  local arg
  for arg in "$@"; do
    case "$arg" in
      *'*'*|*'?'*|*'['*|*'{'*|*'}'*) return 1 ;;
    esac
  done
  return 0
}

# sed reads only with -n (and -E or -r) and one script that prints by line
# number or by /regex/: no w, e, i or s command can write or run anything.
sed_reads() {
  local arg script=""
  local quiet=no
  for arg in "$@"; do
    case "$arg" in
      -) ;;
      -*)
        case "$arg" in
          -*[!nEr]*) return 1 ;;
        esac
        case "$arg" in
          *n*) quiet=yes ;;
        esac
        ;;
      *)
        if [ -z "$script" ]; then
          script=$arg
        fi
        ;;
    esac
  done
  [ "$quiet" = yes ] || return 1
  printf '%s' "$script" | grep -Eq '^(([0-9]+|_)(,([0-9]+|_))?|/[^/]*/)p$'
}

set -f
while IFS= read -r seg; do
  set -- $seg
  verb="${1:-}"
  if [ -z "$verb" ]; then
    continue
  fi
  shift
  case "$verb" in
    grep|cat|head|tail|ls|wc|jq|cut|tr|stat|basename|dirname|pwd|echo|du|df|nl|column) ;;
    rg)
      unexpanded "$@" || exit 0
      for arg in "$@"; do
        case "$arg" in
          --pre*|--hostname-bin*) exit 0 ;;
        esac
      done
      ;;
    sort)
      unexpanded "$@" || exit 0
      for arg in "$@"; do
        case "$arg" in
          --o*|--c*|--t*) exit 0 ;;
          --*) ;;
          -*o*|-*T*) exit 0 ;;
        esac
      done
      ;;
    uniq)
      unexpanded "$@" || exit 0
      operands=0
      for arg in "$@"; do
        case "$arg" in
          -?*) ;;
          *) operands=$((operands + 1)) ;;
        esac
      done
      [ "$operands" -le 1 ] || exit 0
      ;;
    file)
      unexpanded "$@" || exit 0
      for arg in "$@"; do
        case "$arg" in
          --c*) exit 0 ;;
          --*) ;;
          -*C*) exit 0 ;;
        esac
      done
      ;;
    find)
      unexpanded "$@" || exit 0
      for arg in "$@"; do
        case "$arg" in
          -delete|-exec*|-ok*|-fls|-fprint*) exit 0 ;;
        esac
      done
      ;;
    sed)
      unexpanded "$@" || exit 0
      sed_reads "$@" || exit 0
      ;;
    git)
      unexpanded "$@" || exit 0
      case "${1:-}" in
        log|status|diff|show|rev-parse|ls-files|blame|describe) ;;
        worktree)
          [ "${2:-}" = list ] || exit 0
          ;;
        *) exit 0 ;;
      esac
      for arg in "$@"; do
        case "$arg" in
          --ou*|--ext*) exit 0 ;;
        esac
      done
      ;;
    *) exit 0 ;;
  esac
done <<EOF
$segments
EOF

retry
