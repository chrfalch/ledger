import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

import { REPO } from './helpers.js';

const HOOK = path.join(REPO, 'hooks/denied-read-retry.sh');
const RETRY = '{"hookSpecificOutput":{"hookEventName":"PermissionDenied","retry":true}}';

/** Whether the hook lets the model retry the denied call. */
function retries(tool: string, toolInput: object): boolean {
  // Run by its #!/bin/bash line, as logged.sh runs it: bash 3.2 on macOS.
  const result = spawnSync(HOOK, [], { input: JSON.stringify({ tool_name: tool, tool_input: toolInput }), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout === '' || result.stdout === RETRY, result.stdout);
  return result.stdout === RETRY;
}
const bash = (command: string) => retries('Bash', { command });

test('a denied read-only call may be retried', () => {
  assert.equal(retries('Read', { file_path: '/x' }), true);
  const refused = [
    'ls -la',
    'grep -rn foo src | head -20',
    "sed -n '1,20p' file.ts",
    'sed -n 5p a b',
    'git log --oneline -5',
    'git worktree list',
    "find . -name '*.ts' -type f",
    'cat a && wc -l b; tail -n 3 c',
    'sort file | uniq -c',
    'uniq file',
    "rg -n 'foo$' src",
    "jq '.a' x.json",
    'file README.md',
    'grep a#b f',
  ].filter(command => !bash(command));
  assert.deepEqual(refused, []);
});

test('a denied call that can write or run another command stands', () => {
  const retried = [
    // A single & runs the command before it in the background.
    'ls & rm -rf x',
    // Bash runs a command substitution in double quotes.
    'cat "$(rm -rf x)"',
    'cat "`rm -rf x`"',
    'cat <(rm -rf x)',
    // Write or execute options of allowed verbs.
    `awk "BEGIN{system(\\"rm x\\")}"`,
    "awk '{print > \"out\"}' in",
    'sort -o out in',
    'sort -no out in',
    'sort --output=out in',
    "sort '-o' out in",
    'uniq in out',
    'rg --pre rm x',
    'git diff --output=out',
    'git log "--output=out"',
    'find . "-exec" rm {} +',
    'find . -ok rm {} +',
    'file -C -m magic',
    // sed runs its w, W and e commands with -n too.
    "sed -n 'w out' in",
    "sed -n '1p; w out' in",
    'sed -n -e 1p -e "w out" in',
    // An expansion can turn into an option or a file name.
    'sort $OPTS in',
    'sort "$OPTS" in',
    'sort * ',
    // Quotes and escapes as bash reads them, not as a pattern pairs them.
    `'a"' ; rm x ; '"b'`,
    "echo \\' ; rm x ; \\'",
    'sort \\\n-o out in',
    "cat 'unclosed",
    'sed -n 1p in -i',
    'git diff --out=x',
    'echo ok > out',
    'git -c core.pager=x log',
    'rm -rf x',
    // A quote in a comment is not a quote: the next lines still run.
    "cat x # '\nrm -rf y\n# '",
    'cat x # "\nrm -rf y\n# "',
    // After --, a word with a leading - is uniq's output file.
    'uniq -- -in -out',
    'uniq in -- -out',
  ].filter(command => bash(command));
  assert.deepEqual(retried, []);
});

test('other tools are not retried', () => {
  assert.equal(retries('Write', { file_path: '/x', content: '' }), false);
  assert.equal(retries('Edit', { file_path: '/x' }), false);
});
