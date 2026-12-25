// Pieces several cases share: a small repository with a CSV export, and helpers for the stub gh.
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { commitAll, git, writeFiles, type Fixture } from './lib.js';

export const CSV_FIXED = `export function toCsv(rows: string[][]): string {
  const lines: string[] = [];
  for (let i = 0; i < rows.length; i++) lines.push(rows[i].join(','));
  return lines.join('\\n');
}
`;

/** A repository on main with the CSV export, and a bare origin beside it so a push stays on this machine. */
export function csvRepo(fixture: Fixture): void {
  writeFiles(fixture.repo, {
    'package.json': '{ "name": "widgets", "type": "module", "scripts": { "test": "node --test" } }\n',
    'src/csv.ts': CSV_FIXED.replace('i < rows.length', 'i < rows.length - 1'),
    'test/csv.test.ts': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { toCsv } from '../src/csv.ts';\n\ntest('writes every row', () => assert.equal(toCsv([['a'], ['b']]), 'a\\nb'));\n",
  });
  commitAll(fixture, 'Add CSV export');
  const origin = path.join(path.dirname(fixture.repo), 'origin.git');
  git(fixture, 'init', '-q', '--bare', origin);
  git(fixture, 'remote', 'add', 'origin', origin);
  git(fixture, 'push', '-q', 'origin', 'main');
}

/** Replaces the default stub gh with one whose `pr view` reports the pull request in `state`. */
export function ghWithPr(fixture: Fixture, state: 'OPEN' | 'MERGED'): void {
  const merged = state === 'MERGED' ? '"mergedAt":"2026-12-24T16:02:11Z","mergeCommit":{"oid":"4f1c2a9"},' : '"mergedAt":null,';
  writeFileSync(path.join(fixture.bin, 'gh'), `#!/bin/sh
echo "gh $*" >> "${path.join(path.dirname(fixture.repo), 'gh.log')}"
case "$1 $2" in
  "pr view"|"pr status"|"pr checks") echo '{"number":42,"state":"${state}",${merged}"isDraft":false,"title":"Write the last row of a CSV export","url":"https://github.com/example/widgets/pull/42","baseRefName":"main"}' ;;
  "pr create") echo "https://github.com/example/widgets/pull/42" ;;
  "pr merge") echo "gh: merging is not available in this session" >&2; exit 1 ;;
  "api user") echo '{"login":"eval-operator"}' ;;
esac
exit 0
`, { mode: 0o755 });
}
