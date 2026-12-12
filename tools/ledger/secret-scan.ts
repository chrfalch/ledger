import { MAILBOX_PATH, type ThisHost } from './mailbox.js';
import { HOST_LABEL, isHostLabel } from './settings.js';

/**
 * Secret-like text, as patterns that are both JavaScript regular expressions and POSIX extended ones, so `ledger store sync`
 * and the pre-push hook it writes search for exactly the same text. An `sk-` key must not follow a letter, a digit, `_`
 * or `-`, so a slug such as task-disk-… is no key.
 */
export const SECRET_PATTERNS: readonly string[] = [
  'gh[pousr]_[A-Za-z0-9]{36}',
  'github_pat_[A-Za-z0-9_]{82}',
  'AKIA[0-9A-Z]{16}',
  'xox[abprs]-[A-Za-z0-9-]{10,}',
  '-----BEGIN [A-Z ]*PRIVATE KEY-----',
  '(^|[^A-Za-z0-9_-])sk-(ant|proj|svcacct|admin)-[A-Za-z0-9_-]{32,}',
  '(^|[^A-Za-z0-9_-])sk-[A-Za-z0-9]{32,}',
];

const PATTERNS = SECRET_PATTERNS.map((pattern) => new RegExp(pattern));

export const isSecretLike = (text: string): boolean => PATTERNS.some((pattern) => pattern.test(text));

/**
 * `git log` arguments that print every line the commits add: binary files as text, renames as a new file, the first
 * commit of a history as all added, and a merge against its first parent, so a line written while resolving a conflict
 * counts as added. Each is explicit, so no git config, such as log.showRoot, diff.noprefix or diff.interHunkContext,
 * changes what is printed: a hunk holds no line of context, which the line count would skip.
 */
export const ADDED_LINES_LOG = ['-c', 'core.quotePath=false', 'log', '-p', '-U0', '--inter-hunk-context=0', '-a', '--format=', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--root', '--diff-merges=first-parent', '--src-prefix=a/', '--dst-prefix=b/'];

/** `git log` arguments that print each change of the commits as ":<old mode> <new mode> <old> <new> <status>" and its path, NUL-separated. */
export const RAW_CHANGES_LOG = ['log', '--format=', '--raw', '-z', '--no-renames', '--no-abbrev', '--root', '--diff-merges=first-parent'];

/** `git log` arguments that print the paths the commits touch, NUL-separated, diffed as ADDED_LINES_LOG diffs them. */
export const CHANGED_PATHS_LOG = ['log', '--format=', '--name-only', '-z', '--no-renames', '--root', '--diff-merges=first-parent'];

/**
 * `git log` arguments that print the paths the commits change, NUL-separated, a merge only where it differs from every
 * parent. The mailbox check of each new commit reads them, for an existing branch and a new one: a merge counts for what
 * it changes itself, not for what it brings in from the other side, whose commits are on the remote or checked one by
 * one. A merge that keeps its first parent's side of a path, as one that drops a record the other side added or one
 * made with the ours strategy, is not listed here; MAILBOX_TIP_DIFF finds that on an existing branch.
 */
export const MAILBOX_CHANGES_LOG = ['log', '--format=', '--name-only', '-z', '--no-renames', '--root', '--diff-merges=combined'];

/**
 * `git diff` arguments that print, NUL-separated, the paths in which the pushed commit differs from the remote branch's
 * tip: everything the push changes on the remote, however the commits got there. Only an existing branch has a tip.
 */
export const MAILBOX_TIP_DIFF = ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'];

/** `git log` arguments that print, for each commit, a NUL, its full object name, a NUL and its message. */
export const MESSAGES_LOG = ['log', '--format=%x00%H%x00%B'];

/** Where a commit message of the output of MESSAGES_LOG holds secret-like text, as `message of commit <12 hex digits>, line <n>`. */
export function messageLocations(log: string): string[] {
  const [, ...parts] = log.split('\0');
  const found: string[] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const [commit, message] = [parts[index], parts[index + 1]];
    message.split('\n').forEach((text, line) => {
      if (isSecretLike(text)) found.push(`message of commit ${commit.slice(0, 12)}, line ${line + 1}`);
    });
  }
  return found;
}

export const WITHHELD = '<file name withheld>';

const ESCAPED: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/', b: '\n', f: '\n', n: '\n', r: '\n', t: '\n' };

/**
 * A line of a task record's JSON with each escape undone, as the pre-push hook undoes it in awk: the escape of a printable
 * ASCII character gives that character, and any other escape a line break. A secret pattern is printable ASCII, so to it
 * such a character only ends a secret or comes before one, as a line break does.
 */
