import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readRecordJson } from '../tools/ledger/record.js';
import { git } from './ledger-core-fixtures.js';
import { answerGh, APP, ledgerOk, machine, plainClone, pushFrom, remote, remoteHead, remoteText, run, setUp } from './ledger-git-fixtures.js';
import { parentAndChild, backlogKid, assertAborted, assertKeepDeletion } from './ledger-git-sync-rebase-shared.js';

test('ledger store sync stops when another machine edited a backlog ledger that was started here, says to keep the deletion, and shows their edit', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'notes', 'label', 'add', 'extra', '--task', 'par');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'go', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /^\+\s*"extra"/m);
});

test('ledger store sync stops when another machine discarded a backlog ledger edited here, says to keep the deletion, and shows the edit made here', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'discard', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /^\+\s*"extra"/m);
});

test('ledger store sync stops when the remote deleted a backlog ledger edited here and holds a copy of it only under another repo key', (t) => {
  const { a, bare } = parentAndChild(t);
  const other = plainClone(a);
  const moved = `archive/${encodeURIComponent('github.com/someone/else')}/2026-11-02-kid.json`;
  mkdirSync(path.join(other, path.dirname(moved)), { recursive: true });
  writeFileSync(path.join(other, moved), readFileSync(path.join(other, backlogKid), 'utf8'));
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'Move kid to another repo');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);
});

test('ledger store sync stops when both machines edited the same backlog ledger', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'park', 'kid', '--reason', 'parked on B');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'task', 'park', 'kid', '--reason', 'parked on A');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);
  assert.ok(output.includes(`${backlogKid}: status changed on both machines`), `the message does not name the field:\n${output}`);
});

test('ledger store sync stops, and writes no record, when the edits of both machines merge to a record that is not valid', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'notes', 'question', 'Which?', '--task', 'kid');
  ledgerOk(a, 'notes', 'question', 'Why?', '--task', 'kid');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'notes', 'remove', 'question', '2', '--task', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'question', 'When?', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);
  assert.ok(output.includes(`${backlogKid}: the merged record is not valid: Not a task record: questions does not read back the same`), `the message does not say why the merge is not valid:\n${output}`);
});

test('ledger store sync merges a parent ledger in which each machine retired a different child and copied its report', (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  setUp(a);
  ledgerOk(a, 'task', 'new', 'par', '--goal', 'Parent.');
  for (const kid of ['kid', 'kid2']) {
    ledgerOk(a, 'task', 'new', kid, '--goal', 'Child.');
    ledgerOk(a, 'tree', 'add', 'par', kid);
    ledgerOk(a, 'notes', 'report', '--parent', `Report of ${kid}.`, '--task', kid);
  }
  ledgerOk(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  setUp(b);
  ledgerOk(b, 'task', 'retire', 'kid');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'retire', 'kid2');

  const ran = run(a, ['store', 'sync']);

  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare), 'A did not push');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  const par = readRecordJson(remoteText(bare, `backlog/${APP}/par.json`), 'par.json');
  assert.deepEqual(par.children.map(({ slug, mark }) => [slug, mark?.kind]), [['kid', 'retired'], ['kid2', 'retired']]);
  for (const kid of ['kid', 'kid2']) assert.ok(par.notes.join('\n').includes(`### ${kid}\nReport of ${kid}.`), `the notes lack the report of ${kid}:\n${par.notes.join('\n')}`);
});

test('ledger store sync merges a ledger to which two commits made here each added a note, after the note the other machine added', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'notes', 'note', 'From B.', '--task', 'par');
  ledgerOk(b, 'store', 'sync');
  const synced = git(a.h, a.clone, 'rev-parse', 'HEAD');
  ledgerOk(a, 'notes', 'note', 'From A, first.', '--task', 'par');
  ledgerOk(a, 'notes', 'note', 'From A, second.', '--task', 'par');
  assert.equal(git(a.h, a.clone, 'rev-list', '--count', `${synced}..HEAD`), '2', 'A did not add the notes in two commits');

  const ran = run(a, ['store', 'sync']);

  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare), 'A did not push');
  const notes = readRecordJson(remoteText(bare, `backlog/${APP}/par.json`), 'par.json').notes.join('\n');
  const places = ['From B.', 'From A, first.', 'From A, second.'].map((note) => notes.indexOf(note));
  assert.ok(places.every((place, i) => place !== -1 && (i === 0 || place > places[i - 1])), `the notes do not hold each note, the remote's first:\n${notes}`);
});
