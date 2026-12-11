import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readRecordJson } from '../tools/ledger/record.js';
import { git } from './ledger-core-fixtures.js';
import { answerGh, APP, ledgerOkHere, machine, plainClone, pushFrom, remote, remoteHead, remoteText, runHere, setUpHere } from './ledger-git-fixtures.js';
import { parentAndChild, backlogKid, assertAborted, assertKeepDeletion } from './ledger-git-sync-rebase-shared.js';

test('ledger store sync stops when another machine edited a backlog ledger that was started here, says to keep the deletion, and shows their edit', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(b, 'notes', 'label', 'add', 'extra', '--task', 'par');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'go', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /^\+\s*"extra"/m);
});

test('ledger store sync stops when another machine discarded a backlog ledger edited here, says to keep the deletion, and shows the edit made here', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'discard', 'kid');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /^\+\s*"extra"/m);
});

test('ledger store sync stops when the remote deleted a backlog ledger edited here and holds a copy of it only under another repo key', async (t) => {
  const { a, bare } = await parentAndChild(t);
  const other = plainClone(a);
  const moved = `archive/${encodeURIComponent('github.com/someone/else')}/2026-11-02-kid.json`;
  mkdirSync(path.join(other, path.dirname(moved)), { recursive: true });
  writeFileSync(path.join(other, moved), readFileSync(path.join(other, backlogKid), 'utf8'));
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'Move kid to another repo');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);
});

test('ledger store sync stops when both machines edited the same backlog ledger', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'park', 'kid', '--reason', 'parked on B');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'task', 'park', 'kid', '--reason', 'parked on A');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);
  assert.ok(output.includes(`${backlogKid}: status changed on both machines`), `the message does not name the field:\n${output}`);
});

test('ledger store sync stops, and writes no record, when the edits of both machines merge to a record that is not valid', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(a, 'notes', 'question', 'Which?', '--task', 'kid');
  await ledgerOkHere(a, 'notes', 'question', 'Why?', '--task', 'kid');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(b, 'notes', 'remove', 'question', '2', '--task', 'kid');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'question', 'When?', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);
  assert.ok(output.includes(`${backlogKid}: the merged record is not valid: Not a task record: questions does not read back the same`), `the message does not say why the merge is not valid:\n${output}`);
});

test('ledger store sync merges a parent ledger in which each machine retired a different child and copied its report', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'par', '--goal', 'Parent.');
  for (const kid of ['kid', 'kid2']) {
    await ledgerOkHere(a, 'task', 'new', kid, '--goal', 'Child.');
    await ledgerOkHere(a, 'tree', 'add', 'par', kid);
    await ledgerOkHere(a, 'notes', 'report', '--parent', `Report of ${kid}.`, '--task', kid);
  }
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  await ledgerOkHere(b, 'task', 'retire', 'kid');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'task', 'retire', 'kid2');

  const ran = await runHere(a, ['store', 'sync']);

  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare), 'A did not push');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  const par = readRecordJson(remoteText(bare, `backlog/${APP}/par.json`), 'par.json');
  assert.deepEqual(par.children.map(({ slug, mark }) => [slug, mark?.kind]), [['kid', 'retired'], ['kid2', 'retired']]);
  for (const kid of ['kid', 'kid2']) assert.ok(par.notes.join('\n').includes(`### ${kid}\nReport of ${kid}.`), `the notes lack the report of ${kid}:\n${par.notes.join('\n')}`);
});

test('ledger store sync merges a ledger to which two commits made here each added a note, after the note the other machine added', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(b, 'notes', 'note', 'From B.', '--task', 'par');
  await ledgerOkHere(b, 'store', 'sync');
  const synced = git(a.h, a.clone, 'rev-parse', 'HEAD');
  await ledgerOkHere(a, 'notes', 'note', 'From A, first.', '--task', 'par');
  await ledgerOkHere(a, 'notes', 'note', 'From A, second.', '--task', 'par');
  assert.equal(git(a.h, a.clone, 'rev-list', '--count', `${synced}..HEAD`), '2', 'A did not add the notes in two commits');

  const ran = await runHere(a, ['store', 'sync']);

  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare), 'A did not push');
  const notes = readRecordJson(remoteText(bare, `backlog/${APP}/par.json`), 'par.json').notes.join('\n');
  const places = ['From B.', 'From A, first.', 'From A, second.'].map((note) => notes.indexOf(note));
  assert.ok(places.every((place, i) => place !== -1 && (i === 0 || place > places[i - 1])), `the notes do not hold each note, the remote's first:\n${notes}`);
});
