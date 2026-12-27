# Sourced by bin/ledger, in bash, for `ledger hook pre-tool-use` and `ledger hook prompt-submit`, before Node starts.
# @ref LLP 0000#hooks — why most calls end here, and the rule each test below must keep.
#
# It ends the hook with exit 0 and no output only when it can prove that tools/ledger/hooks.ts would answer nothing.
# Everything else, and anything it cannot read, goes to Node with the same input. It never denies.
#
# The rule: each test looks for MORE than the gate it stands for. The gates remove quotes and backslashes from a word,
# never add a letter to it, so a word a gate can match is still in the command once every quote and backslash is gone.
# When a gate in hooks.ts learns a new command, name or path, add it here; tests/hook-precheck.test.ts compares the two.

newline=$'\n'
# Off but for the one glob below, as word splitting would expand the * of a command too.
set -f

# Sets `value` to the text of the one "$1" key in the input. Fails when the key is missing, is there twice, or its value
# is no string without escapes. \u is refused before, so no key can hide behind an escape. Should the key stand elsewhere
# than hooks.ts reads it, hooks.ts reads an empty text instead, so callers must be right for an empty text too.
value_of() {
  one_key "$1" || return 1
  local pattern="\"$1\":\"([^\"\\\\]*)\""
  [[ $input =~ $pattern ]] || return 1
  value=${BASH_REMATCH[1]}
}
one_key() {
  case $input in
    *"\"$1\""*"\"$1\""*) return 1 ;;
    *"\"$1\":\""*) return 0 ;;
  esac
  return 1
}

# An absolute path in plain ASCII, written as the disk has it: with no symbolic link in it, hooks.ts has one name for it.
plain_path() {
  local at=$1
  case $1 in
    *[!\ -~]* | *//* | */./* | */../* | */. | */.. | */) return 1 ;;
    /*) ;;
    *) return 1 ;;
  esac
  while [ -n "$at" ]; do
    [ ! -L "$at" ] || return 1
    at=${at%/*}
  done
}

# Whether a write to the path "$1" cannot reach the ledger store or the root files, which are all ~/.claude/ledger*.
outside_store() {
  plain_path "$1" || return 1
  case $1/ in "$HOME/.claude/"*) return 1 ;; esac
}
folder_outside_store() { [ -d "$1" ] && outside_store "$1"; }

# The store is where its names say: no part of it is a symbolic link to another place.
store_in_place() {
  local entry
  [ -d "$HOME/.claude" ] && plain_path "$HOME/.claude" || return 1
  set +f
  for entry in "$HOME"/.claude/ledger*; do
    [ ! -L "$entry" ] || return 1
  done
  set -f
}

# hooks.ts resolves against the input's cwd, or against its own folder when that is empty.
session_folder_outside_store() {
  value_of cwd && folder_outside_store "$value" && folder_outside_store "$(pwd -P)"
}

harmless_file_call() {
  value_of file_path || return 1
  local file=$value
  case $file in */.claude/ledger*) return 1 ;; esac
  [ -d "${file%/*}" ] && outside_store "$file" && store_in_place && session_folder_outside_store
}

# Sets `bare` to "$1" as no quote, backslash or line continuation splits a word of it. Word splitting takes the quotes
# out, as replacing many of them with ${.../} takes bash 3.2 seconds.
strip_quoting() {
  local IFS=$'\'"\\' parts
  bare=${1//\\$newline/}
  bare=${bare//\$\'/}
  bare=${bare//\$\"/}
  parts=($bare)
  IFS=
  bare="${parts[*]}"
}

# Sets `command` to the JSON string whose text "$1" starts with, right after its opening quote. The input has no \u, so
# \", \\, \n and \t are the escapes a command has; it fails for any other, and for a string that does not end.
decode_command() {
  local IFS='\' part parts plain=yes
  parts=($1)
  command=
  for part in "${parts[@]}"; do
    if [ -z "$plain" ]; then
      case $part in
        # Two backslashes in a row: what follows is plain text again.
        '') command+='\'; plain=yes; continue ;;
        '"'*) command+='"' ;;
        n*) command+=$newline ;;
        t*) command+=$'\t' ;;
        *) return 1 ;;
      esac
      part=${part#?}
    fi
    plain=
    command+=${part%%\"*}
    case $part in *\"*) return 0 ;; esac
  done
  return 1
}

# Whether `bare` holds one of the words "$1" where hooks.ts could read it as a command.
names_command() {
  local pattern="(^|[^A-Za-z0-9_.-])($1)([^A-Za-z0-9_.-]|\$)"
  [[ $bare =~ $pattern ]]
}

harmless_command() {
  # The tests below take longer than Node does for a very long command.
  one_key command && [ "${#input}" -le 8192 ] || return 1
  local command bare rest pattern redirects=0
  decode_command "${input#*'"command":"'}" || return 1

  # $'...' can spell any letter with a backslash. An escaped backslash before a line break is no line continuation.
  case $command in
    *"\$'"*\\* | *\\*"\$'"* | *\\\\"$newline"*) return 1 ;;
    # A backslash at the end of a comment or of a quoted here-document delimiter joins no line, but strip_quoting joins it.
    *'#'*\\"$newline"* | *'<<'*\\"$newline"*) return 1 ;;
  esac
  strip_quoting "$command"

  # The root check: `ledger root on` and the root files, also in code of an interpreter.
  case $bare in *ledger*root* | *root*ledger*) return 1 ;; esac
  # A script handed on as text.
  names_command 'eval' && return 1
  if names_command '(ba|z|da|k)?sh'; then
    pattern='-[A-Za-z]*c'
    [[ $bare =~ $pattern ]] && return 1
  fi
  # Each command that writes, removes or links a file, wherever it stands.
  names_command 'tee|cp|mv|rm|rmdir|touch|truncate|ln|mkdir|sqlite3|install|rsync|dd' && return 1
  case $bare in *'worktree remove'* | *'rm -rf'* | *'rm -fr'*) return 1 ;; esac
  if names_command 'sed'; then
    pattern='-(-in-place|[A-Za-z]*i)'
    [[ $bare =~ $pattern ]] && return 1
  fi
  # A redirect, but for one to /dev/null or to a file descriptor. The X keeps what stood around it apart. The line break
  # gives each match a last character that ends its word: without it, the text of a match at the end could stand before
  # too, as the start of a longer word, and that one would be replaced.
  rest=$command$newline
  pattern='>(>? ?/dev/null|&[0-9])[[:space:];&|)]'
  while [[ $rest =~ $pattern ]]; do
    [ $((redirects += 1)) -le 20 ] || return 1
    rest=${rest/"${BASH_REMATCH[0]}"/X}
  done
  case $rest in *'>'*) return 1 ;; esac

  names_command 'git' || return 0
  harmless_git
}

