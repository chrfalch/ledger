#!/bin/bash
# PreToolUse gate on Bash and T3 Code's GitHub tools. In ~/work/expo and ~/work/react, git and gh act as chrfalch
# (see ~/bin/gh and ~/.config/git/chrfalch.gitconfig). Anything they post there is posted
# in the operator's own name and cannot be taken back, so:
#   - merging as chrfalch is denied; the operator merges in the browser;
#   - a push of one feature branch, or `gh pr create --draft`, runs without asking when it
#     is the whole command; chained with anything else, it is denied with a hint, and so is
#     a draft PR in any form but the plain one;
#   - every other push, PR, review, comment or API write asks the operator first;
#   - reading runs: a gh api call that only reads, --help, and a grep for the name of a command;
#   - posting to expo/ or react/ repos as chrfalch-bot from elsewhere is denied.
# Three of the things that ask are remembered once the operator approves them, until the chat ends:
# force pushes of one feature branch, edits of one PR and marking one PR ready. Text that is new each
# time, such as a comment or a review, always asks. A hook cannot see whether the operator chose
# "once" or "for this session", so both count. The same script runs after the tool to note what ran.
# With --everywhere, for a Mac where git and gh always act as chrfalch, every folder counts as
# one of those two and more of gh's writes ask. Without the flag, the blocks marked everywhere do
# nothing. T3 Code's own PR and issue tools never pass through Bash, so they need a matcher of their
# own in settings.json; the same rules hold for them.
# Grammars anchored to the whole command text recognise the two commands. Nothing is split
# or unquoted first: any gap between this gate's reading of the quotes and the shell's would
# let a second command run unseen.
everywhere=false
[ "${1:-}" = --everywhere ] && everywhere=true

# The system's own tools come first: a version manager's shim for jq fails in a folder whose config
# it does not trust. Git stays the caller's, since its settings decide where a push goes.
caller_path=$PATH
PATH=/usr/bin:/bin:$PATH
git() { /usr/bin/env PATH="$caller_path" git "$@"; }

# Without a working jq or grep nothing below can be trusted, and no output would let the command
# run. This answer needs neither.
unreadable() {
  printf '%s\n' '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask", "permissionDecisionReason": "The GitHub gate could not read this command, so it cannot tell whether it posts to GitHub. Approve only if it does not merge or post anything you have not checked."}}'
  exit 0
}

# This runs before every Bash call, and each process costs milliseconds, so the shell reads the input
# itself and one jq reads the three fields the decisions need. read stops at the end of the input with
# status 1, or at a NUL byte with status 0: what follows a NUL would go unread, so that input asks.
IFS= read -r -d '' input && unreadable
[ -n "$input" ] || unreadable

# One folder for each chat: pending-<tool call> holds what a prompt would cover, and approved the
# ones that ran, which they only do once the operator has said yes.
approvals="$HOME/.claude/chrfalch-approvals"
IFS=$'\t' read -r event session call <<<"$(printf '%s' "$input" | jq -r '[.hook_event_name, .session_id, .tool_use_id] | map(strings // "-" | if test("\\A[A-Za-z0-9_-]+\\z") then . else "-" end) | @tsv' 2>/dev/null)"
if [ "$event" = PostToolUse ]; then
  pending="$approvals/$session/pending-$call"
  [ "$session" != - ] && [ "$call" != - ] && [ -f "$pending" ] &&
    umask 077 && cat "$pending" >>"$approvals/$session/approved" && rm -f "$pending"
  exit 0
fi