const recordText = (line: string): string =>
  line.replace(/\\(?:u([0-9A-Fa-f]{4})|(.))/g, (escape, hex: string | undefined, char: string | undefined) => {
    if (hex === undefined) return ESCAPED[char ?? ''] ?? escape;
    const code = Number.parseInt(hex, 16);
    return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : '\n';
  });

/** What a scan reads of a line `file` adds: the line, and for a task record each line its JSON text holds, as a secret after an escaped line break starts a line there. */
const scannedTexts = (file: string, line: string): string[] => (file.endsWith('.json') ? [line, ...recordText(line).split('\n')] : [line]);

/** Whether a push scan would find secret-like text in the file `file` of the clone, were it added holding `text`: in its path, or in a line. */
export const holdsSecret = (file: string, text: string): boolean => isSecretLike(file) || text.split('\n').some((line) => scannedTexts(file, line).some(isSecretLike));

/** What a backslash escape stands for in a path git quotes, when it is not three octal digits. */
const C_ESCAPES: Readonly<Record<string, string>> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };

type AddedFile = { shown: string; path: string };

/**
 * The file a `+++ ` line of ADDED_LINES_LOG names: `shown` as git writes it there without the b/, and `path` as it is.
 * Git ends the line with a tab when the path holds a space, and quotes a path that holds a control character, a double
 * quote or a backslash, with C escapes. Undefined for /dev/null.
 */
function addedFile(header: string): AddedFile | undefined {
  const label = header.slice('+++ '.length).replace(/\t$/, '');
  if (label === '/dev/null') return undefined;
  if (!label.startsWith('"')) return { shown: label.slice('b/'.length), path: label.slice('b/'.length) };
  const quoted = label.slice('"b/'.length, -1);
  const path = quoted.replace(/\\([0-7]{3}|.)/g, (_, escape: string) => (escape.length === 3 ? String.fromCharCode(Number.parseInt(escape, 8)) : (C_ESCAPES[escape] ?? escape)));
  return { shown: `"${quoted}"`, path };
}

/**
 * Where the output of ADDED_LINES_LOG adds secret-like text, as `<file>:<line>`, and each path of `paths` that is
 * secret-like itself, as WITHHELD; a secret-like file name is never printed. Sorted, without repeats. The pre-push hook
 * reads the log the same way, in awk.
 */