# A git command writes to the folder it runs in, so none of the folders this one can run in may lie in the store: the
# session's, that of a cd that starts the command, and those of -C.
harmless_git() {
  local match all named=0 plain='[A-Za-z0-9_./@+-]*'
  case $bare in *--git-dir* | *--work-tree* | *--output*) return 1 ;; esac
  names_command 'archive|clone' && return 1
  # Braces can expand to an option.
  case $command in *'{'*,*'}'*) return 1 ;; esac
  store_in_place && session_folder_outside_store || return 1

  rest=$command
  all=$bare
  pattern="^[ ]*cd[ ]+([A-Za-z0-9_./]$plain)[ ]*(&&|;|$newline)"
  if [[ $command =~ $pattern ]]; then
    match=${BASH_REMATCH[1]}
    rest=${command:${#BASH_REMATCH[0]}}
    match=${match%/}
    case $match in
      /*) folder_outside_store "$match" || return 1 ;;
      *) folder_outside_store "$value/$match" && folder_outside_store "$(pwd -P)/$match" || return 1 ;;
    esac
  fi
  strip_quoting "$rest"
  names_command 'cd' && return 1

  # With the line break at the end for the reason the redirects have it.
  pattern="-C[ ]+(/$plain)[[:space:];&|)]"
  rest=$command$newline
  while [[ $rest =~ $pattern ]]; do
    named=$((named + 1))
    match=${BASH_REMATCH[0]}
    folder_outside_store "${BASH_REMATCH[1]}" || return 1
    rest=${rest#*"$match"}
  done
  # As many as there are in all, so that none is quoted, relative or built from a variable.
  while [ "$all" != "${all#*-C}" ]; do
    named=$((named - 1))
    all=${all#*-C}
  done
  [ "$named" -eq 0 ]
}

# hooks.ts titles the session for a prompt of `go <slug>`, and adds a line when the disk is low.
harmless_prompt() {
  local pattern='"prompt":"[]!#-[^-fh-~]' sizes
  one_key prompt && [[ $input =~ $pattern ]] || return 1
  [ -z "$LEDGER_DISK_WARN_GB" ] && value_of cwd || return 1
  case $value in /*) ;; *) return 1 ;; esac
  sizes=$(/bin/df -kP "$value" 2>/dev/null) || return 1
  pattern=' ([0-9]+) +[0-9]+ +([0-9]+) +[0-9]+% '
  # hooks.ts warns below 10% free. Up to 11% it decides, so that no rounding here can.
  [[ $sizes =~ $pattern ]] && [ $((BASH_REMATCH[2] * 100)) -gt $((BASH_REMATCH[1] * 11)) ]
}

harmless_call() {
  # Bytes, not characters: a class such as [A-Z] then means what it says.
  local LC_ALL=C value
  case $input in '{'*'}') ;; *) return 1 ;; esac
  # \u can spell any key or letter, and the bytes of U+E000 and up are marks that hooks.ts uses itself.
  case $input in *[[:cntrl:]]* | *'\u'* | *$'\xee'*) return 1 ;; esac
  case $HOME in /*) ;; *) return 1 ;; esac
  if [ "$1" = prompt-submit ]; then
    harmless_prompt
    return
  fi
  value_of tool_name || return 1
  case $value in
    Bash) harmless_command ;;
    Write | Edit | MultiEdit) harmless_file_call ;;
    *) return 1 ;;
  esac
}

# Sets `input` to all of stdin. A nonblocking stdin ends cat with an error until the writer has written more, so an error
# is no end of input: half an input must not be taken for a harmless whole one. Fails with nothing read.
read_input() {
  local part code tries
  # With stdin closed, the pipe of $(...) takes its place: cat would hold both ends and wait for its own output forever.
  { : 3<&0; } 2>/dev/null || return 1
  for ((tries = 0; tries < 500; tries++)); do
    part=$(/bin/cat 2>/dev/null)
    code=$?
    input+=$part
    [ "$code" -ne 0 ] || return 0
    [ "$code" -lt 126 ] || return 1
    whole=
    /bin/sleep 0.01
  done
}

input=
whole=yes
# Without its dependencies the hook checks nothing, and bin/ledger says so on each call. `self` is bin/ledger itself.
[ -f "${self%/*}/../node_modules/.package-lock.json" ] || exec /usr/bin/env node "$0" "$@"
read_input || exec /usr/bin/env node "$0" "$@"
[ -n "$whole" ] && harmless_call "$2" && exit 0
exec /usr/bin/env node "$0" "$@" < <(printf '%s' "$input")