# The tool name and folder come first, one line each, so neither may hold a line break. The command
# takes the rest. $( ) takes its trailing newlines, as it did when the command had a jq of its own; the
# leading dot keeps the line of a command that is empty or all newlines.
fields=$(printf '%s' "$input" | jq -er '
  def line: if type == "string" then . else tojson end | if test("\n") then error("line break") else . end;
  (.tool_name // "" | line), (.cwd // "" | line), ("." + (.tool_input | .command // "" | if type == "string" then . else tojson end))') ||
  unreadable
tool=${fields%%$'\n'*}
fields=${fields#*$'\n'}
cwd=${fields%%$'\n'*}
command=${fields#*$'\n'}
command=${command#.}
printf 'x' | grep -qE 'x' || unreadable

decide() {
  jq -n --arg d "$1" --arg r "$2" \
    '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: $d, permissionDecisionReason: $r}}' || unreadable
  exit 0
}

ask="This posts to GitHub as chrfalch (the operator's own account). Approve only if the text and target are right."
# ask_once <key> <what>: asks, unless the operator already approved the same key in this chat. When
# the answer cannot be kept, it asks every time. It answers allow rather than nothing, since Claude
# Code would otherwise ask by itself in a chat without full access.
ask_once() {
  local folder="$approvals/$session"
  if [ "$session" = - ] || [ "$call" = - ]; then decide ask "$ask"; fi
  case $1 in *$'\n'*) decide ask "$ask" ;; esac
  grep -qxF -- "$1" "$folder/approved" 2>/dev/null && decide allow "The operator approved this earlier in the chat."
  if (umask 077 && mkdir -p "$folder" && printf '%s\n' "$1" >"$folder/pending-$call") 2>/dev/null; then
    find "$approvals" -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf {} + 2>/dev/null
    decide ask "$ask Approving also covers $2 for the rest of this chat."
  fi
  decide ask "$ask"
}

no_merge="Merging as chrfalch is not allowed from this machine. Give the operator the PR link to merge in the browser."
bot_target="This would post as chrfalch-bot to a repo where the bot has no rights. Run it from ~/work/expo or ~/work/react so it posts as chrfalch, after the operator approves."

# Resolved, so that a work folder reached through a symlink still counts. Only on first use, since
# most commands leave before any folder matters.
work_roots=()
roots_read=false
read_work_roots() {
  local folder root
  roots_read=true
  for folder in expo react; do
    root=$(cd -P "$HOME/work/$folder" 2>/dev/null && pwd -P) && work_roots+=("$root")
  done
}

under_work() {
  local real root
  $roots_read || read_work_roots
  real=$(cd -P "$1" 2>/dev/null && pwd -P) || return 1
  for root in "${work_roots[@]}"; do
    case $real/ in "$root"/*) return 0 ;; esac
  done
  return 1
}

# ask_pr <edit|ready> <repo> <number>
ask_pr() {
  case $1 in
    edit) ask_once "edit $2#$3" "more edits of the title, text, base, labels or milestone of PR #$3" ;;
    ready) ask_once "ready $2#$3" "marking PR #$3 ready again" ;;
  esac
}

# T3 Code's PR and issue tools, by name. T3 runs gh itself, in the folder of the thread or of its
# project, so they act as chrfalch where gh does. A draft PR without labels runs, like a plain draft
# from gh.

# t3_as_chrfalch: whether the tool acts as chrfalch. The session may have moved to another folder, a
# worktree elsewhere belongs to a project here, and another project or machine has its own account.
t3_as_chrfalch() {
  local dir common machine
  $everywhere && return 0
  for dir in "$cwd" "${CLAUDE_PROJECT_DIR:-$cwd}"; do
    under_work "$dir" && return 0
    common=$(cd -P "$dir" 2>/dev/null && cd -P "$(git rev-parse --git-common-dir 2>/dev/null || echo .)" 2>/dev/null && pwd -P)
    [ -n "$common" ] && under_work "$common" && return 0
  done
  machine=$(cat "$HOME/.t3/userdata/environment-id" 2>/dev/null)
  printf '%s' "$input" | jq -e --arg here "$machine" \
    '.tool_input | (.projectId // "") != "" or ((.environmentId // $here) != $here)' >/dev/null
}

case $tool in
  mcp__t3-code__*)
    if t3_as_chrfalch; then
      case $tool in
        *__pull_request_merge) decide deny "$no_merge" ;;
        *__pull_request_create)
          printf '%s' "$input" | jq -e '.tool_input | .draft == true and (has("labels") | not)' >/dev/null && exit 0
          ;;
        *__pull_request_update)
          # Without a repository, T3 takes the one of this chat's project, which stays the same.
          IFS=$'\t' read -r kind repo number <<<"$(printf '%s' "$input" | jq -r '.tool_input
            | (keys - ["number", "repository", "environmentId"]) as $changes
            | (.repository // "project of this chat, machine \(.environmentId // "this")") as $repo
            | select((.number | type) == "number")
            | select(.repository == null or (.repository | test("\\A[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\\z")))
            | (if $changes == ["ready"] and .ready == true then "ready"
               elif ($changes | length) > 0 and ($changes - ["title", "body", "addLabels", "removeLabels"]) == [] then "edit"
               else empty end)
            as $kind
            | [$kind, ($repo | ascii_downcase), (.number | tostring)] | @tsv' 2>/dev/null)"
          [ -n "$kind" ] && ask_pr "$kind" "$repo" "$number"
          ;;
      esac
      decide ask "$ask"
    fi
    printf '%s' "$input" | jq -e '.tool_input | [.repository, .url, .key, .scope] | map(strings)
      | any(test("(^|github\\.com[/:])(expo|react|facebook)/"; "i"))' >/dev/null && decide deny "$bot_target"
    exit 0
    ;;
esac

# git's global options can come before push. Only those that take a value as the next word may
# skip a word, so `git commit -m "push fix"` never reads as a push.
value="(\"[^\"]*\"|'[^']*'|[^ \"'])+"
git_option="-[cC] +$value|--(git-dir|work-tree|namespace|config-env|attr-source)( +|=)$value|--[a-z-]+(=$value)?|-[A-Za-z]"
# gh takes -R and other flags between the group and the verb too.
flags="( +(-R|--repo)( +|=)$value| +-[^ ]+)*"
merge="gh +pr$flags +merge|gh +api .*/merge([^a-z]|\$)"
post="git( +($git_option))* +push|gh +pr$flags +(create|comment|review|edit|close|reopen|ready)|gh +issue$flags +(create|comment|edit|close|reopen)|gh +api .*(-X *|--method[ =]*)[\"']?(POST|PATCH|PUT|DELETE)|gh +api .*(^| )(-f|-F|--field|--raw-field|--input)( |=)"

if $everywhere; then
  api_merge='/merge([^a-z]|$)|mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest'
  merge="gh +pr$flags +merge|gh +api .*($api_merge)"
  verbs="gh +pr$flags +(create|comment|review|edit|close|reopen|ready|lock|unlock|revert|update-branch)"
  verbs="$verbs|gh +issue$flags +(create|comment|edit|close|reopen|delete|transfer|lock|unlock|pin|unpin|develop)"
  verbs="$verbs|gh +release$flags +(create|edit|delete|delete-asset|upload)"
  verbs="$verbs|gh +repo$flags +(create|delete|edit|rename|archive|unarchive|fork|sync|deploy-key)"
  verbs="$verbs|gh +(workflow|run)$flags +(run|enable|disable|rerun|cancel|delete)"
  verbs="$verbs|gh +(gist|label|secret|variable)$flags +(create|edit|delete|rename|set|remove|clone)"
  verbs="$verbs|gh +api .*mutation"
  post="$post|$verbs"
fi

# The shell joins a line that ends in \ with the next one and splits words at tabs as at spaces, and a
# quoted value can span lines. The path, merge and bot checks read the text that way, as one line; the
# grammars below read it as written.
flat=${command//$'\\\n'/}
flat=${flat//$'\t'/ }
flat=${flat//$'\n'/ }
printf '%s' "$flat" | grep -qE "$merge|$post" || exit 0

# What only reads GitHub is taken out of the text, and the checks above run again on the rest:
#   - gh api with GET, or a GraphQL text that starts as a query. Without operationName, GitHub refuses
#     a text with more than one operation, so nothing later in it can write;
#   - gh <command> --help;
#   - the quoted pattern of a grep, unless something in the command could run what grep prints.
# The text is read from its start, one quoted string or comment at a time, so that none of these can
# begin inside one quote and end in another and hide a command between them. Where that reading could
# go wrong ("odd" below: here-documents, a substitution inside quotes, a quote in a comment), nothing
# is taken out.
reads='
  def quotes: "\"(?>(?:[^\"$`\\\\]|\\\\[\\s\\S]|\\$(?![({])|\\$\\{\\w+\\})*)\"|\u0027[^\u0027]*\u0027";
  def word: "(?>(?:[A-Za-z0-9._/:@=,%+~?*-]|\\{\\w+\\}|\\$\\w+|\\$\\{\\w+\\}|" + quotes + ")+)";
  def redirect: "[0-9&]?>>?(?:&[0-9]| *" + word + ")";
  def unquoted: gsub("\"(?<a>(?:[^\"\\\\]|\\\\[\\s\\S])*)\"|\u0027(?<b>[^\u0027]*)\u0027"; .a // .b);
  def fields: "-f", "--raw-field", "-F", "--field";
  def api_args: if length == 0 then empty
    elif .[0] | test("\\A--(?:method|header|field|raw-field|jq|template|cache|preview)=") then (.[0] | capture("\\A(?<f>--[a-z-]+)=(?<v>[\\s\\S]*)") | [.f, .v]), (.[1:] | api_args)
    elif .[0] | IN(fields, "-X", "--method", "-H", "--header", "-q", "--jq", "-t", "--template", "--cache", "-p", "--preview") then [.[0], .[1]], (.[2:] | api_args)
    elif .[0] | test("\\A-X.") then ["-X", .[0][2:]], (.[1:] | api_args)
    elif .[0] | IN("--paginate", "--slurp", "-i", "--include", "--silent", "--verbose") then (.[1:] | api_args)
    elif .[0] | startswith("-") then ["unknown", .[0]]
    else ["path", .[0]], (.[1:] | api_args) end;
  # Whether every value the command gives the variable starts as a query, or goes on from itself.
  def holds_query($name; $all):
    ($all | gsub("(?:-f|-F|--field|--raw-field) +[\"\u0027]?\\w+="; "")
      | [match("(?<![\\w$-])" + $name + "(?<more>\\+)?=(?<text>[\"\u0027]?\\s*(?:query\\b|\\{))?(?<self>[\"\u0027]?\\$(?:" + $name + "\\b|\\{" + $name + "\\}))?"; "g")
        | [.captures[] | {key: .name, value: .string}] | from_entries]) as $given
    | any($given[]; .text != null and .more == null) and all($given[]; .text != null or .self != null or .more != null)
      and ($all | test("(?<![\\w$])" + $name + "\\[| -v" + $name + "\\b|\\b(?:eval|source|declare|typeset|local|nameref)\\b|(?:\\b(?:read|for|select|mapfile|readarray|getopts)\\b| -v)[^;\\n|&]*\\b" + $name + "\\b") | not);
  def query_text($all): test("\\A\\s*(?:query\\b|\\{)")
    or ((capture("\\A\\$\\{?(?<name>\\w+)\\}?\\z") | .name) // null | . != null and holds_query(.; $all));
  def only_reads($all):
    (test("\\bgh +[a-z]|\\bgit +[a-z-]|mutation"; "i") | not) and
    ([match(" +(?:(?<out>" + redirect + ")|(?<in>" + word + "))"; "g") | .captures[1].string | strings | unquoted] | [api_args]) as $args
    | ([$args[] | select(.[0] == "path") | .[1]]) as $paths
    | ([$args[] | select(.[0] | IN("-X", "--method")) | .[1]]) as $methods
    | ([$args[] | select(.[0] | IN(fields)) | .[1]]) as $given
    | all($args[]; .[0] != "unknown" and .[1] != null) and ($paths | length) == 1 and ($paths[0] | startswith("$") | not)
      and all($methods[]; . == "GET")
      and all($args[] | select(.[0] | IN("-H", "--header")); .[1] | test("\\A(?:Accept|X-GitHub-Api-Version):"; "i"))
      and all($args[] | select(.[0] | IN("-F", "--field")); .[1] | test("\\A[^=]*=@") | not)
      and if $paths[0] == "graphql" then
          ([$given[] | select(startswith("query=")) | .[6:]]) as $queries
          | ($queries | length) == 1 and $methods == []
            and all($given[]; test("\\A\\w+(?:\\[\\w*\\])*=") and (startswith("operationName") | not)) and ($queries[0] | query_text($all))
        else ($paths[0] | startswith("graphql") | not) and ($given == [] or $methods != []) end;
  def runs_text: test("(?<![.\\w-])(?:ba|z|da|k)?sh(?![\\w.])|\\b(?:xargs|eval|source|parallel|ssh|t?csh)\\b|`|<\\(|(?<!=)\\$\\([^)]*\\b(?:[ef]?grep|rg)\\b");
  def start: "(?:(?<=[\\s|;&(])|\\A)";
  def comment: "(?:(?<=[\\s|;&()<>])|\\A)#";
  def parts: "(?<grep>" + start + "(?:[ef]?grep|rg)(?: +(?!--pre)-[A-Za-z0-9=-]+)* +(?:\"(?:[^\"$`\\\\]|\\\\[^\\n])*\"|\u0027[^\u0027]*\u0027)(?=\\z|[\\s;|&)]))"
    + "|(?<help>" + start + "gh(?: +[a-z]+){1,2} +--help(?= *(?:\\z|[;|&)\\n]|[0-9]?>)))"
    + "|(?<api>" + start + "gh +api(?<args>(?>(?: +(?:" + redirect + "|" + word + "))+))(?= *(?:\\z|[;|&)\\n])))"
    + "|(?<same>" + quotes + "|" + comment + "[^\\n\"\u0027`]*(?=\\n|\\z)|\\\\[\\s\\S]|\\$\\{\\w+\\})"
    + "|(?<odd>[\"\u0027`]|<<|\\$\u0027|\\$\\{|" + comment + "|" + start + "gh +api\\b)";
  gsub("(?<pair>\\\\\\\\)|\\\\\n"; .pair // "") | gsub("\t"; " ")
  | . as $all | runs_text as $runs
  | (if any(match(parts; "g") | .captures[]; .name == "odd" and .string != null) then . else
      gsub(parts;
        if .grep then (if $runs then .grep else "PATTERN" end)
        elif .help then "HELP"
        elif .api then (.args as $args | if $args | only_reads($all) then "READ" else .api end)
        else .same end) end)
  | gsub("\n"; " ")'
# A long command keeps all its text, and with it the stricter answer: a hook that runs out of time
# would let it run.
acts=$flat
[ "${#command}" -gt 8192 ] || acts=$(jq -rn --arg text "$command" "\$text | $reads") || unreadable
printf '%s' "$acts" | grep -qE "$merge|$post" || exit 0

if $everywhere; then
  # A plain merge of one chrfalch/ledger PR asks, so the operator approves each merge in the chat.
  # Only this exact form, with nothing chained before or after it; every other merge is still denied.
  if printf '%s' "$flat" | grep -qE '^ *gh +pr +merge +[0-9]+ +(-R|--repo)[ =]+chrfalch/ledger( +--(merge|squash|rebase|delete-branch)| +--match-head-commit[ =]+[0-9a-f]{7,40})* *$'; then
    decide ask "This merges a chrfalch/ledger pull request as chrfalch. Approve only if this is the PR you meant to merge."
  fi
  # Naming a merge inside quotes, as a search or a commit message does, asks. Running one is denied.
  bare=$(printf '%s' "$acts" | sed -E "s/'[^']*'//g; s/\"[^\"]*\"//g")
  if printf '%s' "$bare" | grep -qE "$merge" ||
    { printf '%s' "$bare" | grep -qE 'gh +api' && printf '%s' "$acts" | grep -qE "gh +api .*($api_merge)"; }; then
    decide deny "$no_merge If this command only mentions a merge in text, write that text with the file tools instead."
  fi
fi

alone="Run \`git push\` or \`gh pr create --draft …\` as a Bash call of its own, with nothing chained before or after it. Then a push of a feature branch and a draft PR run without asking; anything else that posts goes to the operator to approve. If this command is already alone, a ;, &, | or line break outside quotes still reads as a chain: quote it, or pass a PR body with --body-file <file>."
plain_draft="A draft PR runs without asking only in its plain form, with nothing after the flags but an optional 2>&1. Write the PR body to a file inside the repo and pass --body-file <path>, a relative path with no .. in it. Put the title in single quotes, or in double quotes with no \$, \` or \\ inside. Use only these flags or their one-letter forms: --draft, --title, --body, --body-file, --base, --head, --milestone, --project, --repo, --template, --fill, --fill-first, --fill-verbose, --no-maintainer-edit, --dry-run, --editor, --web. To add reviewers, assignees or labels, leave out --draft: the operator is then asked to approve."

# Grammar A, one push: git[ -C <path>] push[ <flag>]...[ <remote>[ <src>[:<dst>]]][ 2>&1].
name='[A-Za-z0-9._/@][A-Za-z0-9._/@-]*'
push_grammar="\\Agit(?: -C (?<path>[A-Za-z0-9._/~-]+))? push(?: (?:-u|--set-upstream|-q|--quiet|-v|--verbose|--progress|--no-progress))*(?: (?<remote>$name)(?: (?<refspec>$name(?::$name)?))?)?(?: 2>&1)?\\z"

# The same push with force. Flags may also follow the remote or the branch.
force_flags='(?: (?:-u|--set-upstream|-q|--quiet|-v|--verbose|--progress|--no-progress|-f|--force|--force-if-includes|--force-with-lease(?:='"$name(?::$name)?"')?))*'
force_grammar="\\Agit(?: -C (?<path>[A-Za-z0-9._/~-]+))? push$force_flags(?: (?<remote>$name)$force_flags(?: \\+?(?<refspec>$name(?::$name)?)$force_flags)?)?(?: 2>&1)?\\z"

# Grammar B, one draft PR: gh pr create, then words that each stand for exactly their text[ 2>&1].
# A body read from a file comes only from inside the repo, never from elsewhere on the machine.
relpath='(?![./-])(?:[A-Za-z0-9_-]|/(?![./])|\.(?!\.))+'
# bash 3.2 finds the end of "$(...)" by counting parens, pairing quotes and joining lines that
# end in \, here-document or not, so a body holding any of ' " ` \ ( ) can end it early or late.
# A line that is just EOF ends it in every shell. Either way, what follows runs as commands.
heredoc='"\$\(cat <<(?:\x27EOF\x27|"EOF")\n(?:(?!EOF\n)[^\x27"`\\()\n]*\n)*EOF\n *\)"'
token='[A-Za-z0-9._/:@=,%+~-]+|"[^"$`\\]*"|\x27[^\x27]*\x27|'"$heredoc"'|"\$\(cat '"$relpath"'\)"'

# The chain check only picks between a deny with a hint and an ask, both safe, so it may be
# rough: it drops quoted and escaped text, then looks for separators.
quoted='"\$\(cat <<[^\n]*\n[\s\S]*?\n *\)"|\x27[^\x27]*\x27|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]'

# Prints "push" and the push's -C path, remote and refspec, or one of "draft", "chained",
# "draft-like" (a lone gh pr create --draft outside Grammar B) and "other". A push with force prints
# "force" and the same three. An edit of one PR prints "edit", its body files, repo and number, and
# marking one ready prints "ready", an empty line and the same two.
# gh's flag parser gives a value flag the next word whatever it looks like, so the words are read
# in pairs the same way. Reviewers, assignees, labels, --recover (its saved state can turn --draft
# off), an upload, --draft= and any flag not listed here keep a command out of Grammar B.
classify='
  def whole($re): test("\\A(?:" + $re + ")\\z");
  # A substitution stays as written, so it matches no flag and no path.
  def literal: if startswith("\"$(") then . elif test("\\A[\"\u0027]") then .[1:-1] else . end;
  def value_flags: "-t", "--title", "-b", "--body", "-F", "--body-file", "-B", "--base", "-H", "--head",
    "-m", "--milestone", "-p", "--project", "-R", "--repo", "-T", "--template";
  def switches: "--dry-run", "-e", "--editor", "-f", "--fill", "--fill-first", "--fill-verbose", "--no-maintainer-edit", "-w", "--web";
  def args: if length == 0 then empty
    elif .[0] | IN(value_flags) then [.[0], .[1]], (.[2:] | args)
    else [.[0]], (.[1:] | args) end;
  def body_file_ok($flag; $value): ($flag | IN("-F", "--body-file") | not) or ($value // "" | whole($relpath));
  def plain:
    if length == 2 then body_file_ok(.[0]; .[1])
    else .[0] | IN("--draft", "-d") or IN(switches) or (test("\\A--[a-z-]+=")
      and (split("=")[0] as $flag | ($flag | IN(value_flags)) and body_file_ok($flag; .[($flag | length) + 1:])))
    end;
  def pr_args: sub(" 2>&1\\z"; "") | [.[12:] | match(" (?:" + $token + ")"; "g") | .string[1:] | literal] | [args];
  def draft_pr:
    (sub(" 2>&1\\z"; "") | whole("gh pr create(?: (?:" + $token + "))*"))
      and (pr_args
        | (map(select(.[0] | IN("--draft", "-d"))) | length) == 1 and all(.[]; plain));
  # Read from the same pairs as above, so a flag value that looks like -F cannot hide the real
  # file. Each path must still be a relpath: anything else would break the one-line list.
  def body_files: .[]
    | (select(length == 2 and (.[0] | IN("-F", "--body-file"))) | .[1]),
      (select(length == 1) | .[0] | select(test("\\A(?:-F|--body-file)=")) | sub("\\A[^=]*="; "")),
      (select(length == 2) | .[1] | strings | (capture("\\A\"\\$\\(cat (?<p>" + $relpath + ")\\)\"\\z") | .p))
    | if type == "string" and whole($relpath) then . else "!" end;
  def chained: test("git\\b.*\\bpush|gh +pr +create") and (gsub($quoted; "") | test("[;|\\n]|(?<![<>])&(?!>)"));
  def draft_like: test("\\Agh +pr +create ")
    and ([gsub($quoted; "Q") | splits(" +")][3:] | [args] | any(.[]; . == ["--draft"] or . == ["-d"]));
  # One gh pr edit or gh pr ready of a PR given by number or link. Reviewers and assignees are told
  # about it, so they stay out, as does any other flag.
  def edit_flags: "-t", "--title", "-b", "--body", "-F", "--body-file", "-B", "--base", "-m", "--milestone", "--add-label", "--remove-label";
  def edit_args: if length == 0 then empty
    elif .[0] | IN(edit_flags, "-R", "--repo") then [.[0], .[1]], (.[2:] | edit_args)
    else [.[0]], (.[1:] | edit_args) end;
  def slug: "[A-Za-z0-9._-]+/[A-Za-z0-9._-]+";
  def change_pr:
    sub(" 2>&1\\z"; "")
    | select(whole("gh pr (?:edit|ready)(?: (?:" + $token + "))+"))
    | (if startswith("gh pr edit ") then "edit" else "ready" end) as $kind
    | [.[(if $kind == "edit" then 10 else 11 end):] | match(" (?:" + $token + ")"; "g") | .string[1:] | literal]
    | [edit_args]
    | map(select(length == 1 and (.[0] | whole("[0-9]+|https://github\\.com/" + slug + "/pull/[0-9]+")))) as $prs
    | map(select(.[0] | IN("-R", "--repo"))) as $repos
    | (. - $prs - $repos) as $changes
    | select(($prs | length) == 1 and ($repos | length) <= 1 and all($repos[]; .[1] // "" | whole(slug)))
    | select(if $kind == "ready" then $changes == [] else ($changes | length) > 0 and all($changes[];
        if length == 2 then .[1] != null
        else .[0] | test("\\A--[a-z-]+=") and (split("=")[0] | IN(edit_flags) or . == "--remove-milestone") or . == "--remove-milestone" end) end)
    | $prs[0][0] as $pr
    | $kind, ([$changes | body_files] | join(" ")),
      (if $pr | startswith("https") then $pr | split("/")[3:5] | join("/") else $repos[0][1] // "" end),
      ($pr | split("/") | last);
  $text
  | if test($push) then "push", (capture($push) | .path // "", .remote // "", .refspec // "")
    elif draft_pr then "draft", ([pr_args | body_files] | join(" "))
    elif test($force) then "force", (capture($force) | .path // "", .remote // "", .refspec // "")
    elif [change_pr] != [] then change_pr
    elif chained then "chained"
    elif draft_like then "draft-like"
    else "other" end'

# push_dir <path>: the folder that `git -C <path>` runs in. A leading ~ is expanded as the
# shell does; any other ~ form fails rather than guess. The ./ keeps cd from reading CDPATH
# or taking - as the previous folder.
push_dir() {
  local path=${1:-.}
  case $path in "~") path=$HOME ;; "~/"*) path=$HOME/${path#"~/"} ;; "~"*) return 1 ;; /*) ;; *) path=./$path ;; esac
  (cd -P "$cwd" 2>/dev/null && cd -P "$path" 2>/dev/null && pwd -P)
}

# inside_repo <dir> <file>: whether gh, run in <dir>, reads <file> from inside its repo. The path
# itself stays in the repo, but a link in it can lead anywhere on the machine. A folder that does
# not exist makes gh fail before it posts.
inside_repo() {
  local top folder real
  top=$(cd -P "$(git -C "$1" rev-parse --show-toplevel 2>/dev/null)" 2>/dev/null && pwd -P) || return 1
  [ -L "$1/$2" ] && return 1
  case $2 in */*) folder=${2%/*} ;; *) folder=. ;; esac
  real=$(cd -P "$1/$folder" 2>/dev/null && pwd -P) || return 0
  case $real/ in "$top"/*) return 0 ;; esac
  return 1
}

# Settings that send a push elsewhere or send more than the branch.
more_than_branch='^(remote\..*\.(push|pushurl|mirror)|push\.(followtags|recursesubmodules)|submodule\.recurse)$'

# feature_push <dir> <remote> <refspec>: whether the push sends one feature branch, to the
# branch of the same name. Git takes the target from config as much as from the command
# line, so each check closes one way it would send something else. It leaves the branch in
# pushed_branch and the remote in pushed_remote.
feature_push() {
  local dir=$1 remote=$2 refspec=$3 settings ref branch pushed
  # Push refspecs, a push URL or a mirror on a remote, a push.default
  # such as matching, tags that follow the branch and pushes into submodules all send the push
  # elsewhere or send more than the branch.
  settings=$(git -C "$dir" config --get-regexp "$more_than_branch|^push\.default\$" 2>/dev/null)
  [ -z "$remote" ] || git -C "$dir" remote 2>/dev/null | grep -qxF -- "$remote" || return 1
  case ${refspec%%:*} in
    "" | HEAD) ref=$(git -C "$dir" symbolic-ref -q HEAD 2>/dev/null) || return 1 ;;
    *)
      # A branch that is a symbolic ref pushes to the branch it points at.
      ref=$(git -C "$dir" rev-parse --verify -q --symbolic-full-name "refs/heads/${refspec%%:*}" 2>/dev/null) &&
        [ "$ref" = "refs/heads/${refspec%%:*}" ] || return 1
      ;;
  esac
  case $ref in refs/heads/*) branch=${ref#refs/heads/} ;; *) return 1 ;; esac
  # Not main or master, nor a name git expands into another namespace on the remote:
  # heads/main there is refs/heads/main.
  case $branch in main | master | refs/* | heads/* | tags/* | remotes/*) return 1 ;; esac
  case $refspec in *:*) [ "${refspec#*:}" = "$branch" ] || [ "${refspec#*:}" = "refs/heads/$branch" ] || return 1 ;; esac
  case $settings in
    "" | "push.default simple" | "push.default current") ;;
    # upstream sends both `git push` and `git push <remote> <branch>` to the branch's upstream.
    "push.default upstream") [ "$(git -C "$dir" config "branch.$branch.merge" 2>/dev/null)" = "refs/heads/$branch" ] || return 1 ;;
    *) return 1 ;;
  esac
  pushed_branch=$branch pushed_remote=$remote
  if [ -n "$refspec" ]; then
    own_url "$dir" "$remote"
    return
  fi
  # @{push} names the remote-tracking branch, which a fetch refspec can file under any name,
  # so it confirms the remote but the branch itself comes from HEAD above.
  pushed=$(git -C "$dir" rev-parse --abbrev-ref --symbolic-full-name '@{push}' 2>/dev/null) || return 1
  case $pushed in */"$branch") ;; *) return 1 ;; esac
  pushed_remote=${pushed%"/$branch"}
  [ -z "$remote" ] || [ "$pushed" = "$remote/$branch" ] || return 1
  own_url "$dir" "$pushed_remote"
}

# other_branch <dir> <remote> <src>:<dst>: whether the push sends one commit to a branch of another
# name that is not one others share. Call it only for a push without force, which can add to that
# branch but not rewrite it.
other_branch() {
  local dir=$1 remote=$2 src=${3%%:*} dst=${3#*:} branch
  case $3 in *:*) ;; *) return 1 ;; esac
  # Without refs/heads/, git takes the kind of ref from the source, so a tag would make a tag, or from
  # what the remote has under that name.
  branch=${dst#refs/heads/}
  if [ "$branch" = "$dst" ] && [ "$src" != HEAD ]; then
    case $(git -C "$dir" rev-parse --verify -q --symbolic-full-name "$src" 2>/dev/null) in refs/heads/*) ;; *) return 1 ;; esac
  fi
  case $branch in "" | HEAD | @ | refs/* | heads/* | tags/* | remotes/* | notes/* | pull/*) return 1 ;; esac
  # Branches that others work on or that publish something, sdk-55 of Expo and 0.89-stable of React
  # Native among them.
  case $(printf '%s' "$branch" | tr '[:upper:]' '[:lower:]') in
    main | master | trunk | dev | develop | development | next | canary | nightly | alpha | beta | stable) return 1 ;;
    staging | production | prod | gh-pages | sdk-[0-9]* | *-stable | release | release/* | release-* | releases/*) return 1 ;;
  esac
  [ "$(git -C "$dir" symbolic-ref -q "refs/remotes/$remote/HEAD" 2>/dev/null)" != "refs/remotes/$remote/$branch" ] || return 1
  [ -n "$src" ] && git -C "$dir" rev-parse --verify -q "$src^{commit}" >/dev/null 2>&1 || return 1
  git -C "$dir" remote 2>/dev/null | grep -qxF -- "$remote" || return 1
  [ -z "$(git -C "$dir" config --get-regexp "$more_than_branch" 2>/dev/null)" ] || return 1
  own_url "$dir" "$remote"
}

# own_url <dir> <remote>: whether a push to the remote goes to the URL set on it, with no
# url.<base>.insteadOf or pushInsteadOf that sends it elsewhere.
own_url() {
  local set
  set=$(git -C "$1" config --get-all "remote.$2.url" 2>/dev/null) && [ -n "$set" ] &&
    [ "$(git -C "$1" remote get-url --push --all "$2" 2>/dev/null)" = "$set" ]
}

# repo_here <dir>: the GitHub repo that gh, run in <dir>, takes a bare PR number from. With more than
# one to choose from, it is the folder with its remotes, so that a changed remote asks again.
repo_here() {
  local remotes slugs
  remotes=$(git -C "$1" config --get-regexp '^remote\..*\.(url|gh-resolved)$' 2>/dev/null) || return 1
  slugs=$(printf '%s\n' "$remotes" | sed -nE 's#^[^ ]+\.url (https://([^/@]*@)?github\.com/|git@github\.com:|ssh://git@github\.com/)([^/]+/[^/]+)$#\3#p' | sed -E 's#\.git$##' | sort -fu)
  if [ "$(printf '%s\n' "$remotes" | wc -l)" -eq 1 ] && [ -n "$slugs" ]; then
    printf '%s' "$slugs"
  else
    printf '%s %s' "$(cd -P "$1" && cd -P "$(git rev-parse --git-common-dir)" && pwd -P)" "$(printf '%s' "$remotes" | shasum | cut -d' ' -f1)"
  fi
}

as_chrfalch=false
$everywhere && as_chrfalch=true
under_work "$cwd" && as_chrfalch=true
printf '%s' "$flat" | grep -qiE 'work/+(\.?/+)*(expo|react)' && as_chrfalch=true

if $as_chrfalch && printf '%s' "$acts" | grep -qE "$merge"; then
  $everywhere && decide ask "$ask"
  decide deny "$no_merge"
fi

{ read -r kind; read -r path; read -r remote; read -r refspec; } <<<"$(jq -rn --arg text "$command" --arg push "$push_grammar" \
  --arg force "$force_grammar" --arg token "$token" --arg relpath "$relpath" --arg quoted "$quoted" "$classify")"

if [ "$kind" = push ]; then
  dir=$(push_dir "$path") || decide ask "$ask"
  under_work "$dir" && as_chrfalch=true
  $as_chrfalch || exit 0
  feature_push "$dir" "$remote" "$refspec" && exit 0
  other_branch "$dir" "$remote" "$refspec" && exit 0
  decide ask "$ask"
fi

if [ "$kind" = force ]; then
  dir=$(push_dir "$path") || decide ask "$ask"
  under_work "$dir" && as_chrfalch=true
  if $as_chrfalch && feature_push "$dir" "$remote" "$refspec"; then
    ask_once "force push $pushed_branch to $(git -C "$dir" config --get-all "remote.$pushed_remote.url" | tr '\n' ' ')" "more force pushes of the branch $pushed_branch"
  fi
fi

if $as_chrfalch; then
  case $kind in
    edit | ready)
      for file in $path; do
        case $file in *[!A-Za-z0-9_./-]* | /* | .* | -* | */.*) decide ask "$ask" ;; esac
        inside_repo "$cwd" "$file" || decide ask "$ask"
      done
      [ -n "$remote" ] || remote=$(repo_here "$cwd") || decide ask "$ask"
      ask_pr "$kind" "$(printf '%s' "$remote" | tr '[:upper:]' '[:lower:]')" "$refspec"
      ;;
    draft)
      for file in $path; do
        case $file in *[!A-Za-z0-9_./-]* | /* | .* | -* | */.*) decide deny "$plain_draft" ;; esac
        inside_repo "$cwd" "$file" || decide deny "$plain_draft"
      done
      exit 0
      ;;
    chained) decide deny "$alone" ;;
    draft-like) decide deny "$plain_draft" ;;
  esac
  decide ask "$ask"
fi

printf '%s' "$flat" | grep -qE "(-R|--repo)[ =]+(expo|react|facebook)/" &&
  decide deny "$bot_target"
exit 0