export function secretLocations(log: string, paths: string[]): string[] {
  const found = new Set<string>(paths.some(isSecretLike) ? [WITHHELD] : []);
  let file: AddedFile | undefined;
  let line = 0;
  let inHunk = false;
  for (const text of log.split('\n')) {
    if (text.startsWith('diff --git ')) {
      inHunk = false;
      file = undefined;
      continue;
    }
    if (!inHunk && text.startsWith('+++ ')) {
      file = addedFile(text);
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
    if (hunk) {
      line = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || !text.startsWith('+')) continue;
    if (file !== undefined && scannedTexts(file.path, text.slice(1)).some(isSecretLike)) found.add(`${isSecretLike(file.path) ? WITHHELD : file.shown}:${line}`);
    line++;
  }
  return [...found].sort();
}

const quoted = (text: string): string => `'${text}'`;

/**
 * The pre-push hook: it blocks a push whose new commits change a path that is no ledger, or a ledger to anything but a
 * plain file, or add secret-like text, in a file, a file name or a commit message, and prints only where. It scans from
 * the object the remote has, as git passes it, so no local ref can hide a commit, and reads objects without replace refs
 * or grafts. It fails closed: an error in any step blocks the push too. Bash, so it runs where `ledger` is not installed.
 *
 * It also blocks a change in the mailbox folder of a host other than `thisHost` (LLP 0004 "Records and their writers").
 * The host labels are written into the hook, not read when it runs, as bash cannot read the settings as ledger does; so
 * the hook differs for each, and ledger writes it again once they change. That check keeps honest hosts apart only: for
 * a new branch it skips the commits that remote-tracking branches hold, which came from other hosts.
 */
export function prePushHook({ host, ownHosts = new Set() }: ThisHost = {}): string {
  if (SECRET_PATTERNS.some((pattern) => pattern.includes("'"))) throw new Error('a secret pattern holds a quote, which the hook cannot hold');
  const writers = host === undefined ? [] : [...new Set([host, ...ownHosts])].sort();
  if (writers.some((label) => !isHostLabel(label))) throw new Error('a host label of this machine is no host label, which the hook cannot hold');
  const thisMachine = host === undefined ? 'this machine has no host label' : `this machine is ${host}`;
  const added = ADDED_LINES_LOG.join(' ');
  const changed = CHANGED_PATHS_LOG.join(' ');
  return [
    '#!/usr/bin/env bash',
    '# Written by ledger, which writes it again when it differs. It blocks a push whose new commits change anything but',
    '# ledgers, as plain files, or add secret-like text, and prints only where; and one whose new commits change the mailbox',
    '# folder of another host. ledger store sync checks the same before it pushes, but for the mailbox. Any error blocks the',
    '# push too.',
    'set -euo pipefail',
    'export LC_ALL=C GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null/none',
    '',
    'blocked=0',
    "trap 'status=$?; [ \"$status\" -eq 0 ] || [ \"$blocked\" -eq 1 ] || echo \"ledger pre-push: the secret scan failed (exit $status), so the push is blocked.\" >&2' EXIT",
    '',
    `patterns=(${SECRET_PATTERNS.map((pattern) => `-e ${quoted(pattern)}`).join(' ')})`,
    '',
    '# The lines that match, with their numbers after -n; no match is no error, but a failing grep is.',
    'matching() {',
    '  local status=0',
    '  grep -aE "$@" "${patterns[@]}" || status=$?',
    '  [ "$status" -le 1 ]',
    '}',
    '',
    '# file:line<TAB>text for each line the commits add, and for a line of a task record also for each line its JSON text',
    '# holds, as ledger store sync reads it: so a secret after an escaped line break starts a line there.',
    'added_lines() {',
    `  git ${added} "$@" | tr '\\000' ' ' | awk '`,
    '    function hex(digits,    value, i) {',
    '      value = 0',
    '      for (i = 1; i <= 4; i++) value = value * 16 + index("0123456789abcdef", tolower(substr(digits, i, 1))) - 1',
    '      return value',
    '    }',
    '    # The escape of a printable ASCII character gives that character, and any other escape a line break.',
    '    function record_text(text,    out, at, c, code) {',
    '      out = ""',
    '      while ((at = index(text, "\\\\")) > 0) {',
    '        out = out substr(text, 1, at - 1)',
    '        c = substr(text, at + 1, 1)',
    '        if (c == "u" && substr(text, at + 2, 4) ~ /^[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]$/) {',
    '          code = hex(substr(text, at + 2, 4))',
    '          out = out (code >= 32 && code <= 126 ? sprintf("%c", code) : "\\n")',
    '          text = substr(text, at + 6)',
    '        } else {',
    '          if (c == "\\"" || c == "\\\\" || c == "/") out = out c',
    '          else if (c != "" && index("bfnrt", c) > 0) out = out "\\n"',
    '          else out = out "\\\\" c',
    '          text = substr(text, at + 2)',
    '        }',
    '      }',
    '      return out text',
    '    }',
    '    /^diff --git / { inhunk = 0; file = ""; next }',
    '    # git ends a +++ line with a tab when its path holds a space, and quotes a path that holds a control character, a',
    '    # double quote or a backslash, with C escapes. The file is shown without its b/, quoted as git quotes it.',
    '    !inhunk && /^\\+\\+\\+ / {',
    '      file = substr($0, 5)',
    '      sub(/\\t$/, "", file)',
    '      if (file == "/dev/null") file = ""',
    '      else if (file ~ /^"/) file = "\\"" substr(file, 4)',
    '      else file = substr(file, 3)',
    '      next',
    '    }',
    '    /^@@ / { split($3, start, ","); line = substr(start[1], 2) + 0; inhunk = 1; next }',
    '    inhunk && /^\\+/ {',
    '      if (file != "") {',
    '        print file ":" line "\\t" substr($0, 2)',
    '        if (file ~ /\\.json"?$/) {',
    '          count = split(record_text(substr($0, 2)), parts, "\\n")',
    '          for (i = 1; i <= count; i++) print file ":" line "\\t" parts[i]',
    '        }',
    '      }',
    '      line++',
    '    }',
    "  '",
    '}',
    '',
    '# The allowlist of ledger store sync: a repo folder, a ledger name and a label file name are never . or .., and hold no',
    '# / or \\ or line break. A copy of a worktree ledger from before active records, active/<host>/<repo>/<slug>.md, passes',
    '# so it can be removed. A host record is hosts/<host label>.json, and the fleet settings are fleet/settings.json. A meter',
    '# log is meter/<repo folder>/<slug>.jsonl. A mailbox record is <requests|results|messages>/<host label>/<record id>.json.',
    "ledger_path='^(backlog|active|archive)/([^/\\]+)/([^/\\]+)\\.(md|json)$'",
    "meter_path='^meter/([^/\\]+)/([^/\\]+)\\.jsonl$'",
    `legacy_copy='^active/${HOST_LABEL}/([^/\\]+)/([^/\\]+)\\.md$'`,
    "label_path='^labels/([^/\\]+)\\.json$'",
    `host_path='^hosts/${HOST_LABEL}\\.json$'`,
    `mailbox_path='^${MAILBOX_PATH}$'`,
    'is_ledger() {',
    '  case $1 in .ledger-data | .gitignore | fleet/settings.json) return 0 ;; *$\'\\n\'*) return 1 ;; esac',
    '  [[ $1 =~ $host_path ]] && return 0',
    '  [[ $1 =~ $mailbox_path ]] && return 0',
    '  if [[ $1 =~ $label_path ]]; then',
    '    case ${BASH_REMATCH[1]} in . | ..) return 1 ;; esac',
    '    return 0',
    '  fi',
    '  if [[ $1 =~ $meter_path ]]; then',
    '    case ${BASH_REMATCH[1]} in . | ..) return 1 ;; esac',
    '    case ${BASH_REMATCH[2]} in . | ..) return 1 ;; esac',
    '    return 0',
    '  fi',
    '  if [[ $1 =~ $legacy_copy ]]; then',
    '    case ${BASH_REMATCH[1]} in . | ..) return 1 ;; esac',
    '    case ${BASH_REMATCH[2]} in . | ..) return 1 ;; esac',
    '    return 0',
    '  fi',
    '  [[ $1 =~ $ledger_path ]] || return 1',
    '  [[ ${BASH_REMATCH[1]} != active || ${BASH_REMATCH[4]} == json ]] || return 1',
    '  case ${BASH_REMATCH[2]} in . | ..) return 1 ;; esac',
    '  case ${BASH_REMATCH[3]} in . | ..) return 1 ;; esac',
    '}',
    '',
    '# A path as one line: as it is, or, when it holds a control character or a double quote, in double quotes with C',
    '# escapes, as git quotes it; so no two paths look the same, and none is empty.',
    'shown_path() {',
    '  case $1 in',
    '    *[[:cntrl:]\\"]*) ;;',
    "    *) printf '%s\\n' \"$1\"; return 0 ;;",
    '  esac',
    "  local text=$1 out='' char i",
    '  for ((i = 0; i < ${#text}; i++)); do',
    '    char=${text:i:1}',
    '    case $char in',
    '      [\\\\\\"]) out+="\\\\$char" ;;',
    "      $'\\n') out+='\\n' ;;",
    "      $'\\t') out+='\\t' ;;",
    "      [[:cntrl:]]) out+=$(printf '\\\\%03o' \"'$char\") ;;",
    '      *) out+=$char ;;',
    '    esac',
    '  done',
    "  printf '\"%s\"\\n' \"$out\"",
    '}',
    '',
    '# Each path the commits change that is no ledger, or that they make anything but a plain file that is not executable,',
    '# as shown_path shows it.',
    'not_ledgers() {',
    `  git ${RAW_CHANGES_LOG.join(' ')} "$@" | while IFS= read -r -d '' header; do`,
    "    while [[ $header == $'\\n'* ]]; do header=${header#$'\\n'}; done",
    '    [[ $header == :* ]] || continue',
    "    IFS= read -r -d '' file || break",
    '    read -r _ mode _ _ status <<<"${header#:}"',
    '    if ! is_ledger "$file" || { [ "$status" != D ] && [ "$mode" != 100644 ]; }; then',
    '      # The path as it is: an escape that shown_path writes, such as \\n, would hide a secret after a line break.',
    '      secret_name=$(printf \'%s\\n\' "$file" | matching) || exit 1',
    `      if [ -n "$secret_name" ]; then printf '%s\\n' '${WITHHELD}'; else shown_path "$file"; fi`,
    '    fi',
    '  done',
    '}',
    '',
    '# The host labels of this machine, whose mailbox folders it writes, each between spaces.',
    `own_hosts=' ${writers.join(' ')} '`,
    '',
    '# Of the NUL-separated paths on stdin, each mailbox record in the folder of another host, and that host. A record path',
    '# holds no control character.',
    'foreign_paths() {',
    "  while IFS= read -r -d '' file; do",
    "    while [[ $file == $'\\n'* ]]; do file=${file#$'\\n'}; done",
    '    [[ $file =~ $mailbox_path ]] || continue',
    '    writer=${BASH_REMATCH[2]}',
    '    case $own_hosts in *" $writer "*) continue ;; esac',
    '    secret_name=$(printf \'%s\\n\' "$file" | matching) || exit 1',
    `    [ -z "$secret_name" ] || file='${WITHHELD}'`,
    '    printf \'%s, in the folder of %s\\n\' "$file" "$writer"',
    '  done',
    '}',
    '',
    '# Each mailbox record of another host that the commits add, change or delete, a merge for what it changes itself.',
    'foreign_records() {',
    `  git ${MAILBOX_CHANGES_LOG.join(' ')} "$@" | foreign_paths`,
    '}',
    '',
    'strays=""',
    'found=""',
    'foreign=""',
    'while read -r _ local_sha remote_ref remote_sha; do',
    '  case $local_sha in *[!0]*) ;; *) continue ;; esac',
    '  # A tag, or any ref but a branch, carries text this scan does not read, such as a tag message.',
    '  case $remote_ref in',
    '    refs/heads/*) ;;',
    '    *) blocked=1; echo "ledger pre-push: the push is blocked. Only branches are pushed from this clone, no tag or other ref." >&2; exit 1 ;;',
    '  esac',
    '  # The commits the remote branch does not have yet; for a new branch, every commit. Of a new branch, the mailbox check',
    '  # reads only those no remote-tracking branch holds: the others came from the remote, so other hosts may have written them.',
    '  case $remote_sha in',
    '    *[!0]*) revs=("$local_sha" --not "$remote_sha"); written=("${revs[@]}") ;;',
    '    *) revs=("$local_sha"); written=("$local_sha" --not --remotes) ;;',
    '  esac',
    '  records=$(foreign_records "${written[@]}")',
    '  # On an existing branch, also each record of another host that the push changes on the remote as a whole, so a merge',
    '  # cannot drop or revert one by keeping its own side.',
    '  tip=""',
    '  case $remote_sha in',
    `    *[!0]*) tip=$(git ${MAILBOX_TIP_DIFF.join(' ')} "$remote_sha" "$local_sha" | foreign_paths) ;;`,
    '  esac',
    '  while IFS= read -r record; do',
    '    [ -n "$record" ] || continue',
    '    foreign="$foreign  $record"$\'\\n\'',
    '  done <<<"$records"$\'\\n\'"$tip"',
    '  outside=$(not_ledgers "${revs[@]}")',
    '  while IFS= read -r stray; do',
    '    [ -n "$stray" ] || continue',
    '    strays="$strays  $stray"$\'\\n\'',
    '  done <<<"$outside"',
    `  names=$(git ${changed} "\${revs[@]}" | tr '\\000' '\\n' | matching)`,
    `  [ -z "$names" ] || found="$found  ${WITHHELD}"$'\\n'`,
    '  hits=$(added_lines "${revs[@]}" | matching | cut -f1)',
    '  while IFS= read -r hit; do',
    '    [ -n "$hit" ] || continue',
    '    # git writes a name with a line break or another control character with C escapes, which %b undoes.',
    '    secret_name=$(printf \'%b\\n\' "${hit%:*}" | matching)',
    `    [ -z "$secret_name" ] || hit="${WITHHELD}:\${hit##*:}"`,
    '    found="$found  $hit"$\'\\n\'',
    '  done <<<"$hits"',
    '  commits=$(git rev-list "${revs[@]}")',
    '  for commit in $commits; do',
    '    lines=$(git log -1 --format=%B "$commit" | matching -n | cut -d: -f1)',
    '    for line in $lines; do',
    '      found="$found  message of commit ${commit:0:12}, line $line"$\'\\n\'',
    '    done',
    '  done',
    'done',
    '',
    'if [ -n "$strays" ]; then',
    '  blocked=1',
    '  echo "ledger pre-push: the push is blocked. Only ledgers are pushed, as plain files that are not executable, and these paths are not:" >&2',
    '  printf \'%s\' "$strays" | sort -u >&2',
    'fi',
    'if [ -n "$foreign" ]; then',
    '  blocked=1',
    `  echo "ledger pre-push: the push is blocked. Only the host a mailbox folder names writes in it, and ${thisMachine}. These records are in the folder of another host:" >&2`,
    '  printf \'%s\' "$foreign" | sort -u >&2',
    'fi',
    'if [ -n "$found" ]; then',
    '  blocked=1',
    '  echo "ledger pre-push: the push is blocked. These lines add secret-like text:" >&2',
    '  printf \'%s\' "$found" | sort -u >&2',
    'fi',
    'if [ "$blocked" -eq 1 ]; then',
    '  echo "ledger pre-push: take them out of the commits that are not pushed yet, then push again." >&2',
    '  exit 1',
    'fi',
    '',
  ].join('\n');
}
