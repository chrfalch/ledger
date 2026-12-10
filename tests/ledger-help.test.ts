import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { HELP } from '../mods/ledger/hooks/ledger.js';
import { REPO } from './helpers.js';

// Lives here, not in the mod's tests: `claude plugin test` gives a test file no filesystem.
test('/ledger:help lists the base /ledger and every markdown command of the ledger mod', () => {
  const listed = HELP.split('\n').map(line => line.match(/^- `\/([^` ]+)/)?.[1]);
  const files = readdirSync(path.join(REPO, 'mods/ledger/commands')).filter(file => file.endsWith('.md'));
  const expected = ['ledger', ...files.map(file => `ledger:${path.basename(file, '.md')}`)];
  assert.deepEqual([...listed].sort(), expected.sort());
});

test('/ledger:deploy deploys the latest main and tells the operator what to reload', () => {
  const file = path.join(REPO, 'mods/ledger/commands/deploy.md');
  assert.ok(existsSync(file), 'mods/ledger/commands/deploy.md exists');
  const body = readFileSync(file, 'utf8');
  for (const expected of ['ledger deploy --latest --json', '/reload-plugins']) {
    assert.ok(body.includes(expected), `deploy.md mentions ${expected}`);
  }
});

// The ledger-t3 mod brings everything T3 Code does; the core mod must read the same where T3 Code is not installed.
for (const command of ['go', 'next', 'deploy', 'task', 'quick']) {
  test(`/ledger:${command} never mentions T3 Code or its tools`, () => {
    const body = readFileSync(path.join(REPO, `mods/ledger/commands/${command}.md`), 'utf8');
    for (const word of ['T3', 't3_thread', 't3-code']) assert.ok(!body.includes(word), `${command}.md mentions ${word}`);
  });
}

test('the core mod has no /ledger:fleet, which runs only in T3 Code', () => {
  assert.ok(!existsSync(path.join(REPO, 'mods/ledger/commands/fleet.md')), 'mods/ledger/commands/fleet.md exists');
});

test('/ledger:root has a command file with its arguments, and the help names it', () => {
  const file = path.join(REPO, 'mods/ledger/commands/root.md');
  assert.ok(existsSync(file), 'mods/ledger/commands/root.md exists');
  assert.match(readFileSync(file, 'utf8'), /^argument-hint: "\[<minutes>\|off\|status\]"$/m);
  assert.match(HELP, /^- `\/ledger:root \[<minutes>\|off\|status\]` — /m);
});
