#!/bin/bash
# PreToolUse gate on Bash. In ~/work/expo and ~/work/react, git and gh act as chrfalch
# (see ~/bin/gh and ~/.config/git/chrfalch.gitconfig). Anything they post there is posted
# in the operator's own name and cannot be taken back, so:
#   - merging as chrfalch is denied; the operator merges in the browser;
#   - every other push, PR, review, comment or API write asks the operator first;
#   - posting to expo/ or react/ repos as chrfalch-bot from elsewhere is denied.
input=$(cat)
command=$(printf '%s' "$input" | jq -r '.tool_input.command // ""')
cwd=$(printf '%s' "$input" | jq -r '.cwd // ""')

decide() {
  jq -n --arg d "$1" --arg r "$2" \
    '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: $d, permissionDecisionReason: $r}}'
  exit 0
}

merge='gh +pr +merge|gh +api .*/merge([^a-z]|$)'
post='git +push|gh +pr +(create|comment|review|edit|close|reopen|ready)|gh +issue +(create|comment|edit|close|reopen)|gh +api .*(-X *|--method[ =]*)(POST|PATCH|PUT|DELETE)|gh +api .*(^| )(-f|-F|--field|--raw-field|--input)( |=)'

printf '%s' "$command" | grep -qE "$merge|$post" || exit 0

as_chrfalch=false
case "$cwd/" in "$HOME/work/expo/"* | "$HOME/work/react/"*) as_chrfalch=true ;; esac
printf '%s' "$command" | grep -qE "(~|$HOME)/work/(expo|react)(/|[[:space:]]|$)" && as_chrfalch=true

if $as_chrfalch; then
  printf '%s' "$command" | grep -qE "$merge" &&
    decide deny "Merging as chrfalch is not allowed from this machine. Give the operator the PR link to merge in the browser."
  decide ask "This posts to GitHub as chrfalch (the operator's own account). Approve only if the text and target are right."
fi

printf '%s' "$command" | grep -qE "(-R|--repo)[ =]+(expo|react|facebook)/" &&
  decide deny "This would post as chrfalch-bot to a repo where the bot has no rights. Run it from ~/work/expo or ~/work/react so it posts as chrfalch, after the operator approves."
exit 0
