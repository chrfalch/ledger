import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { REPO } from './helpers.js';

const HOOK = path.join(REPO, 'hooks/denied-read-retry.sh');

const pathBash = (process.env.PATH ?? '').split(path.delimiter)
  .map((directory) => path.join(directory, 'bash')).find((file) => existsSync(file));
const shells = [...new Set(['/bin/bash', pathBash].filter((file): file is string => !!file && existsSync(file)).map((file) => realpathSync(file)))];

function retried(shell: string, payload: unknown): boolean {
  const result = spawnSync(shell, [HOOK], { input: JSON.stringify(payload), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  if (result.stdout === '') return false;
  assert.deepEqual(JSON.parse(result.stdout), { hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true } });
  return true;
}

const bash = (shell: string, command: string) => retried(shell, { tool_name: 'Bash', tool_input: { command } });

const READ_ONLY = [
  'ls -la',
  'grep -rn "foo|bar" src',
  "grep 'a > b; c' notes.md",
  'cat a | head -3 && wc -l b; ls',
  'jq .name package.json',
  'rg -n "TODO" tools',
  'find . -name "*.ts" -type f',
  'sort -k2 -n data.txt',
  'uniq -c data.txt',
  "sed -n '1,20p' file.ts",
  "sed -n '10,$p' file.ts",
  "sed -n '/needle/p' file.ts",
  'git log --oneline -5',
  'git status',
  'git diff HEAD~1 -- tools',
  'git worktree list --porcelain',
  'echo "it\'s"',
  'cat <<< hello',
];

const CAN_WRITE = [
  // A single & runs the next command in the background.
  'ls & rm -rf x',
  'ls |& rm -rf x',
  // Substitutions run inside double quotes too.
  'cat "$(rm -rf x)"',
  'cat "`rm -rf x`"',
  'cat `rm -rf x`',
  'cat <(rm -rf x)',
  'cat $(rm -rf x)',
  // Escapes and ANSI-C quotes hide syntax from a plain quote scan.
  'echo \\"; rm -rf x; \\"',
  "cat $'\\x3b' x",
  // Redirects and read-write opens.
  'echo hi > out',
  'cat x <> y',
  // Subshells, groups, assignments, other verbs.
  'ls; (rm -rf x)',
  '{ rm -rf x; }',
  'X=1 cat f',
  'rm -rf x',
  'ls\nrm -rf x',
  // Write or exec options of allowed verbs.
  "awk 'BEGIN{system(\"rm x\")}'",
  'sort -o out in',
  'sort in -o out',
  'sort -ro out in',
  "sort '-o' out in",
  'sort --output=out in',
  'sort --compress-program=rm in',
  'sort *',
  'uniq in out',
  'rg --pre rm x',
  'rg --hostname-bin=rm x',
  'file -C -m x',
  'find . -delete',
  'find . -exec rm {} ;',
  'find . -ok rm {} ;',
  'find . -okdir rm {} ;',
  'find . -fprint out',
  "sed -i 's/a/b/' f",
  "sed -ni 's/a/b/' f",
  'sed -n 1p f --in-place',
  "sed -n 'w out' f",
  "sed -n '1p;w out' f",
  "sed -n -e 1p -e 'w out' f",
  "sed 's/a/b/e' f",
  'git diff --output=out',
  'git log --output=out',
  'git show --output out HEAD',
  'git diff --ext-diff',
  'git -c core.pager=rm log',
  'git worktree remove x',
  'git commit -m x',
];

for (const shell of shells) {
  describe(shell, () => {
    test('a denied read tool is retried and another tool is not', () => {
      for (const tool of ['Read', 'Grep', 'Glob', 'NotebookRead']) assert.equal(retried(shell, { tool_name: tool, tool_input: {} }), true, tool);
      assert.equal(retried(shell, { tool_name: 'Edit', tool_input: {} }), false);
      assert.equal(bash(shell, ''), false);
    });

    for (const command of READ_ONLY) {
      test(`retries read-only: ${command}`, () => assert.equal(bash(shell, command), true));
    }

    for (const command of CAN_WRITE) {
      test(`does not retry: ${command.replace(/\n/g, '\\n')}`, () => assert.equal(bash(shell, command.replace(/\\n/g, '\n')), false));
    }
  });
}
