#!/bin/bash
# PermissionDenied: lets the model retry when the denial landed on a read-only
# call. A denial of anything that can write stands.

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

command=$(printf '%s' "$input" | jq -r '.tool_input.command // ""')
if [ -z "$command" ]; then
  exit 0
fi

# Read the command as bash quotes it, and fail closed: anything this does not
# understand is not retried. Each segment is one command between ;, |, & and
# newlines outside quotes. `plain` holds its words as bash passes them, quotes
# removed and a quoted blank as _, so a quoted word stays one word; `bare` holds
# the same text with quoted and escaped characters as Q, so a glob in it is one
# bash expands. A redirect, a command or process substitution, an expansion ($
# outside single quotes), a comment or an unclosed quote ends the check.
set -f
plains=() bares=() plain='' bare=''
i=0 n=${#command}
while [ "$i" -lt "$n" ]; do
  c=${command:i:1}
  i=$((i + 1))
  case "$c" in
    "'")
      rest=${command:i}
      case "$rest" in *"'"*) ;; *) exit 0 ;; esac
      span=${rest%%"'"*}
      i=$((i + ${#span} + 1))
      plain="$plain${span//[$' \t\n']/_}" bare="${bare}Q"
      ;;
    '"')
      rest=${command:i}
      case "$rest" in *'"'*) ;; *) exit 0 ;; esac
      span=${rest%%'"'*}
      case "$span" in *'$'*|*'`'*|*'\'*) exit 0 ;; esac
      i=$((i + ${#span} + 1))
      plain="$plain${span//[$' \t\n']/_}" bare="${bare}Q"
      ;;
    '\')
      [ "$i" -lt "$n" ] || exit 0
      c=${command:i:1}
      i=$((i + 1))
      # A backslash-newline joins two lines.
      if [ "$c" != $'\n' ]; then
        plain="$plain${c//[$' \t']/_}" bare="${bare}Q"
      fi
      ;;
    ';'|'|'|'&'|$'\n')
      plains+=("$plain") bares+=("$bare") plain='' bare=''
      ;;
    '>'|'<'|'`'|'$') exit 0 ;;
    '#')
      # A # that starts a word starts a comment, and a quote in it is not one.
      case "$bare" in ''|*[[:blank:]]) exit 0 ;; esac
      plain="$plain$c" bare="$bare$c"
      ;;
    *) plain="$plain$c" bare="$bare$c" ;;
  esac
done
plains+=("$plain") bares+=("$bare")

for index in "${!plains[@]}"; do
  set -- ${plains[$index]}
  verb="${1:-}"
  if [ -z "$verb" ]; then
    continue
  fi
  shift
  # Bash expands a glob or a brace into words: for a verb with options that
  # write or run, those could be such options.
  case "$verb" in
    sort|uniq|rg|find|sed|git|file)
      case "${bares[$index]}" in *'*'*|*'?'*|*'['*|*'{'*) exit 0 ;; esac
      ;;
  esac
  case "$verb" in
    grep|cat|head|tail|ls|wc|jq|cut|tr|stat|pwd|echo|du|df|nl|column|basename|dirname) ;;
    sort)
      for arg; do
        case "$arg" in -o*|-T*|--o*|--t*|--c*|-[!-]*[oT]*) exit 0 ;; esac
      done
      ;;
    uniq)
      # A second file operand is the output.
      operands=0
      for arg; do
        # After --, a word with a leading - is an operand too: refuse it.
        case "$arg" in --) exit 0 ;; -?*) ;; *) operands=$((operands + 1)) ;; esac
      done
      [ "$operands" -le 1 ] || exit 0
      ;;
    rg)
      for arg; do
        case "$arg" in --pre*|--hostname*) exit 0 ;; esac
      done
      ;;
    find)
      for arg; do
        case "$arg" in -delete|-exec*|-ok*|-fls|-fprint*) exit 0 ;; esac
      done
      ;;
    file)
      for arg; do
        case "$arg" in -C|--c*|-[!-]*C*) exit 0 ;; esac
      done
      ;;
    sed)
      # Only -n with line-number print scripts: a script can also write (w, W)
      # or run a command (e). GNU sed reads options after files too.
      quiet='' script=''
      for arg; do
        case "$arg" in
          -*)
            case "${arg#-}" in ''|*[!nErsu]*) exit 0 ;; esac
            case "$arg" in *n*) quiet=1 ;; esac
            ;;
          *)
            if [ -z "$script" ]; then
              case "$arg" in *[!0-9\$,\;p]*) exit 0 ;; esac
              script=$arg
            fi
            ;;
        esac
      done
      [ -n "$quiet" ] && [ -n "$script" ] || exit 0
      ;;
    git)
      case "${1:-}" in
        log|status|diff|show|rev-parse|ls-files|blame|describe) ;;
        worktree)
          case "${2:-}" in
            list) ;;
            *) exit 0 ;;
          esac
          ;;
        *) exit 0 ;;
      esac
      # --ext-diff and --textconv run programs the git config names.
      for arg; do
        case "$arg" in --ou*|--ex*|--te*) exit 0 ;; esac
      done
      ;;
    *) exit 0 ;;
  esac
done

retry
