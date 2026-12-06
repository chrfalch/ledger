#!/bin/bash
# SessionStart check: warns when ~/.claude is behind the ledger repo.
# Read-only. It never deploys and never writes.

self="$0"
if [ -L "$self" ]; then self=$(readlink "$self"); fi
repo=$(cd "$(dirname "$self")/.." 2>/dev/null; pwd)
claude="$HOME/.claude"
if [ ! -d "$repo/rules" ]; then
  exit 0
fi

issues=""
add() {
  issues="${issues}  $1
"
}

check() {
  if [ -L "$2" ]; then
    if [ "$(readlink "$2")" != "$1" ]; then
      add "stale link: ${2#"$HOME"/}"
    fi
    return
  fi
  if [ ! -e "$2" ]; then
    add "not deployed: ${2#"$HOME"/}"
  fi
}

for f in "$repo"/rules/*.md; do
  if [ -e "$f" ]; then check "$f" "$claude/rules/$(basename "$f")"; fi
done
for f in "$repo"/agents/*.md; do
  if [ -e "$f" ]; then check "$f" "$claude/agents/$(basename "$f")"; fi
done
for f in "$repo"/hooks/*.sh; do
  if [ -e "$f" ]; then check "$f" "$claude/hooks/$(basename "$f")"; fi
done
for f in "$claude"/hooks/*.sh; do
  if [ -L "$f" ] && [ "$(readlink "$f")" = "$repo/hooks/$(basename "$f")" ] && [ ! -e "$f" ]; then
    add "stale link: ${f#"$HOME"/}"
  fi
done

ledger="$claude/bin/ledger"
if [ -x "$ledger" ]; then
  drift=$("$ledger" drift 2>/dev/null)
  status=$?
  while IFS= read -r line; do
    if [ -n "$line" ]; then add "$line"; fi
  done <<EOF
$drift
EOF
  if [ "$status" -ne 0 ]; then add "drift check failed: ledger exited $status"; fi
fi

if [ -z "$issues" ]; then
  exit 0
fi

printf '%s' "ledger: ~/.claude differs from the ledger repo. bin/deploy fixes links, rules and policy entries; check the rest by hand.
$issues" | jq -Rs '{systemMessage: .}'
