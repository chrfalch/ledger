import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { REPO } from './helpers.js';
import { home, ledger, ok, repository, worktreeTask } from './ledger-core-fixtures.js';

// Lives here, not in the mod's tests: `claude plugin test` gives a test file no filesystem.
const FLEET = readFileSync(path.join(REPO, 'mods/ledger-t3/commands/fleet.md'), 'utf8');

/** The text of section `number` of fleet.md, from its heading to the next one. */
function section(number: number): string {
  const start = FLEET.indexOf(`\n## ${number}. `);
  assert.notEqual(start, -1, `fleet.md has no section ${number}`);
  const end = FLEET.indexOf('\n## ', start + 1);
  return FLEET.slice(start, end === -1 ? undefined : end);
}

/** Step `number` of section 2, from its number to the next step. */
function step(number: number): string {
  const steps = section(2);
  const start = steps.indexOf(`\n${number}. `);
  assert.notEqual(start, -1, `section 2 of fleet.md has no step ${number}`);
  const end = steps.indexOf(`\n${number + 1}. `, start);
  return steps.slice(start, end === -1 ? undefined : end);
}

test('fleet.md records a child it starts on another machine with the key of its repo, as <slug>@<key>', () => {
  for (const note of ["'fleet dispatching <slug>@<key> to <host>'", "'fleet dispatched <slug>@<key> to <host> in thread <thread id>'", "'fleet dispatch failed <slug>@<key> on <host>'"]) {
    assert.ok(FLEET.includes(note), `no note ${note}`);
  }
  assert.doesNotMatch(FLEET, /'fleet dispatch\w* <(slug|child)>(@<main>)? /, 'fleet.md still writes a note without the repo key');
});

test('fleet.md reads the repo key of a dispatched child back from its note for the overlap check', () => {
  assert.match(section(1), /fleet dispatched <child>@<key>/);
  assert.match(section(2), /ledger show <slug> --repo <key>/);
});

test('fleet.md launches the child on another machine with /ledger:go <slug>@<key> --here', () => {
  assert.ok(step(2).includes('"/ledger:go <slug>@<key> --here"'), step(2));
});

test('fleet.md writes a fleet dispatching note before it launches the child on another machine', () => {
  const pick = step(2);
  const dispatching = pick.indexOf('fleet dispatching <slug>@<key> to <host>');
  assert.notEqual(dispatching, -1, 'step 2 writes no fleet dispatching note');
  assert.ok(dispatching < pick.indexOf('t3_thread_launch'), 'the fleet dispatching note comes after the first t3_thread_launch of step 2');
});

/** `text` with each run of white space as one space, so that a sentence reads the same however the lines break. */
const flat = (text: string): string => text.replace(/\s+/g, ' ');

test('fleet.md puts a child whose latest note is fleet dispatching in the dispatched list, never launches it again, and reports its launch result unknown', () => {
  const find = flat(section(1));
  assert.ok(
    find.includes('When `fleet dispatching <child>@<key> to <host>` is the latest note for that child, put that child in the dispatched list, and never launch it again on your own.'),
    find,
  );
  assert.ok(find.includes('tell the operator once that its launch result is unknown'), find);
  assert.ok(flat(section(2)).includes('Skip a chain whose child is in the dispatched list: do not start it again.'));
});

test('fleet.md writes fleet dispatch failed only when the hook refused the launch, and leaves fleet dispatching after a tool error', () => {
  const pick = flat(step(2));
  assert.ok(pick.includes("When the plugin hook refuses the launch, no thread started: record `ledger notes note --task <parent> 'fleet dispatch failed <slug>@<key> on <host>'`"), pick);
  assert.ok(pick.includes('When `t3_thread_launch` returns any other error, such as a timeout or a lost connection, write no note'), pick);
  assert.ok(pick.includes('launch result unknown'), pick);
  assert.ok(!pick.includes('When the launch fails or is refused'), pick);
});

test('fleet.md counts a fleet dispatched note without the repo key, as fleet wrote it before, as dispatched', () => {
  assert.ok(flat(section(1)).includes('A note `fleet dispatched <child> to <host> in thread <thread id>`, with no `@<key>`, as an earlier version of this command wrote it, counts as dispatched too'), section(1));
});

test('fleet.md reads a retired child as the core gives it: tree show --json lists it with children[].status retired', (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  worktreeTask(h, app, { slug: 'epic', children: ['- part'] });
  worktreeTask(h, app, { slug: 'part', parent: 'epic' });
  ok(ledger(h, app, 'task', 'retire', 'part'));

  const { children } = JSON.parse(ok(ledger(h, app, 'tree', 'show', 'epic', '--json'))) as { children: { slug: string; status: string }[] };

  assert.equal(children.find(({ slug }) => slug === 'part')?.status, 'retired');
  for (const named of ['`children[].status`', '`retired`']) assert.ok(section(1).includes(named) && section(3).includes(named), `fleet.md does not read ${named}`);
});

test('fleet.md says tree show --json lists no grandchild, as the core gives it, and tells the operator which children of a note it does not check', (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  worktreeTask(h, app, { slug: 'epic', children: ['- part'] });
  worktreeTask(h, app, { slug: 'part', parent: 'epic', children: ['- leaf'] });
  worktreeTask(h, app, { slug: 'leaf', parent: 'part' });

  const { children } = JSON.parse(ok(ledger(h, app, 'tree', 'show', 'epic', '--json'))) as { children: { slug: string }[] };

  assert.deepEqual(children.map(({ slug }) => slug), ['part']);
  const find = flat(section(1));
  assert.ok(find.includes("`ledger tree show <parent> --json` lists only the parent's own children, not theirs, and no `ledger tree` command lists those."), find);
  assert.ok(find.includes('tell the operator once which children those are, and that this run does not check them.'), find);
});

test('fleet.md records this machine in the fleet thread note, from t3_environment_links', () => {
  const find = section(1);
  assert.ok(find.includes('t3_environment_links'), find);
  assert.ok(find.includes('fleet thread $T3CODE_THREAD_ID environment <environment id>'), find);
});

test('fleet.md keeps one scheduled wake every 20 minutes while a child runs, and pauses it when none does', () => {
  const rounds = section(3) + section(5);
  for (const named of ['schedule_task', '1200000', 'fleet wake', 'enabled: false']) assert.ok(rounds.includes(named), `sections 3 and 5 do not name ${named}`);
});

test('fleet.md records the thread of its scheduled wake, and makes a new wake when the thread changed', () => {
  const rounds = section(3).replace(/\s+/g, ' ');
  assert.ok(rounds.includes('"fleet wake <scheduled task id> thread $T3CODE_THREAD_ID"'), rounds);
  assert.ok(rounds.includes('`fleet wake <scheduled task id> thread <thread id>`'), rounds);
  assert.match(rounds, /its thread is this thread/);
  assert.match(rounds, /`enabled: false`[^.]*\. Then make a new one/);
  assert.doesNotMatch(FLEET, /'fleet wake <scheduled task id>'/);
});

test('fleet.md answers a wake that says a child asks a question', () => {
  assert.ok(section(4).includes('asks a question'), section(4));
});
